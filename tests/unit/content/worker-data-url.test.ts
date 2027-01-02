// @vitest-environment node
/**
 * `__gsComposeData` (COMPOSE_DATA_SOURCE) composes a patched `data:` worker URL
 * from a page's `data:` URL. It runs in worker scope, so it is evaluated here
 * in a `node:vm` context that holds only `URL`, `atob`, `encodeURIComponent`
 * and `TextDecoder`, which proves the source is self-contained. Node's
 * `fetch` on `data:` URLs (undici's implementation of the fetch `data:` URL
 * processor) is the reference decoder: a composed URL is right when it decodes
 * to the payload, a newline, and whatever the page's own URL decodes to.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from "vitest";
import vm from "node:vm";
import { Worker } from "node:worker_threads";
import {
  COMPOSE_DATA_SOURCE,
  MAX_DATA_URL,
  UNLOADABLE_DATA_URL,
  copyOptions,
  decodeDataUrl,
  inlineHref,
  parseScriptUrl,
  withoutHashbang,
} from "@/content/injected/worker-data-url";

type Compose = (url: string, payload: string) => string | null;
interface Helpers {
  compose: Compose;
  decode: (url: string) => string | null;
  inlineHref: (url: string) => string | null;
  fits: (url: string) => boolean;
  unloadable: string;
  context: vm.Context;
}

function loadHelpers(source = COMPOSE_DATA_SOURCE): Helpers {
  const context = vm.createContext({ URL, atob, encodeURIComponent, TextDecoder });
  const h = vm.runInContext(
    `${source}\n({ compose: __gsComposeData, decode: __gsDecodeData, inlineHref: __gsInlineHref, fits: __gsDataUrlFits, unloadable: __gsUnloadableData })`,
    context
  ) as Omit<Helpers, "context">;
  return { ...h, context };
}

// tests/setup.ts replaces the global `fetch` with a mock, so the reference
// decoder runs Node's own fetch in a worker thread, whose globals it doesn't touch.
const DECODER_SOURCE = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", async ({ id, url }) => {
  try {
    const text = await (await fetch(url)).text();
    parentPort.postMessage({ id, text });
  } catch (err) {
    parentPort.postMessage({ id, error: String(err) });
  }
});
`;

let decoder: Worker;
let nextId = 0;
const waiting = new Map<number, { resolve: (text: string) => void; reject: (e: Error) => void }>();

beforeAll(() => {
  decoder = new Worker(DECODER_SOURCE, { eval: true });
  decoder.on("message", (msg: { id: number; text?: string; error?: string }) => {
    const entry = waiting.get(msg.id);
    if (!entry) return;
    waiting.delete(msg.id);
    if (msg.error !== undefined) entry.reject(new Error(msg.error));
    else entry.resolve(msg.text ?? "");
  });
});

afterAll(async () => {
  await decoder.terminate();
});

function decode(dataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    decoder.postMessage({ id, url: dataUrl });
  });
}

const helpers = loadHelpers();
const compose = helpers.compose;
const PAYLOAD = 'var __p = "payload ✓ 100% #1 $& \\u00e9";';

/** What every composed URL starts with, before the page's body. */
function prefixFor(payload: string): string {
  return "data:application/javascript," + encodeURIComponent(payload + "\n");
}

