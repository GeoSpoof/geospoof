/**
 * Firefox-only `webRequest.filterResponseData` worker script patcher.
 *
 * ## Problem
 *
 * Content scripts cannot inject into Web Worker, SharedWorker, or
 * ServiceWorker contexts. The content-script-level worker-patching
 * module wraps `new Worker(url)` for inline (blob / data) workers by
 * prepending a bootstrap, but URL-based workers, module workers, and
 * service workers all need bytes intercepted at the network layer.
 *
 * ## Solution
 *
 * Firefox still exposes `webRequest.filterResponseData` in MV3, a
 * Chromium-discontinued API that lets an extension pipe the raw bytes
 * of an HTTP response through a transformation. We use it to prepend
 * the timezone spoofing payload to any worker script response, leaving
 * the URL / origin / CSP / import-resolution behaviour untouched — from
 * the browser's perspective nothing unusual happened, it just fetched
 * a script that happens to contain our payload at the top.
 *
 * ## How we identify worker scripts
 *
 * Firefox reports ALL worker script loads (dedicated, shared, service,
 * classic, module) under `details.type === "script"` — the same bucket
 * as every `<script src="...">` on the page. Blindly patching every
 * script would obviously break the web.
 *
 * The reliable distinguisher is the `Sec-Fetch-Dest` HTTP request
 * header, which the browser sets according to the Fetch spec:
 *
 *   - `Sec-Fetch-Dest: worker`        — `new Worker(url)` (classic or module)
 *   - `Sec-Fetch-Dest: sharedworker`  — `new SharedWorker(url)`
 *   - `Sec-Fetch-Dest: serviceworker` — `navigator.serviceWorker.register(url)`
 *   - `Sec-Fetch-Dest: script`        — plain `<script src="...">` tags
 *
 * Headers are available in `onBeforeSendHeaders`, which fires before the
 * request hits the network, so a request is classified before any response
 * arrives.
 *
 * ## Two-stage flow
 *
 *   1. `onBeforeSendHeaders` — read `Sec-Fetch-Dest` and record a worker
 *      request (worker / sharedworker) the page's settings patch, keyed by
 *      `requestId`, with the page it's for. Falls back to the URL allowlist
 *      (populated by the content-script `ANNOUNCE_WORKER_FETCH` handshake)
 *      when the header is absent — defensive belt-and-braces.
 *
 *   2. `onHeadersReceived` — for a recorded request whose response is one
 *      Firefox runs as a worker script (a 2xx with a JavaScript MIME type),
 *      attach the `filterResponseData` filter: buffer the body, then emit
 *      payload + body + close at `onstop`. A redirect or a `304` keeps the
 *      record for the response that follows (the cached `200` Firefox reports
 *      after a `304`). Every other response gets no filter, so Firefox handles
 *      it exactly as it would without the extension: it refuses a worker
 *      script of another type with an `error` event, which a filter attached
 *      earlier kept from ever arriving, and a `<script>` never gets a filter,
 *      so its own checks (`X-Content-Type-Options: nosniff`) apply as usual.
 *
 * ## Why this replaced the announce-only approach
 *
 * The old design was handshake-only: the injected script fires a
 * CustomEvent → content script → `browser.runtime.sendMessage` →
 * background adds URL to a short-lived allowlist → listener checks
 * allowlist. On a cold MV3 background (post-idle or just-woken), the
 * round-trip could take 50-500ms — and meanwhile `onBeforeRequest`
 * fired synchronously from the worker constructor, found an empty
 * allowlist, and passed the URL through unpatched. Classic race.
 *
 * Moving the signal into `Sec-Fetch-Dest` eliminates the race: the
 * header arrives in the same I/O flow as the request itself, so
 * there's nothing to race against. The allowlist stays in place as
 * a fallback for engines / edge cases where `Sec-Fetch-Dest` is
 * missing (e.g. proxied requests, some redirects).
 *
 * ## Scope of URLs we touch
 *
 * Every http(s) request with `type: "script"` is classified; a filter is
 * attached only to the worker script responses we patch. Buffer memory is
 * released at `onstop`.
 *
 * ## Limitations
 *
 *   1. **Subresource Integrity** — Sites that ship `integrity="sha384-..."`
 *      on their worker scripts will fail the hash check after our
 *      modification. The browser refuses to load the worker and the
 *      site's worker-dependent functionality stops working. We catch
 *      the filter-pipeline error in our `onerror` handler and call
 *      `disconnect()` so the original unmodified response falls
 *      through; the site works, the leak remains on that origin.
 *
 *   2. **ServiceWorker persistence** — The browser caches the modified
 *      bytes as the registered SW script. Once registered, it continues
 *      running with our payload until the site updates the script
 *      (byte comparison triggers reinstall, which re-pipes through our
 *      filter) or the user clears site data. Disabling the extension
 *      does not retroactively un-patch already-installed SWs.
 *
 *   3. **Feature detection** — `filterResponseData` may not exist on
 *      every engine. We feature-detect at listener install time and
 *      silently no-op if the API is absent. This also covers Chrome
 *      (polyfill returns undefined), Safari (not implemented), and
 *      future Firefox policy changes.
 *
 *   4. **Source maps** — Prepending shifts line numbers, so dev tools
 *      will show wrong positions when debugging an affected worker.
 *      Doesn't affect end-users, visible to devs only.
 *
 *   5. **Full-response buffering for patched scripts** — We hold the
 *      entire body in memory before writing it back out, because the
 *      payload has to come first. Worker scripts are usually small
 *      (< 1 MB) so the RSS hit is bounded. Every other script gets no
 *      filter at all.
 */

