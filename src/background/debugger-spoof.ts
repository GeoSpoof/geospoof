/**
 * Browser-level TIMEZONE spoofing via the Chrome DevTools Protocol
 * (`chrome.debugger`).
 *
 * This is the Chromium-only alternative to the page-world content-script
 * timezone overrides. Instead of patching Date/Intl from inside each page, it
 * attaches the `chrome.debugger` client to every in-scope http/https tab and
 * drives `Emulation.setTimezoneOverride`, which sets the zone for Date and Intl
 * in the tab's renderer process: the page, its same-process frames, and the
 * workers there (incl. URL/module workers), which the Chromium content-script
 * path can't reach (no `webRequest.filterResponseData` on Chromium MV3). A
 * cross-site iframe runs in its own process, so it gets its own child session
 * (`Target.setAutoAttach`, see `debugger-sessions.ts`) that sets the zone
 * there as soon as it attaches (its first scripts can run before that). Applied on `webNavigation.onBeforeNavigate` (or the
 * `tabs.onUpdated` fallback), which narrows the cold-start race but doesn't
 * close it: the calls are asynchronous (Known Limitations 3 and 15 in
 * docs/API.md).
 *
 * SCOPE: geolocation is deliberately NOT handled here. CDP can only spoof
 * geolocation by setting an override behind the normal permission flow, which
 * races the page's first `getCurrentPosition` (a grant has to land before the
 * call) — so it can't guarantee the prompt-free behaviour users expect. The
 * content-script injection *replaces* `getCurrentPosition`, so it's reliably
 * prompt-free, race-free, and already per-tab scope-aware. Therefore, even in
 * debugger mode, geolocation stays on the injected path. The payload still
 * carries each page's zone, flagged `engineTimezone`: a frame keeps native
 * Date/Intl where its engine already reports that zone and installs the
 * injected timezone overrides where it doesn't (see `page-payload.ts`). The
 * cost is Chrome's persistent "GeoSpoof started debugging this browser" bar, so
 * the feature is strictly opt-in (`Settings.debuggerModeEnabled`).
 *
 * MV3 design notes:
 *   - Settings are read fresh from storage in every event handler, and
 *     `chrome.debugger.getTargets()` is the source of truth for which tabs are
 *     attached. The only memory is the {@link TabSessionTracker}: which tabs we
 *     hold, the zone each was set to, their child sessions, and each tab's
 *     newest reconcile. Every navigation, settings change and teardown starts
 *     a reconcile when its event arrives, and an older one sends nothing once
 *     a newer one has started, so the newest is the last to write. Each page
 *     delivery also records its settings revision for the tab
 *     (`beforePageDelivery`), and a reconcile that read older settings sends
 *     that tab nothing that would set another zone. An attached
 *     debugger session keeps the service worker alive (Chrome 118+), and after
 *     a forced restart a held tab's children are rediscovered
 *     (`ensureChildAutoAttach`).
 *   - Listeners are registered at the top level (see `installDebuggerWatchers`,
 *     called from `index.ts` alongside `installResyncWatchers`) so they
 *     re-bind on every SW respawn.
 *
 * Entirely guarded by `__CHROMIUM__` (compiled out of Firefox/Safari) and by
 * the presence of `chrome.debugger` (the `debugger` permission is declared
 * required on the Chromium build, so it's present there).
 */

import type { Tabs } from "webextension-polyfill";
import { zoneThisEngineHas } from "./engine-zone";
import type { Settings } from "@/shared/types/settings";
import { computeEffectiveSiteLocations } from "@/shared/utils/scope";
import { resolveSiteSettings } from "@/shared/utils/site-locations";
import { chromiumMajorFromUserAgent } from "@/shared/native-offset-precision";
import { readRevision } from "@/shared/settings-revision";
import { loadSettingsOrThrow } from "./settings";
import { isRestrictedUrl, sendSettingsToTab } from "./tabs";
import {
  TabSessionTracker,
  createDebuggerEventHandler,
  holdTab,
  onTopFrame,
  reconcileTab,
  revertAndDetachTab,
  type HoldOptions,
  type TabPlan,
} from "./debugger-sessions";
import { createLogger } from "@/shared/utils/debug-logger";
import { currentSiteGroups } from "./site-groups-store";

