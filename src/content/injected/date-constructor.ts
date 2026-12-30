/**
 * Date constructor and Date.parse overrides.
 *
 * Replaces a realm's `Date` with a spoofing-aware constructor that adjusts
 * epoch values for ambiguous date strings and multi-argument calls. Also
 * overrides `Date.parse` with the same adjustment logic.
 *
 * The page's arguments are converted once, as the native converts them, by
 * the realm's own builtins: `Date.UTC` for the multi-argument form,
 * `Date.prototype[Symbol.toPrimitive]` for an object without a
 * `Symbol.toPrimitive` of its own. So a `valueOf` or `toString` runs once, in
 * the native's order, and a failure is the native's error from the native's
 * realm. A conversion failure GeoSpoof detects itself (a `Symbol.toPrimitive`
 * that isn't callable, or that returns an object) is raised by the realm's
 * native on a stand-in of the same shape. Nothing the page passed reaches a
 * native again after a failure.
 *
 * Which realm each value comes from. Local time is always computed from this
 * closure's own view: strings are parsed with the `Date` and `Date.parse`
 * this closure captured at load (`state.ts`, the ones the top realm's
 * override uses), and the adjustment comes from this closure's module state.
 * A patched realm's own `Date` is used only to construct the result, from a
 * number, through `new.target` (so the instance has that realm's
 * prototype), and as the delegate when spoofing is off. Its `Date.UTC`,
 * `Date.prototype[Symbol.toPrimitive]` and `Date.parse` only convert the
 * page's values, so a failure throws that realm's error; none of them knows
 * a zone. A frame's layer therefore reads nothing of the frame's to compute
 * local time, and stays single over whatever the frame already holds: its
 * own GeoSpoof layer, settled or not, or the page's changes.
 *
 * Exposes two entry points:
 *   - `installDateConstructor()` — installs on the top-level realm
 *     (`globalThis`), closing the document_start race via the bootstrap
 *     seed hook.
 *   - `installDateConstructorOn(realm)` — realm-parameterized installer.
 *     The iframe patcher calls this against each same-origin iframe
 *     realm, so the top-level and iframe realms share ONE implementation
 *     and cannot drift apart.
 */

import {
  ArrayIsArray,
  arraySlice,
  NativeIsNaN,
  NativeWeakSet,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetPrototypeOf,
  ObjectSetPrototypeOf,
  SymbolToPrimitive,
  dateGetTime,
  nativeApply,
  nativeBind,
  nativeCall,
  nativeConstruct,
  weakSetAdd,
  weakSetHas,
} from "@/shared/intrinsics";
import type { AnyFunction } from "./types";
import {
  OriginalDate as CapturedOriginalDate,
  OriginalDateParse as CapturedOriginalDateParse,
  OriginalDateUTC,
  originalDateToPrimitive,
  originalFunctionToString,
  spoofingEnabled,
  timezoneData,
} from "./state";
import {
  isAmbiguousDateString,
  computeEpochAdjustment,
  spoofedLocalToUtc,
} from "./timezone-helpers";
import { receiverTimeValue } from "./date-receiver";
import {
  registerOverride,
  disguiseAsNative,
  mirrorConstructorShape,
  stripExtensionFramesFromStack,
} from "./function-masking";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * A realm's Date environment. `target` is the global object whose `Date`
 * property gets replaced (`globalThis` for the top-level realm, the iframe
 * window for iframe realms); `originalDate` is that realm's native `Date`
 * constructor captured before the swap; `functionProto` is that realm's
 * `Function.prototype` (so `Object.getPrototypeOf(Date)` matches native).
 * `dateUTC` and `dateToPrimitive` are that realm's `Date.UTC` and
 * `Date.prototype[Symbol.toPrimitive]`, captured with it: they convert the
 * page's arguments, so a conversion error is that realm's.
 */
export interface DateConstructorRealm {
  target: object;
  originalDate: DateConstructor;
  functionProto: object;
  dateUTC: (...args: unknown[]) => number;
  dateToPrimitive: (this: object, hint: string) => unknown;
}

const isObject = (v: unknown): v is object =>
  v !== null && (typeof v === "object" || typeof v === "function");

/**
 * Raise, through the realm's native (`fail`), the error the native gives for
 * an object whose `Symbol.toPrimitive` is `value`: on a stand-in with the
 * object's prototype (an array for an array), so the native describes it as
 * it describes the page's object, without reading the page's object again.
 */
