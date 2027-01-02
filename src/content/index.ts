/**
 * Content Script
 * Injects override code into page context and manages settings.
 *
 * Communicates with the background script via browser.runtime messaging
 * and with the injected page-context script via CustomEvents on names agreed
 * per document (`shared/channel.ts`), so a page can't forge or read them.
 */

import type { Location, Timezone, AccuracySetting } from "@/shared/types/settings";
import type { GetSettingsPayload, UpdateSettingsPayload } from "@/shared/types/messages";
import type { SpoofedLocalePayload } from "@/shared/locale/resolver";
import { createLogger, setDebugEnabled, setVerbosityLevel } from "@/shared/utils/debug-logger";
import { now } from "@/shared/utils/safe-time";
import { isOlderRevision, readRevision } from "@/shared/settings-revision";
import { channelNames, type ChannelNames } from "@/shared/channel";
import { installShadowFrameWatch } from "./shadow-frames";
import { afterDocumentOpen } from "@/shared/document-open";
import { SEED_NAME_KEY, SEED_QUEUE_KEY, seedReadyEvent } from "@/shared/seed/event";
import { resolveAccuracy } from "@/shared/accuracy/resolver";
import { detectDeviceClass } from "@/shared/accuracy/device-class";
import { DEFAULT_ACCURACY_SETTING } from "@/shared/types/settings";
import {
  heldByPrerenderAdoption,
  parentDelivery,
  publishApplied,
  seedMessagesFor,
  type AppliedDelivery,
} from "./frame-adoption";

const logger = createLogger("CS");

// Settings received from background script
let spoofingEnabled = false;
let spoofedLocation: Location | null = null;
let timezoneOverride: Timezone | null = null;
/**
 * The user's chosen accuracy setting and per-install seed. Threaded
 * through from the background so the injected page-world script
 * resolves `GeolocationCoordinates.accuracy` from the user's choice
 * rather than always falling back to auto mode. Left undefined until
 * the first settings message arrives; the injected Resolver defaults
 * to auto / seed 0 in that window (same as before any settings land).
 */
let accuracySetting: AccuracySetting | undefined;
let accuracySeed: number | undefined;
let debugLogging = false;
let verbosityLevel = "INFO";
/**
 * Mirrors `Settings.webrtcProtection`. Forwarded into the injected
 * script via the CustomEvent so its RTCPeerConnection wrapper knows
 * whether to block ICE gathering. Defaults to false (no protection)
 * until settings arrive from the background — the injected script's
 * `whenSettings()` path ensures no RTC call is intercepted before
 * the first settings event lands.
 */
let webrtcProtection = false;

/**
 * Mirrors `Settings.preserveGeolocationPrompt`. Forwarded into the injected
 * script via the CustomEvent so its geolocation/permissions overrides know
 * whether to surface the native permission prompt (and report the real
 * permission state) rather than auto-granting spoofed coords. Defaults to false.
 */
let preserveGeolocationPrompt = false;

/**
 * Mirrors the background-resolved Reported Language, or null when the real
 * locale should be reported. Forwarded to the injected script so its
 * `navigator` / `Intl` / `toLocale*` overrides know which tag to report. The
 * background does all the resolving, so this is already Pro-gated and already
 * checked against the engine's locale data.
 */
let spoofedLocale: SpoofedLocalePayload | null = null;

/**
 * Mirrors the payload's `engineTimezone`: Engine-level Spoofing sets the zone
 * in the engine for this page. Forwarded so the injected script keeps native
 * Date/Intl where the engine already reports `timezoneOverride`. Defaults to
 * false.
 */
let engineTimezone = false;

/**
 * Mirrors the payload's `engineTimezoneSettled`: false when an older zone
 * command to the tab can still land, so no realm keeps native Date/Intl on
 * this delivery. Defaults to true.
 */
let engineTimezoneSettled = true;

