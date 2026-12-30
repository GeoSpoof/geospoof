import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * `readBlobUrl` reads a `blob:` URL GeoSpoof didn't see created (one made in
 * a worker), and a module worker or worklet is patched only when the type it
 * returns is a JavaScript MIME type. The stub answers as Firefox does: once
 * `overrideMimeType` was called, `getResponseHeader("content-type")` reports
 * the overridden type instead of the blob's own.
 *
 * `readBlobUrlBytes` reads the bytes under `x-user-defined`. As in Firefox, a
 * byte order mark still chooses the decoding (the mark itself removed), and
 * `content-length` reports the blob's size.
 */

interface Entry {
  bytes: Uint8Array;
  type: string;
}

const blobs = new Map<string, Entry>();
const requests: FirefoxLikeXHR[] = [];

function charsetOf(type: string): string {
  const match = /;\s*charset\s*=\s*"?([^";]*)/i.exec(type);
  return match ? match[1].trim().toLowerCase() : "utf-8";
}

class FirefoxLikeXHR {
  private url = "";
  private override: string | null = null;
  private entry: Entry | null = null;

  constructor() {
    requests.push(this);
  }
  open(_method: string, url: string, _async: boolean): void {
    this.url = url;
  }
  overrideMimeType(type: string): void {
    this.override = type;
  }
  send(): void {
    const entry = blobs.get(this.url);
    if (!entry) throw new DOMException("NetworkError", "NetworkError");
    this.entry = entry;
  }
  getResponseHeader(name: string): string | null {
    if (!this.entry) return null;
    if (name.toLowerCase() === "content-length") {
      return hideLength ? null : String(this.entry.bytes.byteLength);
    }
    if (name.toLowerCase() !== "content-type") return null;
    return this.override ?? this.entry.type;
  }
  get responseText(): string {
    const entry = this.entry as Entry;
    const type = this.override ?? entry.type;
    const [b0, b1, b2] = entry.bytes;
    if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf)
      return new TextDecoder("utf-8").decode(entry.bytes);
    if (b0 === 0xff && b1 === 0xfe) return new TextDecoder("utf-16le").decode(entry.bytes);
    if (b0 === 0xfe && b1 === 0xff) return new TextDecoder("utf-16be").decode(entry.bytes);
    if (charsetOf(type) === "x-user-defined") {
      let text = "";
      for (const b of entry.bytes) text += String.fromCharCode(b < 0x80 ? b : 0xf700 + b);
      return text;
    }
    const label = charsetOf(type) === "iso-8859-1" ? "latin1" : "utf-8";
    return new TextDecoder(label).decode(entry.bytes);
  }
  get overridden(): boolean {
    return this.override !== null;
  }
}

let hideLength = false;
const realXHR = globalThis.XMLHttpRequest;

async function load(): Promise<typeof import("@/shared/intrinsics")> {
  vi.resetModules();
  globalThis.XMLHttpRequest = FirefoxLikeXHR as unknown as typeof XMLHttpRequest;
  return import("@/shared/intrinsics");
}

function blobUrl(source: string, type: string): string {
  const url = `blob:http://localhost/${blobs.size}`;
  blobs.set(url, { bytes: new TextEncoder().encode(source), type });
  return url;
}

beforeEach(() => {
  blobs.clear();
  requests.length = 0;
  hideLength = false;
});

afterEach(() => {
  globalThis.XMLHttpRequest = realXHR;
});

