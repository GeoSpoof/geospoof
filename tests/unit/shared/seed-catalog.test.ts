/**
 * The early-seed catalog (issue #295): one static file per zone and Reported
 * Language tag. A zone without a file means no seed, so the list must cover
 * every zone the time zone lookup can return.
 */
import { describe, test, expect, vi } from "vitest";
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
import { SEED_NAME_KEY } from "@/shared/seed/event";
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
    for (const p of paths) expect(p).toMatch(/^content\/seed\/tz\/[A-Za-z0-9_~\-/]+\.js$/);
    expect(seedZonePath("Etc/GMT+5")).toBe("content/seed/tz/Etc/GMT~5.js");
    expect(seedZonePath("Etc/GMT-5")).toBe("content/seed/tz/Etc/GMT-5.js");
  });
});

describe("locale list", () => {
  test("covers every Match-mode tag and every popup suggestion", () => {
    const wanted = [...Object.values(COUNTRY_LOCALE), ...LOCALE_SUGGESTIONS.map((s) => s.tag)]
      .map(canonicalizeTag)
      .filter((t): t is string => t !== null);
    expect(wanted.filter((t) => seedLocalePath(t) === null)).toEqual([]);
  });

  test("a file's languages are what the resolver reports", () => {
    for (const tag of Object.keys(SEED_LOCALES)) {
      expect(seedLanguages(tag, false), tag).toEqual(buildLanguageList(tag, "gecko"));
      expect(seedLanguages(tag, false), tag).toEqual(buildLanguageList(tag, "blink"));
      expect(seedLanguages(tag, true), tag).toEqual(buildLanguageList(tag, "webkit"));
    }
  });

  test("a tag typed by hand outside the list has no file", () => {
    expect(seedLocalePath("x-made-up")).toBeNull();
    expect(seedLocalePath("toString")).toBeNull();
  });
});

describe("seed files", () => {
  /**
   * Run a file as the browser does, in the content script's isolated world:
   * its own global (`isolated`), the page's `window` and DOM.
   */
  function runIsolated(source: string, isolated: Record<string, unknown>): void {
    const run = window.eval(`(function (globalThis) {${source}})`) as (g: unknown) => void;
    run(isolated);
  }

  test("each file dispatches its one message on the seed name the content script kept", () => {
    const got: unknown[] = [];
    const listener = (e: Event): void => {
      got.push((e as CustomEvent<unknown>).detail);
    };
    window.addEventListener("gseed1", listener);
    const before = new Set(Object.keys(window));
    try {
      runIsolated(seedFileSource("z:Asia/Tokyo"), { [SEED_NAME_KEY]: "gseed1" });
      expect(got).toEqual(["z:Asia/Tokyo"]);
      expect(
        Object.keys(window).filter((k) => !before.has(k)),
        "nothing left on the page's window"
      ).toEqual([]);
    } finally {
      window.removeEventListener("gseed1", listener);
    }
  });

  test("without a kept name a file does nothing, and it never reads the page's DOM", () => {
    const got: unknown[] = [];
    const listener = (e: Event): void => {
      got.push((e as CustomEvent<unknown>).detail);
    };
    window.addEventListener("gseed1", listener);
    // The channel comment as the old page-world files read it.
    const comment = document.createComment("_gsu gsettings gannounce gseed1");
    document.documentElement.appendChild(comment);
    try {
      runIsolated(seedFileSource("z:Asia/Tokyo"), {});
      runIsolated(seedFileSource("z:Asia/Tokyo"), { [SEED_NAME_KEY]: 7 });
      expect(got).toEqual([]);
      expect(seedFileSource("z:Asia/Tokyo")).not.toContain("document");
    } finally {
      window.removeEventListener("gseed1", listener);
      comment.remove();
    }
  });

  test("Firefox's initial about:blank: the seeds arrive though the comment is already gone", async () => {
    // jsdom's document reads "complete", as Firefox's initial about:blank does
    // at document_start. The content script runs first and keeps the seed
    // name; the injected script pairs and removes the comment at once, before
    // the seed files run (issue #295 follow-up).
    vi.resetModules();
    const content = (await import("@/shared/channel")).channelNames();
    const isolated: Record<string, unknown> = { [SEED_NAME_KEY]: content.seed };
    vi.resetModules();
    const injected = (await import("@/shared/channel")).channelNames();
    expect(injected).toEqual(content);
    const left = Array.from(document.documentElement.childNodes).filter(
      (n) => n.nodeType === Node.COMMENT_NODE
    );
    expect(left, "no comment left for the page").toHaveLength(0);
    const got: unknown[] = [];
    const listener = (e: Event): void => {
      got.push((e as CustomEvent<unknown>).detail);
    };
    window.addEventListener(injected.seed, listener);
    try {
      runIsolated(seedFileSource("s:a"), isolated);
      runIsolated(seedFileSource("z:Asia/Tokyo"), isolated);
      expect(got).toEqual(["s:a", "z:Asia/Tokyo"]);
    } finally {
      window.removeEventListener(injected.seed, listener);
    }
  });

  test("the build writes the scope, WebRTC, zone and locale files", () => {
    const files = new Map(buildSeedFiles(false));
    expect(files.size).toBe(3 + SEED_ZONES.length + Object.keys(SEED_LOCALES).length);
    expect(files.get(seedScopePath("any"))).toContain('"s:a"');
    expect(files.get(seedScopePath("top"))).toContain('"s:t"');
    expect(files.get(SEED_WEBRTC_PATH)).toContain('"w:1"');
    expect(files.get("content/seed/tz/Asia/Tokyo.js")).toContain('"z:Asia/Tokyo"');
    expect(files.get("content/seed/locale/fr-FR.js")).toContain('"l:fr-FR|fr-FR,fr"');
    expect(seedMessage.locale("ja", ["ja"])).toBe("l:ja|ja");
    expect(new Map(buildSeedFiles(true)).get("content/seed/locale/fr-FR.js")).toContain(
      '"l:fr-FR|fr-FR"'
    );
  });
});
