/**
 * `xslt-overrides.ts` against a stand-in `XSLTProcessor` (jsdom has none).
 *
 * The stand-in compiles the stylesheet tree as it is at each transform, as
 * Firefox does after the tree changes, and evaluates only what these tests
 * need: each `xsl:value-of` and each literal result attribute becomes an
 * attribute of the output, its expression text with `date:date-time()`
 * evaluated in the system zone (a fixed Los Angeles value) and `$name` read
 * from the parameters. So a
 * value the real engine would compute from the system zone shows up here as
 * `-08:00`, wherever the stylesheet puts it.
 */
import { describe, test, expect, vi, beforeEach } from "vitest";
import { presetChannel } from "../../helpers/channel";

const XSL = "http://www.w3.org/1999/XSL/Transform";
const DATES = "http://exslt.org/dates-and-times";
const SYSTEM_NOW = "2026-12-30T00:48:05.016-08:00";

class FakeProcessor {
  static instances: FakeProcessor[] = [];
  style: Node | null = null;
  params = new Map<string, unknown>();
  constructor() {
    FakeProcessor.instances.push(this);
  }
  importStylesheet(style: Node): void {
    if (this.style) throw new Error("NS_ERROR_NOT_IMPLEMENTED");
    if (FakeProcessor.failNextImport && FakeProcessor.instances.length > 1) {
      FakeProcessor.failNextImport = false;
      throw new Error("compile failed");
    }
    this.style = style;
  }
  static failNextImport = false;
  /** Whether this engine has `date:date-time()` (WebKit's doesn't). */
  static hasDateTime = true;
  reset(): void {
    this.style = null;
    this.params.clear();
  }
  setParameter(ns: string, name: string, value: unknown): void {
    this.params.set(`${ns === null ? "" : ns}|${name}`, value);
  }
  getParameter(ns: string, name: string): unknown {
    return this.params.get(`${ns === null ? "" : ns}|${name}`) ?? null;
  }
  removeParameter(ns: string, name: string): void {
    this.params.delete(`${ns === null ? "" : ns}|${name}`);
  }
  clearParameters(): void {
    this.params.clear();
  }
  private evaluate(e: string): string {
    if (!FakeProcessor.hasDateTime && e.includes("date:date-time()")) throw new Error("unknown");
    return e
      .replace(/date:date-time\(\)/g, SYSTEM_NOW)
      .replace(/\$(\w+)/g, (_m, n: string) => String(this.getParameter("", n)))
      .replace(/'/g, "");
  }
  transformToDocument(_source: Node): Document {
    if (!this.style) throw new Error("NS_ERROR_NOT_INITIALIZED");
    const root = this.style.nodeType === 9 ? (this.style as Document).documentElement : this.style;
    const out = document.implementation.createDocument(null, "out", null);
    let n = 0;
    const walk = (el: Element): void => {
      if (el.namespaceURI === XSL && el.localName === "import") {
        const href = el.getAttribute("href")!;
        const imported = new DOMParser().parseFromString(
          decodeURIComponent(href.slice(href.indexOf(",") + 1)),
          "text/xml"
        );
        walk(imported.documentElement);
      } else if (el.namespaceURI === XSL && el.localName === "value-of") {
        const v = this.evaluate(el.getAttribute("select")!);
        out.documentElement.setAttribute(`v${n++}`, v);
        out.documentElement.appendChild(out.createTextNode(v));
      } else if (el.namespaceURI !== XSL) {
        for (const a of Array.from(el.attributes)) {
          if (a.namespaceURI) continue;
          out.documentElement.setAttribute(
            `a${n++}`,
            a.value.replace(/\{([^}]*)\}/g, (_m, x: string) => this.evaluate(x))
          );
        }
      }
      for (const c of Array.from(el.children)) walk(c);
    };
    walk(root as Element);
    return out;
  }
  transformToFragment(source: Node, output: Document): DocumentFragment {
    const f = output.createDocumentFragment();
    f.appendChild(output.importNode(this.transformToDocument(source).documentElement, true));
    return f;
  }
}

function polyfillGeolocation(): void {
  if (!("geolocation" in navigator)) {
    Object.defineProperty(navigator, "geolocation", {
      value: {
        getCurrentPosition: () => undefined,
        watchPosition: () => 0,
        clearWatch: () => undefined,
      },
      configurable: true,
    });
  }
}

async function load(spoofing = true) {
  vi.resetModules();
  presetChannel();
  polyfillGeolocation();
  const state = await import("@/content/injected/state");
  const xslt = await import("@/content/injected/xslt-overrides");
  state.setTimezoneData({ identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 });
  state.setSpoofingEnabled(spoofing);
  class Processor extends FakeProcessor {}
  xslt.installXsltOverridesOn(Processor);
  return Processor as unknown as typeof XSLTProcessor;
}

const sheet = (body: string): Document =>
  new DOMParser().parseFromString(
    `<xsl:stylesheet version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}">` +
      `<xsl:template match="/">${body}</xsl:template></xsl:stylesheet>`,
    "text/xml"
  );
