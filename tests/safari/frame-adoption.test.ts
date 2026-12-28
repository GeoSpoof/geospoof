/**
 * Safari: a subframe's content script adopts its same-origin parent's applied
 * payload at document_start. WebKit runs content.js before the injected
 * script, so nothing listens yet; the payload reaches the injected script when
 * it asks for the queued seeds, before any page script.
 */
import { afterEach, describe, expect, test, vi, type Mock } from "vitest";
import { presetChannel, SETTINGS_EVENT, SEED_EVENT } from "../helpers/channel";
import { ADOPT_KEY } from "@/content/frame-adoption";
import { seedReadyEvent } from "@/shared/seed/event";

const saved = {
  top: Object.getOwnPropertyDescriptor(window, "top")!,
  parent: Object.getOwnPropertyDescriptor(window, "parent")!,
};
afterEach(() => {
  Object.defineProperty(window, "top", saved.top);
  Object.defineProperty(window, "parent", saved.parent);
});

const ADOPTED = {
  enabled: true,
  location: { latitude: 35.6762, longitude: 139.6503, accuracy: 10 },
  timezone: { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
  debugLogging: false,
  verbosityLevel: "INFO",
  webrtcProtection: false,
  accuracySetting: { mode: "auto" },
  accuracySeed: 1,
  locale: null,
};

/** Load content.js in a subframe of `parent`; returns the mocked sendMessage. */
async function loadUnder(parent: object): Promise<Mock> {
  Object.defineProperty(window, "top", { value: parent, configurable: true });
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
  const send = browser.runtime.sendMessage as unknown as Mock;
  send.mockReset();
  send.mockReturnValue(new Promise<never>(() => {}));
  vi.resetModules();
  presetChannel();
  await import("@/content/index");
  return send;
}
/** What the injected script receives once it starts listening. */
function deliveredOnSeedReady(): unknown[] {
  const received: unknown[] = [];
  const listener = (e: Event): void => {
    received.push((e as CustomEvent).detail);
  };
  window.addEventListener(SETTINGS_EVENT, listener);
  window.dispatchEvent(new CustomEvent(seedReadyEvent(SEED_EVENT)));
  window.removeEventListener(SETTINGS_EVENT, listener);
  return received;
}
const asksForSettings = (send: Mock): boolean =>
  send.mock.calls.some(([m]) => (m as { type: string }).type === "GET_SETTINGS");
describe("Safari: adoption from the parent", () => {
  test("nothing the parent's window shows only through its prototype chain", async () => {
    // An `about:` parent runs no content script in Safari, so its window never
    // publishes; the page's own names are all that resolve there.
    const parent = Object.create({ [ADOPT_KEY]: { settings: { name: "settings" } } }) as object;
    const send = await loadUnder(parent);
    expect(deliveredOnSeedReady()).toEqual([]);
    expect(asksForSettings(send)).toBe(true);
  });
  test("a language in another shape is left out of the seeds; the rest applies", async () => {
    const settings = { ...ADOPTED, locale: { tag: "ja-JP", languages: "ja" } };
    const send = await loadUnder({ [ADOPT_KEY]: { settings, revision: 3 } });
    const delivered = deliveredOnSeedReady() as Array<{ timezone: { identifier: string } | null }>;
    expect(delivered[0]?.timezone?.identifier).toBe("Asia/Tokyo");
    expect(asksForSettings(send)).toBe(true);
  });
  test("a record that can't be applied still lets the frame ask for its own settings", async () => {
    const settings = { ...ADOPTED };
    Object.defineProperty(settings, "location", {
      enumerable: true,
      get() {
        throw new Error("unreadable");
      },
    });
    const send = await loadUnder({ [ADOPT_KEY]: { settings, revision: 3 } });
    expect(asksForSettings(send)).toBe(true);
  });
  test("reaches the injected script when it starts listening after content.js", async () => {
    const parent = { [ADOPT_KEY]: { settings: ADOPTED, revision: 3 } };
    Object.defineProperty(window, "top", { value: parent, configurable: true });
    Object.defineProperty(window, "parent", { value: parent, configurable: true });
    const send = browser.runtime.sendMessage as unknown as Mock;
    send.mockReset();
    send.mockReturnValue(new Promise<never>(() => {}));
    vi.resetModules();
    presetChannel();
    await import("@/content/index");
    // The injected script starts listening now, and asks for the queued seeds.
    const received: Array<{ timezone: { identifier: string } | null }> = [];
    window.addEventListener(SETTINGS_EVENT, (e) => {
      received.push((e as CustomEvent<{ timezone: { identifier: string } | null }>).detail);
    });
    window.dispatchEvent(new CustomEvent(seedReadyEvent(SEED_EVENT)));
    expect(received.length).toBeGreaterThan(0);
    expect(received[0].timezone?.identifier).toBe("Asia/Tokyo");
    // Its own request is still sent.
    expect(send.mock.calls.some(([m]) => (m as { type: string }).type === "GET_SETTINGS")).toBe(
      true
    );
  });
});