/**
 * This document's settings and announce event names, agreed with the injected
 * script at document_start (`shared/channel.ts`). Every frame takes them: the
 * injected script installs in every document this script runs in.
 */
const names: ChannelNames | null = channelNames();

// Listen for worker-fetch announcements from the injected (page-world)
// script and forward them to the background. The injected script can't
// call browser.runtime.sendMessage from MAIN world, so it dispatches a
// CustomEvent on window which we catch here and relay.
const onAnnounce = ((event: CustomEvent<{ url: string }>) => {
  const url = event.detail?.url;
  if (typeof url !== "string" || !url) return;
  // Fire-and-forget — don't await, don't fail the worker construction
  // if the background is slow to respond. If the message is lost the
  // worker will just not get the payload prepended, which degrades
  // gracefully to the pre-feature behaviour.
  void browser.runtime
    .sendMessage({ type: "ANNOUNCE_WORKER_FETCH", payload: { url } })
    .catch((err: unknown) => {
      logger.debug("Failed to forward ANNOUNCE_WORKER_FETCH:", err);
    });
}) as EventListener;
if (names) {
  const announce = names.announce;
  window.addEventListener(announce, onAnnounce);
  // `document.open` erases it; add it back (`shared/document-open.ts`).
  if (!__SAFARI__) afterDocumentOpen(() => window.addEventListener(announce, onAnnounce));
  // The seed files run in this world and dispatch on this name
  // (`shared/seed/event.ts`). This global is the extension's, never the page's.
  const isolated = globalThis as Record<string, unknown>;
  const seedName = names.seed;
  isolated[SEED_NAME_KEY] = seedName;
  // Those that ran before the injected script listened are sent again.
  window.addEventListener(
    seedReadyEvent(seedName),
    () => {
      // A payload adopted from the parent before the injected script
      // listened (WebKit runs this script first) is handed over now, before
      // any page script.
      if (adoptedAtStart) dispatchSettingsEvent();
      const queued = isolated[SEED_QUEUE_KEY];
      if (!Array.isArray(queued)) return;
      for (const detail of queued) {
        window.dispatchEvent(new CustomEvent(seedName, { detail: detail as string }));
      }
    },
    { once: true }
  );
}
// Frames in shadow roots the injected script can't open, found here and handed
// to it (`shadow-frames.ts`), whatever the settings: the frames are patched
// with the settings the injected script has.
if (names) installShadowFrameWatch(names);

/** Data dispatched to the injected script via CustomEvent. */
interface SettingsEventDetail {
  enabled: boolean;
  /** The spoofed point, with the accuracy the page will report (`pageLocation`). */
  location: Location | null;
  timezone: Timezone | null;
  /** Engine-level Spoofing sets the zone in the engine for this page. */
  engineTimezone: boolean;
  /** No older zone command to the tab can still land (see `engineTimezoneSettled`). */
  engineTimezoneSettled: boolean;
  debugLogging: boolean;
  verbosityLevel: string;
  webrtcProtection: boolean;
  preserveGeolocationPrompt: boolean;
  /** Resolved Reported Language, or null to leave the real locale alone. */
  locale: SpoofedLocalePayload | null;
}

/**
 * Declare Firefox-specific `cloneInto` helper that makes objects accessible
 * across content-script / page-context boundaries.
 */
declare function cloneInto<T>(obj: T, targetScope: typeof globalThis): T;

let firstDispatchDone = false;

/**
 * Retry offsets (ms) for the first real-settings dispatch.
 *
 * Both scripts run at document_start with no ordering guarantee, and
 * CustomEvents have no subscription backlog — if the content script
 * dispatches before the injected script has installed its listener
 * the event is lost. `dispatchEvent` into a window with no listener
 * succeeds silently (no exception), so the only way to cover the
 * race is to redispatch a few times.
 *
 * These retries are safe because they only start after the content
 * script has real settings from the background — every dispatch
 * sends the same values, so even if multiple retries all land on
 * a live listener, the injected script just re-applies the same
 * state each time.
 */
