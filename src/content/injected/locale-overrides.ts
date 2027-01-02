/**
 * Locale ("Reported Language") overrides.
 *
 * Makes every locale-bearing JS surface report the spoofed tag instead of the
 * browser's real one:
 *
 *   - `navigator.language` / `navigator.languages`
 *   - The DEFAULT locale of the `Intl` constructors that have no override of
 *     their own: `NumberFormat`, `Collator`, `RelativeTimeFormat`, `ListFormat`,
 *     `PluralRules`, `DisplayNames`, `Segmenter`, `DurationFormat`
 *   - `Number` / `BigInt` / `Array.prototype.toLocaleString`,
 *     `String.prototype.localeCompare`, `toLocaleUpperCase`, `toLocaleLowerCase`
 *
 * `Intl.DateTimeFormat` and `Date.prototype.toLocale*` are deliberately NOT
 * handled here. They already have overrides that inject the spoofed `timeZone`
 * (`timezone-overrides.ts` and `date-formatting.ts`), and those same wrappers
 * were extended to inject the locale too. Wrapping them a second time from this
 * module would stack two `stripConstruct` layers and let the locale and timezone
 * axes drift apart; one wrapper resolving both is the only way they cannot fight.
 *
 * ── The central design rule ─────────────────────────────────────────────────
 *
 * We INJECT the spoofed tag into the engine's own native constructor and return
 * the engine's result. We never post-process formatted output. Because ICU then
 * derives everything downstream from that tag, the decimal separator, grouping,
 * month and weekday names, collation order, `hourCycle`, `calendar`, and
 * `numberingSystem` are all genuinely correct for the reported locale. Faking
 * each derived value individually is precisely how a fingerprinter catches a
 * spoof: some value it checks disagrees with the claimed tag.
 *
 * ── Explicit arguments always win ───────────────────────────────────────────
 *
 * When a caller passes an explicit `locales` argument we leave it completely
 * alone, mirroring the explicit-`timeZone` precedent in the DateTimeFormat
 * override. A page asking for `de-DE` formatting must get `de-DE`; only the
 * *default* (caller passed nothing) is the browser-locale leak we are closing.
 *
 * Realm-parameterized like the Date/Intl installers so the top-level realm and
 * every same-origin iframe realm share one implementation, each capturing and
 * falling back to its own natives.
 */

import {
  ObjectDefineProperty,
  NativeWeakMap,
  ObjectFreeze,
  ObjectGetOwnPropertyDescriptor,
  arrayPush,
  arraySlice,
  nativeApply,
  nativeConstruct,
  weakMapGet,
  weakMapSet,
  argAt,
} from "@/shared/intrinsics";
import { spoofingEnabled, localeData } from "./state";
import {
  registerOverride,
  installConstructorOverride,
  installOverride,
  installScrubbedAccessor,
  mirrorConstructorShape,
  stripExtensionFramesFromStack,
} from "./function-masking";
import { snapshotLocales } from "./intl-arguments";
import { brandErrorPrototype, isBrandError } from "./date-receiver";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * The tag to report, or `null` when the real locale should be reported.
 * Every locale override funnels through here.
 */
function activeTag(): string | null {
  return spoofingEnabled && localeData ? localeData.tag : null;
}

/** The language list to report, or `null` to report the real one. */
function activeLanguages(): readonly string[] | null {
  return spoofingEnabled && localeData ? localeData.languages : null;
}

/** The `locales` to hand the native, and whether we supplied them. */
export interface EffectiveLocales {
  locales: unknown;
  /** True when the page asked for the default and gets the spoofed tag. */
  injected: boolean;
}

