/**
 * The list of packaged early files the build writes and the background
 * registers. A registration that names a missing file fails as a whole, so the
 * lists here are what keeps the two in step.
 */
import { describe, test, expect } from "vitest";
import {
  EARLY_LOCALE_TAGS,
  EARLY_ZONES,
  earlyFiles,
  localeFile,
  timezoneFile,
  WEBRTC_FILE,
} from "@/shared/early-files";
import zoneList from "@/shared/early-zones.json";
import geoTz from "@/shared/geo-tz-data.json";
import { COUNTRY_LOCALE } from "@/shared/locale/country-locale";
import { buildLanguageList } from "@/shared/locale/resolver";

describe("packaged early files", () => {
  const files = earlyFiles("key");
  const paths = new Set(files.map((f) => f.path));

  test("the zone list was generated for the pinned geo-tz data", () => {
    // Run scripts/generate-early-zones.mjs after a geo-tz bump. The CDK tests
    // check the list against the data itself.
    expect(zoneList.geoTzVersion).toBe(geoTz.version);
  });

  test("there is one file per zone and tag, and no duplicates", () => {
    expect(paths.size).toBe(files.length);
    expect(files).toHaveLength(EARLY_ZONES.size + EARLY_LOCALE_TAGS.size + 1);
    for (const zone of EARLY_ZONES) expect(paths.has(timezoneFile(zone))).toBe(true);
    for (const tag of EARLY_LOCALE_TAGS) expect(paths.has(localeFile(tag))).toBe(true);
    expect(paths.has(WEBRTC_FILE)).toBe(true);
  });

  test("zone names include current and older spellings", () => {
    for (const zone of ["Europe/Kyiv", "Europe/Kiev", "Asia/Kolkata", "Asia/Calcutta"]) {
      expect(EARLY_ZONES.has(zone), zone).toBe(true);
    }
  });

  test("zone names are safe as file paths", () => {
    for (const zone of EARLY_ZONES) expect(zone).toMatch(/^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/);
  });

  test("Match mode's languages all have a file", () => {
    for (const tag of Object.values(COUNTRY_LOCALE)) {
      expect(EARLY_LOCALE_TAGS.has(Intl.getCanonicalLocales(tag)[0]), tag).toBe(true);
    }
  });

  test("a locale file carries the list the async path would deliver on Firefox", () => {
    for (const tag of EARLY_LOCALE_TAGS) {
      const file = files.find((f) => f.path === localeFile(tag))!;
      const languages = JSON.stringify(buildLanguageList(tag, "gecko"));
      expect(file.source, tag).toContain(`"languages":${languages}`);
    }
  });
});