const INITIAL_DISPATCH_RETRIES_MS: ReadonlyArray<number> = [16, 50, 120];

/**
 * The location as the page receives it. Accuracy is resolved here, in the
 * isolated world: it derives from a per-install seed, and a page that saw the
 * seed could use it to recognize this install on every site.
 */
function pageLocation(): Location | null {
  if (!spoofedLocation) return null;
  return {
    latitude: spoofedLocation.latitude,
    longitude: spoofedLocation.longitude,
    accuracy: resolveAccuracy({
      setting: accuracySetting ?? DEFAULT_ACCURACY_SETTING,
      deviceClass: detectDeviceClass(navigator),
      seed: accuracySeed ?? 0,
      latitude: spoofedLocation.latitude,
      longitude: spoofedLocation.longitude,
    }),
  };
}

/**
 * Build the fresh event detail from current module-scope settings.
 */
function buildSettingsEventDetail(): SettingsEventDetail {
  return {
    enabled: spoofingEnabled,
    location: pageLocation(),
    timezone: timezoneOverride,
    engineTimezone,
    engineTimezoneSettled,
    debugLogging,
    verbosityLevel,
    webrtcProtection,
    preserveGeolocationPrompt,
    locale: spoofedLocale,
  };
}

/**
 * Dispatch a single CustomEvent with the latest settings from module scope.
 */
function dispatchSettingsEvent(): void {
  const settingsData = buildSettingsEventDetail();
  // For Firefox, use cloneInto to make the object accessible in page context
  const detail = typeof cloneInto !== "undefined" ? cloneInto(settingsData, window) : settingsData;
  if (!names) return;
  const event = new CustomEvent(names.settings, { detail });
  try {
    window.dispatchEvent(event);
  } catch (error) {
    logger.error("Failed to dispatch settings update:", error);
  }
}

/**
 * Dispatch current spoofing settings to the injected page-context script.
 *
 * On the first call (after GET_SETTINGS resolves), schedules a few
 * retries to cover the document_start race against the injected
 * script's listener installation. Subsequent calls (settings-change
 * events from the background) dispatch once because by then the
 * listener is definitely live.
 */
function updateInjectedScript(): void {
  const dispatchAt = now();
  dispatchSettingsEvent();
  if (!firstDispatchDone) {
    logger.debug(
      `First settings dispatched to injected script (t=${dispatchAt.toFixed(1)}ms, enabled=${String(spoofingEnabled)}, hasLocation=${String(!!spoofedLocation)})`
    );
    firstDispatchDone = true;
    // Retries for the document_start race. These send the same
    // values as the first call (module-scope state is only
    // mutated inside the GET_SETTINGS .then and the UPDATE_SETTINGS
    // handler — never between the first dispatch and its retries in
    // normal flow), so even if every retry lands on a live listener
    // the injected script just re-applies identical state.
    for (const delay of INITIAL_DISPATCH_RETRIES_MS) {
      setTimeout(() => {
        dispatchSettingsEvent();
      }, delay);
    }
  } else {
    logger.info("Dispatched settings to injected script:", buildSettingsEventDetail());
  }
}

// On both Firefox and Chromium, the injected script is loaded by the manifest
// as a content script with world: "MAIN" and run_at: "document_start", so it
// runs synchronously before any page scripts — no XHR injection needed.
// Firefox 128+ supports world: "MAIN"; our minimum is Firefox 140.
logger.info("Injected script loaded via manifest world:MAIN");