/**
 * Resolve the `locales` argument to hand the native implementation.
 *
 * With locale spoofing off the page's value goes to the native untouched and
 * unread. Otherwise it is read once ({@link snapshotLocales}, following
 * ECMA-402 CanonicalizeLocaleList): an empty list, which natively selects the
 * default locale, becomes the spoofed tag; anything else becomes the copy the
 * snapshot made, so the native never reads the page's object a second time.
 *
 * "Use the default locale" is NOT only `undefined`: `[]`, `{ length: 0 }`, a
 * `Set` (iterables aren't iterated; only `length` is read) and a number all
 * build an empty list. TZP's `get_locale_intl` passes `[]` for
 * `Intl.DisplayNames`, so checking only `undefined` reported region and
 * language names in the user's real language. Strings, `""` included, are one
 * requested tag, and an `Intl.Locale` (recognised by its internal slot, so a
 * tagged plain object isn't one) is one explicit tag.
 *
 * Exported because `timezone-overrides.ts` (`Intl.DateTimeFormat`),
 * `date-formatting.ts` (`Date.prototype.toLocale*`) and `temporal.ts` inject
 * the locale inside their own existing wrappers rather than being wrapped
 * again here. Sharing this one function is what keeps "explicit caller locales
 * always win" identical across all of them.
 */
export function resolveEffectiveLocales(locales: unknown): EffectiveLocales {
  const tag = activeTag();
  if (tag === null) return { locales, injected: false };
  const snapshot = snapshotLocales(locales);
  return snapshot.isDefault
    ? { locales: tag, injected: true }
    : { locales: snapshot.locales, injected: false };
}
// ── Reported locale of default-constructed instances ─────────────────────────

/**
 * Instances whose `locales` argument we supplied, mapped to the tag we supplied.
 *
 * Needed because injecting the tag changes WHICH branch of ECMA-402
 * `ResolveLocale` the engine takes, and the two branches do not report the same
 * string:
 *
 *   - Caller passed nothing → `requestedLocales` is empty → the matcher finds no
 *     candidate and the spec falls back to `DefaultLocale()`, reported VERBATIM.
 *     No availability lookup happens, so a region-qualified default locale stays
 *     region-qualified on every constructor.
 *   - Caller passed a tag → `BestAvailableLocale` truncates trailing subtags
 *     until it finds a bundle in *that service's* available-locale set. Collation
 *     and plural-rules data are keyed by language, so `ja-JP` resolves to `ja`
 *     for `Intl.Collator` and `Intl.PluralRules` while `Intl.NumberFormat`,
 *     `Intl.DateTimeFormat` and the rest keep `ja-JP`.
 *
 * Injecting therefore made `resolvedOptions().locale` DISAGREE across the Intl
 * constructors, which no real browser does — arkenfox TZP dedupes those nine
 * values and reports `locale: mixed` as a detected lie. 236 of our 247
 * country-derived tags tripped it.
 *
 * So the tag captured here is replayed by the `resolvedOptions()` overrides
 * below. That is not "faking a derived value": reporting the requested default
 * verbatim while formatting with the engine's best-available data is EXACTLY what
 * a native browser whose default locale is `ja-JP` does — it too reports `ja-JP`
 * from `Intl.Collator().resolvedOptions().locale` and collates with `ja` data.
 * We are restoring the branch the page would have taken, not inventing output.
 *
 * Keyed per instance and captured at construction, because `DefaultLocale()` is
 * evaluated at construction natively: a settings change must not retroactively
 * rewrite what an existing formatter reports.
 */
const injectedLocaleTags = new NativeWeakMap<object, string>();

/**
 * Record that `instance` was built with a locale WE substituted.
 *
 * No-op unless `injected`, the flag {@link resolveEffectiveLocales} returned:
 * explicit requests must report the engine's genuine resolution, truncation
 * included.
 *
 * Exported for the `Intl.DateTimeFormat` wrapper in `timezone-overrides.ts`,
 * which injects the locale inside its own timezone-aware wrapper rather than
 * being wrapped again here.
 */
export function noteInjectedLocale(instance: object, injected: boolean): void {
  // Takes the decision resolveEffectiveLocales made from its one read, so the
  // page's locales are never read again to repeat it.
  if (!injected) return;
  const tag = activeTag();
  if (tag === null) return;
  weakMapSet(injectedLocaleTags, instance, tag);
}
/**
 * The tag `instance` should report from `resolvedOptions().locale`, or `null` to
 * report whatever the engine resolved.
 */
export function reportedLocaleFor(instance: object): string | null {
  return weakMapGet(injectedLocaleTags, instance) ?? null;
}

