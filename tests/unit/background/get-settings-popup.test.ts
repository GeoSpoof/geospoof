/**
 * A top-level `about:` window (a pop-up from `window.open()`, or one sent to
 * `about:blank`) is judged by the page that made it: its content script sends
 * that origin, and GET_SETTINGS resolves Filters and per-site locations
 * against it.
 */
import { describe, test, expect, vi } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";
import type { UpdateSettingsPayload } from "@/shared/types/messages";

async function reply(
  s: Settings,
  payload: Record<string, unknown>
): Promise<UpdateSettingsPayload> {
  vi.resetModules();
  browser.storage.local.get = vi.fn().mockResolvedValue({ settings: s });
  const { handleMessage } = await import("@/background");
  const tab = { id: 9, url: "about:blank" } as browser.tabs.Tab;
  return (await handleMessage(
    { type: "GET_SETTINGS", payload },
    { tab, frameId: 0, url: "about:blank" }
  )) as UpdateSettingsPayload;
}

const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  enabled: true,
  onboardingCompleted: true,
  location: { latitude: 35.6762, longitude: 139.6503, accuracy: 45 },
  timezone: { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
  scopeMode: "allowlist",
  allowlist: ["a.example"],
  accuracySeed: 1,
  precisionSeed: 2,
};

describe("GET_SETTINGS from a top-level about: window", () => {
  test("with the origin of an allowed site: on", async () => {
    const r = await reply(SETTINGS, { topFrame: true, topOrigin: "https://a.example" });
    expect(r.enabled).toBe(true);
    expect(r.timezone?.identifier).toBe("Asia/Tokyo");
  });
  test("with another site's origin, or none: off", async () => {
    expect(
      (await reply(SETTINGS, { topFrame: true, topOrigin: "https://b.example" })).enabled
    ).toBe(false);
    expect((await reply(SETTINGS, { topFrame: true })).enabled).toBe(false);
  });
});
