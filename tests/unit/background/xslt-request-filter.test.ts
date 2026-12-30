/**
 * `xslt-request-filter.ts`: Firefox stylesheet loads (`type: "xslt"`) are read
 * through a stand-in StreamFilter and come out with `date:date-time()` as the
 * spoofed instant for the requesting page, or exactly as they arrived.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import {
  exsltNowIn,
  installXsltRequestFilter,
  uninstallXsltRequestFilter,
  xsltPageOf,
  type XsltRequestDetails,
} from "@/background/xslt-request-filter";
import {
  _resetWorkerFilterSettingsForTest,
  tabPageUrlCache,
  updateWorkerFilterSettings,
} from "@/background/worker-request-filter";
import { DEFAULT_SETTINGS } from "@/shared/types/settings";
import { ENTRY_DUBLIN, TOKYO, TOKYO_TZ } from "../../helpers/site-locations";

const SETTINGS = {
  ...DEFAULT_SETTINGS,
  enabled: true,
  scopeMode: "all" as const,
  location: TOKYO,
  timezone: TOKYO_TZ,
  // Dublin on chatgpt.com and openai.com.
  siteLocations: [ENTRY_DUBLIN],
};
const STYLESHEET =
  `<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" ` +
  `xmlns:date="http://exslt.org/dates-and-times"><xsl:template match="/">` +
  `<p><xsl:value-of select="substring(date:date-time(), 24)"/></p></xsl:template></xsl:stylesheet>`;

interface FakeFilter {
  ondata: ((event: { data: ArrayBuffer }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  written: Uint8Array[];
  closed: boolean;
  write: (data: ArrayBuffer | Uint8Array) => void;
  close: () => void;
  disconnect: () => void;
}

let filters: FakeFilter[] = [];
const lastWritten = (): Uint8Array =>
  Uint8Array.from(filters[filters.length - 1].written.flatMap((c) => Array.from(c)));
let listener: ((details: XsltRequestDetails) => void) | undefined;
let registered: { urls: string[]; types: string[] } | undefined;
let n = 0;

function makeFilter(): FakeFilter {
  const f: FakeFilter = {
    ondata: null,
    onstop: null,
    onerror: null,
    written: [],
    closed: false,
    write: (data) => f.written.push(new Uint8Array(data)),
    close: () => {
      f.closed = true;
    },
    disconnect: () => undefined,
  };
  return f;
}

/** One stylesheet response through the listener; the text the page receives, or null if no filter was attached. */
async function load(
  body: string | Uint8Array,
  overrides: Partial<XsltRequestDetails> = {}
): Promise<string | null> {
  const before = filters.length;
  listener!({
    requestId: `x-${++n}`,
    url: "https://example.org/s.xsl",
    type: "xslt",
    tabId: 3,
    frameId: 0,
    documentUrl: "https://example.org/doc.xml",
    frameAncestors: [],
    ...overrides,
  });
  const filter = filters[before];
  if (!filter) return null;
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  // Two chunks, split inside the call.
  const cut = typeof body === "string" ? body.indexOf("date-time") + 3 : 10;
  filter.ondata!({ data: bytes.slice(0, cut).buffer });
  filter.ondata!({ data: bytes.slice(cut).buffer });
  filter.onstop!();
  await vi.waitFor(() => expect(filter.closed).toBe(true));
  return new TextDecoder().decode(Uint8Array.from(filter.written.flatMap((c) => Array.from(c))));
}

beforeEach(() => {
  filters = [];
  listener = undefined;
  (browser as unknown as { webRequest?: unknown }).webRequest = {
    filterResponseData: () => {
      const f = makeFilter();
      filters.push(f);
      return f;
    },
    onBeforeRequest: {
      addListener: (
        fn: (details: XsltRequestDetails) => void,
        filter: { urls: string[]; types: string[] }
      ) => {
        listener = fn;
        registered = filter;
      },
      removeListener: () => undefined,
    },
  };
  tabPageUrlCache.clear();
  updateWorkerFilterSettings(SETTINGS);
  installXsltRequestFilter();
});

afterEach(() => {
  uninstallXsltRequestFilter();
  delete (browser as unknown as { webRequest?: unknown }).webRequest;
  _resetWorkerFilterSettingsForTest();
});

