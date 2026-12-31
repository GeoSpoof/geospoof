/**
 * Function masking infrastructure for anti-fingerprinting.
 *
 * Provides the override registry, toString masking, and utilities to make
 * overridden JS functions indistinguishable from native functions.
 *
 * Must be initialized (via `initFunctionMasking()`) before any other
 * override module registers functions.
 */

import {
  isNativePromise,
  NativeError,
  NativeMap,
  NativeNumber,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ObjectGetPrototypeOf,
  ObjectSetPrototypeOf,
  ReflectOwnKeys,
  arrayJoin,
  arrayPush,
  arraySlice,
  createProxy,
  nativeApply,
  nativeCall,
  nativeConstruct,
  mapGet,
  mapSet,
  objectHasOwnProperty,
  ownStackOf,
  promiseThen,
  regExpExec,
  stringIncludes,
  stringMatch,
  stringSlice,
  stringSplit,
  weakMapGet,
  weakMapSet,
} from "@/shared/intrinsics";
import type { AnyFunction } from "./types";
import { overrideRegistry, originalFunctionToString } from "./state";
import { brandErrorPrototype, isBrandError } from "./date-receiver";

/**
 * This injected script's own URL, captured once at module load from a throwaway
 * stack. In a `world: "MAIN"` content script this is the
 * `chrome-extension://<id>/…` (or `moz-extension://…` / `safari-web-extension://…`)
 * resource URL; Safari shows every extension script as `webkit-masked-url://hidden/`. Used by `stripExtensionFramesFromStack` to remove our own frames
 * from thrown-error stacks so a page can't read the extension id off an error a
 * fingerprinter provokes. `null` when it can't be determined (scrubbing then
 * no-ops). Restricted to extension schemes so we never strip a page's own frames.
 */
const SELF_SCRIPT_URL: string | null = (() => {
  try {
    const stack = new NativeError().stack;
    if (typeof stack !== "string") return null;
    const match = stringMatch(
      stack,
      /((?:chrome-extension|moz-extension|safari-web-extension|webkit-masked-url):\/\/[^\s):]+)/
    );
    return match ? match[1] : null;
  } catch {
    return null;
  }
})();

/**
 * Remove any stack frames that reference this injected script from a thrown
 * error, in place. After scrubbing, an error the browser threw from inside one
 * of our overrides looks like the native throw a page would see with no
 * extension present (message + the page's own frames). No-op when the self URL
 * is unknown or the stack isn't a writable string. Firefox shows our frames
 * without a URL, so it has nothing to match there.
 */
export function stripExtensionFramesFromStack(err: unknown): void {
  // Duck-type instead of `instanceof Error`: an error thrown in an iframe realm
  // is an instance of THAT realm's Error, so a top-realm `instanceof Error`
  // check is false for it and would skip scrubbing — leaking the extension id
  // through the iframe cascade. Any object with a writable string `stack`
  // qualifies, which is exactly what we need cross-realm.
  if (!SELF_SCRIPT_URL || err === null || typeof err !== "object") return;
  const e = err as { stack?: unknown };
  // Only an own `stack`: a thrown value without one would be read through
  // Object.prototype, where the page can put a getter.
  const stack = ownStackOf(err);
  if (typeof stack !== "string") return;
  const self = SELF_SCRIPT_URL;
  const lines = stringSplit(stack, "\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!stringIncludes(line, self)) {
      arrayPush(kept, line);
      continue;
    }
    // JavaScriptCore lists the `Reflect.construct` a wrapper constructs the
    // native through, between the native that threw and the wrapper's frame.
    // The page constructs the native itself, so it has no such frame.
    if (kept.length > 1 && kept[kept.length - 1] === "construct@[native code]") kept.length--;
  }
  try {
    e.stack = arrayJoin(kept, "\n");
  } catch {
    // `stack` is non-configurable on some engines — leave it as-is.
  }
  movePositionToCaller(err, kept, self);
}

/**
 * JavaScriptCore also records where an error was thrown on the error itself:
 * own `sourceURL`, `line` and `column`, taken from the topmost frame that isn't
 * native code. When that frame was ours, they become the first remaining
 * frame's (`fn@url:line:column`), the page's call site, which is what the
 * engine records when the page calls the native itself. A caller in `eval` or
 * `new Function` code has a frame with no position, and the engine then gives
 * the error no own `sourceURL`. Other engines have no own `sourceURL`, so
 * nothing changes there.
 */