import type { Settings } from "@/shared/types/settings";
import { withZoneThisEngineHas } from "./engine-zone";
import { buildStandaloneWorkerPayload } from "@/shared/worker-payload";
import {
  decideNativeFractionalOffset,
  engineFamilyFromBuild,
  nativeDateSurfaceOf,
} from "@/shared/native-offset-precision";
import { resolvePageLocale } from "@/shared/locale/resolver";
import { loadSettings } from "./settings";
import { isRestrictedUrl } from "./tabs";
import { computeEffectiveEnabled, computeEffectiveSiteLocations } from "@/shared/utils/scope";
import { resolveSiteSettings } from "@/shared/utils/site-locations";
import { createLogger } from "@/shared/utils/debug-logger";
import { isOlderRevision, readRevision } from "@/shared/settings-revision";
import { currentSiteGroups } from "./site-groups-store";
import { isJavaScriptMimeType } from "@/shared/js-mime";
import { usesStrict } from "@/shared/use-strict";

const logger = createLogger("BG");

/**
 * Firefox's `webRequest.filterResponseData` returns a `StreamFilter`
 * object. The `browser` polyfill's types mark this API as Firefox-only
 * so we declare a minimal interface to avoid type errors on other
 * build targets.
 */
interface StreamFilter {
  ondata: ((event: { data: ArrayBuffer }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  write(data: ArrayBuffer | Uint8Array): void;
  close(): void;
  disconnect(): void;
  error?: string;
}

/**
 * HTTP request headers as reported by webRequest. Names are case-
 * insensitive per the HTTP spec but Firefox preserves whatever case
 * the browser emitted, so consumers lowercase before comparing.
 */
interface HttpHeader {
  name: string;
  value?: string;
  binaryValue?: number[];
}

/** Shape of `browser.webRequest` that we touch. */
interface WebRequestWithFilter {
  filterResponseData?: (requestId: string) => StreamFilter;
  onBeforeSendHeaders?: {
    addListener: (
      listener: (details: WebRequestDetailsWithHeaders) => void,
      filter: { urls: string[]; types: string[] },
      extraInfoSpec?: string[]
    ) => void;
    removeListener: (listener: (details: WebRequestDetailsWithHeaders) => void) => void;
  };
  onHeadersReceived?: {
    addListener: (
      listener: (details: WebResponseDetails) => void,
      filter: { urls: string[]; types: string[] },
      extraInfoSpec?: string[]
    ) => void;
    removeListener: (listener: (details: WebResponseDetails) => void) => void;
  };
  onErrorOccurred?: {
    addListener: (
      listener: (details: WebRequestDetails) => void,
      filter: { urls: string[]; types: string[] }
    ) => void;
    removeListener: (listener: (details: WebRequestDetails) => void) => void;
  };
}

interface WebRequestDetails {
  requestId: string;
  url: string;
  type: string;
  method: string;
  tabId: number;
  frameId: number;
  /**
   * Firefox-only: the URL of the document that initiated the request. For a
   * worker script fetch this is the document that constructed the worker —
   * the reliable origin signal for tab-less SharedWorker requests where
   * `tabId === -1`. Absent on engines without `filterResponseData` (which
   * never reach this code) and on some redirected/proxied requests.
   */
  documentUrl?: string;
  /**
   * Firefox-only: the origin URL that triggered the request. Fallback origin
   * signal when `documentUrl` is absent.
   */
  originUrl?: string;
  /**
   * Firefox-only: the frame hierarchy above the initiating document, from the
   * immediate parent up to the top-level document (last). Empty for a request
   * made by a top-level document.
   */
  frameAncestors?: { url: string; frameId: number }[];
  /**
   * Firefox-only: whether the request and the frames above its initiator are
   * third-party to each other. On a tab-less SharedWorker request Firefox 159
   * reports false when the worker was started by a top-level document or by a
   * frame same-site with its top-level page, and true for a cross-site frame.
   */
  thirdParty?: boolean;
}

interface WebRequestDetailsWithHeaders extends WebRequestDetails {
  requestHeaders?: HttpHeader[];
}
interface WebResponseDetails extends WebRequestDetails {
  statusCode?: number;
  responseHeaders?: HttpHeader[];
}

// ── State ────────────────────────────────────────────────────────────

/**
 * Classification of a script request: "patch" for a worker script the page's
 * settings patch (`Sec-Fetch-Dest` names a worker variant, or the URL was on
 * the announce allowlist), "pass" for anything else, including `<script>`.
 */
type Decision = "patch" | "pass";
/** A worker request classified "patch", waiting for its response's headers. */
interface PendingRequest {
  url: string;
  /**
   * The worker's top-level page (`resolveWorkerPageUrl`), recorded at
   * classification. `onstop` builds the payload against it so a worker on a
   * site-location page gets that site's zone, not the main one.
   */
  pageUrl?: string;
  /**
   * Set when Firefox reported neither a tab nor `frameAncestors` (a
   * SharedWorker), so `pageUrl` is the document that started the worker and
   * may be an embedded frame. Carries the request's `thirdParty` flag for
   * `untiedWorkerKeepsSiteLocation`, which `onstop` consults.
   */
  untied?: { thirdParty: boolean | undefined };
}

/** Worker requests to patch, by requestId, from classification until their response. */
const pending = new Map<string, PendingRequest>();

/**
 * Cache of the current top-level page URL for each open tab, keyed by tabId.
 * Populated by `onTabUpdated` and seeded from existing tabs in
 * `installWorkerRequestFilter`. Read synchronously inside `classifyRequest`
 * to perform the same-origin gate without an async `browser.tabs.get` call.
 * Exported so `messages.ts` can read it for the `ANNOUNCE_WORKER_FETCH` gate.
 */
export const tabPageUrlCache = new Map<number, string>();

/**
 * Whether `tabPageUrlCache` holds every tab open at install. Until then a
 * tab-less SharedWorker gets no site location, because the tab that started it
 * may be missing from the cache (`untiedWorkerKeepsSiteLocation`).
 */
let tabCacheSeeded = false;

let beforeSendHeadersListener: ((details: WebRequestDetailsWithHeaders) => void) | null = null;
let headersReceivedListener: ((details: WebResponseDetails) => void) | null = null;
let errorListener: ((details: WebRequestDetails) => void) | null = null;

/**
 * Cached settings snapshot. Refreshed on every settings change and
 * read synchronously inside the webRequest listeners (listeners
 * can't be async on Firefox). When undefined, the listeners are in
 * their "before-first-load" state and short-circuit to a no-op.
 */
let cachedSettings: Settings | undefined;

/** The settings revision of `cachedSettings`, when it carries one; an older snapshot never replaces it. */
let cachedRevision: number | undefined;

/**
 * Short-lived allowlist of worker script URLs the content script has
 * announced it's about to fetch. Retained as a secondary classifier
 * for requests where `Sec-Fetch-Dest` is missing for any reason
 * (some proxy configurations, historical Firefox edge cases).
 *
 * Entries auto-expire after ALLOWLIST_TTL_MS so a stale entry can
 * never match an unrelated future request.
 */
const ALLOWLIST_TTL_MS = 10_000;
const workerUrlAllowlist = new Map<string, number>();

/**
 * Add a URL to the worker-script allowlist. Called by the message
 * handler when the content script announces `new Worker(url)` or
 * `navigator.serviceWorker.register(url)`.
 */
export function allowlistWorkerUrl(url: string): void {
  workerUrlAllowlist.set(url, Date.now() + ALLOWLIST_TTL_MS);
  // Opportunistic cleanup of expired entries so the map doesn't grow
  // unbounded on long-lived tabs that spawn many workers.
  if (workerUrlAllowlist.size > 128) {
    const now = Date.now();
    for (const [u, expiry] of workerUrlAllowlist) {
      if (expiry < now) workerUrlAllowlist.delete(u);
    }
  }
}

/**
 * Check whether a URL is currently on the allowlist. Does NOT remove
 * the entry on match — service workers can be re-fetched by the
 * browser's update-check cycle and need the same ruling applied,
 * and module workers can trigger multiple sub-requests under the
 * same parent announce.
 */
function isAllowlisted(url: string): boolean {
  const expiry = workerUrlAllowlist.get(url);
  if (!expiry) return false;
  if (expiry < Date.now()) {
    workerUrlAllowlist.delete(url);
    return false;
  }
  return true;
}

/**
 * Update the cached settings snapshot that the listeners read.
 * Called from background/tabs.ts → broadcastSettingsToTabs on every
 * settings change, from the initialize() path at startup, and by the
 * install-time prime. A snapshot whose settings revision is older than the
 * cached one is ignored, so a caller that loaded settings before a write can't
 * put them back after the write's broadcast.
 */
export function updateWorkerFilterSettings(settings: Settings): void {
  const r = readRevision(settings.revision);
  if (isOlderRevision(r, cachedRevision)) {
    logger.debug(`[worker-filter] kept settings revision ${cachedRevision} over older ${r}`);
    return;
  }
  cachedSettings = settings;
  if (r !== undefined) cachedRevision = r;
}

/** The cached settings snapshot, or undefined until it is primed (`xslt-request-filter.ts`). */
export function currentWorkerFilterSettings(): Settings | undefined {
  return cachedSettings;
}

/** Test seam: forget the cached settings snapshot and its revision. */
export function _resetWorkerFilterSettingsForTest(): void {
  cachedSettings = undefined;
  cachedRevision = undefined;
}

/**
 * Whether any timezone could apply to a worker: the main one, or an effective
 * site location's. Lets the attach short-circuit skip work when neither
 * exists, without missing a site-location page whose main location is unset.
 */
export function hasWorkerTimezoneSource(settings: Settings): boolean {
  return (
    !!settings.timezone?.identifier ||
    computeEffectiveSiteLocations(settings.siteLocations, settings.proFeaturesBlocked).length > 0
  );
}

let cachedFractionalOffset: boolean | undefined;

/**
 * Whether native `getTimezoneOffset` keeps the seconds of a pre-standard-time
 * offset. This path builds payloads in the background realm, which has no
 * page decision to forward, so it runs the same probe once on its own `Date`.
 * Same engine and same system zone as the page, so the same answer. The
 * background never overrides `Date`, so the probe reads natives.
 */
function backgroundFractionalOffset(): boolean {
  cachedFractionalOffset ??= decideNativeFractionalOffset(
    nativeDateSurfaceOf(Date),
    engineFamilyFromBuild(),
    () => navigator.userAgent
  );
  return cachedFractionalOffset;
}

/**
 * Build the worker payload for a worker created by the document at `pageUrl`.
 * The timezone and locale come from the same per-site resolution the page
 * payload uses, so a worker and its page agree. Returns "" (leave the script
 * unmodified) when GeoSpoof is off for that page, whatever the classifier
 * decided, or when there is neither a timezone nor a locale to apply.
 * `withoutSiteLocation` keeps the Filters decision and the main location but
 * applies no site location, as `buildPagePayload` does for a page whose
 * top-level URL isn't known.
 */
export function workerPayloadFor(
  settings: Settings,
  pageUrl: string | undefined,
  options: { withoutSiteLocation?: boolean } = {}
): string {
  const resolved = resolveSiteSettings(
    options.withoutSiteLocation === true ? { ...settings, siteLocations: [] } : settings,
    pageUrl,
    isRestrictedUrl,
    currentSiteGroups()
  );
  if (!resolved.enabled) return "";
  // A zone this browser doesn't have never reaches a worker (engine-zone.ts).
  const effective = withZoneThisEngineHas(resolved.settings);
  const identifier = effective.timezone?.identifier;
  // Either axis alone is enough to warrant a payload — a user can spoof a
  // locale with no location (hence no timezone), or a timezone with no locale.
  const locale = resolvePageLocale(
    effective.localeSpoofing,
    identifier ?? null,
    effective.proFeaturesBlocked
  );
  return identifier || locale
    ? // Engine-level Spoofing is Chromium-only, so the zone this Firefox path
      // sees can't change under the worker.
      buildStandaloneWorkerPayload(identifier, locale, backgroundFractionalOffset(), false)
    : "";
}

/**
 * A worker script's body with `payload` in front, as the chunks to write. The
 * page's code keeps what only the very start of a script can hold: a Use
 * Strict Directive (`src/shared/use-strict.ts`) puts one ahead of the
 * payload, and a leading hashbang's `#!` is written as `//`, the same
 * comment. A worker script is decoded as UTF-8, a byte order mark dropped,
 * whatever its headers say. Exported for tests.
 */
export function patchedWorkerBody(payload: string, chunks: readonly Uint8Array[]): Uint8Array[] {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const head = (length: number): Uint8Array => {
    const out = new Uint8Array(Math.min(length, total));
    let at = 0;
    for (const chunk of chunks) {
      if (at >= out.length) break;
      const part = chunk.subarray(0, out.length - at);
      out.set(part, at);
      at += part.length;
    }
    return out;
  };
  const lead = head(5);
  const bom = lead[0] === 0xef && lead[1] === 0xbb && lead[2] === 0xbf ? 3 : 0;
  const skip = lead[bom] === 0x23 && lead[bom + 1] === 0x21 ? bom + 2 : 0;
  let strict = false;
  for (let length = 4096; ; length *= 16) {
    const complete = length >= total;
    const decided = usesStrict(
      new TextDecoder().decode(head(length)),
      (text, i) => text.charCodeAt(i),
      complete
    );
    if (decided !== undefined || complete) {
      strict = decided === true;
      break;
    }
  }
  const out: Uint8Array[] = [
    new TextEncoder().encode((strict ? '"use strict";\n' : "") + payload + (skip ? "//" : "")),
  ];
  let dropped = 0;
  for (const chunk of chunks) {
    if (dropped >= skip) {
      out.push(chunk);
      continue;
    }
    const cut = Math.min(skip - dropped, chunk.length);
    dropped += cut;
    if (cut < chunk.length) out.push(chunk.subarray(cut));
  }
  return out;
}

/**
 * The URL of the document that initiated a request.
 *
 *   - Dedicated / module workers carry the spawning page's tabId, so the
 *     per-tab cache answers directly.
 *   - SharedWorkers are NOT bound to a tab (Firefox reports tabId === -1), so
 *     the cache can't help. Firefox does, however, populate `documentUrl` /
 *     `originUrl` on the request with the document that created the worker.
 *     Using that is race-free — no dependency on the ANNOUNCE_WORKER_FETCH
 *     handshake winning against the worker fetch — and gives a reliable
 *     origin for the same-origin and scope gates.
 */
function resolveInitiatorUrl(details: WebRequestDetails): string | undefined {
  return tabPageUrlCache.get(details.tabId) ?? details.documentUrl ?? details.originUrl;
}

/**
 * The top-level page a worker belongs to, which decides its site location.
 * Like `resolveInitiatorUrl`, except that a SharedWorker started by an
 * embedded frame resolves to the frame's top-level page (the last entry of
 * `frameAncestors`) rather than the frame itself, so the worker gets the same
 * site location as the realm that created it. When Firefox reports neither a
 * tab nor `frameAncestors`, this falls back to the starting document, and
 * `untiedWorkerKeepsSiteLocation` decides whether its site location may apply.
 * Exported for tests.
 */
export function resolveWorkerPageUrl(details: WebRequestDetails): string | undefined {
  return (
    tabPageUrlCache.get(details.tabId) ??
    details.frameAncestors?.at(-1)?.url ??
    details.documentUrl ??
    details.originUrl
  );
}

/** True when Firefox told us the request's top-level page: a known tab, or `frameAncestors`. */
function isTopLevelReported(details: WebRequestDetails): boolean {
  return tabPageUrlCache.has(details.tabId) || Array.isArray(details.frameAncestors);
}

/** Same host, or same registrable domain: never narrower than the browser's same-site. */
function mayBeSameSite(a: string, b: string): boolean {
  let hostA: string;
  let hostB: string;
  try {
    hostA = new URL(a).hostname;
    hostB = new URL(b).hostname;
  } catch {
    return false;
  }
  if (hostA === hostB) return true;
  const domainA = getRegistrableDomain(a);
  return domainA !== null && domainA === getRegistrableDomain(b);
}

/**
 * Whether a worker request with no tab and no `frameAncestors` may take the
 * site location of `initiatorUrl`, the document that started it. Exported for
 * tests.
 *
 * Firefox 159 reports a SharedWorker's script request that way whether the
 * top-level document or an embedded frame started it, so `initiatorUrl` alone
 * could hand a frame's site location to a worker on a page it doesn't match.
 * `thirdParty: false` means the starter is same-site with its top-level page,
 * so that page is one of the open tabs' pages same-site with `initiatorUrl`.
 * The site location applies only when there is at least one such tab and every
 * one of them resolves to the same site location as `initiatorUrl`: then it's
 * right whichever of them started the worker. Otherwise the worker gets the
 * main location (the bootstrap rule: absent, never wrong).
 */
export function untiedWorkerKeepsSiteLocation(
  settings: Settings,
  initiatorUrl: string | undefined,
  thirdParty: boolean | undefined,
  topLevelUrls: Iterable<string>
): boolean {
  if (thirdParty !== false || !initiatorUrl) return false;
  const entryId = (url: string) =>
    resolveSiteSettings(settings, url, isRestrictedUrl, currentSiteGroups()).siteLocation?.id ??
    null;
  const own = entryId(initiatorUrl);
  let candidates = 0;
  for (const url of topLevelUrls) {
    if (!mayBeSameSite(initiatorUrl, url)) continue;
    if (entryId(url) !== own) return false;
    candidates++;
  }
  return candidates > 0;
}

/**
 * Whether a request Firefox ties to no tab and no `frameAncestors` may take
 * the site location of `initiatorUrl`: only once the open tabs are known
 * (`tabCacheSeeded`) and pin it down (`untiedWorkerKeepsSiteLocation`). The
 * worker script filter and the Firefox Accept-Language listener both ask
 * this, so a worker's code and its requests' header resolve the same way.
 */
export function untiedRequestKeepsSiteLocation(
  settings: Settings,
  initiatorUrl: string | undefined,
  thirdParty: boolean | undefined
): boolean {
  return (
    tabCacheSeeded &&
    untiedWorkerKeepsSiteLocation(settings, initiatorUrl, thirdParty, tabPageUrlCache.values())
  );
}

/**
 * Exposed for unit testing only. Calls the internal `classifyRequest`
 * function with the given details so tests can assert classification
 * decisions without going through the full webRequest listener stack.
 *
 * @internal
 */
export function _classifyRequestForTest(details: {
  requestId: string;
  url: string;
  type: string;
  method: string;
  tabId: number;
  frameId: number;
  documentUrl?: string;
  originUrl?: string;
  frameAncestors?: { url: string; frameId: number }[];
  requestHeaders?: { name: string; value?: string }[];
}): Decision {
  return classifyRequest(details);
}

/**
 * Return true when `workerUrl` is same-site as `tabPageUrl`. Used by the
 * `ANNOUNCE_WORKER_FETCH` message handler and the `classifyRequest` origin
 * gate to restrict patching to first-party workers.
 *
 * Two ways to qualify as same-site:
 *   1. Exact same origin (scheme + host + port). This is the fallback that
 *      makes `localhost`, bare IPs, and other single-label hosts work —
 *      `getRegistrableDomain` returns null for those, but a worker loaded
 *      from the page's own origin is unambiguously first-party.
 *   2. Same registrable domain (eTLD+1), so a worker served from a sibling
 *      sub-domain (e.g. `api.example.com` on `app.example.com`) still matches.
 *
 * Returns false when `tabPageUrl` is undefined (unknown tab) or either URL
 * is unparseable.
 */
export function isSameOriginWorker(workerUrl: string, tabPageUrl: string | undefined): boolean {
  if (!tabPageUrl) return false;

  // Exact-origin match: covers localhost / IP / single-label hosts where
  // registrable-domain extraction can't produce a comparable value.
  let workerOrigin: string;
  let pageOrigin: string;
  try {
    workerOrigin = new URL(workerUrl).origin;
    pageOrigin = new URL(tabPageUrl).origin;
  } catch {
    return false;
  }
  if (workerOrigin === pageOrigin && workerOrigin !== "null") return true;

  // Otherwise fall back to same registrable domain (eTLD+1) for sub-domains.
  const workerDomain = getRegistrableDomain(workerUrl);
  const pageDomain = getRegistrableDomain(tabPageUrl);
  return workerDomain !== null && pageDomain !== null && workerDomain === pageDomain;
}

// ── Feature detection ────────────────────────────────────────────────
/**
 * Return true when the current engine exposes the
 * `webRequest.filterResponseData` API. Firefox (all MV3 versions
 * the extension targets) returns true; Chromium and Safari return
 * false and the worker filter becomes a no-op at install time.
 */
export function isWorkerFilterSupported(): boolean {
  try {
    const wr = (browser.webRequest as unknown as WebRequestWithFilter) || {};
    return typeof wr.filterResponseData === "function";
  } catch {
    return false;
  }
}

// ── Classification ───────────────────────────────────────────────────

/**
 * Known two-label eTLDs that need special handling when extracting
 * the registrable domain (eTLD+1). This list covers the most common
 * cases; it is not exhaustive.
 */
const TWO_PART_ETLDS = new Set([
  "co.uk",
  "co.jp",
  "co.nz",
  "co.za",
  "co.in",
  "co.kr",
  "com.au",
  "com.br",
  "com.mx",
  "com.ar",
  "com.sg",
  "com.hk",
  "org.uk",
  "net.au",
  "gov.uk",
  "ac.uk",
  "me.uk",
]);

/**
 * Extract the registrable domain (eTLD+1) from a URL string.
 *
 * Returns `null` for:
 *   - Non-HTTP(S) URLs or invalid URLs
 *   - Bare IPv4 addresses (e.g. `192.168.1.1`)
 *   - IPv6 bracket notation (e.g. `[::1]`)
 *   - Single-label hostnames (e.g. `localhost`)
 *
 * Handles known two-part eTLDs (e.g. `co.uk`, `com.au`) so that
 * `example.co.uk` returns `"example.co.uk"` rather than `"co.uk"`.
 *
 * @example
 *   getRegistrableDomain("https://app.example.com/path") // "example.com"
 *   getRegistrableDomain("https://api.example.co.uk/")   // "example.co.uk"
 *   getRegistrableDomain("https://192.168.1.1/")         // null
 */
export function getRegistrableDomain(url: string): string | null {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  // Reject bare IPv4 addresses and IPv6 bracket notation.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith("[")) return null;

  const parts = hostname.split(".");
  if (parts.length < 2) return null;

  // Check for known two-part eTLD (e.g. "co.uk").
  if (parts.length >= 3) {
    const candidate = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (TWO_PART_ETLDS.has(candidate)) {
      return `${parts[parts.length - 3]}.${candidate}`;
    }
  }
  // Default: last two labels.
  return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
}

/**
 * Worker-like `Sec-Fetch-Dest` values. A request bearing any of
 * these is a worker script load and gets the spoofing payload
 * prepended; anything else is a regular script and passes through.
 */
const WORKER_FETCH_DESTS = new Set(["worker", "sharedworker", "serviceworker"]);

/**
 * Extract the `Sec-Fetch-Dest` value from a headers array. Lowercased
 * comparison for case-insensitive header matching per HTTP spec.
 * Returns null when the header is absent (legacy / proxied requests).
 */
function readSecFetchDest(headers: HttpHeader[] | undefined): string | null {
  if (!headers) return null;
  for (const h of headers) {
    if (h.name.toLowerCase() === "sec-fetch-dest") {
      return (h.value ?? "").toLowerCase();
    }
  }
  return null;
}

/**
 * Decide whether this request should have the spoofing payload
 * prepended. Authoritative signal is `Sec-Fetch-Dest`; the URL
 * allowlist is a fallback for the rare case where the header is
 * stripped or absent.
 *
 * Same-origin gate: only patch workers whose registrable domain
 * (eTLD+1) matches the tab's page origin. Cross-origin workers
 * (e.g. Cloudflare Turnstile, Stripe) are classified as "pass"
 * and left completely unmodified. When the tab's page URL is
 * unknown, defaults to "pass" (safe fallback).
 *
 * Scope gate (Req 11): a candidate "patch" is additionally gated on
 * `computeEffectiveEnabled` for the tab's top-level URL so the filter
 * agrees with the background's per-tab decision. Out-of-scope tabs
 * (allowlist miss, denylist hit, restricted URL, or master off) and
 * unknown tabs (`tabId === -1`, no cached URL) classify as "pass".
 */
function classifyRequest(details: WebRequestDetailsWithHeaders): Decision {
  const dest = readSecFetchDest(details.requestHeaders);
  const baseDecision: Decision =
    dest !== null
      ? WORKER_FETCH_DESTS.has(dest)
        ? "patch"
        : "pass"
      : isAllowlisted(details.url)
        ? "patch"
        : "pass";

  // Already a pass — no origin check needed.
  if (baseDecision === "pass") return "pass";

  // Never patch service workers. `filterResponseData` *can* prepend our
  // payload to the SW script on first install, but the browser then caches the
  // modified bytes and the registered SW keeps running our payload across page
  // loads — even after the extension is disabled — until the site ships a new
  // script or the user clears site data. That persistence is a footgun, and SW
  // spoofing is unreliable anyway: an already-installed SW is served from the
  // browser's cache and never re-fetched through the filter. Leave SW scripts
  // untouched (documented known limitation).
  if (dest === "serviceworker") return "pass";

  // Two URLs. The scope gate judges the top-level page, the same URL the
  // payload is built for (resolveWorkerPageUrl), so a SharedWorker started by
  // an embedded frame gets its page's decision. The same-site gate judges the
  // document that started the worker (resolveInitiatorUrl).
  const pageUrl = resolveWorkerPageUrl(details);
  const initiatorUrl = resolveInitiatorUrl(details);
  if (!pageUrl || !initiatorUrl) return "pass"; // unknown initiator → safe fallback

  // Scope gate (Req 11): consult the single source of truth so the worker
  // filter agrees with the background's per-tab decision for the top-level
  // page. Out-of-scope (allowlist miss / denylist hit / restricted / master
  // off) ⇒ leave the worker script unmodified. When settings haven't loaded
  // yet, fall back to "pass".
  if (!cachedSettings) return "pass";
  const effective = computeEffectiveEnabled({
    masterEnabled: cachedSettings.enabled,
    scopeMode: cachedSettings.scopeMode,
    allowlist: cachedSettings.allowlist,
    denylist: cachedSettings.denylist,
    proFeaturesBlocked: cachedSettings.proFeaturesBlocked,
    topLevelUrl: pageUrl,
    isRestricted: isRestrictedUrl,
    siteGroups: currentSiteGroups(),
  });
  if (!effective) return "pass"; // out-of-scope → unmodified

  // Same-site gate: exact origin (covers localhost / IP / single-label hosts)
  // or same registrable domain (covers sibling sub-domains).
  if (!isSameOriginWorker(details.url, initiatorUrl)) return "pass";

  return "patch";
}

// ── Listeners ────────────────────────────────────────────────────────

/**
 * onBeforeSendHeaders: classify the request via `Sec-Fetch-Dest` (or the
 * allowlist fallback) and record a worker request to patch. Non-blocking —
 * we only read headers. A redirect runs this again for the new URL, which
 * replaces or drops the record.
 */
function onBeforeWorkerSendHeaders(details: WebRequestDetailsWithHeaders): void {
  pending.delete(details.requestId);
  // Short-circuits in order of cheapness: settings not yet loaded, spoofing
  // off, no timezone (neither main nor any site location's), not http(s).
  // data:/blob: workers are the content-script wrapper's; webRequest doesn't
  // see them.
  if (!cachedSettings || !cachedSettings.enabled) return;
  if (!hasWorkerTimezoneSource(cachedSettings)) return;
  if (details.type !== "script" || !/^https?:\/\//.test(details.url)) return;
  const decision = classifyRequest(details);
  if (cachedSettings.debugLogging) {
    const dest = readSecFetchDest(details.requestHeaders) ?? "(absent)";
    logger.debug(
      `[worker-filter] classify: requestId=${details.requestId} sec-fetch-dest=${dest} decision=${decision} url=${details.url}`
    );
  }
  if (decision !== "patch") return;
  pending.set(details.requestId, {
    url: details.url,
    pageUrl: resolveWorkerPageUrl(details),
    untied: isTopLevelReported(details) ? undefined : { thirdParty: details.thirdParty },
  });
}
/** Every `Content-Type` value among `headers`, joined with ", " as Fetch combines them. */
function contentTypeValue(headers: HttpHeader[] | undefined): string {
  const values: string[] = [];
  for (const h of headers ?? []) {
    if (h.name.toLowerCase() === "content-type") values.push(h.value ?? "");
  }
  return values.join(", ");
}
/**
 * onHeadersReceived: attach the filter to a recorded worker request whose
 * response Firefox will run as a worker script, a 2xx with a JavaScript MIME
 * type. A redirect or a `304` keeps the record for the response that follows.
 * Anything else is left without a filter, for Firefox to handle as it would
 * without the extension (a filter holding a response Firefox refuses keeps
 * its `error` event from ever reaching the page).
 */
function onWorkerHeadersReceived(details: WebResponseDetails): void {
  const state = pending.get(details.requestId);
  if (!state) return;
  const status = details.statusCode ?? 0;
  if (status === 304 || (status >= 300 && status < 400)) return;
  pending.delete(details.requestId);
  if (status < 200 || status >= 300) return;
  if (!isJavaScriptMimeType(contentTypeValue(details.responseHeaders), (v, i) => v.charCodeAt(i))) {
    return;
  }
  let filter: StreamFilter;
  try {
    const wr = browser.webRequest as unknown as WebRequestWithFilter;
    if (!wr.filterResponseData) return;
    filter = wr.filterResponseData(details.requestId);
  } catch (err) {
    logger.warn(
      `[worker-filter] filterResponseData threw for ${details.url}:`,
      err instanceof Error ? err.message : String(err)
    );
    return;
  }
  const chunks: Uint8Array[] = [];
  filter.ondata = (event) => {
    try {
      chunks.push(new Uint8Array(event.data));
    } catch (err) {
      logger.warn(
        `[worker-filter] ondata threw for ${state.url}:`,
        err instanceof Error ? err.message : String(err)
      );
      try {
        filter.disconnect();
      } catch {
        /* cleanup never masks primary failure */
      }
    }
  };
  filter.onstop = () => {
    try {
      // Build payload fresh so any concurrent timezone change
      // (rare, but possible mid-flight) is reflected in the next
      // completed worker script. The timezone and locale are resolved
      // for the initiating page from the same snapshot, so a worker
      // script gets the identical zone and Reported Language its page
      // realm does (including a site location's).
      // A worker whose top-level page Firefox didn't report keeps a site
      // location only when the open tabs pin it down.
      const payload = cachedSettings
        ? workerPayloadFor(cachedSettings, state.pageUrl, {
            withoutSiteLocation:
              state.untied !== undefined &&
              !untiedRequestKeepsSiteLocation(
                cachedSettings,
                state.pageUrl,
                state.untied.thirdParty
              ),
          })
        : "";
      if (payload && cachedSettings?.debugLogging) {
        logger.info(`[worker-filter] patching worker script: ${state.url}`);
      }
      for (const chunk of payload ? patchedWorkerBody(payload, chunks) : chunks) {
        filter.write(chunk);
      }
      filter.close();
    } catch (err) {
      logger.warn(
        `[worker-filter] onstop threw for ${state.url}:`,
        err instanceof Error ? err.message : String(err)
      );
      try {
        filter.disconnect();
      } catch {
        /* cleanup never masks primary failure */
      }
    } finally {
      // Release buffer memory as soon as the request is done.
      chunks.length = 0;
    }
  };
  filter.onerror = () => {
    // Browser-side failure (e.g. SRI hash mismatch, request aborted,
    // tab closed). The browser falls through to its default handling
    // of the request — if bytes have already been flushed we can't
    // un-flush, but the filter infrastructure stops waiting on us.
    const reason = filter.error || "(no reason reported)";
    logger.warn(`[worker-filter] filter error for ${state.url}: ${reason}`);
    chunks.length = 0;
  };
}
/** onErrorOccurred: drop the record of a request that failed before its response. */
function onWorkerRequestError(details: WebRequestDetails): void {
  pending.delete(details.requestId);
}
// ── Tab lifecycle listeners ──────────────────────────────────────────

/**
 * Update the tab URL cache whenever a tab navigates. Called by
 * `browser.tabs.onUpdated`. Stores the URL when it is an http(s) URL;
 * removes a stale entry when the tab navigates away to a non-HTTP URL.
 */
function onTabUpdated(tabId: number, changeInfo: { url?: string }, tab: { url?: string }): void {
  if (tab.url && (tab.url.startsWith("http://") || tab.url.startsWith("https://"))) {
    tabPageUrlCache.set(tabId, tab.url);
  } else if (changeInfo.url === undefined && tab.url) {
    // Tab navigated to a non-HTTP URL — remove stale entry.
    tabPageUrlCache.delete(tabId);
  }
}

/**
 * Remove the tab's URL cache entry when the tab is closed.
 * Called by `browser.tabs.onRemoved`.
 */
function onTabRemoved(tabId: number): void {
  tabPageUrlCache.delete(tabId);
}

// ── Install / uninstall ──────────────────────────────────────────────

/**
 * Install both webRequest listeners. Idempotent — subsequent calls
 * are no-ops. Feature-detects `filterResponseData` at install time
 * and silently skips installation on engines that don't support it
 * (all non-Firefox engines).
 *
 * ## Respawn safety (why listeners register BEFORE any await)
 *
 * MV3 backgrounds are non-persistent: Firefox tears down the event page (and
 * Chromium the service worker) when idle and respawns it on the next event.
 * Only listeners registered SYNCHRONOUSLY during the top-level module run are
 * re-registered on respawn and able to wake the background for their event.
 * If we awaited `loadSettings()` / `browser.tabs.query()` before calling
 * `addListener`, the webRequest listeners would be registered a microtask too
 * late and would be lost on the first idle respawn — which is exactly how
 * URL-based worker patching silently stopped working once the background went
 * idle (the constructor still fired ANNOUNCE_WORKER_FETCH, but no filter was
 * attached). So we register the listeners first, then prime the caches
 * asynchronously; until priming lands the listeners short-circuit on
 * `!cachedSettings` and pass requests through unpatched (the same safe
 * fallback as a cold start). This function must therefore also be invoked
 * synchronously at the top level of the background entry point, not only from
 * `initialize()`.
 */
export async function installWorkerRequestFilter(): Promise<void> {
  if (beforeSendHeadersListener) return;
  if (!isWorkerFilterSupported()) {
    logger.debug("[worker-filter] filterResponseData not supported, skipping install");
    return;
  }
  // ── Synchronous: register the wake-critical listeners before any await ──
  try {
    const wr = browser.webRequest as unknown as WebRequestWithFilter;
    if (!wr.onBeforeSendHeaders || !wr.onHeadersReceived) {
      logger.debug("[worker-filter] required webRequest events not available");
      return;
    }
    const filter = { urls: ["http://*/*", "https://*/*"], types: ["script"] };
    beforeSendHeadersListener = onBeforeWorkerSendHeaders;
    wr.onBeforeSendHeaders.addListener(beforeSendHeadersListener, filter, ["requestHeaders"]);
    headersReceivedListener = onWorkerHeadersReceived;
    wr.onHeadersReceived.addListener(headersReceivedListener, filter, [
      "blocking",
      "responseHeaders",
    ]);
    if (wr.onErrorOccurred) {
      errorListener = onWorkerRequestError;
      wr.onErrorOccurred.addListener(errorListener, filter);
    }
    browser.tabs.onUpdated.addListener(onTabUpdated);
    browser.tabs.onRemoved.addListener(onTabRemoved);
    logger.info(
      "[worker-filter] installed webRequest listeners (onBeforeSendHeaders + onHeadersReceived)"
    );
  } catch (err) {
    beforeSendHeadersListener = null;
    headersReceivedListener = null;
    errorListener = null;
    logger.warn(
      "[worker-filter] install failed:",
      err instanceof Error ? err.message : String(err)
    );
    return;
  }
  // ── Asynchronous priming (NOT on the wake path) ──
  //
  // Prime the settings cache. Until this lands the listeners short-circuit on
  // `!cachedSettings` and pass through. broadcastSettingsToTabs also refreshes
  // this on every settings change, so a missed prime self-heals. Primed through
  // updateWorkerFilterSettings, so a prime that resolves after a broadcast
  // keeps the broadcast's newer snapshot.
  try {
    updateWorkerFilterSettings(await loadSettings());
  } catch (err) {
    logger.warn(
      "[worker-filter] failed to prime settings cache:",
      err instanceof Error ? err.message : String(err)
    );
  }

  // Seed the tab URL cache from existing tabs. Misses self-heal via
  // onTabUpdated, and tab-less SharedWorker requests fall back to
  // documentUrl/originUrl in classifyRequest, so a slow seed only delays
  // dedicated-worker coverage briefly. Until the seed lands, a tab-less
  // SharedWorker gets no site location (`tabCacheSeeded`).
  try {
    const existingTabs = await browser.tabs.query({});
    for (const tab of existingTabs) {
      if (
        tab.id != null &&
        tab.url &&
        (tab.url.startsWith("http://") || tab.url.startsWith("https://"))
      ) {
        tabPageUrlCache.set(tab.id, tab.url);
      }
    }
    tabCacheSeeded = true;
  } catch (err) {
    logger.warn(
      "[worker-filter] failed to seed tab URL cache:",
      err instanceof Error ? err.message : String(err)
    );
  }
}

/**
 * Remove both webRequest listeners. Idempotent. Used for tests and,
 * in principle, for runtime shutdown on unsupported engines.
 */
export function uninstallWorkerRequestFilter(): void {
  try {
    const wr = browser.webRequest as unknown as WebRequestWithFilter;
    if (beforeSendHeadersListener) {
      wr.onBeforeSendHeaders?.removeListener(beforeSendHeadersListener);
    }
    if (headersReceivedListener) {
      wr.onHeadersReceived?.removeListener(headersReceivedListener);
    }
    if (errorListener) {
      wr.onErrorOccurred?.removeListener(errorListener);
    }
  } catch (err) {
    logger.warn(
      "[worker-filter] uninstall failed:",
      err instanceof Error ? err.message : String(err)
    );
  }
  try {
    browser.tabs.onUpdated.removeListener(onTabUpdated);
    browser.tabs.onRemoved.removeListener(onTabRemoved);
  } catch {
    /* ignore — listeners may not have been registered (e.g. unsupported engine) */
  }
  tabPageUrlCache.clear();
  tabCacheSeeded = false;
  beforeSendHeadersListener = null;
  headersReceivedListener = null;
  errorListener = null;
  pending.clear();
}
