/**
 * Timezone overrides.
 *
 * Overrides `Date.prototype.getTimezoneOffset` and `Intl.DateTimeFormat`
 * constructor + `resolvedOptions` to return the spoofed timezone when
 * protection is enabled.
 *
 * Exposes the getTimezoneOffset installer in two flavors:
 *   - `installTimezoneOverrides()` — installs everything on the top-level
 *     realm.
 *   - `installGetTimezoneOffsetOverrideOn(proto, original, fractional?)` —
 *     installs just the getTimezoneOffset override on an arbitrary
 *     Date.prototype.
 *   - `installDateTimeFormatOverridesOn(intl, opts)` — installs the
 *     Intl.DateTimeFormat constructor + resolvedOptions overrides on an
 *     arbitrary `Intl` object.
 *
 * The iframe patcher calls both realm-parameterized installers against
 * each same-origin iframe realm, so the top-level and iframe realms
 * share one implementation and cannot drift apart.
 */

import {
  MathTrunc,
  NativeIsNaN,
  nativeApply,
  nativeCall,
  nativeConstruct,
  stringToLowerCase,
  weakSetAdd,
  argAt,
} from "@/shared/intrinsics";
import {
  spoofingEnabled,
  timezoneData,
  explicitTimezoneInstances,
  originalGetTimezoneOffset,
  nativeFractionalOffset,
} from "./state";
import { zonedOptions } from "./intl-arguments";
import {
  registerOverride,
  installOverride,
  mirrorConstructorShape,
  stripExtensionFramesFromStack,
} from "./function-masking";
import { deriveOffsetFromParts, getIntlBasedOffset } from "./timezone-helpers";
import { notADate, receiverTimeValue } from "./date-receiver";
import {
  resolveEffectiveLocales,
  noteInjectedLocale,
  applyReportedLocale,
} from "./locale-overrides";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * Native `getTimezoneOffset` returns +0 for a zero offset (UTC, London in
 * winter). Negating a zero offset gives -0, which `Object.is` tells apart and
 * which the worker payload doesn't return, so normalize it.
 */
function zeroAsPositive(minutes: number): number {
  return minutes === 0 ? 0 : minutes;
}

/**
 * Install the `getTimezoneOffset` override on the supplied Date.prototype.
 *
 * `originalGetTimezoneOffset` is passed in rather than closed over so the
 * iframe patcher can supply the iframe's own native method for the
 * fallback path, keeping each realm self-contained.
 *
 * `fractional` says whether to keep the seconds of a pre-standard-time
 * offset the way this engine's native method does. It defaults to the
 * decision `state.ts` probed at load; same-origin iframes share it (same
 * engine). Tests pass it explicitly to exercise both behaviors.
 */
export function installGetTimezoneOffsetOverrideOn(
  proto: object,
  originalGetTzOffset: (this: Date) => number,
  fractional: boolean = nativeFractionalOffset
): void {
  try {
    installOverride(
      proto,
      "getTimezoneOffset",
      function (this: Date): number {
        // Spoofing off, a receiver that isn't a Date and an Invalid Date go to
        // the native; nothing after that is caught.
        {
          if (spoofingEnabled && timezoneData) {
            const epoch = receiverTimeValue(this);
            if (epoch === undefined || NativeIsNaN(epoch)) {
              return nativeCall(originalGetTzOffset, this);
            }

            if (!fractional) {
              // V8 before Chrome 156 and JavaScriptCore truncate sub-minute LMT
              // offsets toward zero natively. deriveOffsetFromParts uses
              // formatToParts (whole-second precision), the same wall clock the
              // component getters read; truncating it gives the native value.
              // Defined for every valid Date.
              const offsetMinutes = deriveOffsetFromParts(this, timezoneData.identifier)!;
              const result = zeroAsPositive(MathTrunc(-offsetMinutes));
              logger.trace(
                "getTimezoneOffset (truncated): epoch",
                epoch,
                "rawOffset",
                offsetMinutes,
                "result",
                result
              );
              return result;
            } else {
              // SpiderMonkey and V8 from Chrome 156 keep the fraction natively.
              // getIntlBasedOffset reads the shortOffset string directly (e.g.
              // "GMT-9:59:36") and parses it to the full fractional value, matching
              // what offsetNanoseconds, timeZoneName and the getters see.
              const offsetMinutes = getIntlBasedOffset(
                this,
                timezoneData.identifier,
                timezoneData.offset
              );
              const result = zeroAsPositive(-offsetMinutes);
              logger.trace(
                "getTimezoneOffset (fractional): epoch",
                epoch,
                "rawOffset",
                offsetMinutes,
                "result",
                result
              );
              return result;
            }
          }
          return nativeCall(originalGetTzOffset, this);
        }
      },
      undefined,
      notADate
    );
  } catch (error) {
    logger.error("Failed to override getTimezoneOffset:", error);
  }
}