function movePositionToCaller(err: object, frames: string[], self: string): void {
  try {
    const source = ObjectGetOwnPropertyDescriptor(err, "sourceURL");
    if (!source || typeof source.value !== "string" || !stringIncludes(source.value, self)) return;
    for (let i = 0; i < frames.length; i++) {
      // A native frame ends with it; a page function's name may contain it.
      if (stringSlice(frames[i], -14) === "@[native code]") continue;
      const match = regExpExec(/^[^@]*@(.+):(\d+):(\d+)$/, frames[i]);
      if (!match) {
        if (source.configurable) delete (err as { sourceURL?: unknown }).sourceURL;
        return;
      }
      const set = (key: string, value: unknown): void => {
        const desc = ObjectGetOwnPropertyDescriptor(err, key);
        if (desc && "value" in desc) ObjectDefineProperty(err, key, { ...desc, value });
      };
      set("sourceURL", match[1]);
      set("line", NativeNumber(match[2]));
      set("column", NativeNumber(match[3]));
      return;
    }
  } catch {
    // A frozen error keeps the engine's position.
  }
}

/**
 * This injected script's own resource URL (`chrome-extension://<id>/…`), or
 * `null` when it couldn't be determined. Exposed for the error-report
 * sanitizer, which needs to recognize our-origin uncaught errors to scrub the
 * `ErrorEvent.filename` / `window.onerror` `source` channel (which
 * `stripExtensionFramesFromStack` — a `.stack`-only scrub — can't reach).
 */
export function getSelfScriptUrl(): string | null {
  return SELF_SCRIPT_URL;
}

/**
 * Functions registered while {@link adoptOverridesInto} runs, or `null` outside
 * it. Each call keeps its own list, so a nested iframe patched in the middle of
 * its parent's patch collects into its own.
 */
let overrideCollector: AnyFunction[] | null = null;

/** Frame patches under way (see {@link installFramePass}). */
let framePasses = 0;

/** Run `install`, a frame's patch, as one: see installingTopRealm. */
export function installFramePass(install: () => void): void {
  framePasses++;
  try {
    install();
  } finally {
    framePasses--;
  }
}

/**
 * Whether an override is being installed in the top realm's own pass, at
 * document start, where the natives it replaces are the engine's. A frame
 * holds whatever the page around it left there, so nothing of the frame's is
 * called unless the page's call reaches it.
 */
function installingTopRealm(): boolean {
  return framePasses === 0;
}

/**
 * The source text of each function this script registers outside a frame
 * patch, with the names it is masked as. Another copy of this script (a
 * frame's own, which ran before this one reached the frame) installs functions
 * with the same source text, registered in its own registry, which this
 * realm's `toString` can't see; those print masked too.
 */
const overrideSources = new NativeMap<string, string[]>();

/** Register a function in the override registry for toString masking. */
export function registerOverride(fn: AnyFunction, nativeName: string): void {
  weakMapSet(overrideRegistry, fn, nativeName);
  // A frame patch installs this script's own functions again: same sources.
  if (overrideCollector) arrayPush(overrideCollector, fn);
  else noteOverrideSource(fn, nativeName);
}

function noteOverrideSource(fn: AnyFunction, name: string): void {
  let source: unknown;
  try {
    source = nativeCall(originalFunctionToString, fn);
  } catch {
    return;
  }
  // A registered native prints as itself in any realm.
  if (typeof source !== "string" || stringIncludes(source, "[native code]")) return;
  const names = mapGet<string, string[]>(overrideSources, source);
  if (names === undefined) {
    const list: string[] = [];
    arrayPush(list, name);
    mapSet(overrideSources, source, list);
    return;
  }
  for (let i = 0; i < names.length; i++) if (names[i] === name) return;
  arrayPush(names, name);
}

/**
 * The name to mask `fn` as when another copy of this script installed it:
 * its source text is one of this script's, and its own `name` is one that
 * source is masked as (an accessor's `name` carries the `get `/`set ` prefix
 * its mask may not). `undefined` for every other function.
 */
function otherCopysMask(fn: object, source: string): string | undefined {
  const names = mapGet<string, string[]>(overrideSources, source);
  if (names === undefined) return undefined;
  if (names.length === 1) return names[0];
  const own = ObjectGetOwnPropertyDescriptor(fn, "name");
  const name: unknown = own && "value" in own ? own.value : undefined;
  if (typeof name !== "string") return undefined;
  for (let i = 0; i < names.length; i++) {
    const mask = names[i];
    if (name === mask || name === "get " + mask || name === "set " + mask) return mask;
  }
  return undefined;
}

