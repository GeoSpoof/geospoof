/**
 * `shared/xslt-date-rewrite.ts`: where a stylesheet calls EXSLT's
 * `date:date-time()`, and the literal it is replaced with.
 *
 * The expected format is what Firefox ESR 153 prints (measured): hundredths of
 * a second in three digits, and `+00:00` for UTC.
 */
import { describe, test, expect } from "vitest";
import {
  EXSLT_DATES_NS,
  formatExsltDateTime,
  rewriteAvt,
  rewriteExpression,
  rewriteStylesheetTree,
  stylesheetCallsDateTime,
} from "@/shared/xslt-date-rewrite";

const NOW = "2026-12-30T17:48:05.014+09:00";
const LIT = `'${NOW}'`;
const dates = (prefix: string): string | null =>
  prefix === "date" || prefix === "d" ? EXSLT_DATES_NS : prefix === "o" ? "urn:other" : null;
const expr = (e: string): string => rewriteExpression(e, dates, NOW);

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
  const avt = (v: string): string => rewriteAvt(v, dates, NOW);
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
    expect(rewriteStylesheetTree(doc, NOW)).toBe(true);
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
    expect(rewriteStylesheetTree(doc, NOW)).toBe(false);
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
    expect(rewriteStylesheetTree(doc, NOW)).toBe(false);
  });

  test("a simplified stylesheet and an element", () => {
    const doc = new DOMParser().parseFromString(
      `<p xsl:version="1.0" xmlns:xsl="${XSL}" xmlns:date="${EXSLT_DATES_NS}" t="{date:date-time()}">` +
        `<xsl:value-of select="date:date-time()"/></p>`,
      "text/xml"
    );
    expect(rewriteStylesheetTree(doc.documentElement, NOW)).toBe(true);
    expect(doc.documentElement.getAttribute("t")).toBe(`{${LIT}}`);
    expect(sel(doc, "value-of").getAttribute("select")).toBe(LIT);
  });

  test("a stylesheet without the call is unchanged", () => {
    const doc = parse(`<xsl:value-of select="date:date()"/><p a="{o:date-time()}"/>`);
    expect(stylesheetCallsDateTime(doc)).toBe(false);
    expect(rewriteStylesheetTree(doc, NOW)).toBe(false);
  });
});