/** The composer as the Chromium build has it, the one engine with a length limit. */
const chromium = {} as { source: string; helpers: Helpers };
beforeAll(async () => {
  vi.stubGlobal("__CHROMIUM__", true);
  vi.resetModules();
  try {
    const mod = await import("@/content/injected/worker-data-url");
    chromium.source = mod.COMPOSE_DATA_SOURCE;
    chromium.helpers = loadHelpers(mod.COMPOSE_DATA_SOURCE);
  } finally {
    vi.unstubAllGlobals();
  }
});
describe("__gsComposeData", () => {
  test("the source names none of the WORKER_WRAPPER placeholders", () => {
    expect(COMPOSE_DATA_SOURCE).not.toContain("__ORIGINAL_SCRIPT_URL__");
    expect(COMPOSE_DATA_SOURCE).not.toContain("__SPOOF_CORE__");
    expect(COMPOSE_DATA_SOURCE).not.toContain("__NESTED_WRAPPER_TEMPLATE__");
  });
  test("the limit is Chromium's alone: elsewhere a URL of any length fits", async () => {
    expect(chromium.source).toContain(String(MAX_DATA_URL));
    expect(helpers.fits(`data:application/javascript,${"a".repeat(MAX_DATA_URL * 3)}`)).toBe(true);
    expect(
      chromium.helpers.fits(`data:application/javascript,${"a".repeat(MAX_DATA_URL * 3)}`)
    ).toBe(false);
    expect(
      await decode(
        compose(`data:application/javascript,${"a".repeat(MAX_DATA_URL)}`, PAYLOAD) as string
      )
    ).toBe(PAYLOAD + "\n" + "a".repeat(MAX_DATA_URL));
  });

  test("percent-encoded body is appended as the parsed URL has it (lone %, #fragment, raw non-ASCII)", async () => {
    const page =
      'data:text/javascript;charset=utf-8,var a = "50%"; var b = "%41%zz"; var c = "é日本"; postMessage(a)#frag';
    const composed = compose(page, PAYLOAD);
    expect(composed).not.toBeNull();
    const parsed = new URL(page).href;
    expect(composed).toBe(
      prefixFor(PAYLOAD) + parsed.slice(parsed.indexOf(",") + 1, parsed.indexOf("#"))
    );
    const pageText = await decode(page);
    expect(pageText).toBe('var a = "50%"; var b = "A%zz"; var c = "é日本"; postMessage(a)');
    expect(await decode(composed as string)).toBe(PAYLOAD + "\n" + pageText);
  });

  test("a leading hashbang is written as a comment behind the payload (percent, base64, byte order mark)", async () => {
    const rest = '/usr/bin/env node\n"use strict"; postMessage(1)';
    const bytes = "#!" + rest;
    for (const page of [
      "data:text/javascript," + encodeURIComponent(bytes),
      "data:text/javascript,%23!" + encodeURIComponent(rest),
      "data:text/javascript,%EF%BB%BF" + encodeURIComponent(bytes),
      "data:text/javascript;base64," + btoa(bytes),
      "data:text/javascript;base64," + btoa("\xEF\xBB\xBF" + bytes),
    ]) {
      expect(await decode(page)).toBe(bytes);
      expect(await decode(compose(page, PAYLOAD) as string)).toBe(PAYLOAD + "\n//" + rest);
    }
    // Anywhere but the very start, "#!" is the page's own text.
    const later = "data:text/javascript," + encodeURIComponent(" #!x");
    expect(await decode(compose(later, PAYLOAD) as string)).toBe(PAYLOAD + "\n #!x");
    expect(withoutHashbang("#!x\ny")).toBe("//x\ny");
    expect(withoutHashbang(" #!x")).toBe(" #!x");
    expect(withoutHashbang("#")).toBe("#");
  });

  test("base64 body: decodes to the same bytes, printable bytes kept literally", async () => {
    let printable = "";
    for (let c = 0x20; c <= 0x7e; c++) printable += String.fromCharCode(c);
    const source = `${printable}\u0000\u007f\t\r\n é日本😀 // end`;
    const b64 = Buffer.from(source, "utf8").toString("base64");
    const page = `data:application/javascript;base64,${b64}`;

    const composed = compose(page, PAYLOAD);
    expect(composed).not.toBeNull();
    const pageText = await decode(page);
    expect(pageText).toBe(source);
    expect(await decode(composed as string)).toBe(PAYLOAD + "\n" + source);

    const rest = (composed as string).slice(prefixFor(PAYLOAD).length);
    for (let c = 0x21; c <= 0x7e; c++) {
      const ch = String.fromCharCode(c);
      if (ch === "#" || ch === "%") continue;
      expect(rest, `byte 0x${c.toString(16)} should appear literally`).toContain(ch);
    }
    expect(rest).not.toContain("#");
    expect(rest.replace(/%[0-9A-F]{2}/g, "")).not.toContain("%");
  });

  test("base64 metadata is matched with spaces and in any case; the fragment is dropped", async () => {
    const source = "postMessage(1)";
    const b64 = Buffer.from(source, "utf8").toString("base64");
    const page = `data:application/javascript ; BASE64 ,${b64}#frag`;
    const composed = compose(page, PAYLOAD);
    expect(composed).not.toBeNull();
    expect(composed).not.toContain("#");
    expect(await decode(composed as string)).toBe(PAYLOAD + "\n" + source);
  });

  test("the length check measures the parsed length: raw é counts as %C3%A9", () => {
    const body = "é".repeat(400_000);
    const page = `data:application/javascript,${body}`;
    // Under the limit as a string, over it once parsed.
    expect(prefixFor("p").length + body.length).toBeLessThanOrEqual(MAX_DATA_URL);
    expect(new URL(prefixFor("p") + body).href.length).toBeGreaterThan(MAX_DATA_URL);
    const composed = chromium.helpers.compose(page, "p");
    expect(composed).not.toBeNull();
    expect(chromium.helpers.fits(composed as string)).toBe(false);
  });

  test("a parsed length of exactly MAX_DATA_URL fits, one more does not", () => {
    const prefixLength = new URL(prefixFor(PAYLOAD)).href.length;
    const fits = "a".repeat(MAX_DATA_URL - prefixLength);
    const accepted = chromium.helpers.compose(`data:application/javascript,${fits}`, PAYLOAD);
    expect(accepted).not.toBeNull();
    expect(new URL(accepted as string).href.length).toBe(MAX_DATA_URL);
    expect(chromium.helpers.fits(accepted as string)).toBe(true);
    const over = chromium.helpers.compose(`data:application/javascript,${fits}a`, PAYLOAD);
    expect(chromium.helpers.fits(over as string)).toBe(false);
  });

  test("no comma, or invalid base64: null", () => {
    expect(compose("data:application/javascript", PAYLOAD)).toBeNull();
    expect(compose("data:application/javascript;base64,@@@@", PAYLOAD)).toBeNull();
    expect(compose("data:application/javascript;base64,a", PAYLOAD)).toBeNull();
    expect(compose("data:application/javascript;base64,é", PAYLOAD)).toBeNull();
  });
});