/**
 * Run `install`, then give every function it registered that still inherits
 * this realm's `Function.prototype` the target realm's `Function.prototype`
 * instead.
 *
 * The iframe patcher installs overrides built in this (the injected script's)
 * realm into a same-origin iframe's realm. Natively, every function an iframe
 * global exposes inherits that iframe's `Function.prototype`, so
 * `Object.getPrototypeOf(f) === iframe.contentWindow.Function.prototype` and
 * `f.toString === iframe.contentWindow.Function.prototype.toString`. Without
 * this, both were false for every override (finding F7 of the real-browser
 * suite).
 *
 * Only functions whose [[Prototype]] is exactly our `Function.prototype` move:
 * constructors that already took the native's [[Prototype]]
 * ({@link mirrorConstructorShape}: `EventTarget` for `RTCPeerConnection`, the
 * iframe's own `Function.prototype` for `Date`) and the iframe's own natives
 * registered here (`Date.now`, `Date.UTC`) are left alone. Nothing registered
 * during an iframe patch is a top-realm native, so no top-realm built-in moves.
 *
 * What this can't change is the function's realm itself: an error our own code
 * creates (rather than one the iframe's native throws and we pass on) is still
 * one of this realm's error types. Overrides delegate to the realm's natives for
 * their errors, which keeps that rare.
 */
export function adoptOverridesInto(realmFunctionProto: object, install: () => void): void {
  const outer = overrideCollector;
  const collected: AnyFunction[] = [];
  overrideCollector = collected;
  try {
    install();
  } finally {
    overrideCollector = outer;
    for (let i = 0; i < collected.length; i++) {
      const fn = collected[i];
      try {
        if (ObjectGetPrototypeOf(fn) === Function.prototype) {
          ObjectSetPrototypeOf(fn, realmFunctionProto);
        }
      } catch {
        // Leave a function we can't re-parent as it is.
      }
    }
  }
}

/**
 * Whether this engine's native accessor `toString()` carries the same `get `/`set `
 * prefix that its `.name` carries. Engines disagree, and the difference is visible:
 *
 *   - **V8**: `.name` is `"get size"` and `toString()` is
 *     `"function get size() { [native code] }"` — prefixed in both.
 *   - **SpiderMonkey**: `.name` is `"get size"` but `toString()` is
 *     `"function size() {\n    [native code]\n}"` — prefixed in `name` ONLY.
 *
 * Masking every accessor as `function get <prop>()` therefore matched V8 and stood
 * out on Firefox, where every genuine accessor omits the prefix. Confirmed against
 * live controls: `Navigator.prototype.userAgent`, `vendor` and
 * `hardwareConcurrency` all report `function <prop>()` on Firefox, while our
 * overridden `language` reported `function get language()`.
 *
 * Derived at runtime from `Map.prototype.size` — a native accessor we never
 * override, present on every engine we support — rather than branched on a
 * build-time engine flag, so a future engine or a change in either engine's
 * formatting is picked up automatically. Same approach as the `[native code]`
 * surround derivation in {@link initFunctionMasking}.
 */
const nativeAccessorToStringIsPrefixed: boolean = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: the detached getter is only ever passed to toString, never invoked
    const nativeGet = ObjectGetOwnPropertyDescriptor(Map.prototype, "size")?.get;
    if (typeof nativeGet !== "function") return true; // assume V8 shape
    // Must use the captured original: our own toString patch may already be live.
    const src: unknown = nativeCall(originalFunctionToString, nativeGet);
    return typeof src === "string" && stringIncludes(src, "get size");
  } catch {
    return true;
  }
})();

/**
 * The name an accessor override should be MASKED as, for `toString()` purposes.
 *
 * Not the same as its `.name`, which keeps the `get `/`set ` prefix on every
 * engine — see {@link nativeAccessorToStringIsPrefixed}. Engines also differ by
 * kind of accessor: JavaScriptCore prints a JS builtin's getter with the prefix
 * and a WebIDL attribute's without it. So the form comes from `native`, the
 * accessor being replaced, when it is a native function; the `Map.prototype.size`
 * form is the fallback.
 */
export function accessorMaskName(kind: "get" | "set", prop: string, native?: unknown): string {
  if (typeof native === "function") {
    try {
      // The captured original: our own toString patch may already be live.
      const src: unknown = nativeCall(originalFunctionToString, native);
      if (typeof src === "string" && stringIncludes(src, "[native code]")) {
        return stringIncludes(src, `${kind} ${prop}(`) ? `${kind} ${prop}` : prop;
      }
    } catch {
      // Fall back to the engine-wide form below.
    }
  }
  return nativeAccessorToStringIsPrefixed ? `${kind} ${prop}` : prop;
}

/**
 * Call `native` on `self` with the caller's own `arguments`, count included.
 *
 * An override that passed its named parameters on (`nativeCall(native, this, a,
 * b)`) always handed the native that many arguments, so a call with fewer
 * failed differently from the native's own "At least 1 argument required"
 * (Firefox: `URL.createObjectURL.call(o)` said "could not be converted"), and
 * `insertBefore(node)` succeeded where the native throws (issue #295
 * verification, P3). It is the captured `Reflect.apply` (`nativeApply`),
 * retyped, so it adds no stack frame.
 */
export const callNative = nativeApply as unknown as <R>(
  native: unknown,
  self: unknown,
  args: IArguments | readonly unknown[]
) => R;

