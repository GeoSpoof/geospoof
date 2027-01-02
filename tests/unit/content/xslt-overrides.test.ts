/**
 * `xslt-overrides.ts` against a stand-in `XSLTProcessor` (jsdom has none).
 *
 * The stand-in reads the tree it was given at each transform, and evaluates
 * only what these tests need: each `xsl:value-of` and each literal result
 * attribute becomes an attribute of the output, its expression text with
 * `date:date-time()` evaluated in the system zone (a fixed Los Angeles value),
 * `$name` read from the parameters and `substring(x, n)` applied; an `xsl:if`
 * comparing two such values with `=` runs its `xsl:message terminate="yes"`.
 * `data:` imports are followed. So a value the real engine would compute from
 * the system zone shows up here as `-08:00`, wherever the stylesheet puts it.
 */
import { describe, test, expect, vi, beforeEach } from "vitest";
import { presetChannel } from "../../helpers/channel";

const XSL = "http://www.w3.org/1999/XSL/Transform";
const DATES = "http://exslt.org/dates-and-times";
const SYSTEM_NOW = "2026-12-30T00:48:05.016-08:00";

/**
 * A `data:` import as the engine loads it: its bytes (base64 where its type
 * ends in `;base64`, spaces allowed before it), decoded by the encoding its XML
 * declaration names (UTF-8 for none, or one there's no decoder for), and the
 * element its fragment names. Anything that isn't a stylesheet fails.
 */