// NOTE: we deliberately do NOT call updateInjectedScript() here at
// module load. At this point our module-scope settings variables are
// still defaults (enabled=false, location=null, …) because we haven't
// yet asked the background for the real values. Dispatching those
// defaults would force the injected script to adopt an "off" state,
// and then moments later when the GET_SETTINGS response returns with
// real settings we'd dispatch a second time to correct it — producing
// a visible flicker of unspoofed behavior in between.
//
// Instead, we only dispatch once GET_SETTINGS resolves (below). The
// injected script's `whenSettings()` path handles calls that
// arrive during this short window by deferring them until settings
// land, so nothing leaks.

/**
 * The page payload as it arrives, from a GET_SETTINGS reply or an
 * UPDATE_SETTINGS push. `applySettings` defaults the optional fields.
 */
interface ReceivedSettings {
  enabled: boolean;
  location: Location | null;
  timezone: Timezone | null;
  engineTimezone?: boolean;
  engineTimezoneSettled?: boolean;
  debugLogging: boolean;
  verbosityLevel: string;
  webrtcProtection?: boolean;
  preserveGeolocationPrompt?: boolean;
  accuracySetting?: AccuracySetting;
  accuracySeed?: number;
  locale?: SpoofedLocalePayload | null;
  /** The settings revision a GET_SETTINGS reply was built from. Read by `acceptDelivery`; never copied. */
  revision?: unknown;
}

/** Highest settings revision this page has applied. Isolated world only; never dispatched. */
let appliedRevision: number | undefined;
/** Whether this document started with its parent's payload (`frame-adoption.ts`). */
let adoptedAtStart = false;
/**
 * The revision of a payload adopted while Chrome prerendered the page, or
 * null: replies and pushes not newer are dropped until `prerenderingchange`
 * (`heldByPrerenderAdoption`).
 */
let prerenderHold: number | null = null;

/** Whether to apply a delivery stamped `revision`. Records it when it applies. */
function acceptDelivery(revision: unknown, what: string): boolean {
  const r = readRevision(revision);
  if (isOlderRevision(r, appliedRevision)) {
    logger.debug(`Dropped ${what} built from older settings (revision ${r} < ${appliedRevision})`);
    return false;
  }
  if (r !== undefined) appliedRevision = r;
  return true;
}

/** Copy a received payload into module scope. The caller dispatches it. */
function applySettings(settings: ReceivedSettings, logLabel: string): void {
  // The newest applied payload, where this frame's subframes adopt it.
  publishApplied(window, settings, settings.revision);
  spoofingEnabled = settings.enabled;
  spoofedLocation = settings.location;
  timezoneOverride = settings.timezone;
  engineTimezone = settings.engineTimezone ?? false;
  engineTimezoneSettled = settings.engineTimezoneSettled ?? true;
  accuracySetting = settings.accuracySetting;
  accuracySeed = settings.accuracySeed;
  debugLogging = settings.debugLogging;
  verbosityLevel = settings.verbosityLevel ?? "INFO";
  webrtcProtection = settings.webrtcProtection ?? false;
  preserveGeolocationPrompt = settings.preserveGeolocationPrompt ?? false;
  spoofedLocale = settings.locale ?? null;
  setDebugEnabled(debugLogging);
  setVerbosityLevel(verbosityLevel);
  logger.debug(logLabel, {
    enabled: spoofingEnabled,
    location: spoofedLocation,
    timezone: timezoneOverride,
    engineTimezone,
    debugLogging,
    verbosityLevel,
    webrtcProtection,
  });
}

// Listen for settings updates from background script
browser.runtime.onMessage.addListener(
  (message: { type: string; payload?: UpdateSettingsPayload; revision?: unknown }) => {
    logger.debug("Received message from background:", {
      type: message.type,
      payload: message.payload,
    });

    if (message.type === "UPDATE_SETTINGS" && message.payload) {
      if (heldByPrerenderAdoption(prerenderHold, message.revision)) return;
      if (!acceptDelivery(message.revision, "an UPDATE_SETTINGS push")) return;
      applySettings({ ...message.payload, revision: message.revision }, "Settings updated:");
      updateInjectedScript();
    } else if (message.type === "PING") {
      // Respond to ping to confirm content script is injected. The URL is for
      // tabs the background can't read it for (see `tabPageUrl`); this is the
      // isolated world, so the page can't change or see it.
      // The origin too, for a top-level `about:` window, which the
      // background judges by the page that made it (`pageUrlForScope`).
      return Promise.resolve({ pong: true, url: window.location.href, origin: self.origin });
    }
  }
);

