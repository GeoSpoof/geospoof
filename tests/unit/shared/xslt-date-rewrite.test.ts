/**
 * `shared/xslt-date-rewrite.ts`: where a stylesheet calls EXSLT's
 * `date:date-time()`, what it is replaced with, the stylesheets it imports from
 * `data:` URLs, and how a stylesheet's bytes are decoded.
 *
 * The expected format is what Firefox ESR 153 prints (measured): hundredths of
 * a second in three digits, and `+00:00` for UTC.
 */
import { describe, test, expect } from "vitest";
import {
  EXSLT_DATES_NS,
  dataUrlBytes,
  formatExsltDateTime,
  graphCallsDateTime,
  newImportGraph,
  parseStylesheet,
  parseStylesheetReadings,
  readDataUrlStylesheet,
  responseCharsets,
  dataUrlCharsets,
  NO_CHARSETS,
  rewriteStylesheetGraph,
  rewriteAvt,
  rewriteExpression,
  rewriteStylesheetTree,
  stylesheetCallsDateTime,
  xmlDeclarationLabel,
  xmlReadings,
} from "@/shared/xslt-date-rewrite";

const NOW = "2026-12-30T17:48:05.014+09:00";
const LIT = `'${NOW}'`;
const dates = (prefix: string): string | null =>
  prefix === "date" || prefix === "d" ? EXSLT_DATES_NS : prefix === "o" ? "urn:other" : null;
const expr = (e: string): string => rewriteExpression(e, dates, LIT);

describe("formatExsltDateTime", () => {
  const base = { year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5 };
  test.each([
    [{ ...base, millisecond: 0, offsetMinutes: 0 }, "2026-01-02T03:04:05.000+00:00"],
    [{ ...base, millisecond: 9, offsetMinutes: 540 }, "2026-01-02T03:04:05.000+09:00"],
    [{ ...base, millisecond: 453, offsetMinutes: -480 }, "2026-01-02T03:04:05.045-08:00"],
    [{ ...base, millisecond: 999, offsetMinutes: 330 }, "2026-01-02T03:04:05.099+05:30"],
    [{ ...base, millisecond: 100, offsetMinutes: -210 }, "2026-01-02T03:04:05.010-03:30"],
    [{ ...base, year: 987, millisecond: 0, offsetMinutes: 345 }, "0987-01-02T03:04:05.000+05:45"],
  ])("%o → %s", (fields, expected) => {
    expect(formatExsltDateTime(fields)).toBe(expected);
  });
});

describe("rewriteExpression", () => {
  test.each([
    ["date:date-time()", LIT],
    ["substring(date:date-time(), 12, 2)", `substring(${LIT}, 12, 2)`],
    ["substring(date:date-time ( ), 24)", `substring(${LIT}, 24)`],
    ["d:date-time()", LIT],
    ["concat(date:date-time(),'|',date:date-time())", `concat(${LIT},'|',${LIT})`],
    ["5-date:date-time()", `5-${LIT}`],
    [
      "translate(date:date-time(), '0123456789', 'abcdefghij')",
      `translate(${LIT}, '0123456789', 'abcdefghij')`,
    ],
    ["x[. = date:date-time()]", `x[. = ${LIT}]`],
  ])("%s is rewritten", (input, expected) => {
    expect(expr(input)).toBe(expected);
  });

  test.each([
    "'date:date-time()'",
    '"date:date-time()"',
    "o:date-time()",
    "nope:date-time()",
    "date:date-times()",
    "xdate:date-time()",
    "$date:date-time",
    "@date:date-time",
    "child::date:date-time",
    "date:date-time",
    "date:date-time(1)",
    "date:date()",
    "function-available('date:date-time')",
  ])("%s is left alone", (input) => {
    expect(expr(input)).toBe(input);
  });
});

describe("rewriteAvt", () => {
  const avt = (v: string): string => rewriteAvt(v, dates, LIT);
  test.each([
    ["{date:date-time()}", `{${LIT}}`],
    ["at {substring(date:date-time(), 24)}!", `at {substring(${LIT}, 24)}!`],
    ["{{date:date-time()}} {date:date-time()}", `{{date:date-time()}} {${LIT}}`],
    ["{concat('}', date:date-time())}", `{concat('}', ${LIT})}`],
  ])("%s → %s", (input, expected) => {
    expect(avt(input)).toBe(expected);
  });
  test.each([
    "date:date-time()",
    "{date:date-time()",
    "{{date:date-time()}}",
    "{'date:date-time()'}",
  ])("%s is left alone", (input) => {
    expect(avt(input)).toBe(input);
  });
});