/**
 * data: URLs the fetch data: URL processor decodes, written in ways a decoder
 * that doesn't follow it gets wrong. Each decodes to SOURCE, then any comment.
 */
const SOURCE = 'postMessage("ok é 100%")';
const B64 = Buffer.from(SOURCE, "utf8").toString("base64");
const LOADABLE: Array<[string, string]> = [
  ["plain", "data:text/javascript," + encodeURIComponent(SOURCE)],
  ["lone %", "data:text/javascript," + encodeURIComponent(SOURCE) + "//%"],
  ["lone % before non-hex", "data:text/javascript," + encodeURIComponent(SOURCE) + "//%zz%4"],
  ["raw non-ASCII", 'data:text/javascript,postMessage("ok é 100%25")'],
  ["base64", "data:text/javascript;base64," + B64],
  [
    "percent-encoded base64",
    "data:text/javascript;base64,%" + B64.charCodeAt(0).toString(16) + B64.slice(1),
  ],
  ["upper-case BASE64", "data:text/javascript;BASE64," + B64],
  ["spaces around base64", "data:text/javascript ;  base64 ," + B64],
  ["base64 with whitespace", "data:text/javascript;base64," + B64.slice(0, 4) + " " + B64.slice(4)],
  ["fragment", "data:text/javascript," + encodeURIComponent(SOURCE) + "#x"],
  ["base64 and a fragment", "data:text/javascript;base64," + B64 + "#x%"],
  ["leading space", "  data:text/javascript," + encodeURIComponent(SOURCE)],
  ["upper-case scheme", "DATA:text/javascript," + encodeURIComponent(SOURCE)],
  ["tab in the scheme", "da\tta:text/javascript," + encodeURIComponent(SOURCE)],
];
const UNLOADABLE_URLS = [
  "data:text/javascript",
  "data:text/javascript;base64,@@@@",
  "data:text/javascript;base64,a",
  "data:text/javascript;base64,%",
];