const logger = createLogger("BG");

/** CDP version string passed to chrome.debugger.attach. */
const PROTOCOL_VERSION = "1.3";

/**
 * The tabs we hold a session on, and their child sessions. Pure, so Firefox
 * and Safari builds, where nothing reads it, drop it.
 */
const tracker = /* @__PURE__ */ new TabSessionTracker();

/** Flat child sessions (`sendCommand` with a `sessionId`) need Chrome 125+. */
function childSessionsSupported(): boolean {
  return (chromiumMajorFromUserAgent(navigator.userAgent) ?? 0) >= 125;
}

function holdOptions(): HoldOptions {
  return { protocolVersion: PROTOCOL_VERSION, childSessions: childSessionsSupported() };
}

/** Resolved override values for one tab. */
interface Overrides {
  timezoneId: string;
}

/** Top-level listeners installed once per service-worker lifetime. */
let watchersInstalled = false;

/**
 * Whether the `webNavigation.onBeforeNavigate` listener is actually bound. This
 * is NOT the same as `chrome.webNavigation` merely existing: the permission can
 * be granted at runtime *after* the SW started (so the namespace appears but
 * our listener was never added). The `tabs.onUpdated` fallback gates on this
 * flag so exactly one early-attach path is ever live.
 */
let webNavRegistered = false;

/**
 * Browser-level timezone spoofing runs only with the mode on, protection on,
 * and some timezone to apply: the main one or a site location's. (Geolocation
 * is handled by the injected path, so it doesn't gate this.)
 */
function shouldSpoof(settings: Settings): boolean {
  return (
    __CHROMIUM__ &&
    settings.debuggerModeEnabled &&
    settings.enabled &&
    (settings.timezone != null ||
      computeEffectiveSiteLocations(settings.siteLocations, settings.proFeaturesBlocked).length > 0)
  );
}

function isSpoofableTabUrl(url: string | undefined): boolean {
  return !!url && (url.startsWith("http://") || url.startsWith("https://"));
}

/**
 * The CDP overrides for one tab, or null when the tab shouldn't be held. Pure.
 *
 * Honours the same per-site resolution the content-script payload uses, so
 * debugger mode agrees with injection mode: a denylisted site is never
 * attached, an allowlisted-only site is the only one attached, and a site
 * location's page gets that site's zone. Null for non-http(s) URLs, out-of-scope
 * tabs, and tabs with no zone to apply.
 */
export function buildOverridesForTab(
  settings: Settings,
  url: string | undefined
): Overrides | null {
  if (!isSpoofableTabUrl(url)) return null;
  const r = resolveSiteSettings(settings, url, isRestrictedUrl, currentSiteGroups());
  if (!r.enabled || !r.settings.timezone) return null;
  return { timezoneId: zoneThisEngineHas(r.settings.timezone).identifier };
}

/**
 * What `settings` make Engine-level spoofing set on a tab showing `url`: the
 * zone (null to revert and detach) and the settings revision. Pure.
 */
function planForTab(settings: Settings, url: string | undefined): TabPlan {
  return {
    revision: readRevision(settings.revision),
    zone: shouldSpoof(settings) ? (buildOverridesForTab(settings, url)?.timezoneId ?? null) : null,
  };
}

/**
 * Call just before a page payload built from `settings` for the top-level
 * page `pageUrl` goes to tab `tabId` (a push, or a content script's
 * GET_SETTINGS reply). Each frame keeps native Date/Intl when its engine
 * already reports the payload's zone, so once a tab's page is sent newer
 * settings, a reconcile that read older ones sends the tab nothing that
 * would set another zone, and this waits (at most
 * `DELIVERY_WAIT_TIMEOUT_MS`) for such commands already in flight to it, so
 * the frames check their engine after those land. Ordered by #205's settings
 * revision. Resolves the payload's `engineTimezoneSettled`: false when such a
 * command is still in flight at the bound, so no frame keeps native Date/Intl
 * on this delivery (the command can still move the engine to the older zone
 * under it). True off Chromium. Never rejects.
 */