/**
 * Make `resolvedOptions()` on one Intl prototype report the injected tag.
 *
 * Only rewrites `locale`, and only for instances in {@link injectedLocaleTags}.
 * Every other field is the engine's own — `pluralCategories`, `collation`,
 * `numberingSystem` and friends still describe the data actually in use, which
 * is what a native browser reports too.
 *
 * Exported so the `Intl.DateTimeFormat` prototype can be handled by the same
 * implementation from `timezone-overrides.ts`, which already owns that
 * `resolvedOptions` override.
 */
export function applyReportedLocale<T>(instance: object, resolved: T): T {
  try {
    const tag = reportedLocaleFor(instance);
    if (tag !== null) {
      const record = resolved as { locale?: unknown };
      // Guard on the field existing as a string so a future/exotic
      // resolvedOptions shape can't be corrupted by us.
      if (typeof record.locale === "string") record.locale = tag;
    }
  } catch (error) {
    logger.error("Error applying reported locale to resolvedOptions:", error);
  }
  return resolved;
}

/** Install the `resolvedOptions` locale-reporting override on one prototype. */
function patchResolvedOptions(proto: object): void {
  try {
    const descriptor = ObjectGetOwnPropertyDescriptor(proto, "resolvedOptions");
    const native = descriptor?.value as ((this: object) => object) | undefined;
    if (typeof native !== "function") return;

    installOverride(
      proto,
      "resolvedOptions",
      function (this: object): object {
        // Call the native FIRST and unguarded: on a foreign `this` its brand
        // check must throw the genuine error (stripConstruct scrubs our frames).
        const resolved = nativeApply(native, this, []) as object;
        return applyReportedLocale(this, resolved);
      },
      native.length
    );
  } catch (error) {
    logger.error("Failed to override resolvedOptions:", error);
  }
}

// ── Intl constructors ────────────────────────────────────────────────────────

/**
 * The `Intl` constructors this module owns.
 *
 * `DateTimeFormat` is absent on purpose — see the module header. Every entry is
 * feature-detected at install time, so an engine missing `DurationFormat` (or
 * any future addition) simply skips it without affecting the others.
 */
const INTL_CONSTRUCTORS = [
  "NumberFormat",
  "Collator",
  "RelativeTimeFormat",
  "ListFormat",
  "PluralRules",
  "DisplayNames",
  "Segmenter",
  "DurationFormat",
] as const;

/** Minimal constructor shape shared by every Intl constructor we wrap. */
type IntlCtor = new (locales?: string | string[], options?: unknown) => object;

/**
 * Replace one `Intl` constructor with a locale-injecting wrapper.
 *
 * `resolvedOptions()` needs no separate patch: the instance really was built with
 * the spoofed tag, so the native `resolvedOptions` already reports it — and every
 * value it derives from the locale is correspondingly correct. That is the payoff
 * of injecting rather than faking.
 */
