/**
 * Firefox: stylesheets the browser fetches itself ask for the spoofed time.
 *
 * An XML document's `<?xml-stylesheet?>` and an `xsl:import` / `xsl:include`
 * are fetched and compiled by the engine, where no page-world override reaches
 * them, and EXSLT's `date:date-time()` there gives the system zone. Firefox
 * reports these loads as `type: "xslt"`, so the background reads each such
 * response with `webRequest.filterResponseData`, decodes and parses it as the
 * engine does (`shared/xslt-date-rewrite.ts`), and where the stylesheet, or a
 * stylesheet it imports from a `data:` URL, calls `date:date-time()`, serves
 * the parsed stylesheet with each call replaced by the current instant in the
 * zone the requesting page is spoofed to: the same rewrite `XSLTProcessor`
 * gets in the page (`content/injected/xslt-overrides.ts`). It is served as
 * UTF-8 with a byte order mark, which the engine reads before anything else.
 *
 * A stylesheet that doesn't call it and a page GeoSpoof is off for get the
 * response exactly as it arrived. Uses the permissions the worker script
 * filter already holds.
 */
import type { Settings } from "@/shared/types/settings";
import {
  dataUrlBytes,
  formatExsltDateTime,
  graphCallsDateTime,
  newImportGraph,
  parseStylesheetBytes,
  rewriteStylesheetGraph,
  serializeStylesheet,
} from "@/shared/xslt-date-rewrite";
import { resolveSiteSettings } from "@/shared/utils/site-locations";
import { createLogger } from "@/shared/utils/debug-logger";
import { withZoneThisEngineHas } from "./engine-zone";
import { loadSettings } from "./settings";
import { isRestrictedUrl } from "./tabs";
import { currentSiteGroups } from "./site-groups-store";
import {
  currentWorkerFilterSettings,
  hasWorkerTimezoneSource,
  isWorkerFilterSupported,
  tabPageUrlCache,
  untiedRequestKeepsSiteLocation,
} from "./worker-request-filter";

const logger = createLogger("BG");