/**
 * Whether this document is its tab's top frame. Sent with GET_SETTINGS so the
 * background can judge a page Chrome is prerendering by its own URL (its
 * `frameId` isn't 0 yet). Read in the isolated world, so the page sees nothing.
 */
function isTopFrame(): boolean {
  try {
    return window.top === window;
  } catch {
    return false;
  }
}

/**
 * The top window's origin when the top window is an `about:` document (a
 * pop-up from `window.open()`, or one sent to `about:blank`), which the
 * background can't judge by its URL: such a window is judged by the page
 * that made it, whose origin it inherits. Undefined otherwise, or when the
 * top window is cross-origin. Read in the isolated world, so the page sees
 * nothing.
 */
function aboutTopOrigin(): string | undefined {
  try {
    const top = window.top;
    if (!top || top.location.protocol !== "about:") return undefined;
    const origin = top.origin;
    return typeof origin === "string" && origin !== "null" ? origin : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Why settings are being requested: first load, a bfcache restore, prerender
 * activation, or (Safari) the page being returned to.
 */
type SettingsRequestReason = "load" | "pageshow" | "prerenderingchange" | "return";

/** Incremented per request, so only the newest reply is applied. */
let settingsRequestSeq = 0;
/** When the newest request was sent (`now()`). */
let settingsRequestedAt = 0;

/**
 * Ask the background for this page's settings and dispatch the reply.
 *
 * A reply that arrives after a newer request was sent is dropped, so two
 * refreshes resolved out of order can't leave the older values in place. Every
 * reply and push also carries the revision of the settings it was built from,
 * and one older than what this page has already applied is dropped, so a reply
 * built before a change can't overwrite that change's push. An equal revision
 * applies: a precision rollover, a navigation, or a tab event usually re-sends
 * the same settings. A rollover changes the point without a save, so a reply
 * computed just before it can still land after its push (Known Limitation
 * "Rollover race" in docs/API.md). A push that carries a newer page URL but
 * older settings, such as a same-document navigation racing a load reply
 * across an unrelated save, is dropped; the next push or navigation corrects
 * it.
 */
function requestSettings(reason: SettingsRequestReason): void {
  const seq = ++settingsRequestSeq;
  // Timing probes for cold-start diagnosis. Routed through logger.debug
  // so they're silent by default and surface when debug logging is on.
  const sentAt = now();
  settingsRequestedAt = sentAt;
  logger.debug(
    `Sending GET_SETTINGS to background (reason=${reason}, page-start=${sentAt.toFixed(1)}ms)`
  );
  const payload: GetSettingsPayload = { topFrame: isTopFrame() };
  const origin = aboutTopOrigin();
  if (origin !== undefined) payload.topOrigin = origin;
  browser.runtime
    .sendMessage({ type: "GET_SETTINGS", payload })
    .then((settings: ReceivedSettings) => {
      const roundTrip = now() - sentAt;
      logger.debug(
        `GET_SETTINGS resolved (reason=${reason}, round-trip=${roundTrip.toFixed(1)}ms, enabled=${String(settings.enabled)}, hasLocation=${String(!!settings.location)})`
      );
      if (seq !== settingsRequestSeq) {
        logger.debug(`Dropped a GET_SETTINGS reply superseded by a newer request (${reason})`);
        return;
      }
      if (heldByPrerenderAdoption(prerenderHold, settings.revision)) {
        logger.debug(`Kept the payload adopted while prerendering over a reply (${reason})`);
        return;
      }
      if (!acceptDelivery(settings.revision, `a GET_SETTINGS reply (${reason})`)) return;
      applySettings(
        settings,
        reason === "load" ? "Initial settings loaded:" : "Settings refreshed:"
      );
      updateInjectedScript();
    })
    .catch((error: unknown) => {
      logger.error(
        `GET_SETTINGS (${reason}) rejected after ${(now() - sentAt).toFixed(1)}ms:`,
        error
      );
    });
}

// A page restored from the back/forward cache keeps this content script, but
// it was cached while pushes couldn't reach it, so it asks again when shown.
// A refresh dispatches once on the same per-document event (the document_start
// retries ran on the first dispatch), and unchanged settings re-apply
// identical state. Registered with addEventListener in the isolated world:
// never `window.onpageshow`, which the page could read.
window.addEventListener("pageshow", (event: Event) => {
  if ((event as PageTransitionEvent).persisted === true) {
    requestSettings("pageshow");
  }
});

// Safari: the user changes settings in the GeoSpoof app, and coming back to
// Safari loads nothing and switches no tab, so the background isn't told. The
// page asks when it's returned to, and the background adopts the app's settings
// before answering. Two events, because on a Mac Safari's window can stay
// visible while the app is used, and only its focus changes. A page can
// dispatch both, so requests are at least this far apart.
const RETURN_REQUEST_GAP_MS = 1000;
// The top frame only: the background sends a change it adopts to every frame,
// and a page with many frames would otherwise ask once from each.
if (__SAFARI__ && isTopFrame()) {
  const onReturn = (): void => {
    if (document.visibilityState !== "visible") return;
    if (now() - settingsRequestedAt < RETURN_REQUEST_GAP_MS) return;
    requestSettings("return");
  };
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener("focus", onReturn);
}

// A page Chrome prerenders gets its settings while hidden, and its subframes
// are judged by the page being left (Known Limitation 14). Ask again when it's
// shown. `document.prerendering` is Chrome-only and undefined elsewhere, so
// nothing is registered there.
if ((document as Document & { prerendering?: boolean }).prerendering === true) {
  document.addEventListener(
    "prerenderingchange",
    () => {
      prerenderHold = null;
      requestSettings("prerenderingchange");
    },
    { once: true }
  );
}

// A subframe starts with the payload its same-origin parent applied, before
// any of its page's scripts (`frame-adoption.ts`); its own request follows,
// whatever adoption found.
if (!isTopFrame()) {
  try {
    const adopted: AppliedDelivery<ReceivedSettings> | null = parentDelivery(window);
    if (adopted && acceptDelivery(adopted.revision, "the parent's payload")) {
      applySettings(
        { ...adopted.settings, revision: adopted.revision },
        "Adopted the parent's settings:"
      );
      adoptedAtStart = true;
      if ((document as Document & { prerendering?: boolean }).prerendering === true) {
        prerenderHold = readRevision(adopted.revision) ?? -1;
      }
      // The zone, language and WebRTC flag go over the seed channel too, which
      // applies before any page code: also inside the insertion that made this
      // frame. Queued for an injected script that isn't listening yet (WebKit).
      if (names) {
        const isolated = globalThis as Record<string, unknown>;
        const queue = Array.isArray(isolated[SEED_QUEUE_KEY])
          ? (isolated[SEED_QUEUE_KEY] as unknown[])
          : [];
        isolated[SEED_QUEUE_KEY] = queue;
        for (const message of seedMessagesFor(adopted.settings)) {
          queue.push(message);
          window.dispatchEvent(new CustomEvent(names.seed, { detail: message }));
        }
      }
      updateInjectedScript();
    }
  } catch (error: unknown) {
    logger.debug("Adopting the parent's payload failed; waiting for this frame's own", error);
  }
}

// Request initial settings on load
logger.info("Content script loaded, requesting initial settings");
requestSettings("load");
