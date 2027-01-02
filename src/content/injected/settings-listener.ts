/**
 * Settings listener and whenSettings utility.
 *
 * Receives spoofing settings from the content script over the document's
 * private channel (`channel.ts`, `shared/channel.ts`) and updates shared
 * state. `whenSettings()` lets modules defer until settings have arrived.
 */

import { NativeSetTimeout, NativeString, ObjectCreate, numberToFixed } from "@/shared/intrinsics";
import type { SettingsEventDetail } from "./types";
import { openSettingsChannel } from "./channel";
import {
  SETTINGS_WAIT_TIMEOUT,
  settingsReceived,
  setSpoofingEnabled,
  setSpoofedLocation,
  setTimezoneData,
  setSettingsReceived,
  setDebugEnabled as setStateDebugEnabled,
  setWebRTCProtectionEnabled,
  setPreserveGeolocationPrompt,
  setLocaleData,
  setEngineTimezoneMode,
  setEngineTimezoneData,
} from "./state";
import { engineReportsZone, validateTimezoneData, zoneThisEngineHas } from "./timezone-helpers";
import { validateLocaleData } from "./locale-helpers";
import {
  setDebugEnabled as setLoggerDebugEnabled,
  setVerbosityLevel as setLoggerVerbosityLevel,
  createLogger,
} from "@/shared/utils/debug-logger";
import { now } from "@/shared/utils/safe-time";

const logger = createLogger("INJ");

// Listeners run after each settings event has been applied. Stored in a
// null-prototype record and called with an index loop, created when this
// module is evaluated (before any page script), so running them calls no
// array method or iterator a page could have replaced.
const appliedListeners = ObjectCreate(null) as Record<number, () => void>;
let appliedCount = 0;

/**
 * Register a listener that runs at the end of every settings event, once all
 * of that event's state (enabled, timezone, locale, debug flag) is applied.
 * Used by the worker relay to start the workers it holds.
 */
export function onSettingsApplied(listener: () => void): void {
  appliedListeners[appliedCount++] = listener;
}

// Callbacks waiting for the first settings, held the same way.
let waiters = ObjectCreate(null) as Record<number, () => void>;
let waiterCount = 0;

function runSettingsApplied(): void {
  for (let i = 0; i < appliedCount; i++) {
    try {
      appliedListeners[i]();
    } catch (err) {
      logger.debug("onSettingsApplied listener threw:", err);
    }
  }
  const due = waiters;
  const count = waiterCount;
  waiters = ObjectCreate(null) as Record<number, () => void>;
  waiterCount = 0;
  for (let i = 0; i < count; i++) {
    try {
      due[i]();
    } catch (err) {
      logger.debug("whenSettings callback threw:", err);
    }
  }
}

/**
 * Call `callback` once settings have arrived, or with `timedOut: true` if they
 * don't within the timeout. It runs at once if they're already here.
 *
 * A callback, not a promise or an event listener. Resolving a promise with an
 * object reads its `then`, which a page can define on `Object.prototype` to
 * choose the outcome, and a listener on the settings event would run while the
 * page can read the channel's name from `window.event`.
 *
 * Callers that fall through to the real API when spoofing is off must NOT do so
 * on a timeout: that would leak the user's real location.
 */
export function whenSettings(callback: (timedOut: boolean) => void): void {
  if (settingsReceived) {
    callback(false);
    return;
  }
  const waitStart = now();
  let done = false;
  const finish = (timedOut: boolean): void => {
    if (done) return;
    done = true;
    const waited = numberToFixed(now() - waitStart, 1);
    if (timedOut) logger.warn(`Settings didn't arrive within ${waited}ms`);
    else logger.debug(`Settings arrived after ${waited}ms`);
    callback(timedOut);
  };
  waiters[waiterCount++] = () => finish(false);
  NativeSetTimeout(() => finish(true), SETTINGS_WAIT_TIMEOUT);
}

/**
 * Install the settings listener on the private channel.
 *
 * Receives what the content script dispatches, updates shared spoofing state,
 * and validates timezone data before applying it. Off Safari this runs in a
 * microtask after the dispatch, so nothing here can show a page the channel's
 * name (`channel.ts`).
 */
export function installSettingsListener(): void {
  openSettingsChannel((received) => {
    const detail = received as SettingsEventDetail | null | undefined;
    if (detail) {
      const receivedAt = now();
      logger.debug(
        `Settings event received at ${numberToFixed(receivedAt, 1)}ms — enabled:${NativeString(detail.enabled)} hasLocation:${NativeString(!!detail.location)}`
      );
      setSpoofingEnabled(detail.enabled);
      setSpoofedLocation(detail.location);
      setWebRTCProtectionEnabled(detail.webrtcProtection === true);
      setPreserveGeolocationPrompt(detail.preserveGeolocationPrompt === true);
      setSettingsReceived(true);

      const debugFlag = detail.debugLogging ?? false;
      setStateDebugEnabled(debugFlag);
      setLoggerDebugEnabled(debugFlag);

      const verbosity = detail.verbosityLevel ?? "INFO";
      setLoggerVerbosityLevel(verbosity);

      // Engine-level Spoofing sets the page's zone in the engine. This realm
      // keeps native Date/Intl only if its engine already reports that zone;
      // otherwise (a cross-site iframe in its own process, a refused or
      // cancelled session, an override that hasn't landed) it installs the
      // overrides for it, so every realm reports its top-level page's zone.
      // Re-checked on every settings event. When an older zone command to the
      // tab can still land (`engineTimezoneSettled` false), what the engine
      // reports now may not last, so the overrides take the zone; the realm
      // stays in engine mode, so its workers keep re-checking the real zone.
      const engineMode = detail.engineTimezone === true;
      const engineSettled = detail.engineTimezoneSettled !== false;
      setEngineTimezoneMode(engineMode);
      if (detail.timezone) {
        if (validateTimezoneData(detail.timezone)) {
          // A zone this engine doesn't have is replaced here, once, so no
          // override meets it inside a page's call.
          const zone = zoneThisEngineHas(detail.timezone);
          const engineOwned = engineMode && engineSettled && engineReportsZone(zone.identifier);
          setTimezoneData(engineOwned ? null : zone);
          // `document.lastModified` sits below the engine's emulation, so its
          // override still needs the zone where the engine owns Date/Intl.
          setEngineTimezoneData(engineOwned ? zone : null);
          logger.debug("Timezone data updated:", zone, { engineOwned });
        } else {
          logger.error("Invalid timezone data received, timezone spoofing disabled");
          setTimezoneData(null);
          setEngineTimezoneData(null);
        }
      } else {
        setTimezoneData(null);
        setEngineTimezoneData(null);
      }

      // Reported Language. Validated before adoption for the same reason as
      // timezone data: a malformed value must disable the locale override rather
      // than half-apply it, since a locale the engine can't honor would make
      // navigator.language contradict the actual formatting behavior.
      if (detail.locale) {
        if (validateLocaleData(detail.locale)) {
          setLocaleData(detail.locale);
          logger.debug("Locale data updated:", detail.locale);
        } else {
          logger.error("Invalid locale data received, locale spoofing disabled");
          setLocaleData(null);
        }
      } else {
        setLocaleData(null);
      }

      logger.info("Settings updated via event:", {
        enabled: detail.enabled,
        location: detail.location,
        timezone: detail.timezone,
        debugLogging: debugFlag,
        webrtcProtection: detail.webrtcProtection === true,
      });

      runSettingsApplied();
    }
  });
}