interface StreamFilter {
  ondata: ((event: { data: ArrayBuffer }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  write(data: ArrayBuffer | Uint8Array): void;
  close(): void;
  disconnect(): void;
  error?: string;
}

export interface XsltRequestDetails {
  requestId: string;
  url: string;
  type: string;
  tabId: number;
  frameId: number;
  documentUrl?: string;
  originUrl?: string;
  frameAncestors?: { url: string; frameId: number }[];
  thirdParty?: boolean;
}

interface WebRequestWithFilter {
  filterResponseData?: (requestId: string) => StreamFilter;
  onBeforeRequest?: {
    addListener: (
      listener: (details: XsltRequestDetails) => void,
      filter: { urls: string[]; types: string[] },
      extraInfoSpec?: string[]
    ) => void;
    removeListener: (listener: (details: XsltRequestDetails) => void) => void;
  };
}

/**
 * The top-level page a stylesheet request belongs to, and whether Firefox
 * said so. A document's own stylesheet (`<?xml-stylesheet?>`) comes with its
 * tab and `frameAncestors`; one `XSLTProcessor` loads comes with no tab and
 * the document that runs it, which may be a frame.
 */
export function xsltPageOf(details: XsltRequestDetails): { url: string; tied: boolean } | null {
  const ancestors = details.frameAncestors;
  if (ancestors && ancestors.length > 0)
    return { url: ancestors[ancestors.length - 1].url, tied: true };
  if (details.tabId >= 0) {
    const url =
      details.frameId === 0
        ? (details.documentUrl ?? tabPageUrlCache.get(details.tabId))
        : (tabPageUrlCache.get(details.tabId) ?? details.documentUrl);
    return url ? { url, tied: details.frameId === 0 || tabPageUrlCache.has(details.tabId) } : null;
  }
  const url = details.documentUrl ?? details.originUrl;
  return url ? { url, tied: false } : null;
}

/** The zone a page at `pageUrl` is spoofed to, or null when GeoSpoof leaves it alone. */
export function xsltZoneFor(
  settings: Settings,
  pageUrl: string,
  withoutSiteLocation: boolean
): string | null {
  const resolved = resolveSiteSettings(
    withoutSiteLocation ? { ...settings, siteLocations: [] } : settings,
    pageUrl,
    isRestrictedUrl,
    currentSiteGroups()
  );
  if (!resolved.enabled) return null;
  return withZoneThisEngineHas(resolved.settings).timezone?.identifier ?? null;
}

/** `date:date-time()` for `now` in `zone`, as Firefox writes it. */
export function exsltNowIn(zone: string, now: number): string {
  const second = Math.floor(now / 1000) * 1000;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(second);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const fields = {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
  const wall = Date.UTC(
    fields.year,
    fields.month - 1,
    fields.day,
    fields.hour,
    fields.minute,
    fields.second
  );
  return formatExsltDateTime({
    ...fields,
    millisecond: now - second,
    offsetMinutes: Math.round((wall - second) / 60000),
  });
}

/**
 * The stylesheet in `body` with each `date:date-time()` call (its own, and
 * those of the stylesheets it imports from `data:` URLs, which are re-encoded
 * in place) replaced by `literal`, or null when nothing calls it or the body
 * isn't a stylesheet the engine could read.
 */
export function rewriteStylesheetBytes(body: Uint8Array, literal: string): Uint8Array | null {
  const doc = parseStylesheetBytes(Array.from(body));
  if (doc === null) return null;
  const graph = newImportGraph();
  const read = (url: string): Document | null =>
    url.startsWith("data:") ? parseStylesheetBytes(dataUrlBytes(url)) : null;
  if (!graphCallsDateTime(doc, graph, read)) return null;
  rewriteStylesheetGraph(
    doc,
    `'${literal}'`,
    graph,
    (_url, source) => `data:text/xml,${encodeURIComponent(source)}`
  );
  const text = new TextEncoder().encode(serializeStylesheet(doc));
  const out = new Uint8Array(text.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(text, 3);
  return out;
}
function concat(chunks: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const c of chunks) length += c.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The zone to write into a stylesheet for this request, or null to leave it alone. */
function zoneForRequest(settings: Settings, details: XsltRequestDetails): string | null {
  if (!settings.enabled || !hasWorkerTimezoneSource(settings)) return null;
  const page = xsltPageOf(details);
  if (page === null) return null;
  return xsltZoneFor(
    settings,
    page.url,
    !page.tied && !untiedRequestKeepsSiteLocation(settings, page.url, details.thirdParty)
  );
}

function onBeforeXsltRequest(details: XsltRequestDetails): void {
  if (details.type !== "xslt" || !/^https?:\/\//.test(details.url)) return;
  // Before the settings are primed (a cold start) the filter is attached
  // anyway and the decision waits for them at the end of the response.
  const known = currentWorkerFilterSettings();
  if (known !== undefined && zoneForRequest(known, details) === null) return;

  let filter: StreamFilter;
  try {
    const wr = browser.webRequest as unknown as WebRequestWithFilter;
    if (!wr.filterResponseData) return;
    filter = wr.filterResponseData(details.requestId);
  } catch (err) {
    logger.debug("[xslt-filter] filterResponseData threw:", err);
    return;
  }
  const chunks: Uint8Array[] = [];
  filter.ondata = (event) => {
    chunks.push(new Uint8Array(event.data));
  };
  filter.onstop = () => {
    void (async () => {
      const body = concat(chunks);
      chunks.length = 0;
      let rewritten: Uint8Array | null = null;
      try {
        const settings = currentWorkerFilterSettings() ?? (await loadSettings());
        const zone = zoneForRequest(settings, details);
        if (zone !== null) rewritten = rewriteStylesheetBytes(body, exsltNowIn(zone, Date.now()));
      } catch (err) {
        logger.debug("[xslt-filter] rewrite failed:", err);
      }
      try {
        filter.write(rewritten ?? body);
        filter.close();
      } catch (err) {
        logger.debug("[xslt-filter] write failed:", err);
        try {
          filter.disconnect();
        } catch {
          /* cleanup never masks the first failure */
        }
      }
    })();
  };
  filter.onerror = () => {
    chunks.length = 0;
  };
}

let listener: ((details: XsltRequestDetails) => void) | null = null;

/**
 * Register the listener. Synchronous, so it is in place when the background
 * wakes for a request (see `installWorkerRequestFilter`). Firefox only.
 */
export function installXsltRequestFilter(): void {
  if (listener || !isWorkerFilterSupported()) return;
  try {
    const wr = browser.webRequest as unknown as WebRequestWithFilter;
    if (!wr.onBeforeRequest) return;
    listener = onBeforeXsltRequest;
    wr.onBeforeRequest.addListener(
      listener,
      { urls: ["http://*/*", "https://*/*"], types: ["xslt"] },
      ["blocking"]
    );
  } catch (err) {
    listener = null;
    logger.warn("[xslt-filter] install failed:", err instanceof Error ? err.message : String(err));
  }
}

/** Remove the listener (tests). */
export function uninstallXsltRequestFilter(): void {
  try {
    if (listener) {
      (browser.webRequest as unknown as WebRequestWithFilter).onBeforeRequest?.removeListener(
        listener
      );
    }
  } catch {
    /* not installed */
  }
  listener = null;
}
