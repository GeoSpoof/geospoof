/**
 * A stored zone this browser doesn't have never reaches a page or a worker:
 * every page-bound path takes the Etc/GMT zone nearest its offset, decided in
 * the background, which runs in the pages' engine. The stored settings keep
 * the zone they hold.
 */
import { describe, test, expect } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";
import { nearestEtcZone, zoneThisEngineHas, withZoneThisEngineHas } from "@/background/engine-zone";
import { buildPagePayload } from "@/background/page-payload";
import { workerPayloadFor } from "@/background/worker-request-filter";
import { buildOverridesForTab } from "@/background/debugger-spoof";

const MARS = { identifier: "Mars/Olympus", offset: 540, dstOffset: 60 };
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  enabled: true,
  onboardingCompleted: true,
  location: { latitude: 35.6762, longitude: 139.6503, accuracy: 45 },
  timezone: MARS,
};
const PAGE = "https://example.com/";

describe("nearestEtcZone: whole hours by Math.round, clamped to -12…+14", () => {
  test.each([
    [540, "Etc/GMT-9", 540],
    [330, "Etc/GMT-6", 360],
    [-210, "Etc/GMT+3", -180],
    [-150, "Etc/GMT+2", -120],
    [900, "Etc/GMT-14", 840],
    [-800, "Etc/GMT+12", -720],
    [20, "Etc/GMT", 0],
  ])("%i minutes is %s", (offset, identifier, rounded) => {
    expect(nearestEtcZone(offset)).toEqual({ identifier, offset: rounded, dstOffset: 0 });
  });
});

describe("zoneThisEngineHas", () => {
  test("keeps a zone this engine has, the same object", () => {
    const tokyo = { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 };
    expect(zoneThisEngineHas(tokyo)).toBe(tokyo);
    const s = { ...SETTINGS, timezone: tokyo };
    expect(withZoneThisEngineHas(s)).toBe(s);
  });
  test("replaces a zone it doesn't have", () => {
    expect(zoneThisEngineHas(MARS).identifier).toBe("Etc/GMT-9");
    expect(withZoneThisEngineHas(SETTINGS).timezone?.identifier).toBe("Etc/GMT-9");
    expect(SETTINGS.timezone).toBe(MARS);
  });
});

describe("every page-bound path takes the replacement", () => {
  test("the page payload", async () => {
    const payload = await buildPagePayload(SETTINGS, PAGE);
    expect(payload.timezone).toEqual({ identifier: "Etc/GMT-9", offset: 540, dstOffset: 0 });
  });
  test("Firefox's URL-worker payload", () => {
    const payload = workerPayloadFor(SETTINGS, PAGE);
    expect(payload).toContain('"Etc/GMT-9"');
    expect(payload).not.toContain("Mars/Olympus");
  });
  test("Engine-level Spoofing's zone", () => {
    expect(buildOverridesForTab(SETTINGS, PAGE)).toEqual({ timezoneId: "Etc/GMT-9" });
  });
});
