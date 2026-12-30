/**
 * `shared/xslt-text-rewrite.ts`: `date:date-time()` replaced in a stylesheet's
 * source text and bytes, for stylesheets the browser fetches itself.
 *
 * Each text case is also checked against the tree rewrite the page uses
 * (`rewriteStylesheetTree`): parsing the rewritten text gives the same
 * attribute values as rewriting the parsed original.
 */
import { describe, test, expect } from "vitest";
import { rewriteStylesheetBytes, rewriteStylesheetText } from "@/shared/xslt-text-rewrite";
import { rewriteStylesheetTree } from "@/shared/xslt-date-rewrite";

const NOW = "2026-12-30T17:48:05.014+09:00";
const LIT = `'${NOW}'`;
const XSL = "http://www.w3.org/1999/XSL/Transform";
const DATES = "http://exslt.org/dates-and-times";
const sheet = (body: string, top = "", prolog = ""): string =>
  `<?xml version="1.0"?>${prolog}<xsl:stylesheet version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}">` +
  `<xsl:output method="xml" doctype-system="{date:date-time()}"/>${top}` +
  `<xsl:template match="/">${body}</xsl:template></xsl:stylesheet>`;

/** Every attribute value in document order, as "element@name=value". */
function attributes(doc: Document): string[] {
  const out: string[] = [];
  for (const el of Array.from(doc.getElementsByTagName("*"))) {
    for (const a of Array.from(el.attributes)) out.push(`${el.localName}@${a.name}=${a.value}`);
  }
  return out;
}
const parse = (text: string): Document => new DOMParser().parseFromString(text, "text/xml");
/** The rewritten text parses to what the tree rewrite gives. */
function agreesWithTree(text: string): void {
  const tree = parse(text);
  rewriteStylesheetTree(tree, NOW);
  expect(attributes(parse(rewriteStylesheetText(text, NOW)))).toEqual(attributes(tree));
}

describe("rewriteStylesheetText", () => {
  test("expression attributes and value templates, nothing else", () => {
    const text = sheet(
      `<xsl:value-of select="substring(date:date-time(), 24)"/>` +
        `<p a="{date:date-time()}" b="date:date-time()"/>` +
        `<!-- <xsl:value-of select="date:date-time()"/> -->` +
        `<xsl:text><![CDATA[<x a="{date:date-time()}"/>]]></xsl:text>` +
        `<xsl:value-of select='date:date-time()'/>`
    );
    const out = rewriteStylesheetText(text, NOW);
    expect(out).toContain(`select="substring(${LIT}, 24)"`);
    expect(out).toContain(`a="{${LIT}}"`);
    expect(out).toContain(`b="date:date-time()"`);
    expect(out).toContain(`<!-- <xsl:value-of select="date:date-time()"/> -->`);
    expect(out).toContain(`<![CDATA[<x a="{date:date-time()}"/>]]>`);
    expect(out).toContain(`select='&apos;${NOW}&apos;'`);
    expect(out).toContain(`doctype-system="{date:date-time()}"`);
    agreesWithTree(text);
  });

  test("references in attribute values are read as the parser reads them", () => {
    const text = sheet(
      `<xsl:value-of select="concat(&quot;date:date-time()&quot;, 'x')"/>` +
        `<xsl:value-of select="&#100;ate:date-time()"/>` +
        `<xsl:value-of select="&dt;"/>` +
        `<xsl:value-of select="concat(date:date-time(), '&amp;&lt;')"/>`,
      "",
      `<!DOCTYPE xsl:stylesheet [<!ENTITY dt "date:date-time()">]>`
    );
    const out = rewriteStylesheetText(text, NOW);
    expect(out).toContain(`select="concat(&quot;date:date-time()&quot;, 'x')"`);
    expect(out).not.toContain("&#100;ate");
    expect(out).not.toContain(`select="&dt;"`);
    expect(out).toContain(`select="concat(${LIT}, '&amp;&lt;')"`);
    agreesWithTree(text);
  });

  test("namespaces in scope decide, including a default XSLT namespace", () => {
    const text =
      `<stylesheet version="1.0" xmlns="${XSL}" xmlns:d="${DATES}">` +
      `<template match="/"><value-of select="d:date-time()"/>` +
      `<q:p xmlns:q="urn:q" xmlns:d="urn:other" q:a="{d:date-time()}"><value-of select="d:date-time()"/></q:p>` +
      `</template></stylesheet>`;
    const out = rewriteStylesheetText(text, NOW);
    expect(out).toContain(`<value-of select="${LIT}"/><q:p`);
    expect(out).toContain(`q:a="{d:date-time()}"><value-of select="d:date-time()"/>`);
    agreesWithTree(text);
  });

  test("a top-level data element and an attribute in the XSLT namespace stay as written", () => {
    const text = sheet(
      `<p xsl:use-attribute-sets="date:date-time()"/>`,
      `<o:data xmlns:o="urn:o" v="{date:date-time()}"><o:x v="{date:date-time()}"/></o:data>`
    );
    expect(rewriteStylesheetText(text, NOW)).toBe(text);
    agreesWithTree(text);
  });

  test("a simplified stylesheet", () => {
    const text =
      `<p xsl:version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}" t="{date:date-time()}">` +
      `<xsl:value-of select="date:date-time()"/></p>`;
    expect(rewriteStylesheetText(text, NOW)).toContain(`t="{${LIT}}"`);
    agreesWithTree(text);
  });

  test("text it can't read is left alone", () => {
    expect(rewriteStylesheetText(`<xsl:value-of select="date:date-time()`, NOW)).toBe(
      `<xsl:value-of select="date:date-time()`
    );
    const unknownEntity = sheet(`<xsl:value-of select="&nope;date:date-time()"/>`);
    expect(rewriteStylesheetText(unknownEntity, NOW)).toBe(unknownEntity);
  });
});

