/**
 * Early values from the packaged files (Firefox "Instant timezone protection").
 *
 * Settings reach this script asynchronously, so a page's first synchronous
 * `Date` / `Intl` / `navigator.language` read could see the real values. The
 * background registers packaged `document_start` files for the saved settings
 * (see `shared/early-files.ts`), and this module applies what they carry. Every
 * one of those files runs before any page script, so no override needs to look
 * for a value later.
 *
 * The real settings event still arrives and overwrites these values.
 */
import {
  OriginalDate,
  settingsReceived,
  setSpoofingEnabled,
  setTimezoneData,
  setWebRTCProtectionEnabled,
  setLocaleData,
} from "./state";
import { getIntlBasedOffset } from "./timezone-helpers";
import { validateLocaleData } from "./locale-helpers";

/* eslint-disable no-var */
declare var process: { env: Record<string, string | undefined> };
/* eslint-enable no-var */

/**
 * Event and global name the files write to. Derived from the same EVENT_NAME
 * build value as the settings CustomEvent. The build passes the same name to
 * the files (`vite.config.ts`).
 */
const BOOT_KEY: string = (process.env.EVENT_NAME || "__x_evt") + "_b";

/** Apply one value. False when it isn't one, or real settings have landed. */
function applyPart(raw: unknown): boolean {
  if (settingsReceived || !raw || typeof raw !== "object") return false;
  const part = raw as { timezone?: unknown; locale?: unknown; webrtcProtection?: unknown };
  if (typeof part.timezone === "string") return applyTimezone(part.timezone);
  if (part.locale && validateLocaleData(part.locale)) {
    // Without this a page's first `navigator.language` read would pair a
    // spoofed timezone with the real language.
    setLocaleData(part.locale);
    return true;
  }
  if (part.webrtcProtection === true) {
    setWebRTCProtectionEnabled(true);
    return true;
  }
  return false;
}

/** The file holds the zone's name; its offsets come from this browser's `Intl`. */
function applyTimezone(identifier: string): boolean {
  const year = new OriginalDate().getFullYear();
  const offset = getIntlBasedOffset(new OriginalDate(), identifier, NaN);
  if (Number.isNaN(offset)) return false; // a zone this browser doesn't know
  const january = getIntlBasedOffset(new OriginalDate(year, 0, 1), identifier, offset);
  const july = getIntlBasedOffset(new OriginalDate(year, 6, 1), identifier, offset);
  setTimezoneData({ identifier, offset, dstOffset: Math.abs(july - january) });
  setSpoofingEnabled(true);
  // Deliberately do NOT call setSettingsReceived(true): the settings event
  // remains the source of truth, and geolocation keeps waiting for it.
  return true;
}

/**
 * Receive the early values: apply those left in the global by files that ran
 * before this script, and listen for files that run after it.
 */
export function installEarlyValues(): void {
  if (!__FIREFOX__) return;
  try {
    const g = globalThis as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(g, BOOT_KEY)) {
      const parts = g[BOOT_KEY];
      // Remove immediately so page scripts can't read it off the global.
      delete g[BOOT_KEY];
      if (Array.isArray(parts)) parts.forEach(applyPart);
    }
    window.addEventListener(BOOT_KEY, (event) => {
      // Cancel only what was applied: the file then leaves no global behind.
      if (applyPart((event as CustomEvent<unknown>).detail)) event.preventDefault();
    });
  } catch {
    /* no early values — the settings event still delivers them */
  }
}