describe("stylesheet loads", () => {
  test("listens for Firefox's xslt type only", () => {
    expect(registered?.types).toEqual(["xslt"]);
  });

  test("a stylesheet's date:date-time() becomes the page's spoofed instant", async () => {
    const out = await load(STYLESHEET);
    expect(out).not.toContain("date:date-time()");
    expect(out).toMatch(/select="substring\('\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.0\d\d\+09:00', 24\)"/);
  });

  test("a frame's stylesheet gets its top-level page's site location", async () => {
    const out = await load(STYLESHEET, {
      documentUrl: "https://example.org/frame.xml",
      frameId: 7,
      frameAncestors: [{ url: "https://chatgpt.com/", frameId: 0 }],
    });
    // Europe/Dublin: +00:00 in winter, +01:00 in summer.
    expect(out).toMatch(/\.0\d\d\+0[01]:00'/);
  });

  test("a stylesheet XSLTProcessor loads (no tab) uses the document that runs it", async () => {
    const out = await load(STYLESHEET, {
      tabId: -1,
      documentUrl: "https://example.org/page",
      frameAncestors: [],
    });
    expect(out).toMatch(/\+09:00'/);
  });

  test("a call written with a character reference is rewritten", async () => {
    const out = await load(STYLESHEET.replace("date:date-time()", "date:date&#45;time()"));
    expect(out).toMatch(/select="substring\('[^']+\+09:00', 24\)"/);
  });
  test("a data: stylesheet it imports is rewritten where it stands", async () => {
    const imported = STYLESHEET.replace('<?xml version="1.0"?>', "");
    const main =
      `<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform">` +
      `<xsl:import href="data:text/xml,${encodeURIComponent(imported)}"/></xsl:stylesheet>`;
    const out = await load(main);
    const href = /href="([^"]+)"/.exec(out!)![1];
    const inner = decodeURIComponent(href.slice(href.indexOf(",") + 1).replace(/&amp;/g, "&"));
    expect(inner).not.toContain("date:date-time()");
    expect(inner).toMatch(/\+09:00'/);
  });
  test("it is served as UTF-8 after a byte order mark, whatever it was written in", async () => {
    const decl = '<?xml version="1.0" encoding="ISO-8859-1"?>';
    const text = STYLESHEET.replace('<?xml version="1.0"?>', decl).replace("<p>", "<p>\u00e9");
    const latin = Uint8Array.from(text, (c) => c.charCodeAt(0));
    const out = await load(latin);
    expect(out).toContain("<p>é");
    expect(out).not.toContain("encoding=");
    expect(Array.from(lastWritten().slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  });
  test("a UTF-16 stylesheet with a byte order mark is read", async () => {
    const le = Uint8Array.from([
      0xff,
      0xfe,
      ...Array.from(STYLESHEET, (c) => [c.charCodeAt(0), 0]).flat(),
    ]);
    expect(await load(le)).toMatch(/\+09:00'/);
  });
  test("without a call, the response is passed through unchanged", async () => {
    const plain = STYLESHEET.replace("date:date-time()", "'x'");
    expect(await load(plain)).toBe(plain);
  });

  test("a page GeoSpoof is off for gets no filter", async () => {
    updateWorkerFilterSettings({ ...SETTINGS, scopeMode: "denylist", denylist: ["example.org"] });
    expect(await load(STYLESHEET)).toBeNull();
    updateWorkerFilterSettings({ ...SETTINGS, enabled: false });
    expect(await load(STYLESHEET)).toBeNull();
  });

  test("before the settings are known, the filter waits for them", async () => {
    _resetWorkerFilterSettingsForTest();
    await (browser.storage.local as unknown as { set: (v: unknown) => Promise<void> }).set({
      settings: SETTINGS,
    });
    const out = await load(STYLESHEET);
    expect(out).toContain("+09:00'");
  });
});

describe("xsltPageOf", () => {
  test("frameAncestors, then a tab's own document, then the document that asked", () => {
    expect(
      xsltPageOf({
        requestId: "1",
        url: "https://a/s.xsl",
        type: "xslt",
        tabId: 1,
        frameId: 4,
        documentUrl: "https://f/",
        frameAncestors: [
          { url: "https://p/", frameId: 2 },
          { url: "https://top/", frameId: 0 },
        ],
      })
    ).toEqual({ url: "https://top/", tied: true });
    tabPageUrlCache.set(1, "https://previous/");
    expect(
      xsltPageOf({
        requestId: "2",
        url: "https://a/s.xsl",
        type: "xslt",
        tabId: 1,
        frameId: 0,
        documentUrl: "https://doc/",
        frameAncestors: [],
      })
    ).toEqual({ url: "https://doc/", tied: true });
    expect(
      xsltPageOf({
        requestId: "3",
        url: "https://a/s.xsl",
        type: "xslt",
        tabId: -1,
        frameId: 0,
        documentUrl: "https://runner/",
      })
    ).toEqual({ url: "https://runner/", tied: false });
  });
});

describe("exsltNowIn", () => {
  test.each([
    ["Asia/Tokyo", Date.UTC(2026, 11, 30, 8, 48, 5, 16), "2026-12-30T17:48:05.001+09:00"],
    ["America/Los_Angeles", Date.UTC(2026, 6, 1, 7, 0, 0, 999), "2026-07-01T00:00:00.099-07:00"],
    ["Asia/Kolkata", Date.UTC(2026, 0, 1, 0, 0, 0, 0), "2026-01-01T05:30:00.000+05:30"],
    ["UTC", Date.UTC(2026, 0, 1, 23, 59, 59, 450), "2026-01-01T23:59:59.045+00:00"],
  ])("%s", (zone, now, expected) => {
    expect(exsltNowIn(zone, now)).toBe(expected);
  });
});