describe("rewriteStylesheetBytes", () => {
  const body = `<p>é</p><xsl:value-of select="date:date-time()"/>`;
  const expected = sheet(`<p>é</p><xsl:value-of select="${LIT}"/>`);

  test("UTF-8: only the changed attribute's bytes differ", () => {
    const out = rewriteStylesheetBytes(new TextEncoder().encode(sheet(body)), NOW);
    expect(new TextDecoder().decode(out!)).toBe(expected);
  });

  test("a single-byte encoding keeps its bytes", () => {
    const text = sheet(body).replace('version="1.0"?>', 'version="1.0" encoding="ISO-8859-1"?>');
    const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0));
    const out = rewriteStylesheetBytes(bytes, NOW)!;
    expect(String.fromCharCode(...out)).toBe(
      expected.replace('version="1.0"?>', 'version="1.0" encoding="ISO-8859-1"?>')
    );
    expect(out.includes(0xe9)).toBe(true);
  });

  test.each([
    ["little-endian", true],
    ["big-endian", false],
  ])("UTF-16 %s, with and without a byte order mark", (_label, little) => {
    const encode = (text: string, bom: boolean): Uint8Array => {
      const units = (bom ? "\ufeff" : "") + text;
      const out = new Uint8Array(units.length * 2);
      for (let i = 0; i < units.length; i++) {
        const c = units.charCodeAt(i);
        out[2 * i + (little ? 0 : 1)] = c & 0xff;
        out[2 * i + (little ? 1 : 0)] = c >> 8;
      }
      return out;
    };
    for (const bom of [true, false]) {
      const out = rewriteStylesheetBytes(encode(sheet(body), bom), NOW);
      expect(out).toEqual(encode(expected, bom));
    }
  });

  test("nothing to change gives null", () => {
    expect(
      rewriteStylesheetBytes(new TextEncoder().encode(sheet(`<xsl:value-of select="1"/>`)), NOW)
    ).toBeNull();
  });
});
