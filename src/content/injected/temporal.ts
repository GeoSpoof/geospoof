/**
 * Temporal API overrides.
 *
 * Feature-detects the Temporal API and overrides `Temporal.Now` methods
 * to return the spoofed timezone when enabled, and each type's
 * `toLocaleString` to use the spoofed zone and Reported Language. No-ops
 * gracefully if Temporal is unavailable.
 *
 * Exposes two entry points:
 *   - `installTemporalOverrides()` — installs on the top-level realm.
 *   - `installTemporalOverridesOn(temporalNs)` — realm-parameterized
 *     installer. The iframe patcher calls this against each same-origin
 *     iframe realm, so the top-level and iframe realms share ONE
 *     implementation and cannot drift apart.
 */

import { ObjectGetOwnPropertyDescriptor, nativeBind, nativeCall, argAt } from "@/shared/intrinsics";
import { brandErrorPrototype, isBrandError } from "./date-receiver";
import { spoofingEnabled, timezoneData } from "./state";
import { installOverride, installScrubbedAccessor } from "./function-masking";
import { resolveEffectiveLocales } from "./locale-overrides";
import { zonedOptions } from "./intl-arguments";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * The types whose `toLocaleString` formats in the default locale. `Instant`
 * also formats in the default zone; `ZonedDateTime` carries its own and
 * refuses a `timeZone` option, and the plain types have none.
 */
const FORMATTED_TYPES = [
  "Instant",
  "ZonedDateTime",
  "PlainDateTime",
  "PlainDate",
  "PlainTime",
  "PlainYearMonth",
  "PlainMonthDay",
  "Duration",
] as const;

function installToLocaleStringOverrides(temporalNs: object): void {
  for (let i = 0; i < FORMATTED_TYPES.length; i++) {
    const name = FORMATTED_TYPES[i];
    const proto = (temporalNs as Record<string, { prototype?: object } | undefined>)[name]
      ?.prototype as { toLocaleString?: (...args: unknown[]) => string } | undefined;
    const native = proto?.toLocaleString;
    if (!proto || typeof native !== "function") continue;
    const usesZone = name === "Instant";
    // The native checks its receiver before it reads locales or options;
    // toJSON makes the same check and reads nothing of the page's, so a
    // receiver it refuses goes to the native with the page's arguments
    // untouched, and none of the page's getters runs.
    // Only toJSON's own brand-check error does: anything else (the stack,
    // for one) propagates rather than reaching the native.
    const brand = ObjectGetOwnPropertyDescriptor(proto, "toJSON")?.value as
      ((this: unknown) => string) | undefined;
    const brandError = typeof brand === "function" ? brandErrorPrototype(brand) : null;
    installOverride(proto, "toLocaleString", function (this: unknown, ...args: unknown[]): string {
      if (typeof brand === "function") {
        try {
          nativeCall(brand, this);
        } catch (e) {
          if (!isBrandError(e, brandError)) throw e;
          return nativeCall(native, this, argAt(args, 0), argAt(args, 1));
        }
      }
      const locales = argAt(args, 0) as string | string[] | undefined;
      const options = argAt(args, 1);
      // The native throws for null options; merging them would hide that.
      if (options === null) return nativeCall(native, this, locales, options);
      // Locales first, then options: the order the native reads them in.
      const effectiveLocales = resolveEffectiveLocales(locales).locales;
      // The page's options are read once (see intl-arguments.ts); the native
      // gets the copy, whatever zone the page asked for.
      const zoned =
        usesZone && spoofingEnabled && timezoneData
          ? zonedOptions(options, timezoneData.identifier).options
          : options;
      return nativeCall(native, this, effectiveLocales, zoned);
    });
  }
}

/**
 * Install `Temporal.Now` + `Temporal.ZonedDateTime` overrides on the
 * supplied Temporal namespace.
 *
 * `Now.timeZoneId()` returns the spoofed identifier; every
 * `plain*ISO` / `zonedDateTimeISO` method substitutes the spoofed zone
 * only when no explicit timezone argument was provided. The
 * `ZonedDateTime.prototype` offset getters are passthroughs kept for
 * function masking (toString returns `[native code]`) and wrapped so a
 * foreign-`this` brand-check throw has our injected frames scrubbed.
 */
