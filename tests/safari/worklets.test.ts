/**
 * Safari: `Worklet.prototype.addModule` gets the payload, as on the other
 * engines. The WebKit harness showed `blob:` and `data:` AudioWorklet modules,
 * with and without an import, read the spoofed zone with it.
 *
 * jsdom has no `Worklet` or `URL.createObjectURL`, so stubs are installed
 * before a fresh import of the modules, which capture natives when evaluated.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { deliverSettings, presetChannel } from "../helpers/channel";
const loaded: string[] = [];
/** The Blob behind each loaded blob: URL, read at load (the composed URL is released after). */
const loadedBlobs = new Map<string, Blob | undefined>();
class StubWorklet {}
const stubAddModule = function addModule(url: string): Promise<void> {
  loaded.push(String(url));
  loadedBlobs.set(String(url), minted.get(String(url)));
  return Promise.resolve();
};
Object.defineProperty(StubWorklet.prototype, "addModule", {
  value: stubAddModule,
  writable: true,
  configurable: true,
});
const minted = new Map<string, Blob>();
let mintCounter = 0;
const g = globalThis as unknown as Record<string, unknown>;
const savedCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const savedRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
// eslint-disable-next-line @typescript-eslint/unbound-method -- restored as-is, never called detached
const pristineToString = Function.prototype.toString;
beforeAll(async () => {
  g.Worklet = StubWorklet;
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
  delete g.Worklet;
  if (savedCreate) Object.defineProperty(URL, "createObjectURL", savedCreate);
  if (savedRevoke) Object.defineProperty(URL, "revokeObjectURL", savedRevoke);
});
describe("Safari worklets", () => {
  test("addModule is wrapped", () => {
    expect(StubWorklet.prototype).toHaveProperty("addModule");
    expect((StubWorklet.prototype as { addModule: unknown }).addModule).not.toBe(stubAddModule);
  });
  test("a blob: module loads behind the payload", async () => {
    const page = URL.createObjectURL(
      new Blob(["registerProcessor('p', class {});"], { type: "text/javascript" })
    );
    loaded.length = 0;
    await (new StubWorklet() as { addModule(u: string): Promise<void> }).addModule(page);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).not.toBe(page);
    const composed = loadedBlobs.get(loaded[0]);
    expect(composed?.type).toBe("text/javascript");
    expect(await composed?.text()).toContain("registerProcessor('p', class {});");
    expect(await composed?.text()).toMatch(/^import /);
  });
  test("a data: module loads behind the payload", async () => {
    const page = "data:text/javascript,registerProcessor('p', class {});";
    loaded.length = 0;
    await (new StubWorklet() as { addModule(u: string): Promise<void> }).addModule(page);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).not.toBe(page);
    expect(loaded[0]).toMatch(/^data:/);
  });
});