export function beforePageDelivery(
  tabId: number,
  settings: Settings,
  pageUrl: string | undefined
): Promise<boolean> {
  if (!__CHROMIUM__) return Promise.resolve(true);
  return tracker.deliver(tabId, planForTab(settings, pageUrl));
}

/**
 * Ensure we hold `tabId`, then apply the override to its root session and its
 * child sessions (`holdTab`), as the settings sync's reconcile `generation`
 * of the tab, from settings `revision`. Nothing is sent if a reconcile of the
 * tab started after the sync did (a navigation while the sync listed the
 * tabs): that one decides the tab. Nor is anything sent, or the tab claimed,
 * once its page has been sent newer settings with another zone. A tab we
 * already hold isn't attached again. If the tab can't be attached (it shows
 * another extension's frame, a restricted target) the apply fails harmlessly
 * and the page falls back to the injected timezone. A successful root apply
 * marks the tab held and turns on child auto-attach for its cross-site
 * iframes. Never throws.
 */
async function attachAndApplyTab(
  tabId: number,
  overrides: Overrides,
  generation: number,
  revision: number | undefined
): Promise<void> {
  const dbg = chrome.debugger;
  const zone = overrides.timezoneId;
  if (!dbg || !tracker.allows(tabId, { revision, zone }) || !tracker.claim(tabId, generation)) {
    return;
  }
  await holdTab(dbg, tracker, tabId, zone, generation, holdOptions(), revision);
}

/**
 * The zone a child session of `tabId` gets: the tab's committed top-level
 * page's, from fresh settings, so a frame follows its page, with those
 * settings' revision. A null zone when the tab shouldn't be spoofed. Rejects
 * when the settings can't be read; the child then gets no zone from this
 * lookup.
 */
async function zoneForTab(tabId: number): Promise<TabPlan> {
  const settings = await loadSettingsOrThrow();
  if (!shouldSpoof(settings)) return planForTab(settings, undefined);
  const tab = await browser.tabs.get(tabId);
  return planForTab(settings, tab.url);
}

/**
 * Start reconciling one tab now, in event order, and return the step that
 * finishes it for `url`: read settings fresh, then attach+apply if in scope,
 * else detach (out of scope, spoofing off, no zone here, so no stale session
 * is left on a tab that navigated from an allowlisted page away). If the
 * settings can't be read, nothing is sent: a failed read isn't "spoofing
 * off", so the tab keeps its session and zone. Call it
 * synchronously in the event listener, before any await: a reconcile claimed
 * later supersedes this one even if this one's lookups finish last.
 *
 * Exported so the navigation handler can reconcile a tab on a same-document
 * (History API) navigation, which fires no network request and therefore no
 * `onBeforeNavigate`, so a CDP-spoofed tab would otherwise go stale when an
 * in-page route crosses a scope boundary (Req 11).
 */
export function claimTab(tabId: number): (url: string | undefined) => Promise<void> {
  const generation = tracker.begin(tabId);
  return async (url) => {
    const dbg = chrome.debugger;
    if (!dbg) return;
    await reconcileTab(
      dbg,
      tracker,
      tabId,
      generation,
      async () => planForTab(await loadSettingsOrThrow(), url),
      holdOptions()
    );
  };
}

/** Reconcile one tab for `url` (see {@link claimTab}). */
function ensureTabSpoofed(tabId: number, url: string | undefined): Promise<void> {
  return claimTab(tabId)(url);
}