describe("decoding a data: URL as the browser does", () => {
  test.each(LOADABLE)(
    "%s: decodeDataUrl and __gsDecodeData agree with the reference",
    async (_label, url) => {
      const reference = await decode(url);
      expect(reference.startsWith(SOURCE)).toBe(true);
      expect(decodeDataUrl(url)).toBe(reference);
      expect(helpers.decode(url)).toBe(reference);
    }
  );

  test.each(LOADABLE)(
    "%s: the composed URL decodes to the payload and the source",
    async (_label, url) => {
      const composed = compose(url, PAYLOAD);
      expect(composed).not.toBeNull();
      expect(await decode(composed as string)).toBe(PAYLOAD + "\n" + (await decode(url)));
    }
  );

  test("invalid UTF-8 decodes with replacement characters", async () => {
    const url = "data:text/javascript,%FF%FEx";
    const expected = await decode(url);
    expect(decodeDataUrl(url)).toBe(expected);
    expect(helpers.decode(url)).toBe(expected);
  });

  test.each(UNLOADABLE_URLS)(
    "%s: the reference refuses it, and so do the decoders",
    async (url) => {
      await expect(decode(url)).rejects.toThrow();
      expect(decodeDataUrl(url)).toBeNull();
      expect(helpers.decode(url)).toBeNull();
      expect(compose(url, PAYLOAD)).toBeNull();
    }
  );

  test("the URL that stands in for one that can't load can't load either", async () => {
    expect(helpers.unloadable).toBe(UNLOADABLE_DATA_URL);
    await expect(decode(UNLOADABLE_DATA_URL)).rejects.toThrow();
  });

  test("inlineHref: blob: and data: by their parsed scheme, without the fragment", () => {
    for (const read of [inlineHref, helpers.inlineHref]) {
      expect(read(" BLOB:https://example.com/abc#frag")).toBe("blob:https://example.com/abc");
      expect(read("DATA:,x#y")).toBe("data:,x");
      expect(read("https://example.com/w.js")).toBeNull();
      expect(read("/w.js")).toBeNull();
      expect(read("blob")).toBeNull();
    }
  });

  test("parseScriptUrl: parsed against the base, and whether the URL names the base", () => {
    const blobBase = "blob:https://example.com/abc";
    expect(parseScriptUrl("#x", blobBase)).toEqual({
      inline: blobBase,
      sameAsBase: `${blobBase}#x`,
    });
    expect(parseScriptUrl(" #x", blobBase).inline).toBe(blobBase);
    expect(parseScriptUrl("w.js", blobBase)).toEqual({ inline: null, sameAsBase: null });
    const page = "https://example.com/dir/page.html?q#f";
    expect(parseScriptUrl("#x", page)).toEqual({
      inline: null,
      sameAsBase: "https://example.com/dir/page.html?q#x",
    });
    expect(parseScriptUrl("w.js", page)).toEqual({ inline: null, sameAsBase: null });
    expect(parseScriptUrl("#x", undefined)).toEqual({ inline: null, sameAsBase: null });
  });
  test("copyOptions: listed members read once, in order; others read by the caller from the page's object", () => {
    const reads: string[] = [];
    const receivers: unknown[] = [];
    const page = Object.create(
      {
        get extra() {
          receivers.push(this);
          return "extra";
        },
      },
      {
        name: { get: () => (reads.push("name"), { toString: () => "n" }), enumerable: true },
        type: { get: () => (reads.push("type"), undefined), enumerable: true },
      }
    ) as Record<string, unknown>;
    const copy = copyOptions(page, ["name", "type"]) as Record<string, unknown>;
    expect(reads).toEqual(["name", "type"]);
    expect([copy.name, copy.type, copy.name]).toEqual(["n", undefined, "n"]);
    expect(reads).toEqual(["name", "type"]);
    expect(copy.extra).toBe("extra");
    expect(receivers).toEqual([page]);
    expect(receivers[0]).toBe(page);
    expect(copyOptions("a name", ["name"])).toBe("a name");
    expect(() => copyOptions({ name: Symbol("s") }, ["name"])).toThrow(TypeError);
  });
  test("the worker-scope helpers use the built-ins captured when they were evaluated", () => {
    const h = loadHelpers();
    const base64Url = LOADABLE[5][1];
    const before = h.compose(base64Url, PAYLOAD);
    vm.runInContext(
      `
      encodeURIComponent = function () { return ""; };
      atob = function () { throw new Error("replaced"); };
      URL = function () { throw new Error("replaced"); };
      TextDecoder = function () { throw new Error("replaced"); };
      String.prototype.indexOf = function () { return -1; };
      String.prototype.substring = function () { return ""; };
      String.prototype.charCodeAt = function () { return 0; };
      String.fromCharCode = function () { return ""; };
      Array.prototype.join = function () { return ""; };
      Object.defineProperty(Array.prototype, "0", { set: function () { throw new Error("set"); }, configurable: true });
      Object.defineProperty(Object.prototype, "get", { get: function () { throw new Error("read"); }, configurable: true });
      Object.defineProperty = function () { throw new Error("replaced"); };
      Reflect.apply = function () { throw new Error("replaced"); };
      `,
      h.context
    );
    expect(h.compose(base64Url, PAYLOAD)).toBe(before);
    expect(h.decode(LOADABLE[3][1])).toBe(SOURCE);
    expect(h.inlineHref("DATA:,x")).toBe("data:,x");
    expect(h.fits(before as string)).toBe(true);
  });
});