function patchIntlConstructor(intl: typeof Intl, name: (typeof INTL_CONSTRUCTORS)[number]): void {
  const container = intl as unknown as Record<string, unknown>;
  const Native = container[name] as IntlCtor | undefined;
  if (typeof Native !== "function") return; // not implemented on this engine

  // ECMA-402 lets a page call only these (and DateTimeFormat) without `new`.
  const callableWithoutNew = name === "NumberFormat" || name === "Collator";
  try {
    // Named by its (computed) key and declared with no parameters, like every
    // native Intl constructor (`length` 0), so `name` and `length` are the
    // engine's own and stay lazy on SpiderMonkey, as the native's are (see
    // `mirrorConstructorShape`; issue #295 verification, P3).
    const Override = {
      [name]: function (this: unknown): object {
        // Read past the end, an index comes from Object.prototype (argAt).
        // eslint-disable-next-line prefer-rest-params
        const locales: unknown = argAt(arguments, 0);
        // eslint-disable-next-line prefer-rest-params
        const options: unknown = argAt(arguments, 1);
        // Without `new`, the others throw: let the native do it (#311).
        if (!new.target && !callableWithoutNew) {
          try {
            return nativeApply(Native as unknown as (...a: unknown[]) => object, this, []);
          } catch (err) {
            stripExtensionFramesFromStack(err);
            throw err;
          }
        }
        // Honor new.target so `class X extends Intl.NumberFormat {}` and
        // Reflect.construct keep the subclass prototype. Called without `new`,
        // NumberFormat and Collator are called as functions with the page's
        // `this`, so NumberFormat's own legacy chaining runs as natively.
        const newTarget = new.target as unknown as (new (...a: unknown[]) => object) | undefined;
        // Typed alias rather than `Native as never`, so `Reflect.construct` resolves
        // to its generic overload and yields `object` — no assertion needed on the
        // result, which `noteInjectedLocale` requires.
        const NativeCtor = Native as unknown as new (...a: unknown[]) => object;
        // Every error reaches the page with our frames scrubbed, and nothing
        // is retried: what the native throws for the page's arguments is what
        // the page would have got with no extension. The spoofed tag itself is
        // one the background confirmed this engine accepts.
        try {
          const effective = resolveEffectiveLocales(locales);
          const instance =
            newTarget === undefined
              ? nativeApply(Native as unknown as (...a: unknown[]) => object, this, [
                  effective.locales,
                  options,
                ])
              : nativeConstruct(NativeCtor, [effective.locales, options], newTarget);
          // Remember that this instance's locale came from us, so
          // `resolvedOptions()` reports the tag rather than the engine's
          // per-service truncation of it.
          noteInjectedLocale(instance, effective.injected);
          return instance;
        } catch (err) {
          stripExtensionFramesFromStack(err);
          throw err;
        }
      },
    }[name] as unknown as IntlCtor;

    // Preserve the native statics and prototype identity so brand checks,
    // `instanceof`, and `supportedLocalesOf` all keep working.
    const nativeProto = (Native as unknown as { prototype: object }).prototype;
    // MUST be installConstructorOverride, not installOverride: the latter routes
    // function expressions through stripConstruct, which removes [[Construct]] and
    // makes `new Intl.PluralRules()` throw while still looking native to every
    // other probe. That regression shipped in 2.1.0 (GitHub #67, #68).
    // The native prototype and `supportedLocalesOf` keep their native
    // descriptors (a plain assignment made the static enumerable), and
    // `prototype.constructor` points at the override, as it does natively.
    // installConstructorOverride runs disguiseAsNative first, which
    // mirrorConstructorShape expects to have happened.
    if (Native.length === 0) {
      // Own `name` and `length` already match: install without defining them.
      registerOverride(Override as unknown as (...args: unknown[]) => unknown, name);
      mirrorConstructorShape(Override as unknown as (...args: unknown[]) => unknown, Native);
      const desc = ObjectGetOwnPropertyDescriptor(intl, name);
      ObjectDefineProperty(intl, name, {
        value: Override,
        configurable: desc?.configurable ?? true,
        enumerable: desc?.enumerable ?? false,
        writable: desc?.writable ?? true,
      });
    } else {
      installConstructorOverride(intl, name, Override as unknown as never, Native.length);
      mirrorConstructorShape(Override as unknown as (...args: unknown[]) => unknown, Native);
    }
    // Report the injected tag, not the engine's per-service truncation of it.
    // Without this, Collator and PluralRules answer `ja` while the rest answer
    // `ja-JP` — a disagreement no real browser produces.
    patchResolvedOptions(nativeProto);
  } catch (error) {
    logger.error(`Failed to override Intl.${name}:`, error);
  }
}

// ── navigator.language / navigator.languages ─────────────────────────────────

/**
 * Override the two `NavigatorLanguage` accessors on a realm's
 * `Navigator.prototype`.
 *
 * These are accessors, not methods, so they go through `installScrubbedAccessor`
 * — which wraps them in the same method-shorthand `stripConstruct` used for
 * methods, giving them no `prototype` and no `[[Construct]]` (matching a native
 * accessor) and scrubbing our frames off any error the native fallback throws.
 */
