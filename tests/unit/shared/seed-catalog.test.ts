/**
 * The early-seed catalog (issue #295): one static file per zone and Reported
 * Language tag. A zone without a file means no seed, so the list must cover
 * every zone the time zone lookup can return.
 */
import { describe, test, expect } from "vitest";
import { SEED_GEO_TZ_VERSION, SEED_LOCALES, SEED_ZONES } from "@/shared/seed/catalog-data";
import {
  SEED_WEBRTC_PATH,
  buildSeedFiles,
  seedFileSource,
  seedLanguages,
  seedLocalePath,
  seedMessage,
  seedScopePath,
  seedZonePath,
} from "@/shared/seed/catalog";
import { ZONE_COUNTRY } from "@/shared/locale/zone-country";
import { COUNTRY_LOCALE } from "@/shared/locale/country-locale";
import { LOCALE_SUGGESTIONS } from "@/popup/locale-suggestions";
import { buildLanguageList, canonicalizeTag } from "@/shared/locale/resolver";
import geoTzData from "@/shared/geo-tz-data.json";

describe("zone list covers the lookup's outputs", () => {
  test("generated from the geo-tz version the CDN serves", () => {
    // A geo-tz bump must regenerate the catalog: node scripts/generate-seed-catalog.mjs
    expect(SEED_GEO_TZ_VERSION).toBe(geoTzData.version);
  });

  test("every zone Match mode knows, canonical or alias, has a file", () => {
    const missing = Object.keys(ZONE_COUNTRY).filter((z) => seedZonePath(z) === null);
    expect(missing).toEqual([]);
  });

  test("every longitude fallback zone (Etc/GMT±N) has a file", () => {
    // buildFallbackTimezone in src/background/timezone.ts: round(lon / 15) hours.
    const ids = new Set<string>();
    for (let lon = -180; lon <= 180; lon += 0.5) {
      const h = Math.round((Math.round(lon / 15) * 60) / 60);
      ids.add(h === 0 ? "Etc/GMT" : h > 0 ? `Etc/GMT-${h}` : `Etc/GMT+${-h}`);
    }
    expect([...ids].filter((z) => seedZonePath(z) === null)).toEqual([]);
  });

  test("common geo-service aliases have a file", () => {
    for (const z of ["Asia/Calcutta", "Europe/Kiev", "America/Buenos_Aires", "US/Pacific", "UTC"]) {
      expect(seedZonePath(z), z).not.toBeNull();
    }
  });

  test("an unknown zone has no file", () => {
    expect(seedZonePath("Not/AZone")).toBeNull();
    expect(seedZonePath("")).toBeNull();
  });

  test("file names are unique even on a case-insensitive file system", () => {
    const paths = SEED_ZONES.map((z) => seedZonePath(z)!);
    expect(new Set(paths.map((p) => p.toLowerCase())).size).toBe(SEED_ZONES.length);
    for (const p of paths) expect(p).toMatch(/^seed\/tz\/[A-Za-z0-9_~\-/]+\.js$/);
    expect(seedZonePath("Etc/GMT+5")).toBe("seed/tz/Etc/GMT~5.js");
    expect(seedZonePath("Etc/GMT-5")).toBe("seed/tz/Etc/GMT-5.js");
  });
});

describe("locale list", () => {
  test("covers every Match-mode tag and every popup suggestion", () => {
    const wanted = [...Object.values(COUNTRY_LOCALE), ...LOCALE_SUGGESTIONS.map((s) => s.tag)]
      .map(canonicalizeTag)
      .filter((t): t is string => t !== null);
    expect(wanted.filter((t) => seedLocalePath(t) === null)).toEqual([]);
  });

  test("a file's languages are what the resolver reports on Gecko and Blink", () => {
    for (const tag of Object.keys(SEED_LOCALES)) {
      expect(seedLanguages(tag), tag).toEqual(buildLanguageList(tag, "gecko"));
      expect(seedLanguages(tag), tag).toEqual(buildLanguageList(tag, "blink"));
    }
  });

  test("a tag typed by hand outside the list has no file", () => {
    expect(seedLocalePath("x-made-up")).toBeNull();
    expect(seedLocalePath("toString")).toBeNull();
  });
});

describe("seed files", () => {
  test("each file dispatches its one message on the document's private seed name", () => {
    const root = document.documentElement;
    const comment = document.createComment("_gsu gsettings gannounce gseed1");
    root.appendChild(comment);
    const got: unknown[] = [];
    const listener = (e: Event): void => {
      got.push((e as CustomEvent<unknown>).detail);
    };
    window.addEventListener("gseed1", listener);
    const before = new Set(Object.keys(window));
    try {
      // A classic script in the page's global scope, as the browser runs it.
      window.eval(seedFileSource("_gsu", "z:Asia/Tokyo"));
      expect(got).toEqual(["z:Asia/Tokyo"]);
      expect(
        Object.keys(window).filter((k) => !before.has(k)),
        "no globals left"
      ).toEqual([]);
      // Not on the build's public names, which a page could listen to.
      expect(seedFileSource("_gsu", "z:Asia/Tokyo")).not.toContain("_gsu_s");
    } finally {
      window.removeEventListener("gseed1", listener);
      comment.remove();
    }
  });

  test("without the channel comment, or with another build's, a file does nothing", () => {
    const got: unknown[] = [];
    const listener = (e: Event): void => {
      got.push((e as CustomEvent<unknown>).detail);
    };
    window.addEventListener("gseed1", listener);
    const other = document.createComment("__x_evt gsettings gannounce gseed1");
    try {
      window.eval(seedFileSource("_gsu", "z:Asia/Tokyo"));
      document.documentElement.appendChild(other);
      window.eval(seedFileSource("_gsu", "z:Asia/Tokyo"));
      expect(got).toEqual([]);
    } finally {
      window.removeEventListener("gseed1", listener);
      other.remove();
    }
  });

  test("the build writes the scope, WebRTC, zone and locale files", () => {
    const files = new Map(buildSeedFiles("_gsu"));
    expect(files.size).toBe(3 + SEED_ZONES.length + Object.keys(SEED_LOCALES).length);
    expect(files.get(seedScopePath("any"))).toContain('"s:a"');
    expect(files.get(seedScopePath("top"))).toContain('"s:t"');
    expect(files.get(SEED_WEBRTC_PATH)).toContain('"w:1"');
    expect(files.get("seed/tz/Asia/Tokyo.js")).toContain('"z:Asia/Tokyo"');
    expect(files.get("seed/locale/fr-FR.js")).toContain('"l:fr-FR|fr-FR,fr"');
    expect(seedMessage.locale("ja", ["ja"])).toBe("l:ja|ja");
  });
});