function loadImport(href: string): Element {
  const hash = href.indexOf("#", 5);
  const path = hash === -1 ? href.slice(5) : href.slice(5, hash);
  const comma = path.indexOf(",");
  const type = path.slice(0, comma);
  let data = path
    .slice(comma + 1)
    .replace(/%([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  if (/; *base64$/i.test(type.trim())) data = atob(data.replace(/\s/g, ""));
  const bytes = Uint8Array.from(data, (c) => c.charCodeAt(0));
  let label = /^<\?xml[^>]*encoding="([^"]+)"/.exec(data)?.[1] ?? "utf-8";
  try {
    new TextDecoder(label);
  } catch {
    label = "utf-8";
  }
  const doc = new DOMParser().parseFromString(
    new TextDecoder(label, { fatal: true }).decode(bytes),
    "text/xml"
  );
  const id = hash === -1 ? "" : href.slice(hash + 1);
  const root = id === "" ? doc.documentElement : doc.querySelector(`[id="${id}"]`);
  if (
    !root ||
    !(
      (root.namespaceURI === XSL && root.localName === "stylesheet") ||
      root.hasAttributeNS(XSL, "version")
    )
  ) {
    throw new Error("not a stylesheet");
  }
  return root;
}
class FakeProcessor {
  static instances: FakeProcessor[] = [];
  style: Node | null = null;
  params = new Map<string, unknown>();
  imports = 0;
  constructor() {
    FakeProcessor.instances.push(this);
  }
  importStylesheet(style: Node): void {
    if (this.style) throw new Error("NS_ERROR_NOT_IMPLEMENTED");
    this.style = style;
    this.imports++;
  }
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
      .replace(/'/g, "")
      .replace(/substring\(([^,]*), (\d+)\)/g, (_m, v: string, n: string) =>
        v.slice(Number(n) - 1)
      );
  }
  transformToDocument(_source: Node): Document {
    if (!this.style) throw new Error("NS_ERROR_NOT_INITIALIZED");
    const root = this.style.nodeType === 9 ? (this.style as Document).documentElement : this.style;
    const out = document.implementation.createDocument(null, "out", null);
    let n = 0;
    const walk = (el: Element): void => {
      if (el.namespaceURI === XSL && el.localName === "import") {
        walk(loadImport(el.getAttribute("href")!));
      } else if (el.namespaceURI === XSL && el.localName === "if") {
        const [a, b] = el
          .getAttribute("test")!
          .split(" = ")
          .map((x) => this.evaluate(x));
        if (a === b && el.querySelector("*")?.getAttribute("terminate") === "yes") {
          throw new Error("terminated");
        }
        return;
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

const dataUrl = (doc: Document): string =>
  `data:text/xsl,${encodeURIComponent(new XMLSerializer().serializeToString(doc))}`;
const importing = (href: string, body = ""): Document =>
  new DOMParser().parseFromString(
    `<xsl:stylesheet version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}">` +
      `<xsl:import href="${href}"/><xsl:template match="/">${body}</xsl:template></xsl:stylesheet>`,
    "text/xml"
  );
const OFFSET = `<xsl:value-of select="substring(date:date-time(), 24)"/>`;
beforeEach(() => {
  FakeProcessor.instances = [];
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

  test("a transform that fails with the spoofed time fails for the page", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(
      sheet(
        `<xsl:if test="substring(date:date-time(), 24) = $js"><xsl:message terminate="yes"/></xsl:if>` +
          OFFSET
      )
    );
    xp.setParameter(null, "js", "+09:00");
    expect(() => xp.transformToDocument(source())).toThrow("terminated");
    xp.setParameter(null, "js", "-08:00");
    expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
  });
  test("the stylesheet is compiled once for many transforms, by the page's processor", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(sheet(OFFSET));
    for (let i = 0; i < 3; i++)
      expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
    const page = FakeProcessor.instances[0];
    expect(page.imports).toBe(1);
    // The page's processor and the one that asked the engine.
    expect(FakeProcessor.instances).toHaveLength(2);
    expect(page.params.size).toBe(0);
  });
  test("a stylesheet and the data: stylesheet it imports both use the spoofed zone", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(importing(dataUrl(sheet(OFFSET)), OFFSET));
    expect(values(xp.transformToDocument(source()))).toEqual(["+09:00", "+09:00"]);
  });
  test("data: imports nested at any depth use the spoofed zone", async () => {
    const Processor = await load();
    let href = dataUrl(sheet(OFFSET));
    for (let i = 0; i < 8; i++) href = dataUrl(importing(href));
    const xp = new Processor();
    xp.importStylesheet(importing(href));
    expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
  });
  test("a simplified stylesheet uses the spoofed zone", async () => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(
      new DOMParser().parseFromString(
        `<p xsl:version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}" data-v="{substring(date:date-time(), 24)}"/>`,
        "text/xml"
      )
    );
    expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
  });
  test("with spoofing turned off later, the stylesheet runs as written", async () => {
    const Processor = await load();
    const state = await import("@/content/injected/state");
    const xp = new Processor();
    xp.importStylesheet(sheet(OFFSET));
    xp.setParameter(null, "x", "kept");
    expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
    state.setSpoofingEnabled(false);
    expect(values(xp.transformToDocument(source()))).toEqual(["-08:00"]);
    expect(xp.getParameter("", "x")).toBe("kept");
    state.setSpoofingEnabled(true);
    expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
  });
});
describe("imports read as the engine reads them", () => {
  const latin = (s: string): string =>
    Array.from(s, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
  const sub = (decl: string, extra = ""): string =>
    `${decl}<xsl:stylesheet version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}">` +
    `<xsl:template match="/">${extra}${OFFSET}</xsl:template></xsl:stylesheet>`;
  const spoofedThrough = async (href: string): Promise<string[]> => {
    const Processor = await load();
    const xp = new Processor();
    xp.importStylesheet(importing(href.replace(/&/g, "&amp;").replace(/"/g, "&quot;")));
    return values(xp.transformToDocument(source()));
  };
  test("an encoding the engine doesn't know", async () => {
    const href = `data:text/xml,${latin(sub('<?xml version="1.0" encoding="foo"?>'))}`;
    expect(await spoofedThrough(href)).toEqual(["+09:00"]);
  });
  test("an encoding named after a long declaration", async () => {
    const decl = `<?xml version="1.0"${" ".repeat(400)}encoding="windows-1252"?>`;
    const href = `data:text/xml,${latin(sub(decl, "<xsl:text>\u00e9</xsl:text>"))}`;
    expect(await spoofedThrough(href)).toEqual(["+09:00"]);
  });
  test("a simplified stylesheet whose root element is named parsererror", async () => {
    const lre =
      `<parsererror xsl:version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}"` +
      ` v="{substring(date:date-time(), 24)}"/>`;
    expect(await spoofedThrough(`data:text/xml,${encodeURIComponent(lre)}`)).toEqual(["+09:00"]);
  });
  test("a stylesheet embedded in the imported document, named by the URL's fragment", async () => {
    const embedded =
      `<r><xsl:stylesheet id="s" version="1.0" xmlns:xsl="${XSL}" xmlns:date="${DATES}">` +
      `<xsl:template match="/">${OFFSET}</xsl:template></xsl:stylesheet></r>`;
    expect(await spoofedThrough(`data:text/xml,${encodeURIComponent(embedded)}#s`)).toEqual([
      "+09:00",
    ]);
  });
  test("base64 with spaces before the word", async () => {
    const href = `data:text/xml;  base64,${btoa(sub(""))}`;
    expect(await spoofedThrough(href)).toEqual(["+09:00"]);
  });
});
describe("watching stylesheet documents", () => {
  test("processors that share a stylesheet document share one observer", async () => {
    const Real = globalThis.MutationObserver;
    let created = 0;
    globalThis.MutationObserver = class extends Real {
      constructor(callback: MutationCallback) {
        super(callback);
        created++;
      }
    };
    try {
      const Processor = await load();
      const doc = sheet(OFFSET);
      const processors: XSLTProcessor[] = [];
      for (let i = 0; i < 20; i++) {
        const xp = new Processor();
        xp.importStylesheet(doc);
        expect(values(xp.transformToDocument(source()))).toEqual(["+09:00"]);
        processors.push(xp);
      }
      expect(created).toBe(1);
      // A change to the document still reaches every processor.
      doc.getElementsByTagNameNS(XSL, "value-of")[0].setAttribute("select", "'changed'");
      for (const xp of processors) {
        expect(values(xp.transformToDocument(source()))).toEqual(["changed"]);
      }
    } finally {
      globalThis.MutationObserver = Real;
    }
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
