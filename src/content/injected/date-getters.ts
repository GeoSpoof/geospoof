/**
 * Date getter overrides.
 *
 * Overrides `getHours`, `getMinutes`, `getSeconds`, `getMilliseconds`,
 * `getDate`, `getDay`, `getMonth`, and `getFullYear` to return values
 * in the spoofed timezone when protection is enabled.
 *
 * Exposes two entry points:
 *   - `installDateGetterOverrides()` — installs on the top-level
 *     `Date.prototype` using the originals captured in `state.ts`. Called
 *     from `index.ts` at module init.
 *   - `installDateGetterOverridesOn(proto, originals)` — installs on an
 *     arbitrary `Date.prototype` using a caller-supplied originals bag.
 *     Called from `iframe-patching.ts` against each same-origin iframe
 *     realm, so the iframe's Date.prototype receives the same overrides
 *     as the top-level one. A single implementation, two call sites.
 *
 * When `componentsViaShortOffset` is true (V8, JavaScriptCore), we shift the
 * epoch via getIntlBasedOffset and read UTC methods on the shifted date,
 * matching how those engines compute local time.
 *
 * On SpiderMonkey, native getters match formatToParts, so we use
 * resolvePartsForDate.
 *
 * Both paths keep the full seconds of a pre-standard-time offset, as every
 * engine's native getters do. The precision of `getTimezoneOffset` is a
 * separate decision (`nativeFractionalOffset`) and doesn't affect these.
 */

import {
  dateGetUTCDate,
  dateGetUTCDay,
  dateGetUTCFullYear,
  dateGetUTCHours,
  dateGetUTCMinutes,
  dateGetUTCMonth,
  dateGetUTCSeconds,
  nativeCall,
  ObjectKeys,
} from "@/shared/intrinsics";
import {
  spoofingEnabled,
  timezoneData,
  componentsViaShortOffset,
  originalGetHours,
  originalGetMinutes,
  originalGetSeconds,
  originalGetMilliseconds,
  originalGetDate,
  originalGetDay,
  originalGetMonth,
  originalGetFullYear,
  originalGetYear,
} from "./state";
import { installOverride } from "./function-masking";
import {
  resolvePartsForDate,
  spoofedWallClock,
  WEEKDAY_TO_NUMBER,
  type ResolvedDateParts,
} from "./timezone-helpers";
import type { TimezoneData } from "./types";
import { notADate, receiverTimeValue } from "./date-receiver";

/**
 * Bag of original `Date.prototype` getter references for a single realm.
 *
 * Each `install*OverridesOn` variant accepts one of these so that when an
 * override falls back (because spoofing is disabled, the offset resolution
 * failed, or the handler threw), it calls into THAT realm's native method
 * rather than the top-level realm's. Keeps each realm self-contained:
 * pristine iframe Dates that somehow reach a top-level fallback path don't
 * accidentally cross realms on the fallback call.
 */
export interface DateGetterOriginals {
  /** Annex B; absent where the realm has none. */
  getYear?: (this: Date) => number;
  getHours: (this: Date) => number;
  getMinutes: (this: Date) => number;
  getSeconds: (this: Date) => number;
  getMilliseconds: (this: Date) => number;
  getDate: (this: Date) => number;
  getDay: (this: Date) => number;
  getMonth: (this: Date) => number;
  getFullYear: (this: Date) => number;
}

type GetterName = Exclude<keyof DateGetterOriginals, "getYear">;

/**
 * One spoofed component, read from the spoofed wall clock: `viaOffset` on
 * V8/JavaScriptCore (the UTC getters of the shifted date, with the year
 * corrected at the ends of the range), `viaParts` on SpiderMonkey.
 */
interface Component {
  viaOffset: (local: Date, years: number) => number;
  viaParts: (parts: ResolvedDateParts) => number;
}

