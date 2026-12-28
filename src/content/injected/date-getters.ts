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
  dateGetTime,
  dateGetUTCDate,
  dateGetUTCDay,
  dateGetUTCFullYear,
  dateGetUTCHours,
  dateGetUTCMinutes,
  dateGetUTCMonth,
  dateGetUTCSeconds,
  nativeCall,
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
  getLocalDateViaOffset,
  spoofedWallClock,
  WEEKDAY_TO_NUMBER,
} from "./timezone-helpers";
import { receiverTimeValue } from "./date-receiver";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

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

/**
 * Install Date getter overrides on the supplied `Date.prototype`.
 *
 * Shared by `installDateGetterOverrides()` (top level) and the iframe
 * patcher (per iframe realm).
 */
export function installDateGetterOverridesOn(proto: object, originals: DateGetterOriginals): void {
  // Override getHours
  try {
    installOverride(proto, "getHours", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const local = getLocalDateViaOffset(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCHours(local);
            logger.trace("getHours: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            logger.trace("getHours: spoofed", dateGetTime(this), false, parts.hour);
            return parts.hour;
          }
        }
        logger.debug("getHours: fallback", "spoofing disabled");
        return nativeCall(originals.getHours, this);
      } catch {
        logger.debug("getHours: fallback", "error");
        return nativeCall(originals.getHours, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getMinutes
  try {
    installOverride(proto, "getMinutes", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const local = getLocalDateViaOffset(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCMinutes(local);
            logger.trace("getMinutes: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            logger.trace("getMinutes: spoofed", dateGetTime(this), false, parts.minute);
            return parts.minute;
          }
        }
        logger.debug("getMinutes: fallback", "spoofing disabled");
        return nativeCall(originals.getMinutes, this);
      } catch {
        logger.debug("getMinutes: fallback", "error");
        return nativeCall(originals.getMinutes, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getSeconds
  try {
    installOverride(proto, "getSeconds", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const local = getLocalDateViaOffset(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCSeconds(local);
            logger.trace("getSeconds: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            logger.trace("getSeconds: spoofed", dateGetTime(this), false, parts.second);
            return parts.second;
          }
        }
        logger.debug("getSeconds: fallback", "spoofing disabled");
        return nativeCall(originals.getSeconds, this);
      } catch {
        logger.debug("getSeconds: fallback", "error");
        return nativeCall(originals.getSeconds, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getMilliseconds — timezone-independent, always passthrough
  // but routed through installOverride so it's toString-masked in the
  // override registry.
  try {
    installOverride(proto, "getMilliseconds", function (this: Date): number {
      try {
        return nativeCall(originals.getMilliseconds, this);
      } catch {
        return nativeCall(originals.getMilliseconds, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getDate (day of month)
  try {
    installOverride(proto, "getDate", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const local = getLocalDateViaOffset(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCDate(local);
            logger.trace("getDate: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            logger.trace("getDate: spoofed", dateGetTime(this), false, parts.day);
            return parts.day;
          }
        }
        logger.debug("getDate: fallback", "spoofing disabled");
        return nativeCall(originals.getDate, this);
      } catch {
        logger.debug("getDate: fallback", "error");
        return nativeCall(originals.getDate, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getDay (day of week, 0=Sun..6=Sat)
  try {
    installOverride(proto, "getDay", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const local = getLocalDateViaOffset(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCDay(local);
            logger.trace("getDay: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            const val = WEEKDAY_TO_NUMBER[parts.weekday];
            logger.trace("getDay: spoofed", dateGetTime(this), false, val);
            return val;
          }
        }
        logger.debug("getDay: fallback", "spoofing disabled");
        return nativeCall(originals.getDay, this);
      } catch {
        logger.debug("getDay: fallback", "error");
        return nativeCall(originals.getDay, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getMonth (0-indexed: 0=Jan..11=Dec)
  try {
    installOverride(proto, "getMonth", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const local = getLocalDateViaOffset(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCMonth(local);
            logger.trace("getMonth: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            const val = parts.month - 1;
            logger.trace("getMonth: spoofed", dateGetTime(this), false, val);
            return val;
          }
        }
        logger.debug("getMonth: fallback", "spoofing disabled");
        return nativeCall(originals.getMonth, this);
      } catch {
        logger.debug("getMonth: fallback", "error");
        return nativeCall(originals.getMonth, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }

  // Override getFullYear
  try {
    installOverride(proto, "getFullYear", function (this: Date): number {
      try {
        if (spoofingEnabled && timezoneData) {
          if (componentsViaShortOffset) {
            const wall = spoofedWallClock(this, timezoneData.identifier, timezoneData.offset);
            const val = dateGetUTCFullYear(wall.local) + wall.years;
            logger.trace("getFullYear: spoofed", dateGetTime(this), true, val);
            return val;
          }
          const parts = resolvePartsForDate(this, timezoneData.identifier);
          if (parts) {
            logger.trace("getFullYear: spoofed", dateGetTime(this), false, parts.year);
            return parts.year;
          }
        }
        logger.debug("getFullYear: fallback", "spoofing disabled");
        return nativeCall(originals.getFullYear, this);
      } catch {
        logger.debug("getFullYear: fallback", "error");
        return nativeCall(originals.getFullYear, this);
      }
    });
  } catch {
    // Failed to override — original remains in place
  }
  // Annex B getYear: the spoofed full year minus 1900.
  const nativeGetYear = originals.getYear;
  if (typeof nativeGetYear === "function") {
    try {
      installOverride(proto, "getYear", function (this: Date): number {
        if (!spoofingEnabled || !timezoneData) return nativeCall(nativeGetYear, this);
        const time = receiverTimeValue(this);
        if (time === undefined || time !== time) return nativeCall(nativeGetYear, this);
        if (componentsViaShortOffset) {
          const wall = spoofedWallClock(this, timezoneData.identifier, timezoneData.offset);
          return dateGetUTCFullYear(wall.local) + wall.years - 1900;
        }
        const parts = resolvePartsForDate(this, timezoneData.identifier);
        return parts ? parts.year - 1900 : nativeCall(nativeGetYear, this);
      });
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