describe("rewriteStylesheetTree", () => {
  const XSL = "http://www.w3.org/1999/XSL/Transform";
  const parse = (body: string, top = ""): Document =>
    new DOMParser().parseFromString(
      `<xsl:stylesheet version="1.0" xmlns:xsl="${XSL}" xmlns:date="${EXSLT_DATES_NS}" xmlns:o="urn:other">` +
        `<xsl:output method="xml" doctype-system="{date:date-time()}"/>${top}` +
        `<xsl:template match="/">${body}</xsl:template></xsl:stylesheet>`,
      "text/xml"
    );
  const sel = (doc: Document, local: string, i = 0): Element =>
    doc.getElementsByTagNameNS(XSL, local)[i];

  test("expression attributes, value templates and literal result elements", () => {
    const doc = parse(
      `<xsl:value-of select="substring(date:date-time(), 24)"/>` +
        `<xsl:if test="date:date-time() != ''">x</xsl:if>` +
        `<p a="{date:date-time()}" b="date:date-time()" xsl:use-attribute-sets="date:date-time()"/>` +
        `<xsl:element name="e{substring(date:date-time(), 21, 1)}"/>` +
        `<xsl:attribute name="v"><xsl:value-of select="date:date-time()"/></xsl:attribute>` +
        `<xsl:comment><xsl:value-of select="date:date-time()"/></xsl:comment>` +
        `<xsl:text>date:date-time()</xsl:text>`
    );
    expect(stylesheetCallsDateTime(doc)).toBe(true);
    expect(rewriteStylesheetTree(doc, LIT)).toBe(true);
    expect(sel(doc, "value-of").getAttribute("select")).toBe(`substring(${LIT}, 24)`);
    expect(sel(doc, "if").getAttribute("test")).toBe(`${LIT} != ''`);
    const p = doc.getElementsByTagName("p")[0];
    expect(p.getAttribute("a")).toBe(`{${LIT}}`);
    expect(p.getAttribute("b")).toBe("date:date-time()");
    expect(p.getAttributeNS(XSL, "use-attribute-sets")).toBe("date:date-time()");
    expect(sel(doc, "element").getAttribute("name")).toBe(`e{substring(${LIT}, 21, 1)}`);
    expect(sel(doc, "value-of", 1).getAttribute("select")).toBe(LIT);
    expect(sel(doc, "value-of", 2).getAttribute("select")).toBe(LIT);
    expect(sel(doc, "text").textContent).toBe("date:date-time()");
    // Not an attribute value template.
    expect(sel(doc, "output").getAttribute("doctype-system")).toBe("{date:date-time()}");
  });

  test("a top-level data element is not a template", () => {
    const doc = parse("<p/>", `<o:data v="{date:date-time()}"/>`);
    expect(stylesheetCallsDateTime(doc)).toBe(false);
    expect(rewriteStylesheetTree(doc, LIT)).toBe(false);
    expect(doc.getElementsByTagNameNS("urn:other", "data")[0].getAttribute("v")).toBe(
      "{date:date-time()}"
    );
  });

  test("a prefix bound to another namespace, or rebound, is left alone", () => {
    const doc = parse(
      `<xsl:value-of select="o:date-time()"/>` +
        `<q xmlns:date="urn:other"><xsl:value-of select="date:date-time()"/></q>`
    );
    expect(stylesheetCallsDateTime(doc)).toBe(false);
    expect(rewriteStylesheetTree(doc, LIT)).toBe(false);
  });

  test("a simplified stylesheet and an element", () => {
    const doc = new DOMParser().parseFromString(
      `<p xsl:version="1.0" xmlns:xsl="${XSL}" xmlns:date="${EXSLT_DATES_NS}" t="{date:date-time()}">` +
        `<xsl:value-of select="date:date-time()"/></p>`,
      "text/xml"
    );
    expect(rewriteStylesheetTree(doc.documentElement, LIT)).toBe(true);
    expect(doc.documentElement.getAttribute("t")).toBe(`{${LIT}}`);
    expect(sel(doc, "value-of").getAttribute("select")).toBe(LIT);
  });

  test("an embedded stylesheet sees only the namespaces declared inside it", () => {
    const host = new DOMParser().parseFromString(
      `<root xmlns:date="${EXSLT_DATES_NS}"><xsl:stylesheet version="1.0" xmlns:xsl="${XSL}">` +
        `<xsl:template match="/"><xsl:value-of select="date:date-time()"/></xsl:template>` +
        `</xsl:stylesheet></root>`,
      "text/xml"
    );
    const sheet = host.documentElement.firstElementChild!;
    expect(stylesheetCallsDateTime(sheet)).toBe(false);
    expect(stylesheetCallsDateTime(host)).toBe(true);
  });
  test("a stylesheet without the call is unchanged", () => {
    const doc = parse(`<xsl:value-of select="date:date()"/><p a="{o:date-time()}"/>`);
    expect(stylesheetCallsDateTime(doc)).toBe(false);
    expect(rewriteStylesheetTree(doc, LIT)).toBe(false);
  });
});