function patchNavigatorLanguage(win: Window & typeof globalThis): void {
  try {
    const NavigatorProto = (win as unknown as { Navigator?: { prototype: object } }).Navigator
      ?.prototype;
    if (!NavigatorProto) return;

    const languageDesc = ObjectGetOwnPropertyDescriptor(NavigatorProto, "language");
    const languagesDesc = ObjectGetOwnPropertyDescriptor(NavigatorProto, "languages");
    // Detached on purpose and always re-applied with an explicit receiver via
    // Reflect.apply below, so the native getter sees the real `this` the page
    // called with. Same pattern as the detached Date.prototype originals in
    // state.ts.
    /* eslint-disable @typescript-eslint/unbound-method */
    const nativeLanguageGet = languageDesc?.get;
    const nativeLanguagesGet = languagesDesc?.get;
    /* eslint-enable @typescript-eslint/unbound-method */

    if (typeof nativeLanguageGet === "function") {
      installScrubbedAccessor(NavigatorProto, "language", {
        get: function (this: unknown): string {
          // Call the native FIRST, unconditionally. It performs the WebIDL brand
          // check, so `Navigator.prototype.language.get.call({})` throws the
          // engine's genuine "called on an object that does not implement
          // interface Navigator" TypeError — exactly as the untouched accessor
          // does. Returning the tag before this check made a foreign `this` hand
          // back "ja-JP" where every native accessor throws, which is a one-line
          // tell that TZP reports as a Navigator.language lie.
          //
          // Same delegate-first shape as the `document.lastModified` override.
          // The native read is cheap and side-effect-free, and on the spoofing
          // path its result is simply discarded.
          const native = nativeApply(nativeLanguageGet, this, []) as string;
          // Not caught: a failure here is the engine's and propagates, rather
          // than answering with the browser's own language.
          const tag = activeTag();
          return tag !== null ? tag : native;
        },
      });
    }

    if (typeof nativeLanguagesGet === "function") {
      installScrubbedAccessor(NavigatorProto, "languages", {
        get: function (this: unknown): readonly string[] {
          // Native first for the brand check — see the `language` getter above.
          const native = nativeApply(nativeLanguagesGet, this, []) as readonly string[];
          // Not caught, as for `language`.
          const languages = activeLanguages();
          if (languages) {
            // Fresh copy per read, frozen like the native value, so a page
            // mutating the result can't corrupt our state or observe that the
            // same array object is handed out twice.
            return ObjectFreeze(arraySlice(languages));
          }
          return native;
        },
      });
    }
  } catch (error) {
    logger.error("Failed to override navigator language accessors:", error);
  }
}

// ── toLocale* / localeCompare on primitives ──────────────────────────────────

/**
 * How a locale-sensitive method treats its arguments before it reads `locales`:
 *
 * - `"number"`: `Number`/`BigInt.prototype.toLocaleString` read nothing of the
 *   page's before `locales`.
 * - `"string"`: `localeCompare` and the case mappings convert `this` (and
 *   `localeCompare` its first argument) to a string first.
 * - `"array"`: `Array.prototype.toLocaleString` never reads `locales` itself; it
 *   hands them to each element's own `toLocaleString`.
 */
type LocaleMethodKind = "number" | "string" | "array";

/**
 * Wrap one locale-sensitive prototype method so a request for the default
 * locale gets the spoofed tag.
 *
 * Covers `Number`/`BigInt`/`Array.prototype.toLocaleString`,
 * `String.prototype.localeCompare`, and the locale-sensitive case mappings.
 * `toLocaleUpperCase`/`toLocaleLowerCase` matter more than they look: their
 * results genuinely differ by locale (Turkish dotless i is the classic case), so
 * leaving them on the real locale would contradict the reported tag.
 *
 * The page's `locales` are read once ({@link resolveEffectiveLocales}) and the
 * native gets what was read. A string method's own conversions happen first,
 * here, in the native's order, and the native gets the strings. Nothing is
 * retried: an error from the page's arguments reaches the page as natively
 * (`installOverride` scrubs our frames).
 *
 * @param proto the prototype to patch, in the target realm
 * @param method the method name
 * @param localesArgIndex which argument position holds `locales`
 * @param kind what the native reads before `locales`, see {@link LocaleMethodKind}
 */
