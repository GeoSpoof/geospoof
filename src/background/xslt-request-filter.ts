/**
 * Firefox: stylesheets the browser fetches itself ask for the spoofed time.
 *
 * An XML document's `<?xml-stylesheet?>` and an `xsl:import` / `xsl:include`
 * are fetched and compiled by the engine, where no page-world override reaches
 * them, and EXSLT's `date:date-time()` there gives the system zone. Firefox
 * reports these loads as `type: "xslt"`, so the background reads each such
 * response with `webRequest.filterResponseData`, decodes and parses it in
 * every way the engine could (`shared/xslt-date-rewrite.ts`: by a byte order
 * mark, the charset the engine takes from the response's type and every other
 * one the type names, the XML declaration, and UTF-8), and where the
 * stylesheet, a stylesheet embedded in it, or a stylesheet it imports from a
 * `data:` URL calls `date:date-time()` in any of them, serves that reading
 * with each call replaced by the current instant in the zone the requesting
 * page is spoofed to: the same rewrite `XSLTProcessor` gets in the page
 * (`content/injected/xslt-overrides.ts`). It is served as UTF-8 with a byte
 * order mark, which the engine reads before anything else.
 *
 * A stylesheet that doesn't call it and a page GeoSpoof is off for get the
 * response's bytes exactly as they arrived, in the same pieces apart from
 * `passThroughWrites`. Uses the permissions the worker script filter already
 * holds.
 */