/**
 * Revert our timezone override on one tab (its child sessions first) so it
 * reads the real zone live, then detach, as the settings sync's reconcile
 * `generation` of the tab, from settings `revision`, unless a reconcile of
 * the tab started after the sync did or its page has been sent newer
 * settings that give it a zone. We clear explicitly (empty timezoneId
 * disables the override) rather than relying on detach's implicit teardown,
 * which doesn't reliably revert `Emulation.setTimezoneOverride` on the
 * already-loaded document. Best-effort; never throws.
 */
async function detachTab(
  tabId: number,
  generation: number,
  revision: number | undefined
): Promise<void> {
  const dbg = chrome.debugger;
  if (
    !dbg ||
    !tracker.allows(tabId, { revision, zone: null }) ||
    !tracker.claim(tabId, generation)
  ) {
    return;
  }
  await revertAndDetachTab(dbg, tracker, tabId, generation, revision);
}

/**
 * Clear the timezone override on, and detach from, every page target we hold,
 * as the settings sync's reconcile `generation`, from settings `revision`.
 */
async function detachAll(generation: number, revision: number | undefined): Promise<void> {
  const dbg = chrome.debugger;
  if (!dbg) return;

  let targets: ChromeDebugger.TargetInfo[] = [];
  try {
    targets = await dbg.getTargets();
  } catch (error) {
    logger.debug("getTargets failed during detachAll:", error);
    return;
  }

  const attached = targets.filter((t) => t.type === "page" && t.tabId != null && t.attached);
  await Promise.allSettled(attached.map((t) => detachTab(t.tabId!, generation, revision)));
}

/**
 * Reconcile the live debugger state with the current settings. Idempotent — the
 * single entry point to call after any settings change that could affect
 * browser-level spoofing (mode toggle, protection toggle, location/timezone
 * change, VPN sync) and on background startup.
 *
 * Active → attach to every in-scope open tab and (re)apply the timezone
 * override. Inactive → detach everything. No-op on non-Chromium builds.
 *
 * The sync is one reconcile of every tab it reaches, ordered by when it was
 * called, not by when `getTargets()` answers: a navigation or a later sync
 * that starts meanwhile keeps the tabs it reaches, so this sync's older URL
 * snapshot can't be the last to write.
 *
 * `saved` is what the caller just saved or loaded, and is only checked for the
 * warning below. What the sync applies is read from storage after it has taken
 * its place in that order: callers reach here after awaiting a broadcast, a
 * badge update or an injection pass, so an older change's caller can arrive
 * after a newer one's sync. It then applies the newer settings again, not its
 * own older snapshot. If that read fails, the sync sends nothing: a failed
 * read isn't "spoofing off", so every session keeps its zone, and the next
 * settings change or navigation reconciles it.
 */
export async function syncDebuggerSpoofing(saved: Settings): Promise<void> {
  if (!__CHROMIUM__) return;

  const dbg = chrome.debugger;
  if (!dbg) {
    if (shouldSpoof(saved)) {
      // Mode is on but the `debugger` API isn't available (permission revoked
      // from chrome://extensions, or a non-Chromium engine reaching here).
      logger.warn("[debugger] mode enabled but chrome.debugger is unavailable; skipping");
    }
    return;
  }

  // Taken before the first await (see the ordering note above). The settings
  // are read after it, so a sync that takes a later generation reads every
  // change saved before it started.
  const generation = tracker.reserve();
  let settings: Settings;
  try {
    settings = await loadSettingsOrThrow();
  } catch (error) {
    logger.warn("[debugger] couldn't read the settings; leaving the sessions as they are:", error);
    return;
  }

  const revision = readRevision(settings.revision);

  if (!shouldSpoof(settings)) {
    await detachAll(generation, revision);
    return;
  }

  let targets: ChromeDebugger.TargetInfo[] = [];
  try {
    targets = await dbg.getTargets();
  } catch (error) {
    logger.warn("[debugger] getTargets failed; cannot apply debugger spoofing:", error);
    return;
  }

  const pageTargets = targets.filter((t) => t.type === "page" && t.tabId != null);
  // Each tab gets its own overrides (a site location's page has its own zone).
  const planned = pageTargets.map((t) => ({
    target: t,
    overrides: buildOverridesForTab(settings, t.url),
  }));
  const apply = planned.filter((p) => p.overrides !== null);
  // Tabs we currently hold that fell out of scope (e.g. scope just changed) must
  // be released so an excluded site isn't left spoofed.
  const staleAttached = planned.filter((p) => p.overrides === null && p.target.attached);

  logger.info("[debugger] applying browser-level timezone spoofing", {
    apply: apply.length,
    detach: staleAttached.length,
  });

  await Promise.allSettled([
    ...apply.map((p) => attachAndApplyTab(p.target.tabId!, p.overrides!, generation, revision)),
    ...staleAttached.map((p) => detachTab(p.target.tabId!, generation, revision)),
  ]);
}

