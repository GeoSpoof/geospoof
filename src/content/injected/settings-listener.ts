/**
 * Settings event listener and waitForSettings utility.
 *
 * Registers a CustomEvent listener on `window` that receives spoofing
 * settings from the content script and updates shared state accordingly.
 * Also provides `waitForSettings()` for modules that need to defer
 * until settings have arrived.
 */

import {
  NativePromise,
  NativeSetTimeout,
  NativeString,
  ObjectCreate,
  PromiseResolve,
  customEventDetail,
  eventTargetAddEventListener,
  eventTargetRemoveEventListener,
  numberToFixed,
} from "@/shared/intrinsics";
import type { SettingsEventDetail } from "./types";
import {
  EVENT_NAME,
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
import { engineReportsZone, validateTimezoneData } from "./timezone-helpers";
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

function runSettingsApplied(): void {
  for (let i = 0; i < appliedCount; i++) {
    try {
      appliedListeners[i]();
    } catch (err) {
      logger.debug("onSettingsApplied listener threw:", err);
    }
  }
}

/**
 * Returns a promise that resolves when settings arrive, or rejects if the
 * timeout expires before settings are received.
 *
 * Callers that need to fall through to the real API when spoofing is
 * disabled should check `spoofingEnabled` after the promise resolves.
 * Callers must NOT fall through to the real API on rejection (timeout) —
 * that would leak the user's real location to pages that call the
 * geolocation API early (e.g. in a <head> script) before the content
 * script has had a chance to dispatch settings.
 */
export function waitForSettings(): Promise<{ timedOut: boolean }> {
  if (settingsReceived) return PromiseResolve({ timedOut: false });
  return new NativePromise<{ timedOut: boolean }>((resolve) => {
    const waitStart = now();
    const onSettings = (): void => {
      eventTargetRemoveEventListener(window, EVENT_NAME, onSettings);
      logger.debug(
        `waitForSettings resolved via event after ${numberToFixed(now() - waitStart, 1)}ms`
      );
      resolve({ timedOut: false });
    };
    eventTargetAddEventListener(window, EVENT_NAME, onSettings);
    NativeSetTimeout(() => {
      eventTargetRemoveEventListener(window, EVENT_NAME, onSettings);
      logger.warn(
        `waitForSettings timed out after ${numberToFixed(now() - waitStart, 1)}ms — settings never arrived`
      );
      resolve({ timedOut: true });
    }, SETTINGS_WAIT_TIMEOUT);
  });
}

/**
 * Install the settings event listener on `window`.
 *
 * Listens for the CustomEvent dispatched by the content script, updates
 * shared spoofing state, and validates timezone data before applying it.
 */
export function installSettingsListener(): void {
  eventTargetAddEventListener(window, EVENT_NAME, ((event: CustomEvent<SettingsEventDetail>) => {
    const detail = customEventDetail(event) as SettingsEventDetail | undefined;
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
          const engineOwned =
            engineMode && engineSettled && engineReportsZone(detail.timezone.identifier);
          setTimezoneData(engineOwned ? null : detail.timezone);
          // `document.lastModified` sits below the engine's emulation, so its
          // override still needs the zone where the engine owns Date/Intl.
          setEngineTimezoneData(engineOwned ? detail.timezone : null);
          logger.debug("Timezone data updated:", detail.timezone, { engineOwned });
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
  }) as EventListener);
}