/**
 * Make a JS function indistinguishable from a native function by:
 * - Setting name/length to match the original
 * - Deleting the prototype property (native functions don't have one)
 * - Ensuring ownKeys returns only ["length", "name"]
 */
export function disguiseAsNative(
  fn: AnyFunction,
  nativeName: string,
  expectedLength: number
): void {
  // `length` BEFORE `name`: native functions enumerate as ["length","name"] on
  // both V8 and SpiderMonkey, and SpiderMonkey reifies these lazily — so the
  // order we define them in becomes the order `Reflect.ownKeys` reports. Defining
  // `name` first produced ["name","length"], which differs from every native and
  // is trivially enumerable. V8 is unaffected (both are already own properties by
  // then, and redefining preserves position), so this is correct on both.
  ObjectDefineProperty(fn, "length", {
    value: expectedLength,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  // Set name to match the native function
  ObjectDefineProperty(fn, "name", {
    value: nativeName,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  // Native non-constructor functions don't have a prototype property.
  // Arrow functions already lack prototype (no-op). Function expressions
  // need it deleted. Do NOT call this on DateOverride — Date is a constructor.
  // Guard: only delete if the property is configurable. In strict mode,
  // deleting a non-configurable property throws TypeError.
  if ("prototype" in fn) {
    const desc = ObjectGetOwnPropertyDescriptor(fn, "prototype");
    if (desc?.configurable) {
      delete (fn as { prototype?: unknown }).prototype;
    }
  }
}

/**
 * Wrap a function expression in a method-shorthand wrapper so that
 * the result has no `prototype` property and no `[[Construct]]` internal
 * slot, matching native method behaviour. Unlike Proxy, method shorthand
 * is not detectable by Firefox's "incompatible Proxy" error checks.
 *
 * The wrapper preserves `this` binding from the caller.
 */
/**
 * Whether `fn` has an internal `[[Construct]]` method — i.e. whether `new fn()`
 * is legal — determined WITHOUT running it.
 *
 * A Proxy is given a `[[Construct]]` slot only when its target has one, and a
 * `construct` trap intercepts the call before the target's body ever executes. So
 * wrapping and constructing the proxy is a pure query: no side effects, no real
 * instance allocated, safe to run against arbitrary natives at document_start.
 *
 * The obvious alternatives don't work. `"prototype" in fn` is false for arrow
 * functions but true for plenty of non-constructors, `typeof` can't see the
 * distinction at all, and `fn.toString()` is unreliable on natives (and on
 * anything we've already masked). The internal slot is not otherwise reflectable,
 * so the Proxy probe is the only accurate check.
 */
export function isConstructible(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  try {
    nativeConstruct(
      createProxy(fn as AnyFunction, { construct: () => ({}) }) as unknown as new () => object,
      []
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * A native a wrapper hands a call back to when the native refuses the
 * receiver. `rejects` answers, with no side effect, whether `native` throws
 * for that receiver before it reads any argument. `brandError` is the
 * prototype of the error `native` throws for a receiver it refuses
 * (brandErrorPrototype): only that error is handed back.
 */
export interface ReceiverRetry {
  native: AnyFunction;
  rejects: (self: unknown) => boolean;
  brandError: object | null;
}

/**
 * A receiver test for {@link installOverride}'s `rejects`: whether the realm's
 * native `native`, called on a receiver with `args`, refuses it. Only its brand
 * error counts, so any other error (a stack overflow, for one) reads as "not
 * refused". For a call with no effect beyond its answer: a getter, or a method
 * given arguments it ignores. Undefined outside the top realm's own pass
 * (installingTopRealm).
 */
export function nativeRejects(
  native: AnyFunction,
  args: unknown[]
): ((self: unknown) => boolean) | undefined {
  if (!installingTopRealm()) return undefined;
  const brandError = brandErrorPrototype(native);
  return (self) => {
    try {
      nativeApply(native, self, args);
      return false;
    } catch (e) {
      return isBrandError(e, brandError);
    }
  };
}

export function stripConstruct(fn: AnyFunction, retry?: ReceiverRetry): AnyFunction {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: method shorthand destructuring for anti-fingerprint (no prototype/[[Construct]])
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    method(this: any) {
      // Use Reflect.apply instead of fn.apply — Chrome's stack trace
      // leaks "Object.apply" which fails the arkenfox validScope check.
      // Reflect.apply doesn't appear as "Object.apply" in the stack.
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, prefer-rest-params
        const result = nativeApply(fn, this, arraySlice(arguments as unknown as unknown[]));
        // Async twin of the catch below: a Promise-returning WebIDL op
        // (permissions.query, RTCPeerConnection.getStats, serviceWorker.register)
        // does NOT throw on a foreign `this` — it REJECTS, and the rejection's
        // Error carries our injected frame. A synchronous try/catch can't see
        // that, so if the override returned a thenable we attach a rejection
        // scrub. This closes the async stack leak for every method routed
        // through here — present and future — instead of each Promise-returning
        // override having to hand-roll its own `.catch` scrub.
        if (isNativePromise(result)) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return promiseThen(result as Promise<any>, undefined, (err: unknown) => {
            stripExtensionFramesFromStack(err);
            throw err;
          });
        }
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
        return result;
      } catch (err) {
        // Single choke point for every installOverride-wrapped method: when the
        // wrapped override throws (its own brand/arg error, or the native error
        // it delegates to on a foreign `this`), strip our injected-script frames
        // from the stack so a page can't read the extension id off it (Blink
        // shows a chrome-extension:// frame; Firefox/Safari already anonymize).
        // The scrub early-returns when there's no stack/URL, so the success path
        // and non-leaking engines pay nothing.
        //
        // JavaScriptCore: a receiver the native refuses goes back to the native,
        // called in tail position (the bundle is strict), so the native's error
        // is thrown from the page's own call. Only the native's brand error, for
        // a receiver the native refuses, is handed back; anything the decision
        // itself throws leaves the original error to be scrubbed below.
        if (__SAFARI__ && retry !== undefined) {
          let handBack = false;
          try {
            handBack = retry.rejects(this) && isBrandError(err, retry.brandError);
          } catch {
            // The original error is reported.
          }
          // This call's arguments object: its length and entries are own
          // properties, so handing it over runs no page code.
          // eslint-disable-next-line @typescript-eslint/no-unsafe-return, prefer-rest-params
          if (handBack) return nativeApply(retry.native, this, arguments as unknown as unknown[]);
        }
        stripExtensionFramesFromStack(err);
        throw err;
      }
    },
  }.method;
}

/**
 * Install an override on a target object's property, preserving the
 * original property descriptor flags and registering the function for
 * toString masking. The override function is disguised as a native function.
 *
 * If the override is a `function` expression (has non-configurable
 * `prototype`), it is automatically wrapped in a method-shorthand so
 * that fingerprinting checks for `prototype`, `[[Construct]]`, class
 * extends, descriptor enumeration, etc. all pass.
 *
 * That wrap is skipped when the value being replaced is itself constructible, so
 * a constructor passed here keeps its `[[Construct]]` rather than being quietly
 * broken. Prefer {@link installConstructorOverride} for constructors anyway —
 * it says so at the call site and handles the statics — and
 * {@link installScrubbedAccessor} for accessors. But the shape is derived from
 * the native, not from which helper you picked, so choosing wrong is no longer
 * fatal. See {@link isConstructible} and GitHub #67/#68/#69.
 */
export function installOverride(
  target: object,
  prop: string,
  overrideFn: AnyFunction,
  nativeLength?: number,
  rejects?: (self: unknown) => boolean
): void {
  const originalDescriptor = ObjectGetOwnPropertyDescriptor(target, prop);

  // Determine the expected length from the original function if not specified
  let expectedLength = nativeLength ?? 0;
  if (nativeLength === undefined) {
    if (originalDescriptor && typeof originalDescriptor.value === "function") {
      expectedLength = (originalDescriptor.value as AnyFunction).length;
    } else if (originalDescriptor && typeof originalDescriptor.get === "function") {
      expectedLength = (originalDescriptor.get as AnyFunction).length;
    }
  }

  // If the function has a non-configurable prototype (i.e. it's a function
  // expression), wrap it in a Proxy-over-arrow to strip [[Construct]] and
  // the prototype property. This makes it indistinguishable from a native
  // method under fingerprinting checks (f, i, j, k, l, m, n tests).
  //
  // Skipped when the value being REPLACED is itself constructible. The native is
  // the ground truth for the shape the replacement must have, and it is sitting
  // right there in `target[prop]` — so derive the method-vs-constructor decision
  // instead of trusting the caller to remember it. Getting it wrong in this
  // direction is not a fingerprinting tell, it breaks the page outright:
  // `new Intl.PluralRules()` throws while every surface probe still looks native.
  // That is what shipped in 2.1.0 (GitHub #67/#68/#69). Constructors should still
  // use `installConstructorOverride` so the call site reads clearly; this check is
  // what makes forgetting to non-fatal.
  let finalFn = overrideFn;
  // A built-in constructor has a `prototype`, a built-in method none. Asking
  // that first spares `isConstructible`'s thrown error for every method, which
  // was most of the cost of setting up a frame.
  const original = originalDescriptor?.value as unknown;
  const replacesConstructor =
    typeof original === "function" && "prototype" in original && isConstructible(original);
  if ("prototype" in overrideFn && !replacesConstructor) {
    const protoDesc = ObjectGetOwnPropertyDescriptor(overrideFn, "prototype");
    if (protoDesc && !protoDesc.configurable) {
      finalFn = stripConstruct(
        overrideFn,
        __SAFARI__ &&
          rejects !== undefined &&
          typeof original === "function" &&
          installingTopRealm()
          ? {
              native: original as AnyFunction,
              rejects,
              brandError: brandErrorPrototype(original as AnyFunction),
            }
          : undefined
      );
    }
  }

  // Disguise the override as native BEFORE installing it on the target
  registerOverride(finalFn, prop);
  disguiseAsNative(finalFn, prop, expectedLength);

  if (originalDescriptor) {
    ObjectDefineProperty(target, prop, {
      value: finalFn,
      configurable: originalDescriptor.configurable,
      enumerable: originalDescriptor.enumerable,
      writable: originalDescriptor.writable,
    });
  } else {
    ObjectDefineProperty(target, prop, {
      value: finalFn,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
}

/**
 * Install an override for a native **constructor** — the constructor twin of
 * {@link installOverride}.
 *
 * Preserves `[[Construct]]` unconditionally, where {@link installOverride}
 * decides by inspecting the value being replaced. Two reasons to prefer this at a
 * constructor call site: it states the intent where a reader will see it, and it
 * does not depend on the native already being installed at `target[prop]` for the
 * inference to have anything to go on.
 *
 * Background on why the distinction matters: {@link stripConstruct} returns a
 * method-shorthand function with no `[[Construct]]` slot, which is exactly right
 * for the prototype *methods* it was written for and exactly wrong for a
 * constructor — the result still reports `typeof "function"` and a `[native code]`
 * `toString()`, but `new X()` throws "is not a constructor". That combination
 * shipped in 2.1.0 and broke real sites (GitHub #67/#68/#69); every surface probe
 * looked native, so only an actual `new` call revealed it.
 *
 * Note that re-pinning `.prototype` afterwards does NOT undo the damage: a
 * function's visible `prototype` property and its internal `[[Construct]]` slot
 * are independent, and the latter can't be restored with `defineProperty`.
 *
 * What this does keep from `installOverride`: registration for `toString`
 * masking, the native `name`/`length` disguise, and the target's original
 * property-descriptor flags. `disguiseAsNative` is safe to use here — it only
 * deletes `prototype` when that property is configurable, which it never is on a
 * function expression.
 *
 * Callers remain responsible for constructor-specific fidelity that varies per
 * API: re-pinning `prototype` to the native one (so `instanceof` and brand checks
 * hold) and copying statics such as `supportedLocalesOf`.
 */
export function installConstructorOverride(
  target: object,
  prop: string,
  overrideCtor: AnyFunction,
  nativeLength?: number
): void {
  let expectedLength = nativeLength ?? 0;
  if (nativeLength === undefined) {
    const originalDescriptor = ObjectGetOwnPropertyDescriptor(target, prop);
    if (originalDescriptor && typeof originalDescriptor.value === "function") {
      expectedLength = (originalDescriptor.value as AnyFunction).length;
    }
  }

  // No stripConstruct: [[Construct]] is the whole point.
  registerOverride(overrideCtor, prop);
  disguiseAsNative(overrideCtor, prop, expectedLength);

  const originalDescriptor = ObjectGetOwnPropertyDescriptor(target, prop);
  ObjectDefineProperty(target, prop, {
    value: overrideCtor,
    configurable: originalDescriptor?.configurable ?? true,
    enumerable: originalDescriptor?.enumerable ?? false,
    writable: originalDescriptor?.writable ?? true,
  });
}

/**
 * Give a constructor override the static shape of the native it replaces:
 *
 *  - `prototype` is the native's prototype object, with the native's descriptor
 *    flags (non-writable, non-enumerable, non-configurable on every builtin and
 *    WebIDL interface). A `function` expression's own `prototype` is writable,
 *    so assigning it (as `DateOverride.prototype = …` did) left `Date.prototype`
 *    writable — finding F1 of the real-browser suite.
 *  - Every other own key of the native (statics such as `Date.now`,
 *    `supportedLocalesOf`, `RTCPeerConnection.generateCertificate`) is copied in
 *    the native's own-key order with the native's descriptor flags. `replace`
 *    swaps in an override's value at that key's native position; appending a
 *    replaced static after the copied ones is what moved `Date.parse` (F1). A
 *    plain assignment made the copied static enumerable (F2).
 *  - `[[Prototype]]` is the native's: `Function.prototype` of the native's realm
 *    for builtins, `EventTarget` for `Worker` and `RTCPeerConnection` (F3, F5).
 *  - `native.prototype.constructor` points at the override, as
 *    `X.prototype.constructor === X` holds natively (F2).
 *
 * The statics are copied before `prototype` is defined. V8 creates a
 * function's `length`, `name` and `prototype` with the function, so its list is
 * those three and then the statics, as its natives' are. SpiderMonkey creates
 * them lazily, on first use, and lists the statics first and `prototype`,
 * `length`, `name` last (native `Date` is `UTC, parse, now, prototype, length,
 * name`, or `…, name, length` once a page has read `name`). An override that
 * nothing has read `length`, `name` or `prototype` of before this call, and
 * whose `name` and `length` are its own (named by an object key, with the
 * native's number of parameters; `Date`, `Intl.DateTimeFormat` and the other
 * Intl constructors), gets the native's order in every case (issue #295
 * verification, P3). One whose `name` and `length` were defined first
 * ({@link disguiseAsNative}) keeps them first, as before. Each step is
 * best-effort: a step that throws leaves the rest in place.
 */
export function mirrorConstructorShape(
  override: AnyFunction,
  native: AnyFunction,
  replace: Record<string, unknown> = {}
): void {
  const nativeProto = (native as unknown as { prototype?: object }).prototype;
  // Statics before `prototype`, so SpiderMonkey lists them in the native's
  // order (see the doc above).
  const items = ReflectOwnKeys(native);
  for (let i = 0; i < items.length; i++) {
    const key = items[i];
    if (key === "length" || key === "name" || key === "prototype") continue;
    const desc = ObjectGetOwnPropertyDescriptor(native, key);
    if (!desc) continue;
    try {
      if (typeof key === "string" && objectHasOwnProperty(replace, key)) {
        ObjectDefineProperty(override, key, { ...desc, value: replace[key] });
      } else {
        ObjectDefineProperty(override, key, desc);
      }
    } catch {
      // A non-configurable own key on the override already — leave it.
    }
  }
  try {
    const protoDesc = ObjectGetOwnPropertyDescriptor(native, "prototype");
    ObjectDefineProperty(override, "prototype", {
      value: nativeProto,
      writable: protoDesc?.writable ?? false,
      enumerable: protoDesc?.enumerable ?? false,
      configurable: protoDesc?.configurable ?? false,
    });
  } catch {
    // Only reachable if `prototype` was already made non-writable — leave it.
  }
  try {
    ObjectSetPrototypeOf(override, ObjectGetPrototypeOf(native) as object | null);
  } catch {
    // Non-extensible override — not expected for a fresh function.
  }
  if (nativeProto) {
    try {
      const ctorDesc = ObjectGetOwnPropertyDescriptor(nativeProto, "constructor");
      if (ctorDesc && "value" in ctorDesc && ctorDesc.value === native) {
        ObjectDefineProperty(nativeProto, "constructor", { ...ctorDesc, value: override });
      }
    } catch {
      // Frozen prototype — leave the native constructor in place.
    }
  }
}

/**
 * Install an accessor (getter and/or setter) override — the accessor twin of
 * {@link installOverride}.
 *
 * Both the getter and setter are wrapped with {@link stripConstruct}, exactly
 * like method overrides, so:
 *  - they share the one wrapper implementation (no second copy of the
 *    `Reflect.apply` + stack-scrub logic to keep in sync), and
 *  - a foreign-`this` call that makes the native fallback throw has our
 *    injected-script frames stripped from the error — closing the extension-id
 *    stack leak for accessors the same way it's closed for methods.
 *
 * The wrapper is method-shorthand, so the installed accessor has no `prototype`
 * and no `[[Construct]]` — matching a native accessor's shape (an improvement
 * over a bare function-expression getter, which carries a `prototype`).
 *
 * Descriptor flags are copied from the target's existing descriptor so the
 * result matches the native WebIDL shape without hardcoding it. Every override
 * installed through this path is scrubbed by construction — there is no list to
 * keep up to date.
 */
export function installScrubbedAccessor(
  target: object,
  prop: string,
  accessors: { get?: AnyFunction; set?: AnyFunction }
): void {
  const originalDescriptor = ObjectGetOwnPropertyDescriptor(target, prop);
  // No prototype, here and in what is read from `accessors`: a field an object
  // lacks is read from Object.prototype, and written through a page setter there.
  const descriptor = ObjectCreate(null) as PropertyDescriptor;
  descriptor.configurable = originalDescriptor?.configurable ?? true;
  descriptor.enumerable = originalDescriptor?.enumerable ?? true;
  const get = objectHasOwnProperty(accessors, "get") ? accessors.get : undefined;
  const set = objectHasOwnProperty(accessors, "set") ? accessors.set : undefined;
  if (get) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the realm's native getter, called with a receiver
    const nativeGet = originalDescriptor?.get as AnyFunction | undefined;
    const rejects =
      __SAFARI__ && typeof nativeGet === "function" ? nativeRejects(nativeGet, []) : undefined;
    const wrappedGet = stripConstruct(
      get,
      rejects !== undefined && nativeGet !== undefined
        ? { native: nativeGet, rejects, brandError: brandErrorPrototype(nativeGet) }
        : undefined
    );
    // The MASK name drops the `get ` prefix on engines whose native accessors do
    // (SpiderMonkey); the `.name` keeps it on every engine. See accessorMaskName.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: the native accessor is only passed to toString
    registerOverride(wrappedGet, accessorMaskName("get", prop, originalDescriptor?.get));
    disguiseAsNative(wrappedGet, `get ${prop}`, 0);
    descriptor.get = wrappedGet as () => unknown;
  }
  if (set) {
    const wrappedSet = stripConstruct(set);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: the native accessor is only passed to toString
    registerOverride(wrappedSet, accessorMaskName("set", prop, originalDescriptor?.set));
    disguiseAsNative(wrappedSet, `set ${prop}`, 1);
    descriptor.set = wrappedSet as (value: unknown) => void;
  }
  ObjectDefineProperty(target, prop, descriptor);
}

/**
 * Install the `Function.prototype.toString` override.
 *
 * Must be called before any other module registers overrides, so that
 * all subsequent `registerOverride` calls are masked by the patched toString.
 */
export function initFunctionMasking(): void {
  // Derive the engine-specific "[native code]" surround format by
  // splitting a known-native function's toString output. Chrome/V8
  // returns "function Number() { [native code] }" (single line) and
  // Firefox/SpiderMonkey returns "function Number() {\n    [native
  // code]\n}" (multi-line, 4-space indent). CreepJS's getClientCode
  // reconstructs the expected string using this same split, so our
  // mask must match whatever shape the host engine produces or we
  // get flagged as "non-native code" in their "code:" worker hash.
  const numberSrc: string = nativeCall(originalFunctionToString, Number);
  const splitParts = stringSplit(numberSrc, "Number");
  const nativeP1 = splitParts[0] ?? "function ";
  const nativeP2 = splitParts[1] ?? "() { [native code] }";
  // The error the native toString throws for a receiver that isn't a function.
  const toStringBrandError = __SAFARI__ ? brandErrorPrototype(originalFunctionToString) : null;

  // Method shorthand has no `prototype`, no `[[Construct]]`, and
  // `.arguments`/`.caller` throw TypeError — matching native methods
  // without using Proxy (which Firefox detects).
  // All logic is inlined to avoid extra stack frames in Chrome's TypeError
  // traces (arkenfox getNewObjectToStringTypeErrorLie / test "o").
  // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: method shorthand destructuring for anti-fingerprint (no prototype/[[Construct]])
  const toStringMethod = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    toString(this: any): string {
      const nativeName = weakMapGet(overrideRegistry, this);
      if (nativeName !== undefined) {
        return nativeP1 + nativeName + nativeP2;
      }
      // Delegate every non-masked receiver to the original native toString.
      // For a valid function this returns its native source string; for a
      // receiver the native toString rejects (e.g. a non-function `this` — the
      // `const f = x.toString; f()` detach pattern a fingerprinter uses) the
      // engine throws its genuine TypeError, carrying the authentic
      // `at Object.toString (<anonymous>)` builtin frame and per-engine message.
      // We then scrub only our injected-script frame from that error's stack so
      // a page can't read the extension id off it.
      //
      // Delegating — rather than throwing our own `new TypeError` — is the whole
      // point: a hand-thrown error has NO native builtin frame, so scrubbing our
      // frame would leave the stack one frame short of what a clean browser
      // produces, which is itself a tell. Delegate + scrub reproduces the native
      // stack exactly (verified against the extension-off stack). This mirrors
      // the delegate-then-scrub pattern every other override path already uses
      // (see reproduceNativeGeoError, the permissions query override, and the
      // stripConstruct wrapper).
      let source: string;
      try {
        source = nativeCall(originalFunctionToString, this);
      } catch (err) {
        // JavaScriptCore: for a receiver the native refuses (its brand error),
        // the native again, in tail position, so its error is thrown from the
        // page's own call (see stripConstruct).
        if (__SAFARI__) {
          let handBack = false;
          try {
            handBack = isBrandError(err, toStringBrandError);
          } catch {
            // The original error is reported.
          }
          if (handBack) return nativeCall(originalFunctionToString, this);
        }
        stripExtensionFramesFromStack(err);
        throw err;
      }
      // One of this script's functions that another copy of it installed (a
      // frame's own copy): masked as that copy masks it.
      const mask = otherCopysMask(this as object, source);
      return mask === undefined ? source : nativeP1 + mask + nativeP2;
    },
  }.toString;
  registerOverride(toStringMethod, "toString");
  disguiseAsNative(toStringMethod, "toString", 0);
  Function.prototype.toString = toStringMethod;
}