import type { Settings } from "@/shared/types/settings";
import {
  formatExsltDateTime,
  graphCallsDateTime,
  newImportGraph,
  NO_CHARSETS,
  parseStylesheetReadings,
  readDataUrlStylesheet,
  responseCharsets,
  rewriteStylesheetGraph,
  serializeStylesheet,
  XSLT_NS,
  type ImportGraph,
  type MediaCharsets,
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

interface XsltHeadersDetails {
  requestId: string;
  responseHeaders?: { name: string; value?: string }[];
}

interface WebRequestWithFilter {
  filterResponseData?: (requestId: string) => StreamFilter;
  onHeadersReceived?: {
    addListener: (
      listener: (details: XsltHeadersDetails) => void,
      filter: { urls: string[]; types: string[] },
      extraInfoSpec?: string[]
    ) => void;
    removeListener: (listener: (details: XsltHeadersDetails) => void) => void;
  };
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
 * The stylesheets in `doc` the engine could compile: the document, and each
 * stylesheet a URL's fragment could name (an `xsl:stylesheet` or an
 * `xsl:transform` with an `id`), which the engine compiles as an embedded
 * stylesheet.
 */
function stylesheetsIn(doc: Document): Node[] {
  const out: Node[] = [doc];
  for (const el of Array.from(doc.getElementsByTagName("*"))) {
    if (
      el.hasAttributeNS(null, "id") &&
      el.namespaceURI === XSLT_NS &&
      (el.localName === "stylesheet" || el.localName === "transform")
    ) {
      out.push(el);
    }
  }
  return out;
}

/**
 * The stylesheet in `body` with each `date:date-time()` call (its own, those
 * of the stylesheets embedded in it, and those of the stylesheets it imports
 * from `data:` URLs, which are re-encoded in place) replaced by `literal`, or
 * null when nothing calls it in any reading of the body. `charsets` are those
 * of the response's type; the engine applies its own to a stylesheet a
 * document loads (`applied`). `firstPiece` is the length of the response's
 * first piece, the only one the engine looks for the XML declaration in.
 */
export function rewriteStylesheetBytes(
  body: Uint8Array,
  literal: string,
  charsets: MediaCharsets = NO_CHARSETS,
  applied = false,
  firstPiece = body.length
): Uint8Array | null {
  const graph: ImportGraph = newImportGraph();
  const read = (url: string): Document[] =>
    url.startsWith("data:") ? readDataUrlStylesheet(url, applied) : [];
  const readings = parseStylesheetReadings(Array.from(body), charsets, applied, firstPiece);
  for (const doc of readings) {
    const calling = stylesheetsIn(doc).filter((node) => graphCallsDateTime(node, graph, read));
    if (calling.length === 0) continue;
    for (const node of calling) {
      rewriteStylesheetGraph(
        node,
        `'${literal}'`,
        graph,
        (_url, source) => `data:text/xml,${encodeURIComponent(source)}`
      );
    }
    return withByteOrderMark(serializeStylesheet(doc));
  }
  return null;
}
/** `text` as UTF-8 after a byte order mark. */
function withByteOrderMark(source: string): Uint8Array {
  const text = new TextEncoder().encode(source);
  const out = new Uint8Array(text.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(text, 3);
  return out;
}
/** Whether `piece` starts with a byte order mark or an XML declaration. */
function startsWithEncodingMark(piece: Uint8Array): boolean {
  const [a, b, c] = piece;
  if ((a === 0xff && b === 0xfe) || (a === 0xfe && b === 0xff)) return true;
  if (a === 0xef && b === 0xbb && c === 0xbf) return true;
  return String.fromCharCode(...piece.subarray(0, 5)) === "<?xml";
}
/**
 * The writes that pass a response through: its pieces as they came, empty
 * ones dropped, with each piece after the first that starts with a byte order
 * mark or an XML declaration joined to the write before it, so the engine
 * reads the response's encoding at its start only, as `xmlReadings` does.
 */
export function passThroughWrites(pieces: readonly Uint8Array[]): Uint8Array[] {
  const groups: Uint8Array[][] = [];
  for (const piece of pieces) {
    if (piece.length === 0) continue;
    if (groups.length > 0 && startsWithEncodingMark(piece)) groups[groups.length - 1].push(piece);
    else groups.push([piece]);
  }
  return groups.map((group) => (group.length === 1 ? group[0] : concat(group)));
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

/** The `Content-Type` values of each response a filter is attached to, until it ends. */
const responseTypes = new Map<string, string[]>();
function onXsltHeaders(details: XsltHeadersDetails): void {
  if (!responseTypes.has(details.requestId)) return;
  const types: string[] = [];
  for (const header of details.responseHeaders ?? []) {
    if (header.name.toLowerCase() === "content-type" && header.value) types.push(header.value);
  }
  responseTypes.set(details.requestId, types);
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
  responseTypes.set(details.requestId, []);
  filter.ondata = (event) => {
    chunks.push(new Uint8Array(event.data));
  };
  filter.onstop = () => {
    void (async () => {
      const body = concat(chunks);
      // Kept to pass the response through in the pieces it came in: the
      // engine reads the XML declaration only in the first.
      const pieces = passThroughWrites(chunks.splice(0));
      const types = responseTypes.get(details.requestId) ?? [];
      responseTypes.delete(details.requestId);
      let rewritten: Uint8Array | null = null;
      try {
        const settings = currentWorkerFilterSettings() ?? (await loadSettings());
        const zone = zoneForRequest(settings, details);
        if (zone !== null) {
          rewritten = rewriteStylesheetBytes(
            body,
            exsltNowIn(zone, Date.now()),
            responseCharsets(types),
            // A document's own stylesheet comes with its tab; the engine
            // applies the response's charset to those.
            details.tabId >= 0,
            pieces.length > 0 ? pieces[0].length : 0
          );
        }
      } catch (err) {
        logger.debug("[xslt-filter] rewrite failed:", err);
      }
      try {
        if (rewritten !== null) filter.write(rewritten);
        else for (const piece of pieces) filter.write(piece);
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
    responseTypes.delete(details.requestId);
  };
}

let listener: ((details: XsltRequestDetails) => void) | null = null;
let headersListener: ((details: XsltHeadersDetails) => void) | null = null;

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
    if (wr.onHeadersReceived) {
      headersListener = onXsltHeaders;
      // Blocking, so the headers are read before the response's data reaches
      // the filter (a non-blocking event can arrive after it ends).
      wr.onHeadersReceived.addListener(
        headersListener,
        { urls: ["http://*/*", "https://*/*"], types: ["xslt"] },
        ["blocking", "responseHeaders"]
      );
    }
  } catch (err) {
    listener = null;
    logger.warn("[xslt-filter] install failed:", err instanceof Error ? err.message : String(err));
  }
}

/** Remove the listener (tests). */
export function uninstallXsltRequestFilter(): void {
  try {
    const wr = browser.webRequest as unknown as WebRequestWithFilter;
    if (listener) wr.onBeforeRequest?.removeListener(listener);
    if (headersListener) wr.onHeadersReceived?.removeListener(headersListener);
  } catch {
    /* not installed */
  }
  listener = null;
  headersListener = null;
  responseTypes.clear();
}
