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
let headersListener:
  | ((details: { requestId: string; responseHeaders?: { name: string; value?: string }[] }) => void)
  | undefined;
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
  overrides: Partial<XsltRequestDetails> = {},
  contentType?: string
): Promise<string | null> {
  const before = filters.length;
  const requestId = `x-${++n}`;
  listener!({
    requestId,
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
  if (contentType !== undefined) {
    headersListener!({
      requestId,
      responseHeaders: [{ name: "Content-Type", value: contentType }],
    });
  }
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  // Two chunks, split inside the call.
  const cut = typeof body === "string" ? body.indexOf("date-time") + 3 : 10;
  filter.ondata!({ data: bytes.slice(0, cut).buffer });
  filter.ondata!({ data: bytes.slice(cut).buffer });
  filter.onstop!();
  await vi.waitFor(() => expect(filter.closed).toBe(true));
  return new TextDecoder().decode(Uint8Array.from(filter.written.flatMap((c) => Array.from(c))));
}

/** One response delivered in these pieces; the writes the page receives. */
async function deliver(pieces: Uint8Array[]): Promise<number[][]> {
  const before = filters.length;
  listener!({
    requestId: `x-${++n}`,
    url: "https://example.org/s.xsl",
    type: "xslt",
    tabId: -1,
    frameId: 0,
    documentUrl: "https://example.org/doc.html",
    frameAncestors: [],
  });
  const filter = filters[before];
  for (const piece of pieces) filter.ondata!({ data: piece.slice().buffer });
  filter.onstop!();
  await vi.waitFor(() => expect(filter.closed).toBe(true));
  return filter.written.map((c) => Array.from(c));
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
    onHeadersReceived: {
      addListener: (fn: typeof headersListener) => {
        headersListener = fn;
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
  test("an encoding the engine doesn't know is read as UTF-8", async () => {
    const foo = STYLESHEET.replace('<?xml version="1.0"?>', '<?xml version="1.0" encoding="foo"?>');
    expect(await load(foo)).toMatch(/\+09:00'/);
  });
  test("the declaration's encoding is read however long the declaration is", async () => {
    const decl = `<?xml version="1.0"${" ".repeat(400)}encoding="windows-1252"?>`;
    const text = STYLESHEET.replace('<?xml version="1.0"?>', decl).replace("<p>", "<p>\u00e9");
    const out = await load(Uint8Array.from(text, (c) => c.charCodeAt(0)));
    expect(out).toMatch(/\+09:00'/);
    expect(out).toContain("<p>é");
  });
  test("a simplified stylesheet whose root element is named parsererror", async () => {
    const lre =
      `<parsererror xsl:version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"` +
      ` xmlns:date="http://exslt.org/dates-and-times" v="{date:date-time()}"/>`;
    expect(await load(lre)).toMatch(/v="\{'[^']+\+09:00'\}"/);
  });
  test("a document's stylesheet is read by the charset its response is labelled with", async () => {
    const text = STYLESHEET.replace('<?xml version="1.0"?>', "").replace("<p>", "<p>\u3042");
    const sjis = Uint8Array.from(
      text
        .split("\u3042")
        .flatMap((part, i) => [
          ...(i > 0 ? [0x82, 0xa0] : []),
          ...Array.from(part, (c) => c.charCodeAt(0)),
        ])
    );
    const out = await load(sjis, {}, 'text/xsl; charset="Shift_JIS"');
    expect(out).toMatch(/\+09:00'/);
    expect(out).toContain("<p>あ");
  });
  test("a stylesheet embedded in it, which a URL's fragment can name, is rewritten", async () => {
    const host =
      `<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xmlns:o="urn:o">` +
      `<o:data>${STYLESHEET.replace('<?xml version="1.0"?>', "").replace("<xsl:stylesheet ", '<xsl:stylesheet id="s" ')}</o:data>` +
      `</xsl:stylesheet>`;
    const out = await load(host);
    expect(out).not.toContain("date:date-time()");
    expect(out).toMatch(/\+09:00'/);
  });
  test("an element that isn't a stylesheet is left alone, whatever its id", async () => {
    const host =
      `<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xmlns:o="urn:o">` +
      `<o:data id="x" xmlns:date="http://exslt.org/dates-and-times" v="{date:date-time()}"/>` +
      `<xsl:template match="/"/></xsl:stylesheet>`;
    expect(await load(host)).toBe(host);
    // The engine compiles only xsl:stylesheet or xsl:transform as an embedded stylesheet.
    const simplified = host.replace('<o:data id="x" ', '<o:data id="x" xsl:version="1.0" ');
    expect(await load(simplified)).toBe(simplified);
  });
  test("a document's stylesheet is read in every way its response's type could give", async () => {
    // UTF-8 that isn't Shift_JIS (0x82 then "<").
    const text = STYLESHEET.replace("<p>", "<p>\u3042");
    for (const type of [
      "text/xsl; charset=Shift_JIS",
      "text/plain; charset=Shift_JIS, text/xsl",
      "text/xsl; charset=Shift_JIS, application/xml",
      "text/xsl; x-charset=Shift_JIS",
      "text/xsl; charset =Shift_JIS",
    ]) {
      for (const tabId of [3, -1]) {
        const out = await load(text, { tabId }, type);
        expect(out, `${type} ${tabId}`).toMatch(/\+09:00'/);
        expect(out, `${type} ${tabId}`).toContain("<p>\u3042");
      }
    }
  });
  test("a quoted charset is read with its escapes removed", async () => {
    const text = STYLESHEET.replace('<?xml version="1.0"?>', "").replace("<p>", "<p>\u3042");
    const sjis = Uint8Array.from(
      text
        .split("\u3042")
        .flatMap((part, i) => [
          ...(i > 0 ? [0x82, 0xa0] : []),
          ...Array.from(part, (c) => c.charCodeAt(0)),
        ])
    );
    const out = await load(sjis, {}, 'text/xsl; charset="Shift\\_JIS"');
    expect(out).toMatch(/\+09:00'/);
    expect(out).toContain("<p>\u3042");
  });
  test("a declared encoding is read as UTF-8 too where the first piece ends inside it", async () => {
    const decl = '<?xml version="1.0" encoding="Shift_JIS"?>';
    const text = STYLESHEET.replace('<?xml version="1.0"?>', decl).replace("<p>", "<p>\u3042");
    // Bytes arrive as 10 bytes, then the rest; text after the call.
    const out = await load(new TextEncoder().encode(text));
    expect(out).toMatch(/\+09:00'/);
    expect(out).toContain("<p>\u3042");
    expect(await load(text)).toBe(text);
  });
  test("a data: import is read by its media type as the engine reads it", async () => {
    const imported = STYLESHEET.replace('<?xml version="1.0"?>', "");
    const host = (href: string): string =>
      `<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform">` +
      `<xsl:import href="${href}"/></xsl:stylesheet>`;
    const inner = (out: string | null): string => {
      const href = /href="([^"]+)"/.exec(out!)![1];
      return decodeURIComponent(href.slice(href.indexOf(",") + 1).replace(/&amp;/g, "&"));
    };
    // A media type that doesn't parse is US-ASCII, which is windows-1252: 0xE9 is "é".
    const latin = encodeURIComponent(imported.replace("<p>", "<p>\u00e9")).replace("%C3%A9", "%E9");
    for (const type of ["", "foo;charset=UTF-8", "xml;charset=UTF-8"]) {
      const text = inner(await load(host(`data:${type},${latin}`)));
      expect(text, type).toMatch(/\+09:00'/);
      expect(text, type).toContain("<p>\u00e9");
    }
    const kana = encodeURIComponent(imported.replace("<p>", "<p>\u3042"));
    const text = inner(await load(host(`data:text/xml;x-charset=Shift_JIS,${kana}`)));
    expect(text).toMatch(/\+09:00'/);
    expect(text).toContain("<p>\u3042");
  });
  test("without a call, the response is passed through unchanged", async () => {
    const plain = STYLESHEET.replace("date:date-time()", "'x'");
    expect(await load(plain)).toBe(plain);
    // In the pieces it came in, where the engine looks for the declaration.
    const cut = plain.indexOf("date-time") + 3;
    expect(filters[filters.length - 1].written.map((c) => new TextDecoder().decode(c))).toEqual([
      plain.slice(0, cut),
      plain.slice(cut),
    ]);
  });

  test("passed through, a later piece never starts with a byte order mark or a declaration", async () => {
    const ascii = (text: string): number[] => Array.from(new TextEncoder().encode(text));
    const utf16le = (text: string): number[] =>
      Array.from(text).flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8]);
    const [open, close] = STYLESHEET.replace('<?xml version="1.0"?>', "").split("<xsl:template");
    const head = ascii(`<?xml version="1.0"?>${open}<!--`);
    const body = `--><xsl:template${close}`;
    const seconds = [
      [0xff, 0xfe, ...utf16le(body)],
      [0xfe, 0xff, ...utf16le(body).map((_, i, a) => a[i ^ 1])],
      [0xef, 0xbb, 0xbf, 0x82, 0xa0, ...ascii(body)],
      [...ascii('<?xml version="1.0" encoding="Shift_JIS"?>'), 0x82, 0xa0, ...ascii(body)],
    ];
    const tail = ascii(" ");
    for (const second of seconds) {
      const pieces = [head, second, tail].map((p) => Uint8Array.from(p));
      expect(await deliver(pieces)).toEqual([[...head, ...second], tail]);
    }
    // Other pieces, and an empty one, as they came.
    expect(await deliver([head, [], ascii("<?xm"), tail].map((p) => Uint8Array.from(p)))).toEqual([
      head,
      ascii("<?xm"),
      tail,
    ]);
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