const bytes = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
const utf8 = (s: string): number[] => Array.from(new TextEncoder().encode(s));
describe("xmlReadings, as the engine reads a stylesheet's bytes", () => {
  const withE9 = (decl: string): number[] => [...bytes(`${decl}<a>`), 0xe9, ...bytes("</a>")];
  test("a byte order mark, then the XML declaration, then UTF-8", () => {
    expect(xmlReadings([0xef, 0xbb, 0xbf, ...utf8("<a>é</a>")])).toEqual(["<a>é</a>"]);
    const le = [0xff, 0xfe, ...Array.from("<a>é</a>", (c) => [c.charCodeAt(0), 0]).flat()];
    expect(xmlReadings(le)).toEqual(["<a>é</a>"]);
    const noBom = Array.from("<a>é</a>", (c) => [c.charCodeAt(0), 0]).flat();
    expect(xmlReadings(noBom)).toEqual([]);
    const decl = '<?xml version="1.0" encoding="ISO-8859-1"?>';
    expect(xmlReadings(withE9(decl))).toEqual([`${decl}<a>é</a>`]);
    expect(xmlReadings(utf8("<a>é</a>"))).toEqual(["<a>é</a>"]);
  });
  test("bytes that aren't UTF-8 and say nothing don't decode", () => {
    expect(xmlReadings([...bytes("<a>"), 0xe9, ...bytes("</a>")])).toEqual([]);
  });
  test("an encoding the engine doesn't know is read as UTF-8, the replacement encoding as nothing", () => {
    const foo = '<?xml version="1.0" encoding="foo"?><a>é</a>';
    expect(xmlReadings(utf8(foo))).toEqual([foo]);
    expect(xmlReadings(bytes('<?xml version="1.0" encoding="iso-2022-kr"?><a/>'))).toEqual([]);
    expect(xmlReadings(bytes('<?xml version="1.0" encoding=" Replacement "?><a/>'))).toEqual([]);
  });
  test("a declaration is read however long it is", () => {
    const decl = `<?xml version="1.0"${" ".repeat(400)}encoding="windows-1252"?>`;
    expect(xmlReadings(withE9(decl))).toEqual([`${decl}<a>é</a>`]);
  });
  test("where the engine may not see the declaration, its UTF-8 reading counts too", () => {
    const decl = `<?xml version="1.0"${" ".repeat(5000)}encoding="windows-1252"?>`;
    const both = [...bytes(`${decl}<a>`), 0xc3, 0xa9, ...bytes("</a>")];
    expect(xmlReadings(both)).toEqual([`${decl}<a>Ã©</a>`, `${decl}<a>é</a>`]);
  });
  test("the declaration is found as the engine finds it", () => {
    const label = (s: string): string | null => xmlDeclarationLabel(bytes(s))?.label ?? null;
    expect(label(`<?xml version='1.0' encoding='Shift_JIS'?>`)).toBe("Shift_JIS");
    expect(label(`<?xml version="1.0" encoding="UTF-16"?>`)).toBe(null);
    expect(label(`<?xml version="1.0" encoding="utf-1"?>`)).toBe(null);
    expect(label(`<?xml version="1.0" encoding="utf-16le"?>`)).toBe("utf-16le");
    expect(label(`<?xml version="1.0" encoding=""?>`)).toBe(null);
    expect(label(`<?xml encoding="Shift_JIS"?>`)).toBe(null);
    expect(label(`<?xml version="1.0"?><a encoding="Shift_JIS"/>`)).toBe(null);
    expect(label(` <?xml version="1.0" encoding="Shift_JIS"?>`)).toBe(null);
  });
  test("the engine's charset comes first for a stylesheet a document loads", () => {
    const b = [
      ...bytes('<?xml version="1.0" encoding="windows-1252"?><a>'),
      0x82,
      0xa0,
      ...bytes("</a>"),
    ];
    const sjis = responseCharsets(["text/xsl; charset=Shift_JIS"]);
    expect(xmlReadings(b, sjis, true)[0]).toContain("<a>あ</a>");
    expect(xmlReadings(b, sjis, false)[0]).not.toContain("あ");
    expect(xmlReadings(b, sjis, false)).toHaveLength(2);
  });
  test("a charset the engine applies still leaves every other reading", () => {
    // UTF-8 that isn't Shift_JIS.
    const kana = utf8("<a>あ</a>");
    expect(xmlReadings(kana, responseCharsets(["text/xsl; charset=Shift_JIS"]), true)).toEqual([
      "<a>あ</a>",
    ]);
  });
  test("a declaration the engine may not see in a response leaves the UTF-8 reading", () => {
    const decl = '<?xml version="1.0" encoding="Shift_JIS"?>';
    expect(xmlReadings(utf8(`${decl}<a>あ</a>`))).toEqual([]);
    expect(xmlReadings(utf8(`${decl}<a>あ</a>`), NO_CHARSETS, false, 100)).toEqual([]);
    // UTF-8, as the engine reads it, comes first.
    const latin = '<?xml version="1.0" encoding="windows-1252"?>';
    expect(xmlReadings(utf8(`${latin}<a>é</a>`), NO_CHARSETS, false, 12)).toEqual([
      `${latin}<a>é</a>`,
      `${latin}<a>Ã©</a>`,
    ]);
    expect(xmlReadings(utf8(`${decl}<a>あ</a>`), NO_CHARSETS, false, 12)).toEqual([
      `${decl}<a>あ</a>`,
    ]);
  });
});
describe("the charsets a media type gives", () => {
  test("a response's: Gecko's MIME type extraction, else Necko's older parser", () => {
    const engine = (...values: string[]): string | null => responseCharsets(values).engine;
    expect(engine()).toBe(null);
    expect(engine("text/xsl")).toBe(null);
    expect(engine("text/xsl; charset=Shift_JIS")).toBe("Shift_JIS");
    expect(engine("text/xsl;CHARSET=Shift_JIS;charset=EUC-JP")).toBe("Shift_JIS");
    expect(engine('text/xsl; charset="Shift\\_JIS"')).toBe("Shift_JIS");
    expect(engine("text/xsl; charset=Shift_JIS x")).toBe("Shift_JIS x");
    expect(engine("text/plain; charset=Shift_JIS, text/xsl")).toBe(null);
    expect(engine("text/xsl; charset=Shift_JIS, application/xml")).toBe(null);
    expect(engine("text/xsl; charset=Shift_JIS, text/xsl")).toBe("Shift_JIS");
    expect(engine("text/xsl; charset=Shift_JIS, */*")).toBe("Shift_JIS");
    expect(engine("text/xsl; charset=Shift_JIS", "text/xsl")).toBe("Shift_JIS");
    expect(engine('text/xsl; a="x,y"; charset=Shift_JIS')).toBe("Shift_JIS");
    expect(engine("text/xsl; x-charset=Shift_JIS")).toBe(null);
    expect(engine("text/xsl; charset =Shift_JIS")).toBe(null);
    // No media type parses: Necko's parser.
    expect(engine("text/xsl junk; charset=Shift_JIS")).toBe("Shift_JIS");
    expect(engine('text/xsl junk; charset="Shift\\_JIS" x')).toBe("Shift_JIS");
    expect(engine("text/xsl junk; charset=Shift_JIS x")).toBe("Shift_JIS");
    expect(engine("xsl; charset=Shift_JIS")).toBe(null);
  });
  test("every name a response's type holds is a reading", () => {
    for (const type of [
      "text/plain; charset=Shift_JIS, text/xsl",
      "text/xsl; x-charset=Shift_JIS",
      "text/xsl; charset =Shift_JIS",
      "text/xsl; charset=Shift_JIS x",
      'text/xsl; charset="Shift\\_JIS"',
    ]) {
      expect(responseCharsets([type]).all, type).toContain("Shift_JIS");
    }
  });
  test("a data: URL's: its charset parameter, US-ASCII where the type doesn't parse", () => {
    const engine = (type: string): string | null => dataUrlCharsets(type).engine;
    expect(engine("")).toBe("windows-1252");
    expect(engine("foo;charset=UTF-8")).toBe("windows-1252");
    expect(engine("xml;charset=UTF-8")).toBe("windows-1252");
    expect(engine("text/xml")).toBe(null);
    expect(engine("text/xml;charset=Shift_JIS")).toBe("Shift_JIS");
    expect(engine(';charset="Shift\\_JIS"')).toBe("Shift_JIS");
    expect(engine("text/xml;x-charset=Shift_JIS")).toBe(null);
    expect(dataUrlCharsets("text/xml;x-charset=Shift_JIS").all).toEqual([
      "Shift_JIS",
      "windows-1252",
    ]);
  });
});
describe("data: URLs, as the engine reads them", () => {
  const text = (url: string): string | null => {
    const b = dataUrlBytes(url);
    return b === null ? null : new TextDecoder().decode(Uint8Array.from(b));
  };
  test("percent-encoded bytes and base64", () => {
    expect(text("data:text/xml,%3Ca%3E%C3%A9+%3C/a%3E")).toBe("<a>é+</a>");
    expect(text(`data:text/xml;base64,${btoa("<a>x</a>")}`)).toBe("<a>x</a>");
    expect(text(`data:text/xml;BASE64,${btoa("<a>x</a>")}`)).toBe("<a>x</a>");
    expect(text(`data:text/xml;  base64,${btoa("<a>x</a>")}`)).toBe("<a>x</a>");
    expect(text(`data:text/xml;base64 ,${btoa("<a>x</a>")}`)).toBe("<a>x</a>");
    expect(text(`data:text/xml;base64,${btoa("<a>xy</a>").replace(/=+$/, "")}`)).toBe("<a>xy</a>");
    expect(text(`data:text/xml;base64,PGE%2BeDwvYT4%3D`)).toBe("<a>x</a>");
    expect(text(`data:text/xml;base64,PGE+e DwvYT4=`)).toBe("<a>x</a>");
  });
  test("a fragment ends the URL, and what isn't base64 stays as written", () => {
    expect(text("data:text/xml,%3Ca/%3E#frag")).toBe("<a/>");
    expect(text("data:text/xml#x,%3Ca/%3E")).toBe(null);
    expect(text(`data:text/xml;base64;x=y,${btoa("<a/>")}`)).toBe(btoa("<a/>"));
    expect(text(`data:text/xml;base64,PGE+=eDwvYT4`)).toBe(null);
  });
  test("its charset is one more reading, first for a stylesheet a document loads", () => {
    const url = "data:text/xml;charset=Shift_JIS,%3Ca%3E%82%A0%3C/a%3E";
    expect(readDataUrlStylesheet(url, true)[0].documentElement.textContent).toBe("あ");
    // Not UTF-8; Shift_JIS, then windows-1252.
    const texts = readDataUrlStylesheet(url, false).map((d) => d.documentElement.textContent);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toBe("あ");
  });
  test("a type that doesn't parse is read as windows-1252 first", () => {
    for (const url of ["data:,%3Ca%3E%E9%3C/a%3E", "data:foo;charset=UTF-8,%3Ca%3E%E9%3C/a%3E"]) {
      expect(readDataUrlStylesheet(url, true)[0].documentElement.textContent, url).toBe("é");
    }
  });
});
describe("parseStylesheet", () => {
  test("a well-formed stylesheet is used whatever its root is named", () => {
    const doc = parseStylesheet(
      `<parsererror xmlns:xsl="http://www.w3.org/1999/XSL/Transform" xsl:version="1.0"` +
        ` xmlns:date="${EXSLT_DATES_NS}" v="{date:date-time()}"/>`
    )!;
    expect(stylesheetCallsDateTime(doc)).toBe(true);
  });
  test("a document that isn't well-formed calls nothing", () => {
    for (const doc of parseStylesheetReadings(bytes(`<a v="{date:date-time()}"`))) {
      expect(stylesheetCallsDateTime(doc)).toBe(false);
    }
  });
});
describe("stylesheets imported from data: URLs", () => {
  const XS = "http://www.w3.org/1999/XSL/Transform";
  const sub = (body: string, imports = ""): string =>
    `<xsl:stylesheet version="1.0" xmlns:xsl="${XS}" xmlns:date="${EXSLT_DATES_NS}">${imports}` +
    `<xsl:template name="t">${body}</xsl:template></xsl:stylesheet>`;
  const data = (s: string): string => `data:text/xml,${encodeURIComponent(s)}`;
  const imp = (href: string): string => `<xsl:import href="${href}"/>`;
  const read = (url: string): Document[] => parseStylesheetReadings(dataUrlBytes(url));
  const mint = (_url: string, source: string): string => data(source);
  const calls = `<xsl:value-of select="date:date-time()"/>`;
  test("every import that calls is found and rewritten, whatever its parent calls", () => {
    const deep = (n: number): string => {
      let s = sub(calls);
      for (let i = 0; i < n; i++) s = sub("", imp(data(s)));
      return s;
    };
    const main = new DOMParser().parseFromString(
      sub(calls, imp(data(sub(calls, imp(data(deep(9))))))),
      "text/xml"
    );
    const graph = newImportGraph();
    expect(graphCallsDateTime(main, graph, read)).toBe(true);
    rewriteStylesheetGraph(main, LIT, graph, mint);
    // Follow the chain down: no stylesheet in it calls the function any more.
    let doc: Document | null = main;
    let depth = 0;
    while (doc) {
      expect(stylesheetCallsDateTime(doc)).toBe(false);
      const link: Element | null = doc.documentElement.firstElementChild;
      doc = link?.localName === "import" ? read(link.getAttribute("href")!)[0] : null;
      depth++;
    }
    expect(depth).toBe(12);
  });
  test("an import's fragment names the embedded stylesheet read, and the copy keeps it", () => {
    const host = `<r>${sub(calls).replace("<xsl:stylesheet ", '<xsl:stylesheet id="s" ')}</r>`;
    const main = new DOMParser().parseFromString(sub("", imp(`${data(host)}#s`)), "text/xml");
    const graph = newImportGraph();
    expect(graphCallsDateTime(main, graph, read)).toBe(true);
    rewriteStylesheetGraph(main, LIT, graph, mint);
    const href = main.documentElement.firstElementChild!.getAttribute("href")!;
    expect(href).toMatch(/^data:text\/xml,.*#s$/);
    const copy = read(href.slice(0, href.indexOf("#")))[0];
    expect(stylesheetCallsDateTime(copy.getElementById("s")!)).toBe(false);
    expect(copy.getElementsByTagNameNS(XS, "value-of")[0].getAttribute("select")).toBe(LIT);
  });
  test("an import whose fragment names nothing is left alone", () => {
    const main = new DOMParser().parseFromString(
      sub("", imp(`${data(sub(calls))}#nope`)),
      "text/xml"
    );
    const graph = newImportGraph();
    expect(graphCallsDateTime(main, graph, read)).toBe(false);
  });
  test("an import that doesn't call is left at its own URL", () => {
    const plain = data(sub("plain"));
    const main = new DOMParser().parseFromString(sub(calls, imp(plain)), "text/xml");
    const graph = newImportGraph();
    expect(graphCallsDateTime(main, graph, read)).toBe(true);
    rewriteStylesheetGraph(main, LIT, graph, mint);
    expect(main.documentElement.firstElementChild!.getAttribute("href")).toBe(plain);
  });
});