export function installTemporalOverridesOn(temporalNs: NonNullable<typeof Temporal>): void {
  try {
    // Temporal is feature-detected at runtime; cast through unknown to satisfy
    // strict type-checking since the eslint TS parser cannot resolve the ambient
    // Temporal declarations inside this IIFE.

    installToLocaleStringOverrides(temporalNs);
    const TemporalNow: TemporalNow = temporalNs.Now;

    // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
    const originalTimeZoneId = nativeBind(TemporalNow.timeZoneId, TemporalNow);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
    const originalPlainDateTimeISO = nativeBind(TemporalNow.plainDateTimeISO, TemporalNow);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
    const originalPlainDateISO = nativeBind(TemporalNow.plainDateISO, TemporalNow);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
    const originalPlainTimeISO = nativeBind(TemporalNow.plainTimeISO, TemporalNow);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
    const originalZonedDateTimeISO = nativeBind(TemporalNow.zonedDateTimeISO, TemporalNow);

    const temporalNowObj = TemporalNow as unknown as object;

    installOverride(temporalNowObj, "timeZoneId", function (): string {
      if (spoofingEnabled && timezoneData) {
        logger.debug("Temporal.Now.timeZoneId: returning spoofed", timezoneData.identifier);
        return timezoneData.identifier;
      }
      return originalTimeZoneId();
    });

    installOverride(
      temporalNowObj,
      "plainDateTimeISO",
      function (tzLike?: string): TemporalPlainDateTime {
        if (spoofingEnabled && timezoneData && tzLike === undefined) {
          logger.debug("Temporal.Now.plainDateTimeISO: using spoofed tz", timezoneData.identifier);
          return originalPlainDateTimeISO(timezoneData.identifier);
        }
        return originalPlainDateTimeISO(tzLike);
      }
    );

    installOverride(temporalNowObj, "plainDateISO", function (tzLike?: string): TemporalPlainDate {
      if (spoofingEnabled && timezoneData && tzLike === undefined) {
        logger.debug("Temporal.Now.plainDateISO: using spoofed tz", timezoneData.identifier);
        return originalPlainDateISO(timezoneData.identifier);
      }
      return originalPlainDateISO(tzLike);
    });

    installOverride(temporalNowObj, "plainTimeISO", function (tzLike?: string): TemporalPlainTime {
      if (spoofingEnabled && timezoneData && tzLike === undefined) {
        logger.debug("Temporal.Now.plainTimeISO: using spoofed tz", timezoneData.identifier);
        return originalPlainTimeISO(timezoneData.identifier);
      }
      return originalPlainTimeISO(tzLike);
    });

    installOverride(
      temporalNowObj,
      "zonedDateTimeISO",
      function (tzLike?: string): TemporalZonedDateTime {
        if (spoofingEnabled && timezoneData && tzLike === undefined) {
          logger.debug("Temporal.Now.zonedDateTimeISO: using spoofed tz", timezoneData.identifier);
          return originalZonedDateTimeISO(timezoneData.identifier);
        }
        return originalZonedDateTimeISO(tzLike);
      }
    );

    // ── Temporal.ZonedDateTime.prototype getter overrides ──────────────
    // Previously quantized sub-minute offsets to whole minutes. Now that
    // getTimezoneOffset returns exact fractional values (matching native),
    // we pass through the native nanosecond values untouched. The overrides
    // are kept only for function masking (toString returns [native code]).

    const ZDTProto = temporalNs.ZonedDateTime.prototype;

    const origOffsetNsDesc = ObjectGetOwnPropertyDescriptor(ZDTProto, "offsetNanoseconds");
    const origOffsetDesc = ObjectGetOwnPropertyDescriptor(ZDTProto, "offset");

    // These getters are passthroughs kept only for function masking (offset
    // values are already native-correct). `installScrubbedAccessor` wraps them
    // so a foreign-`this` brand-check throw has our injected frames scrubbed.
    if (origOffsetNsDesc?.get) {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const origOffsetNsGetter = origOffsetNsDesc.get;
      installScrubbedAccessor(ZDTProto, "offsetNanoseconds", {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        get: function (this: any): number {
          return nativeCall(origOffsetNsGetter, this) as number;
        },
      });
    }

    if (origOffsetDesc?.get) {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const origOffsetGetter = origOffsetDesc.get;
      installScrubbedAccessor(ZDTProto, "offset", {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        get: function (this: any): string {
          return nativeCall(origOffsetGetter, this) as string;
        },
      });
    }
  } catch {
    // Temporal API override failed — originals remain in place
  }
}

/**
 * Install Temporal.Now overrides on the top-level realm if the Temporal
 * API is available. Called by index.ts during initialization.
 */
export function installTemporalOverrides(): void {
  if (typeof Temporal === "undefined") {
    return;
  }
  installTemporalOverridesOn(Temporal);
}
