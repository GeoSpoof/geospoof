import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * `readBlobUrl` reads a `blob:` URL GeoSpoof didn't see created (one made in
 * a worker), and a module worker or worklet is patched only when the type it
 * returns is a JavaScript MIME type. The stub answers as Firefox does: once
 * `overrideMimeType` was called, `getResponseHeader("content-type")` reports
 * the overridden type instead of the blob's own.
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
    if (name.toLowerCase() !== "content-type" || !this.entry) return null;
    return this.override ?? this.entry.type;
  }
  get responseText(): string {
    const entry = this.entry as Entry;
    const type = this.override ?? entry.type;
    const label = charsetOf(type) === "iso-8859-1" ? "latin1" : "utf-8";
    return new TextDecoder(label).decode(entry.bytes);
  }
  get overridden(): boolean {
    return this.override !== null;
  }
}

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