/**
 * Install timezone-related overrides on the top-level realm:
 * - `Date.prototype.getTimezoneOffset`
 * - `Intl.DateTimeFormat` constructor
 * - `Intl.DateTimeFormat.prototype.resolvedOptions`
 */
/**
 * Install the `Intl.DateTimeFormat` constructor + `resolvedOptions`
 * overrides on the supplied `Intl` object.
 *
 * Realm-parameterized so the top-level realm and every same-origin
 * iframe realm share ONE implementation. The spoof logic, explicit-
 * timezone tracking, and — critically — the error-path stack scrub can
 * no longer drift between realms (which is exactly how the iframe realm
 * previously leaked the extension id on invalid `timeZone`).
 *
 * The native constructor is read from `intl` at install time (before the
 * swap), so each realm captures and falls back to its own native
 * reference.
 */
export function installDateTimeFormatOverridesOn(intl: typeof Intl): void {
  // Native constructor for this realm — still native at install time,
  // since this function is what performs the swap.
  const NativeDateTimeFormat = intl.DateTimeFormat;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-bound via .call(this) inside the resolvedOptions override
  const nativeResolvedOptions = NativeDateTimeFormat.prototype.resolvedOptions;

  // Override Intl.DateTimeFormat constructor to inject timezone
  try {
    // Named by its key and declared with no parameters, like the native
    // (`length` 0), so `name` and `length` are the engine's own and stay lazy on
    // SpiderMonkey, as the native's are (see `mirrorConstructorShape`; issue
    // #295 verification, P3). The key is read from the native at run time: a
    // literal key let the minifier turn the object into a plain named function.
    const dtfKey = NativeDateTimeFormat.name;
    const DateTimeFormatOverride = {
      [dtfKey]: function (this: Intl.DateTimeFormat | void): Intl.DateTimeFormat {
        // Read past the end, an index comes from Object.prototype (argAt).
        // eslint-disable-next-line prefer-rest-params
        const locales: unknown = argAt(arguments, 0);
        // eslint-disable-next-line prefer-rest-params
        const options = argAt(arguments, 1);
        // Honor new.target so `class X extends Intl.DateTimeFormat {}` and
        // `Reflect.construct` preserve the subclass prototype (native fidelity).
        // For the ordinary `new Intl.DateTimeFormat()` case new.target is this
        // override, whose prototype IS NativeDateTimeFormat.prototype. Called
        // without `new`, the native is called as a function with the page's
        // `this`, so its own legacy chaining runs: it returns `this` when `this`
        // inherits from the prototype, and a new instance otherwise.
        const newTarget = new.target as unknown as (new (...a: unknown[]) => object) | undefined;
        const construct = (ctorLocales: unknown, opts: unknown): Intl.DateTimeFormat =>
          (newTarget === undefined
            ? nativeApply(NativeDateTimeFormat as unknown as (...a: unknown[]) => object, this, [
                ctorLocales,
                opts,
              ])
            : nativeConstruct(
                NativeDateTimeFormat as unknown as new (...a: unknown[]) => object,
                [ctorLocales, opts],
                newTarget
              )) as Intl.DateTimeFormat;
        // Every error leaves with our frames scrubbed, and nothing is retried:
        // what the native throws for the page's arguments is what the page
        // would have got with no extension.
        try {
          // The native throws for null options; merging them would hide that.
          if (options === null) return construct(locales, options);
          // Locale injection rides in this SAME wrapper rather than in a second one
          // layered by locale-overrides.ts. DateTimeFormat is the one surface where
          // both spoofed axes meet, and resolving them together is what guarantees
          // `resolvedOptions()` reports a coherent {locale, timeZone} pair — and that
          // everything ICU derives from the locale (hourCycle, calendar,
          // numberingSystem, month names) matches the tag we claim. Explicit caller
          // locales always win, exactly like an explicit timeZone. Locales are
          // resolved before options are read: the order the native reads them in.
          const effective = resolveEffectiveLocales(locales);
          const effectiveLocales = effective.locales;
          if (!spoofingEnabled || !timezoneData) {
            const instance = construct(effectiveLocales, options);
            noteInjectedLocale(instance, effective.injected);
            return instance;
          }
          // The page's options are read once; the native gets the copy (see
          // intl-arguments.ts), so it formats with the zone decided on here.
          const zoned = zonedOptions(options, timezoneData.identifier);
          const explicit = zoned.explicit;
          // Treat an explicit timezone matching the spoofed one as non-explicit so
          // that resolvedOptions() returns the spoofed identifier consistently for
          // both the no-timezone and explicit-spoofed-timezone paths.
          if (
            explicit === undefined ||
            (typeof explicit === "string" &&
              stringToLowerCase(explicit) === stringToLowerCase(timezoneData.identifier))
          ) {
            // Do NOT add to explicitTimezoneInstances — treat as default-timezone
            // instance. A matching zone differs from ours in case only, and the
            // native resolves both spellings to the same identifier.
            const instance = construct(effectiveLocales, zoned.options);
            // Track the injected tag so `resolvedOptions().locale` reports it
            // verbatim, matching how the other eight Intl constructors now answer.
            // DateTimeFormat truncates for far fewer tags than Collator/PluralRules
            // do, but it does truncate for some (e.g. `ak-GH` -> `ak`), and the whole
            // point is that all nine agree.
            noteInjectedLocale(instance, effective.injected);
            return instance;
          }
          const instance = construct(effectiveLocales, zoned.options);
          noteInjectedLocale(instance, effective.injected);
          weakSetAdd(explicitTimezoneInstances, instance);
          return instance;
        } catch (err) {
          stripExtensionFramesFromStack(err);
          throw err;
        }
      },
    }[dtfKey] as unknown as typeof Intl.DateTimeFormat;

    registerOverride(DateTimeFormatOverride, "DateTimeFormat");
    // The native prototype, `supportedLocalesOf` with its native (non-enumerable)
    // descriptor, the native [[Prototype]], and
    // `Intl.DateTimeFormat.prototype.constructor === Intl.DateTimeFormat`.
    mirrorConstructorShape(DateTimeFormatOverride, NativeDateTimeFormat);
    intl.DateTimeFormat = DateTimeFormatOverride;
  } catch (error) {
    logger.error("Failed to override Intl.DateTimeFormat constructor:", error);
  }

  // Override Intl.DateTimeFormat.prototype.resolvedOptions()
  // Scoped: only inject the spoofed timezone for instances that were NOT created
  // with an explicit timeZone option. This prevents self-interference where
  // getIntlBasedOffset / getLongTimezoneName (which use the native constructor
  // with explicit timeZone) would get corrupted by the spoofed timezone.
  try {
    installOverride(
      intl.DateTimeFormat.prototype,
      "resolvedOptions",
      function (this: Intl.DateTimeFormat): Intl.ResolvedDateTimeFormatOptions {
        // A foreign `this` makes the native throw, and that error reaches the
        // page (installOverride scrubs our frames); nothing is retried.
        const options = nativeCall(nativeResolvedOptions, this);
        // For non-explicit instances the constructor already injected the
        // spoofed timezone, so the native resolvedOptions already returns
        // the engine-normalized identifier (e.g. "Asia/Calcutta" for
        // "Asia/Kolkata"). No need to overwrite — just return as-is.
        //
        // `locale` is the exception and DOES need replaying: an explicitly
        // requested tag goes through BestAvailableLocale, which truncates
        // subtags the default-locale path would have kept. See
        // `injectedLocaleTags` in locale-overrides.ts.
        return applyReportedLocale(this, options);
      }
    );
  } catch (error) {
    logger.error("Failed to override Intl.DateTimeFormat.resolvedOptions:", error);
  }
}

export function installTimezoneOverrides(): void {
  installGetTimezoneOffsetOverrideOn(Date.prototype, originalGetTimezoneOffset);
  installDateTimeFormatOverridesOn(Intl);
}