const COMPONENTS: Record<Exclude<GetterName, "getMilliseconds">, Component> = {
  getHours: { viaOffset: (l) => dateGetUTCHours(l), viaParts: (p) => p.hour },
  getMinutes: { viaOffset: (l) => dateGetUTCMinutes(l), viaParts: (p) => p.minute },
  getSeconds: { viaOffset: (l) => dateGetUTCSeconds(l), viaParts: (p) => p.second },
  getDate: { viaOffset: (l) => dateGetUTCDate(l), viaParts: (p) => p.day },
  getDay: { viaOffset: (l) => dateGetUTCDay(l), viaParts: (p) => WEEKDAY_TO_NUMBER[p.weekday] },
  getMonth: { viaOffset: (l) => dateGetUTCMonth(l), viaParts: (p) => p.month - 1 },
  getFullYear: {
    viaOffset: (l, years) => dateGetUTCFullYear(l) + years,
    viaParts: (p) => p.year,
  },
};

/**
 * The spoofed component of a valid Date. Every step is total for a valid
 * Date and a zone this engine has (the settings listener sees to that), so
 * nothing here is caught: a failure left is the engine's (the stack, memory)
 * and propagates, scrubbed by the wrapper.
 */
function spoofedComponent(date: Date, c: Component, zone: TimezoneData): number {
  if (componentsViaShortOffset) {
    const wall = spoofedWallClock(date, zone.identifier, zone.offset);
    return c.viaOffset(wall.local, wall.years);
  }
  return c.viaParts(resolvePartsForDate(date, zone.identifier)!);
}

/**
 * Install Date getter overrides on the supplied `Date.prototype`.
 *
 * Shared by `installDateGetterOverrides()` (top level) and the iframe
 * patcher (per iframe realm). The order is the native's: spoofing off, a
 * receiver that isn't a Date (only the captured getTime's TypeError) and an
 * Invalid Date go to the realm's native, which answers them without a zone;
 * everything else is spoofed, with no fallback to the native after a failure.
 */
export function installDateGetterOverridesOn(proto: object, originals: DateGetterOriginals): void {
  const names = ObjectKeys(COMPONENTS) as Array<keyof typeof COMPONENTS>;
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const component = COMPONENTS[name];
    const native = originals[name];
    try {
      // A function expression, so installOverride wraps it in the scrubbing
      // method (see stripConstruct).
      installOverride(
        proto,
        name,
        function (this: Date): number {
          const zone = timezoneData;
          if (!spoofingEnabled || !zone) return nativeCall(native, this);
          const time = receiverTimeValue(this);
          if (time === undefined || time !== time) return nativeCall(native, this);
          return spoofedComponent(this, component, zone);
        },
        undefined,
        notADate
      );
    } catch {
      // Failed to override — original remains in place
    }
  }
  // getMilliseconds doesn't depend on the zone; a passthrough, installed so
  // its toString is masked like the others.
  const nativeMs = originals.getMilliseconds;
  try {
    installOverride(
      proto,
      "getMilliseconds",
      function (this: Date): number {
        return nativeCall(nativeMs, this);
      },
      undefined,
      notADate
    );
  } catch {
    // Failed to override — original remains in place
  }
  // Annex B getYear: the spoofed full year minus 1900.
  const nativeGetYear = originals.getYear;
  if (typeof nativeGetYear === "function") {
    try {
      installOverride(
        proto,
        "getYear",
        function (this: Date): number {
          const zone = timezoneData;
          if (!spoofingEnabled || !zone) return nativeCall(nativeGetYear, this);
          const time = receiverTimeValue(this);
          if (time === undefined || time !== time) return nativeCall(nativeGetYear, this);
          return spoofedComponent(this, COMPONENTS.getFullYear, zone) - 1900;
        },
        undefined,
        notADate
      );
    } catch {
      // Failed to override — original remains in place
    }
  }
}

/**
 * Install Date getter overrides on the top-level `Date.prototype`.
 *
 * Convenience wrapper for the top-level realm — uses the originals
 * captured at module load in `state.ts`.
 */
export function installDateGetterOverrides(): void {
  installDateGetterOverridesOn(Date.prototype, {
    getYear: originalGetYear,
    getHours: originalGetHours,
    getMinutes: originalGetMinutes,
    getSeconds: originalGetSeconds,
    getMilliseconds: originalGetMilliseconds,
    getDate: originalGetDate,
    getDay: originalGetDay,
    getMonth: originalGetMonth,
    getFullYear: originalGetFullYear,
  });
}
