/**
 * Safari's header rule names only the request types every supported Safari
 * takes: WebKit accepts a rule naming a type it doesn't know and then applies
 * it to almost nothing.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { _resetAcceptLanguageStateForTest, refreshDnrRule } from "@/background/accept-language";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";

describe("Safari header rule", () => {
  let updateSessionRules: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    _resetAcceptLanguageStateForTest();
    updateSessionRules = vi.fn().mockResolvedValue(undefined);
    (browser as unknown as { declarativeNetRequest: unknown }).declarativeNetRequest = {
      updateSessionRules,
    };
    browser.tabs.query = vi.fn().mockResolvedValue([]);
  });
  afterEach(() => {
    delete (browser as unknown as { declarativeNetRequest?: unknown }).declarativeNetRequest;
    _resetAcceptLanguageStateForTest();
  });

  test("names the request types Safari 18 takes, and no others", async () => {
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      enabled: true,
      onboardingCompleted: true,
      location: { latitude: 35.6762, longitude: 139.6503, accuracy: 20 },
      timezone: { identifier: "Asia/Tokyo", offset: -540, dstOffset: 0 },
      localeSpoofing: { mode: "custom", locale: "de-DE" },
    };
    await refreshDnrRule(settings);
    expect(updateSessionRules).toHaveBeenCalledTimes(1);
    const { addRules } = updateSessionRules.mock.calls[0][0] as {
      addRules: { condition: { resourceTypes: string[] } }[];
    };
    expect(addRules).toHaveLength(1);
    expect(addRules[0].condition.resourceTypes).toEqual([
      "main_frame",
      "sub_frame",
      "xmlhttprequest",
      "script",
      "stylesheet",
      "image",
      "font",
      "media",
      "websocket",
      "other",
    ]);
  });
});
