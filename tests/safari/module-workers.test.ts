/**
 * Safari: inline module workers and module SharedWorkers get the payload, as on
 * the other engines. The WebKit harness showed `blob:` and `data:` module
 * workers, one importing an absolute-URL module, and `blob:` and `data:` module
 * SharedWorkers start and read the spoofed zone with it.
 *
 * jsdom has no `Worker` or `URL.createObjectURL`, and the modules capture
 * natives when they're evaluated, so stubs are installed before a fresh import.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { deliverSettings, presetChannel } from "../helpers/channel";

const constructed: Array<{ url: string; options: unknown }> = [];

class StubWorker {
  constructor(url: string | URL, options?: unknown) {
    constructed.push({ url: String(url), options });
  }
  postMessage(): void {}
  terminate(): void {}
}

class StubSharedWorker {
  port = { start(): void {} };
  constructor(url: string | URL, options?: unknown) {
    constructed.push({ url: String(url), options });
  }
}

const minted = new Map<string, Blob>();
let mintCounter = 0;
const g = globalThis as unknown as Record<string, unknown>;
const savedWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
const savedSharedWorker = Object.getOwnPropertyDescriptor(globalThis, "SharedWorker");
const savedCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const savedRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
// eslint-disable-next-line @typescript-eslint/unbound-method -- restored as-is, never called detached
const pristineToString = Function.prototype.toString;

beforeAll(async () => {
  Object.defineProperty(globalThis, "Worker", {
    value: StubWorker,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, "SharedWorker", {
    value: StubSharedWorker,
    writable: true,
    configurable: true,
  });
  URL.createObjectURL = (obj: Blob) => {
    const url = `blob:http://localhost:3000/stub-${++mintCounter}`;
    minted.set(url, obj);
    return url;
  };
  URL.revokeObjectURL = (url: string) => void minted.delete(url);
  vi.resetModules();
  presetChannel();
  const masking = await import("@/content/injected/function-masking");
  const settings = await import("@/content/injected/settings-listener");
  const patching = await import("@/content/injected/worker-patching");
  masking.initFunctionMasking();
  settings.installSettingsListener();
  patching.installWorkerPatching();
  await deliverSettings({
    enabled: true,
    location: null,
    timezone: { identifier: "Asia/Tokyo", offset: -540, dstOffset: 0 },
    debugLogging: false,
    verbosityLevel: "INFO",
    webrtcProtection: false,
    preserveGeolocationPrompt: false,
    locale: null,
  });
});

afterAll(() => {
  Function.prototype.toString = pristineToString;
  if (savedWorker) Object.defineProperty(globalThis, "Worker", savedWorker);
  else delete g.Worker;
  if (savedSharedWorker) Object.defineProperty(globalThis, "SharedWorker", savedSharedWorker);
  else delete g.SharedWorker;
  if (savedCreate) Object.defineProperty(URL, "createObjectURL", savedCreate);
  if (savedRevoke) Object.defineProperty(URL, "revokeObjectURL", savedRevoke);
});

const SOURCE = "postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone);";
type WorkerCtor = new (url: string, options?: WorkerOptions) => StubWorker;

describe("Safari inline module workers", () => {
  test("a blob: module worker starts from a blob of the payload and its source", async () => {
    expect(__SAFARI__).toBe(true);
    const url = URL.createObjectURL(new Blob([SOURCE], { type: "text/javascript" }));
    new (window.Worker as unknown as WorkerCtor)(url, { type: "module" });
    const last = constructed[constructed.length - 1];
    expect(last.url).not.toBe(url);
    // A copy the browser reads the members from.
    expect((last.options as { type?: unknown }).type).toBe("module");
    const blob = minted.get(last.url) as Blob;
    expect(blob.type).toBe("text/javascript");
    const text = await blob.text();
    expect(text.endsWith(SOURCE)).toBe(true);
    expect(text).toContain('"Asia/Tokyo"');
  });

  test("a data: module worker starts from a data: URL of the payload and its source", () => {
    const url = "data:text/javascript," + encodeURIComponent(SOURCE);
    new (window.Worker as unknown as WorkerCtor)(url, { type: "module" });
    const last = constructed[constructed.length - 1];
    expect(last.url.startsWith("data:text/javascript;charset=utf-8,")).toBe(true);
    const text = decodeURIComponent(last.url.slice(last.url.indexOf(",") + 1));
    expect(text.endsWith(SOURCE)).toBe(true);
    expect(text).toContain('"Asia/Tokyo"');
  });
});

const SHARED_SOURCE = "onconnect = (e) => e.ports[0].postMessage(1);";
type SharedWorkerCtor = new (url: string, options?: WorkerOptions) => StubSharedWorker;

describe("Safari inline module SharedWorkers", () => {
  test("a blob: module SharedWorker starts from a blob of the payload and its source", async () => {
    const url = URL.createObjectURL(new Blob([SHARED_SOURCE], { type: "text/javascript" }));
    new (window.SharedWorker as unknown as SharedWorkerCtor)(url, { type: "module" });
    const last = constructed[constructed.length - 1];
    expect(last.url).not.toBe(url);
    expect((last.options as { type?: unknown }).type).toBe("module");
    const blob = minted.get(last.url) as Blob;
    expect(blob.type).toBe("text/javascript");
    const text = await blob.text();
    expect(text.endsWith(SHARED_SOURCE)).toBe(true);
    expect(text).toContain('"Asia/Tokyo"');
  });

  test("a data: module SharedWorker starts from a data: URL of the payload and its source", () => {
    const url = "data:text/javascript," + encodeURIComponent(SHARED_SOURCE);
    new (window.SharedWorker as unknown as SharedWorkerCtor)(url, { type: "module" });
    const last = constructed[constructed.length - 1];
    expect(last.url.startsWith("data:text/javascript;charset=utf-8,")).toBe(true);
    const text = decodeURIComponent(last.url.slice(last.url.indexOf(",") + 1));
    expect(text.endsWith(SHARED_SOURCE)).toBe(true);
    expect(text).toContain('"Asia/Tokyo"');
  });
});