const source = (): Document => new DOMParser().parseFromString("<r/>", "text/xml");
const values = (doc: Document): string[] =>
  Array.from(doc.documentElement.attributes).map((a) => a.value);

beforeEach(() => {
  FakeProcessor.instances = [];
  FakeProcessor.failNextImport = false;
  FakeProcessor.hasDateTime = true;
});

describe("XSLTProcessor with spoofing on", () => {
  test("derived values, attributes and both transform methods use the spoofed zone", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(
      sheet(
        `<xsl:value-of select="substring(date:date-time(), 24)"/>` +
          `<p data-v="{date:date-time()}"/>` +
          `<xsl:value-of select="translate(date:date-time(), '0123456789', 'abcdefghij')"/>`
      )
    );
    const doc = xp.transformToDocument(source());
    for (const v of values(doc)) {
      expect(v).not.toContain("-08:00");
      expect(v).toContain("+09:00");
    }
    expect(values(doc)[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.0\d\d\+09:00$/);
    const frag = xp.transformToFragment(source(), document);
    const attrs = Array.from((frag.firstChild as Element).attributes).map((a) => a.value);
    expect(attrs[0]).toContain("+09:00");
    expect(attrs[0]).not.toContain("-08:00");
  });

  test("the page's parameters reach the transform, and later changes to them count", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(sheet(`<xsl:value-of select="concat($x, '/', date:date-time())"/>`));
    xp.setParameter(null, "x", "seven");
    expect(values(xp.transformToDocument(source()))[0]).toMatch(/seven.*\+09:00/);
    xp.removeParameter("", "x");
    expect(values(xp.transformToDocument(source()))[0]).toMatch(/null.*\+09:00/);
    expect(xp.getParameter("", "x")).toBe(null);
  });

  test("a stylesheet imported from a data: URL uses the spoofed zone too", async () => {
    const Processor = await load();
    const imported = sheet(`<xsl:value-of select="substring(date:date-time(), 24)"/>`);
    const href = `data:text/xsl,${encodeURIComponent(new XMLSerializer().serializeToString(imported))}`;
    const main = new DOMParser().parseFromString(
      `<xsl:stylesheet version="1.0" xmlns:xsl="${XSL}"><xsl:import href="${href}"/></xsl:stylesheet>`,
      "text/xml"
    );
    const xp = new Processor();
    xp.importStylesheet(main);
    const out = values(xp.transformToDocument(source()));
    expect(out[0]).toContain("+09:00");
    expect(out[0]).not.toContain("-08:00");
    // The page's stylesheet still points at its own URL.
    expect(main.documentElement.firstElementChild!.getAttribute("href")).toBe(href);
  });

  test("a stylesheet changed after it was imported is used as it is now", async () => {
    const Processor = await load();
    const doc = sheet(`<xsl:value-of select="'one'"/>`);
    const xp = new Processor();
    xp.importStylesheet(doc);
    expect(values(xp.transformToDocument(source()))).toEqual(["one"]);
    doc.getElementsByTagNameNS(XSL, "value-of")[0].setAttribute("select", "date:date-time()");
    expect(values(xp.transformToDocument(source()))[0]).toMatch(/\+09:00$/);
    // The page's tree itself is never changed.
    expect(doc.getElementsByTagNameNS(XSL, "value-of")[0].getAttribute("select")).toBe(
      "date:date-time()"
    );
  });

  test("after reset() the transform fails as it does natively", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(sheet(`<xsl:value-of select="date:date-time()"/>`));
    xp.reset();
    expect(() => xp.transformToDocument(source())).toThrow("NS_ERROR_NOT_INITIALIZED");
  });

  test("a stylesheet without the call runs on the page's own processor", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(sheet(`<xsl:value-of select="'plain'"/>`));
    expect(values(xp.transformToDocument(source()))).toEqual(["plain"]);
    expect(FakeProcessor.instances).toHaveLength(1);
  });

  test("when the copy can't be compiled, the page's processor runs the transform", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(sheet(`<xsl:value-of select="date:date-time()"/>`));
    FakeProcessor.failNextImport = true;
    expect(values(xp.transformToDocument(source()))).toEqual([SYSTEM_NOW]);
  });
});

describe("an engine without date:date-time()", () => {
  test("the stylesheet runs as written, and fails as it does natively", async () => {
    FakeProcessor.hasDateTime = false;
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(sheet(`<xsl:value-of select="date:date-time()"/>`));
    expect(() => xp.transformToDocument(source())).toThrow("unknown");
    // The page's processor and the one that asked the engine; no copy was compiled.
    expect(FakeProcessor.instances).toHaveLength(2);
  });
});

describe("XSLTProcessor with spoofing off", () => {
  test("the page's processor runs the stylesheet as written", async () => {
    const Processor = await load(false);
    const xp = new Processor();
    xp.importStylesheet(sheet(`<xsl:value-of select="date:date-time()"/>`));
    expect(values(xp.transformToDocument(source()))).toEqual([SYSTEM_NOW]);
    expect(FakeProcessor.instances).toHaveLength(1);
  });
});