describe("readBlobUrl", () => {
  test("reports the blob's own type, in one read", async () => {
    const { readBlobUrl } = await load();
    for (const type of ["text/javascript", "application/javascript;charset=utf-8", ""]) {
      requests.length = 0;
      const url = blobUrl("postMessage('é')", type);
      expect(readBlobUrl(url), type).toEqual({ text: "postMessage('é')", type });
      expect(requests.length, type).toBe(1);
      expect(requests[0].overridden, type).toBe(false);
    }
  });

  test("decodes the text as UTF-8 where the type names another charset or XML", async () => {
    const { readBlobUrl } = await load();
    for (const type of [
      "text/javascript;charset=iso-8859-1",
      'text/javascript; charset="ISO-8859-1"',
      "application/xml",
      "image/svg+xml",
    ]) {
      requests.length = 0;
      const url = blobUrl("postMessage('é')", type);
      expect(readBlobUrl(url), type).toEqual({ text: "postMessage('é')", type });
      expect(requests.length, type).toBe(2);
      expect(requests[1].overridden, type).toBe(true);
    }
  });

  test("is null for a URL it can't read", async () => {
    const { readBlobUrl } = await load();
    expect(readBlobUrl("blob:http://localhost/missing")).toBeNull();
  });
});
describe("readBlobUrlBytes", () => {
  const sheet = (text: string): string =>
    `<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/">${text}</xsl:template></xsl:stylesheet>`;
  function bytesUrl(bytes: number[]): string {
    const url = `blob:http://localhost/${blobs.size}`;
    blobs.set(url, { bytes: Uint8Array.from(bytes), type: "application/xml" });
    return url;
  }
  function utf16(text: string, littleEndian: boolean): number[] {
    const out = littleEndian ? [0xff, 0xfe] : [0xfe, 0xff];
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      out.push(...(littleEndian ? [c & 0xff, c >> 8] : [c >> 8, c & 0xff]));
    }
    return out;
  }
  const utf8 = (text: string): number[] => [...new TextEncoder().encode(text)];
  test("returns the bytes as they are where they have no byte order mark", async () => {
    const { readBlobUrlBytes } = await load();
    const bytes = utf8(sheet("é あ"));
    expect(readBlobUrlBytes(bytesUrl(bytes))).toEqual(bytes);
  });
  test.each([false, true])(
    "reads a stylesheet behind a byte order mark as the engine does (size hidden: %s)",
    async (hidden) => {
      hideLength = hidden;
      const { readBlobUrlBytes } = await load();
      const { xmlReadings } = await import("@/shared/xslt-date-rewrite");
      for (const text of [sheet("é"), sheet("あ"), sheet("é あ 😀")]) {
        for (const bytes of [
          [0xef, 0xbb, 0xbf, ...utf8(text)],
          utf16(text, true),
          utf16(text, false),
        ]) {
          expect(xmlReadings(readBlobUrlBytes(bytesUrl(bytes)) ?? []), text).toEqual([text]);
        }
      }
    }
  );
  test("runs no index setter or length getter a page put on a prototype", async () => {
    const { readBlobUrlBytes } = await load();
    const text = sheet("é あ");
    const inputs = [utf8(text), [0xef, 0xbb, 0xbf, ...utf8(text)], utf16(text, true)];
    const urls = inputs.map(bytesUrl);
    // A string, not an array: pushing onto an array would run the setters.
    let hits = "";
    // Results in a plain object, which the armed Array.prototype setters don't reach.
    const results: Record<number, number[] | null> = {};
    for (const key of ["0", "3"]) {
      Object.defineProperty(Array.prototype, key, {
        configurable: true,
        set(this: unknown) {
          if (this !== requests) hits += `Array.prototype[${key}] `;
        },
      });
    }
    Object.defineProperty(Uint8Array.prototype, "length", {
      configurable: true,
      get(this: Uint8Array) {
        hits += "Uint8Array.prototype.length ";
        return this.byteLength;
      },
    });
    try {
      for (let i = 0; i < urls.length; i++) results[i] = readBlobUrlBytes(urls[i]);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)["0"];
      delete (Array.prototype as unknown as Record<string, unknown>)["3"];
      delete (Uint8Array.prototype as unknown as Record<string, unknown>).length;
    }
    expect(hits).toBe("");
    expect(results[0]).toEqual(inputs[0]);
    expect(results[1]).toEqual(inputs[1]);
    expect(results[2]).toEqual([0xef, 0xbb, 0xbf, ...utf8(text)]);
  });
  test("reads an ASCII stylesheet behind a byte order mark", async () => {
    const { readBlobUrlBytes } = await load();
    const { xmlReadings } = await import("@/shared/xslt-date-rewrite");
    const text = sheet("ok");
    expect(
      xmlReadings(readBlobUrlBytes(bytesUrl([0xef, 0xbb, 0xbf, ...utf8(text)])) ?? [])
    ).toEqual([text]);
    expect(xmlReadings(readBlobUrlBytes(bytesUrl(utf16(text, true))) ?? [])).toEqual([text]);
  });
});