/**
 * React to a debug session ending, whatever the reason. A session can end on
 * a page that stays open: the user cancelled Chrome's debugging bar
 * (`canceled_by_user`), or another extension's frame appeared in the page and
 * Chrome ended the session (`target_closed`, with the tab still open). The
 * tab's engine override may or may not stay on the loaded document, so
 * `resend` sends the tab's payload again if the tab still exists: each frame
 * re-checks whether its engine still reports the page's zone and falls back
 * to the injected overrides if it doesn't. It doesn't re-attach: re-spawning
 * the bar the user just dismissed would be hostile, and Chrome refuses while
 * the other extension's frame is shown. Never throws.
 */
export async function handleDebuggerDetach(
  tabId: number | undefined,
  resend: (tabId: number) => Promise<void>
): Promise<void> {
  if (tabId == null) return;
  try {
    await resend(tabId);
  } catch (error) {
    logger.debug(`re-sending tab ${tabId}'s settings after its session ended failed:`, error);
  }
}

/**
 * Send one tab its current payload; nothing if the tab has closed. Rejects
 * when the settings can't be read, so the defaults are never sent as the
 * tab's settings.
 */
async function resendTabPayload(tabId: number): Promise<void> {
  let tab: Tabs.Tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    return; // the tab closed
  }
  const settings = await loadSettingsOrThrow();
  await sendSettingsToTab(tab, settings);
}

// --- Top-level listeners (MV3: registered synchronously, re-bind on respawn) ---

/**
 * A debug session ended (tab closed, DevTools opened, user dismissed the bar,
 * another extension's frame appeared in the page). When the user dismissed
 * the bar, a reconcile of the tab in flight stops here too, so a command of
 * it that fails now can't attach again and bring the bar back. Otherwise
 * (`target_closed`) a reconcile in flight may attach again: it belongs to a
 * navigation under way, and on a page with another extension's frame that
 * attach, on the new document, is what sets its zone.
 */
function onDebuggerDetach(
  source: ChromeDebugger.Debuggee,
  reason: ChromeDebugger.DetachReason
): void {
  logger.debug(`debugger detached from tab ${source.tabId ?? "?"} (${reason})`);
  if (source.tabId != null) {
    if (reason === "canceled_by_user") tracker.endSession(source.tabId);
    else tracker.clearTab(source.tabId);
  }
  void handleDebuggerDetach(source.tabId, resendTabPayload);
}

/**
 * Fired before a navigation's network request — the earliest hook, though an
 * override sent now doesn't reach a cross-site document before its first
 * scripts (Known Limitation 15). Top-level frames only (bound through
 * `onTopFrame`). Requires the optional `webNavigation` permission (the popup
 * requests it when the mode is enabled); absent that, `onTabUpdated` is the
 * fallback.
 */
function onBeforeNavigate(details: ChromeWebNavigation.OnBeforeNavigateDetails): void {
  void ensureTabSpoofed(details.tabId, details.url);
}

/**
 * A top-level navigation committed: re-apply for the URL that actually
 * committed. `onBeforeNavigate` fires once per navigation with the first URL,
 * so after a cross-site redirect the tab would otherwise keep the pre-redirect
 * URL's zone.
 */
