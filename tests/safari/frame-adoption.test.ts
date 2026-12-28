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

describe("Safari: adoption from the parent", () => {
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