function patchLocaleMethod(
  proto: object,
  method: string,
  localesArgIndex: number,
  kind: LocaleMethodKind
): void {
  try {
    const descriptor = ObjectGetOwnPropertyDescriptor(proto, method);
    const native = descriptor?.value as ((...args: unknown[]) => unknown) | undefined;
    if (typeof native !== "function") return; // not on this engine
    // Number and BigInt's toLocaleString check their receiver before they read
    // locales; their valueOf makes the same check and reads nothing else, so a
    // receiver it refuses goes to the native with the page's arguments
    // untouched, and none of the page's getters runs.
    const brand =
      kind === "number"
        ? (ObjectGetOwnPropertyDescriptor(proto, "valueOf")?.value as
            ((this: unknown) => unknown) | undefined)
        : undefined;
    // Only valueOf's own brand-check error does: anything else (the stack,
    // for one) propagates rather than reaching the native.
    const brandError = typeof brand === "function" ? brandErrorPrototype(brand) : null;
    installOverride(
      proto,
      method,
      function (this: unknown, ...args: unknown[]): unknown {
        if (typeof brand === "function") {
          try {
            nativeApply(brand, this, []);
          } catch (e) {
            if (!isBrandError(e, brandError)) throw e;
            return nativeApply(native, this, args);
          }
        }
        const locales = argAt(args, localesArgIndex);
        if (activeTag() === null || (kind === "array" && locales !== undefined)) {
          // Each element's own toLocaleString reads a given list itself.
          return nativeApply(native, this, args);
        }
        // Pad so we can set the locales slot even when the caller passed
        // fewer arguments than its position.
        const patched = arraySlice(args);
        while (patched.length <= localesArgIndex) arrayPush(patched, undefined);
        if (kind !== "string") {
          patched[localesArgIndex] = resolveEffectiveLocales(locales).locales;
          return nativeApply(native, this, patched);
        }
        // The native throws here before it reads anything else.
        if (this === undefined || this === null || typeof this === "symbol") {
          return nativeApply(native, this, args);
        }
        const receiver = `${this as string}`;
        if (localesArgIndex === 1) {
          if (typeof patched[0] === "symbol") return nativeApply(native, receiver, args);
          patched[0] = `${patched[0] as string}`;
        }
        patched[localesArgIndex] = resolveEffectiveLocales(locales).locales;
        return nativeApply(native, receiver, patched);
      },
      native.length
    );
  } catch (error) {
    logger.error(`Failed to override ${method}:`, error);
  }
}

// ── Install ──────────────────────────────────────────────────────────────────

/**
 * Install every locale override on a target realm.
 *
 * Realm-parameterized so the top-level realm and each same-origin iframe realm
 * run the same implementation against their own globals. Each section is
 * independently guarded: a failure in one cannot prevent the others installing,
 * matching how the Date/Intl installers behave.
 */
export function installLocaleOverridesOn(win: Window & typeof globalThis): void {
  patchNavigatorLanguage(win);

  const intl = (win as unknown as { Intl?: typeof Intl }).Intl;
  if (intl) {
    for (let i = 0; i < INTL_CONSTRUCTORS.length; i++) {
      const name = INTL_CONSTRUCTORS[i];
      patchIntlConstructor(intl, name);
    }
  }

  const w = win as unknown as Record<string, { prototype: object } | undefined>;

  // `locales` is argument 0 for toLocaleString and the case mappings, and
  // argument 1 for localeCompare (which takes the comparison string first).
  if (w.Number) patchLocaleMethod(w.Number.prototype, "toLocaleString", 0, "number");
  if (w.BigInt) patchLocaleMethod(w.BigInt.prototype, "toLocaleString", 0, "number");
  if (w.Array) patchLocaleMethod(w.Array.prototype, "toLocaleString", 0, "array");
  if (w.String) {
    patchLocaleMethod(w.String.prototype, "localeCompare", 1, "string");
    patchLocaleMethod(w.String.prototype, "toLocaleUpperCase", 0, "string");
    patchLocaleMethod(w.String.prototype, "toLocaleLowerCase", 0, "string");
  }
}

/** Install the locale overrides on the top-level realm. */
export function installLocaleOverrides(): void {
  installLocaleOverridesOn(globalThis as Window & typeof globalThis);
}