function onCommitted(details: ChromeWebNavigation.OnCommittedDetails): void {
  void ensureTabSpoofed(details.tabId, details.url);
}

/**
 * A top-level navigation failed or became a download / 204, so the page that
 * was showing stays. `onBeforeNavigate` already switched the tab to the
 * abandoned URL's zone; switch it back to the page's.
 */
function onErrorOccurred(details: ChromeWebNavigation.OnErrorOccurredDetails): void {
  // Claimed before the tab lookup, so a navigation that starts meanwhile wins.
  const reconcile = claimTab(details.tabId);
  void browser.tabs.get(details.tabId).then(
    (tab) => reconcile(tab.url),
    () => undefined // the tab closed
  );
}

/**
 * Fallback attach path used only when `onBeforeNavigate` isn't bound (i.e. the
 * `webNavigation` permission hasn't been granted). Later than onBeforeNavigate,
 * so a brand-new tab's first page can briefly race, but once attached the
 * override persists.
 */
function onTabUpdated(
  tabId: number,
  changeInfo: Tabs.OnUpdatedChangeInfoType,
  tab: Tabs.Tab
): void {
  if (webNavRegistered) return; // onBeforeNavigate is handling early attach
  if (changeInfo.status !== "loading") return;
  void ensureTabSpoofed(tabId, tab.url);
}

/**
 * Bind `onBeforeNavigate` if the `webNavigation` permission is held and we
 * haven't already. Idempotent. Called at install time AND from
 * `permissions.onAdded`, because the permission is optional and is typically
 * granted at runtime (when the user enables debugger mode) — after the SW has
 * already started. Without the runtime path the listener would stay unbound
 * until the next SW respawn, silently leaving the cold-start race open.
 */
function registerWebNavigationListener(): void {
  if (webNavRegistered) return;
  const nav = chrome.webNavigation;
  if (nav?.onBeforeNavigate) {
    nav.onBeforeNavigate.addListener(onTopFrame(onBeforeNavigate));
    nav.onCommitted?.addListener(onTopFrame(onCommitted));
    nav.onErrorOccurred?.addListener(onTopFrame(onErrorOccurred));
    webNavRegistered = true;
    logger.debug("[debugger] webNavigation listeners bound");
  }
}

/** Minimal shape of `browser.permissions.onAdded` (absent from the FF polyfill types we use). */
interface PermissionsOnAdded {
  onAdded?: { addListener: (cb: (p: { permissions?: string[] }) => void) => void };
}

/**
 * Register the debugger-spoofing listeners at the top level so they survive MV3
 * service-worker respawns. Idempotent within a worker lifetime; safe to call on
 * every (re)spawn. No-op on non-Chromium builds.
 */
export function installDebuggerWatchers(): void {
  if (!__CHROMIUM__) return;
  if (watchersInstalled) return;
  watchersInstalled = true;

  if (chrome.debugger) {
    chrome.debugger.onDetach.addListener(onDebuggerDetach);
    // Child sessions for cross-site iframes (Target.attachedToTarget / detachedFromTarget).
    chrome.debugger.onEvent.addListener(
      createDebuggerEventHandler({ dbg: chrome.debugger, tracker, zoneForTab })
    );
  }

  // Bind onBeforeNavigate now if webNavigation is already granted (e.g. on a SW
  // respawn after the user opted in on a previous run).
  registerWebNavigationListener();

  // …and bind it the instant webNavigation is granted at runtime, so enabling
  // debugger mode takes full effect without waiting for a SW restart.
  const perms = (browser as unknown as { permissions?: PermissionsOnAdded }).permissions;
  perms?.onAdded?.addListener((p) => {
    if (p?.permissions?.includes("webNavigation")) registerWebNavigationListener();
  });

  // Always register the fallback; it self-gates via `webNavRegistered`.
  browser.tabs.onUpdated.addListener(onTabUpdated);
}
