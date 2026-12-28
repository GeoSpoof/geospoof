/**
 * Adoption: a subframe's content script starts with its same-origin parent's
 * applied payload. Never from a cross-origin parent or an opener, and the
 * payload has no per-frame field, so a subframe's own reply is the same
 * payload. While Chrome prerenders, an adopted payload is kept over replies
 * and pushes that aren't newer until the page is shown.
 */
import { describe, test, expect, vi } from "vitest";
import {
  ADOPT_KEY,
  heldByPrerenderAdoption,
  parentDelivery,
  publishApplied,
} from "@/content/frame-adoption";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";

const PAYLOAD = {
  enabled: true,
  timezone: { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
};

function frameUnder(parent: object): Window {
  const win = { parent } as unknown as Window;
  return win;
}

describe("parentDelivery", () => {
  test("a subframe adopts what its parent published", () => {
    const parent = {} as Window;
    publishApplied(parent, PAYLOAD, 7);
    expect(parentDelivery(frameUnder(parent))).toEqual({ settings: PAYLOAD, revision: 7 });
  });

  test("nothing in a top frame, or before the parent applied anything", () => {
    const top = {} as Window & { parent: Window };
    top.parent = top;
    publishApplied(top, PAYLOAD, 1);
    expect(parentDelivery(top)).toBeNull();
    expect(parentDelivery(frameUnder({}))).toBeNull();
  });

  test("nothing from a cross-origin parent", () => {
    const blocked = (): never => {
      throw new DOMException("Blocked a frame", "SecurityError");
    };
    const parent = new Proxy({}, { get: blocked, getOwnPropertyDescriptor: blocked, has: blocked });
    expect(parentDelivery(frameUnder(parent))).toBeNull();
  });
  test("nothing the parent's window shows only through its prototype chain", () => {
    // The document's named elements and frames resolve there, in every world.
    const named = Object.create({ [ADOPT_KEY]: { settings: PAYLOAD, revision: 7 } }) as Window;
    expect((named as unknown as Record<string, unknown>)[ADOPT_KEY]).toBeDefined();
    expect(parentDelivery(frameUnder(named))).toBeNull();
    const form = { settings: { name: "settings" } };
    const page = Object.create({ [ADOPT_KEY]: form }) as Window;
    expect(parentDelivery(frameUnder(page))).toBeNull();
  });
  test("nothing from an accessor, and the accessor isn't called", () => {
    const parent = {} as Window;
    const get = vi.fn(() => ({ settings: PAYLOAD, revision: 7 }));
    Object.defineProperty(parent, ADOPT_KEY, { get, configurable: true });
    expect(parentDelivery(frameUnder(parent))).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });
  test.each([
    ["a string", "record"],
    ["null", null],
    ["no revision", { settings: PAYLOAD }],
    ["a string revision", { settings: PAYLOAD, revision: "5" }],
    ["a negative revision", { settings: PAYLOAD, revision: -1 }],
    ["a fractional revision", { settings: PAYLOAD, revision: 1.5 }],
    ["NaN as revision", { settings: PAYLOAD, revision: NaN }],
    ["no settings", { revision: 3 }],
    ["settings that aren't an object", { settings: "on", revision: 3 }],
    ["settings without enabled", { settings: { timezone: PAYLOAD.timezone }, revision: 3 }],
    ["enabled that isn't a boolean", { settings: { ...PAYLOAD, enabled: "true" }, revision: 3 }],
  ])("nothing from a record with %s", (_what, record) => {
    const parent = { [ADOPT_KEY]: record } as unknown as Window;
    expect(parentDelivery(frameUnder(parent))).toBeNull();
  });
  test("a record with protection off is adopted", () => {
    const parent = {} as Window;
    publishApplied(parent, { ...PAYLOAD, enabled: false }, 0);
    expect(parentDelivery(frameUnder(parent))).toEqual({
      settings: { ...PAYLOAD, enabled: false },
      revision: 0,
    });
  });

  test("never from an opener", () => {
    const opener = {} as Window;
    publishApplied(opener, PAYLOAD, 1);
    const popup = { opener } as unknown as Window & { parent: Window };
    popup.parent = popup;
    expect(parentDelivery(popup)).toBeNull();
  });

  test("Firefox: each frame's sandbox is its own, so the parent's reads undefined", () => {
    const parent = {} as Record<string, unknown>;
    expect(parent[ADOPT_KEY]).toBeUndefined();
    expect(parentDelivery(frameUnder(parent))).toBeNull();
  });
});

describe("heldByPrerenderAdoption", () => {
  test("nothing adopted while prerendering: nothing held", () => {
    expect(heldByPrerenderAdoption(null, 3)).toBe(false);
    expect(heldByPrerenderAdoption(null, undefined)).toBe(false);
  });
  test("an equal or older revision is held; a newer one applies", () => {
    expect(heldByPrerenderAdoption(5, 5)).toBe(true);
    expect(heldByPrerenderAdoption(5, 4)).toBe(true);
    expect(heldByPrerenderAdoption(5, 6)).toBe(false);
  });
  test("a delivery without a revision is held", () => {
    expect(heldByPrerenderAdoption(5, undefined)).toBe(true);
  });
});

describe("the payload has no per-frame field", () => {
  test("a subframe's GET_SETTINGS reply equals its top frame's", async () => {
    vi.resetModules();
    const s: Settings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      onboardingCompleted: true,
      location: { latitude: 35.6762, longitude: 139.6503, accuracy: 45 },
      timezone: { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
      accuracySeed: 12345,
      precisionSeed: 67890,
    };
    browser.storage.local.get = vi.fn().mockResolvedValue({ settings: s });
    const { handleMessage } = await import("@/background");
    const tab = { id: 4, url: "https://example.com/page" } as browser.tabs.Tab;
    const top = await handleMessage(
      { type: "GET_SETTINGS", payload: { topFrame: true } },
      { tab, frameId: 0, url: "https://example.com/page" }
    );
    const frame = await handleMessage(
      { type: "GET_SETTINGS", payload: { topFrame: false } },
      { tab, frameId: 3, url: "about:srcdoc" }
    );
    const sub = await handleMessage(
      { type: "GET_SETTINGS", payload: { topFrame: false } },
      { tab, frameId: 5, url: "https://example.com/inner" }
    );
    expect(frame).toEqual(top);
    expect(sub).toEqual(top);
  });
});