function raiseOnStandIn(o: object, value: unknown, fail: (stand: object) => unknown): never {
  const stand: object = ArrayIsArray(o) ? [] : (ObjectCreate(null) as object);
  ObjectSetPrototypeOf(stand, ObjectGetPrototypeOf(o) as object | null);
  ObjectDefineProperty(stand, SymbolToPrimitive, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  fail(stand);
  // The native threw above for every value raiseOnStandIn is called with.
  throw new TypeError("Cannot convert object to primitive value");
}

/** Every `Date` this script installed, in any realm. */
const ownDates = new NativeWeakSet<object>();
/** The first of them, and its source text once read: the same for every GeoSpoof layer's `Date`. */
let firstOwnDate: AnyFunction | null = null;
let ownDateSource: string | null = null;
/**
 * Whether `fn` is another GeoSpoof layer's `Date`: one this script didn't
 * install, with the source text of the one it does (the same code, run by
 * another copy of this script). The source is read with the native
 * `Function.prototype.toString`, which calls nothing of the page's. A `Date`
 * the page made, a `Proxy` or a subclass of any `Date` included, has other
 * source text.
 */
export function isOtherLayersDate(fn: unknown): boolean {
  if (typeof fn !== "function" || weakSetHas(ownDates, fn) || firstOwnDate === null) return false;
  try {
    ownDateSource ??= nativeCall<[], string>(originalFunctionToString, firstOwnDate);
    return nativeCall<[], string>(originalFunctionToString, fn) === ownDateSource;
  } catch {
    return false;
  }
}
/** A GeoSpoof function that returns an object, for the native to reject. */
const returnsObject = (): object => ObjectCreate(null) as object;

/**
 * Install the Date constructor + Date.parse overrides on the supplied
 * realm. Replaces `realm.target.Date` with a spoofing-aware constructor,
 * copies all static methods, fixes prototype/constructor references, and
 * registers everything for toString masking.
 */
export function installDateConstructorOn(realm: DateConstructorRealm): void {
  const { target, functionProto } = realm;
  // The realm's native Date + Date.parse, captured before the swap. Named
  // `OriginalDate` locally so the shared body below reads identically for
  // every realm.
  const OriginalDate = realm.originalDate;
  const RealmDateParse = nativeBind(OriginalDate.parse, OriginalDate);
  // This closure's own Date and Date.parse: every parse of a local-time
  // string uses them, whatever the realm's Date is (see the module comment).
  const ClosureDate = CapturedOriginalDate;
  const ClosureDateParse = nativeBind(CapturedOriginalDateParse, CapturedOriginalDate);
  const RealmDateUTC = realm.dateUTC;
  const realmToPrimitive = realm.dateToPrimitive;

  /**
   * ToPrimitive(o, hint), once: one read of `Symbol.toPrimitive`, then either
   * the page's method (with `hint`) or this realm's
   * `Date.prototype[Symbol.toPrimitive]` (OrdinaryToPrimitive, `valueOf`
   * first unless the hint is "string"). `fail` is the native call that
   * raises a failure GeoSpoof detects itself.
   */
  const toPrimitiveOnce = (
    o: object,
    hint: "default" | "string",
    fail: (stand: object) => unknown
  ): unknown => {
    const exotic = (o as Record<symbol, unknown>)[SymbolToPrimitive];
    if (exotic !== undefined && exotic !== null) {
      if (typeof exotic !== "function") raiseOnStandIn(o, exotic, fail);
      const prim = nativeCall(exotic as (this: object, h: string) => unknown, o, hint);
      if (isObject(prim)) raiseOnStandIn(o, returnsObject, fail);
      return prim;
    }
    return nativeCall(realmToPrimitive, o, hint === "string" ? "string" : "number");
  };

  /** ToString(v), once, for `Date.parse`: the native and the ambiguity check read the result. */
  const parseString = (v: unknown): string => {
    if (typeof v === "string") return v;
    const prim = isObject(v)
      ? toPrimitiveOnce(v, "string", (stand) => RealmDateParse(stand as unknown as string))
      : v;
    // A symbol can't become a string: the realm's native throws its own error.
    if (typeof prim === "symbol") RealmDateParse(prim as unknown as string);
    return `${prim as string}`;
  };

  // ── Date constructor override ────────────────────────────────────────

  /**
   * Intercepts string and multi-argument calls, detects ambiguous inputs,
   * and adjusts the resulting epoch by the difference between the real and
   * spoofed UTC offsets. Delegates entirely to OriginalDate when spoofing
   * is disabled or for non-ambiguous inputs.
   */
  // Named by its key and declared with Date's seven parameters, so `name` and
  // `length` are the engine's own, not defined afterwards. SpiderMonkey creates
  // both lazily, as it does for the native, so `Reflect.ownKeys(Date)` lists
  // them where the native does, in whichever order a page first reads them
  // (issue #295 verification, P3). The parameters are unused: `args` is read
  // from `arguments` with the captured slice. The key is read from the native
  // at run time: a literal key let the minifier turn the object into a plain
  // named function.
  const dateKey = OriginalDate.name;
  const DateOverride = {
    [dateKey]: function (
      this: unknown,
      _year?: unknown,
      _monthIndex?: unknown,
      _day?: unknown,
      _hours?: unknown,
      _minutes?: unknown,
      _seconds?: unknown,
      _ms?: unknown
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ): any {
      // eslint-disable-next-line prefer-rest-params, @typescript-eslint/no-explicit-any
      const args: any[] = arraySlice(arguments as unknown as unknown[]);
      // Scrub our injected frames from any native throw (e.g. `new Date(Symbol())`
      // / BigInt coercion) so the extension id can't be read off the stack. This
      // raw constructor bypasses the stripConstruct scrub net (a constructor can't
      // be a method-shorthand), so the scrub lives inline here.
      try {
        // Capture new.target so subclassing / Reflect.construct preserve the
        // caller's prototype (native fidelity). Undefined ⇒ called without `new`.
        const nt: AnyFunction | undefined = new.target as AnyFunction | undefined;

        // Called as function (without new) — return current time string.
        //
        // Native `Date()` returns a string of the current time formatted
        // in the SYSTEM timezone. If we passed through to the native we'd
        // produce a system-zone string here while `new Date().toString()`
        // produces a SPOOFED-zone string (because the instance's
        // `.toString()` goes through our overridden Date.prototype.toString).
        //
        // That inconsistency is detectable: CreepJS's `valid.date` check
        // compares `new Date() == Date()`, and the two sides coerce to
        // strings with different timezone labels when system ≠ spoofed.
        //
        // Fix: construct a pristine instance and stringify it through the
        // same prototype chain that `new Date()` uses — our spoofed
        // toString formats in the spoofed zone, so both sides agree.
        if (!nt) {
          if (!spoofingEnabled || !timezoneData) {
            return OriginalDate();
          }
          return new OriginalDate().toString();
        }

        // Construct through `new.target` so `class X extends Date {}` and
        // `Reflect.construct(Date, args, X)` yield an instance with X.prototype,
        // exactly like native. For the ordinary `new Date(...)` case nt is
        // DateOverride itself, whose prototype IS OriginalDate.prototype — so the
        // result is identical to `new OriginalDate(...)`.
        const construct = (ctorArgs: ReadonlyArray<unknown>): object =>
          nativeConstruct(
            OriginalDate as unknown as new (...a: unknown[]) => object,
            ctorArgs,
            nt as unknown as new (...a: unknown[]) => object
          );

        // When spoofing is disabled, delegate (still honoring new.target).
        if (!spoofingEnabled || !timezoneData) {
          return construct(args);
        }

        // No arguments — current time
        if (args.length === 0) {
          return construct([]);
        }

        // Single argument
        if (args.length === 1) {
          let arg: unknown = args[0];

          // Single numeric argument — absolute epoch, no adjustment
          if (typeof arg === "number") {
            return construct([arg]);
          }

          // An object is converted here, once, as the native converts it: a
          // Date gives its time value, anything else becomes a primitive.
          if (isObject(arg)) {
            const time = receiverTimeValue(arg);
            if (time !== undefined) return construct([time]);
            arg = toPrimitiveOnce(arg, "default", (stand) => new OriginalDate(stand as never));
          }

          // Single string argument, parsed by this closure's Date
          if (typeof arg === "string") {
            const parsed = new ClosureDate(arg);
            // If unparseable (NaN), construct an invalid Date (with nt.prototype)
            if (NativeIsNaN(dateGetTime(parsed))) {
              return construct([NaN]);
            }
            // If ambiguous, apply epoch adjustment
            if (isAmbiguousDateString(arg)) {
              const adjustment = computeEpochAdjustment(
                parsed,
                timezoneData.identifier,
                timezoneData.offset,
                arg
              );
              logger.trace("Date constructor (string): epoch adjustment", {
                input: arg,
                adjustment,
                original: dateGetTime(parsed),
                adjusted: dateGetTime(parsed) + adjustment,
              });
              return construct([dateGetTime(parsed) + adjustment]);
            }
            // Explicit timezone string: the instant it names
            return construct([dateGetTime(parsed)]);
          }

          // Any other primitive (null, undefined, boolean, bigint, symbol):
          // the native converts it, and runs no page code doing so.
          return construct([arg]);
        }

        // Multi-argument (2+): this realm's Date.UTC converts the page's
        // arguments once, in order, with the native's errors, maps years 0-99
        // as the constructor does, treats absent ones as the constructor does
        // and present null/undefined as the native converts them. Its result
        // is the wall clock as if it were UTC; the spoofed zone's offset turns
        // that into the instant. The real zone takes no part.
        const rawLocal = nativeApply(RealmDateUTC, undefined, args);
        const instant = spoofedLocalToUtc(rawLocal, timezoneData.identifier, timezoneData.offset);
        logger.trace("Date constructor (multi-arg)", { rawLocal, instant });
        return construct([instant]);
      } catch (err) {
        stripExtensionFramesFromStack(err);
        throw err;
      }
    },
  }[dateKey];

  // ── Date.parse override ──────────────────────────────────────────────

  /**
   * Applies the same ambiguous-string adjustment as the Date constructor
   * override, returning the corrected epoch number.
   */
  const dateParseOverride = (input: string): number => {
    try {
      // When spoofing is disabled, delegate entirely to the realm's Date.parse
      if (!spoofingEnabled || !timezoneData) {
        return RealmDateParse(input);
      }
      // One ToString: this closure's parse and the ambiguity check read that string.
      const str = parseString(input);
      const epoch = ClosureDateParse(str);
      // If unparseable, return NaN
      if (NativeIsNaN(epoch)) {
        return NaN;
      }
      // If ambiguous, apply epoch adjustment
      if (isAmbiguousDateString(str)) {
        const parsed = new ClosureDate(epoch);
        const adjustment = computeEpochAdjustment(
          parsed,
          timezoneData.identifier,
          timezoneData.offset,
          str
        );
        logger.trace("Date.parse: epoch adjustment", {
          input: str,
          adjustment,
          original: epoch,
          adjusted: epoch + adjustment,
        });
        return epoch + adjustment;
      }
      // Explicit timezone string — pass through
      return epoch;
    } catch (err) {
      stripExtensionFramesFromStack(err);
      throw err;
    }
  };

  // ── Install Date constructor override and preserve static methods/prototype ──
  // `name` ("Date") and `length` (7) come from the function's key and
  // parameters, and are left unread here (see DateOverride).
  // Disguise dateParseOverride BEFORE installing it on DateOverride
  registerOverride(dateParseOverride, "parse");
  disguiseAsNative(dateParseOverride, "parse", 1);
  // Native `prototype` (non-writable, so `instanceof` holds and the descriptor
  // matches), every static in native order with `parse` replaced in place,
  // [[Prototype]] = this realm's Function.prototype, and
  // `Date.prototype.constructor === Date`.
  mirrorConstructorShape(DateOverride as AnyFunction, OriginalDate, {
    parse: dateParseOverride,
  });
  // `functionProto` is what mirrorConstructorShape just set (the native Date's
  // [[Prototype]]); kept explicit for callers that pass it.
  ObjectSetPrototypeOf(DateOverride, functionProto);
  weakSetAdd(ownDates, DateOverride);
  firstOwnDate ??= DateOverride as AnyFunction;
  // Replace the realm's Date constructor
  (target as unknown as Record<string, unknown>).Date = DateOverride as unknown;
  // Register overrides for toString masking
  registerOverride(DateOverride as AnyFunction, "Date");
  // Register static methods — fingerprinters check Date.now.toString() after the constructor swap
  registerOverride((DateOverride as unknown as DateConstructor).now, "now");
  registerOverride((DateOverride as unknown as DateConstructor).UTC, "UTC");
}

/**
 * Install the Date constructor + Date.parse overrides on the top-level
 * realm (`globalThis`).
 */
export function installDateConstructor(): void {
  installDateConstructorOn({
    target: globalThis,
    originalDate: CapturedOriginalDate,
    functionProto: Function.prototype,
    dateUTC: OriginalDateUTC as DateConstructorRealm["dateUTC"],
    dateToPrimitive: originalDateToPrimitive,
  });
}
