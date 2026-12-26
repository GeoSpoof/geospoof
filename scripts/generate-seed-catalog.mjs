#!/usr/bin/env node
/**
 * Generator for the early-seed catalog: the time zones and Reported Language
 * tags the build writes one static seed file for (see
 * `src/shared/seed/catalog.ts`).
 *
 * Produces one committed module:
 *
 *   src/shared/seed/catalog-data.ts
 *
 * The build reads it to write `seed/tz/<zone>.js` and `seed/locale/<tag>.js`,
 * and the background reads the same list to decide which files a registration
 * may name. Committing it keeps both sides on one list (a file the background
 * names but the build didn't write would make the whole registration fail) and
 * keeps the build independent of the Node and tzdata versions it runs on.
 * Re-run after a tzdata, geo-tz or locale-data change:
 *
 *   node scripts/generate-seed-catalog.mjs [--geo-tz <path to the geo-tz package>]
 *
 * ── Sources ──────────────────────────────────────────────────────────────
 *
 * Zones: every identifier the time zone lookup can return, so a seed is
 * missing only for a zone nobody can pick.
 *   1. geo-tz's own list (the boundary lookup's outputs), read from the geo-tz
 *      package the CDK app installs (`cdk/node_modules/geo-tz`, after
 *      `npm ci --prefix cdk`). Its version must equal
 *      `src/shared/geo-tz-data.json`, which the CDN serves.
 *   2. Every zone and backward-compatibility alias in the system tzdata
 *      (`/usr/share/zoneinfo`), including `Etc/GMT±N` (the longitude fallback)
 *      and the aliases a geo service's hint can carry (`Asia/Calcutta`).
 *   3. Node's `Intl.supportedValuesOf("timeZone")`.
 *
 * Locales: the tags Match mode can produce (`COUNTRY_LOCALE`'s values) and the
 * popup's suggestions (`LOCALE_SUGGESTIONS`), canonicalized with
 * `Intl.getCanonicalLocales` as the resolver does. A tag typed by hand outside
 * this list gets no seed. Each tag is stored with its primary language subtag,
 * from which the build writes `navigator.languages` for Gecko and Blink
 * (`buildLanguageList` in `src/shared/locale/resolver.ts`; a unit test keeps the
 * two in step).
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import prettier from "prettier";
import { COUNTRY_LOCALE } from "../src/shared/locale/country-locale.ts";
import { LOCALE_SUGGESTIONS } from "../src/popup/locale-suggestions.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "src", "shared", "seed", "catalog-data.ts");
const ZONEINFO_DIR = "/usr/share/zoneinfo";

const args = process.argv.slice(2);
const geoTzFlag = args.indexOf("--geo-tz");
const GEO_TZ_DIR =
  geoTzFlag >= 0 && args[geoTzFlag + 1]
    ? args[geoTzFlag + 1]
    : join(ROOT, "cdk", "node_modules", "geo-tz");

// ── geo-tz ─────────────────────────────────────────────────────────────────
const wantedGeoTz = JSON.parse(
  readFileSync(join(ROOT, "src", "shared", "geo-tz-data.json"), "utf8")
).version;
let geoTzPkg;
try {
  geoTzPkg = JSON.parse(readFileSync(join(GEO_TZ_DIR, "package.json"), "utf8"));
} catch {
  throw new Error(
    `No geo-tz package at ${GEO_TZ_DIR}. Run \`npm ci --prefix cdk\` or pass --geo-tz <dir>.`
  );
}
if (geoTzPkg.version !== wantedGeoTz) {
  throw new Error(
    `geo-tz at ${GEO_TZ_DIR} is ${geoTzPkg.version}; src/shared/geo-tz-data.json says ${wantedGeoTz}.`
  );
}
/** @type {string[]} */
const geoTzZones = JSON.parse(
  readFileSync(join(GEO_TZ_DIR, "data", "timezones.geojson.index.json"), "utf8")
).timezones;
if (!Array.isArray(geoTzZones) || geoTzZones.length === 0) {
  throw new Error("geo-tz's index lists no time zones");
}

// ── tzdata ─────────────────────────────────────────────────────────────────
/** Top-level zoneinfo entries that are not zones. */
const NON_ZONE_ENTRIES = new Set([
  "zone.tab",
  "zone1970.tab",
  "zonenow.tab",
  "iso3166.tab",
  "leapseconds",
  "leap-seconds.list",
  "tzdata.zi",
  "posixrules",
  "localtime",
  "Factory",
  "+VERSION",
]);
/** Directories holding copies under other names, not identifiers. */
const NON_ZONE_DIRS = new Set(["right", "posix", "SystemV"]);

/**
 * @param {string} dir
 * @param {string[]} acc
 * @returns {string[]}
 */
function collectZoneFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (NON_ZONE_ENTRIES.has(entry) || NON_ZONE_DIRS.has(entry) || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectZoneFiles(full, acc);
    } else if (st.isFile()) {
      const head = readFileSync(full).subarray(0, 4).toString("ascii");
      if (head === "TZif") acc.push(relative(ZONEINFO_DIR, full));
    }
  }
  return acc;
}
const tzdataZones = collectZoneFiles(ZONEINFO_DIR);
let tzdataVersion = "unknown";
try {
  tzdataVersion = readFileSync(join(ZONEINFO_DIR, "+VERSION"), "utf8").trim();
} catch {
  /* not every tzdata install has it */
}

// ── Union ──────────────────────────────────────────────────────────────────
/** Characters a seed file name can carry (see `seedZonePath`). */
const ZONE_CHARS = /^[A-Za-z0-9_+\-/]+$/;
const zones = new Set();
for (const z of [...geoTzZones, ...tzdataZones, ...Intl.supportedValuesOf("timeZone")]) {
  if (typeof z !== "string" || !ZONE_CHARS.test(z)) {
    throw new Error(`Unexpected zone identifier: ${JSON.stringify(z)}`);
  }
  zones.add(z);
}
const sortedZones = [...zones].sort();
// Seed files live in a case-insensitive file system on macOS and Windows.
const lower = new Map();
for (const z of sortedZones) {
  const k = z.toLowerCase();
  if (lower.has(k)) throw new Error(`Zones differ only by case: ${lower.get(k)}, ${z}`);
  lower.set(k, z);
}

// ── Locales ────────────────────────────────────────────────────────────────
/** @type {Map<string, string>} canonical tag -> primary language subtag */
const locales = new Map();
for (const raw of [...Object.values(COUNTRY_LOCALE), ...LOCALE_SUGGESTIONS.map((s) => s.tag)]) {
  let tag;
  try {
    [tag] = Intl.getCanonicalLocales(raw);
  } catch {
    continue;
  }
  if (!tag || !/^[A-Za-z0-9-]+$/.test(tag)) continue;
  locales.set(tag, new Intl.Locale(tag).language);
}
const sortedLocales = [...locales.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

// ── Emit ───────────────────────────────────────────────────────────────────
const src = `/**
 * GENERATED FILE — DO NOT EDIT BY HAND.
 *
 * Regenerate with:  node scripts/generate-seed-catalog.mjs
 *
 * See that script for the sources. ${sortedZones.length} zones (geo-tz ${geoTzPkg.version},
 * tzdata ${tzdataVersion}, Node ${process.versions.node} ICU ${process.versions.icu}) and
 * ${sortedLocales.length} locale tags.
 */

/** The geo-tz version whose zone list is included. Must equal \`geo-tz-data.json\`. */
export const SEED_GEO_TZ_VERSION = ${JSON.stringify(geoTzPkg.version)};

/** Every zone identifier that gets a seed file, sorted. */
export const SEED_ZONES: readonly string[] = Object.freeze([
${sortedZones.map((z) => `  ${JSON.stringify(z)},`).join("\n")}
]);

/** Canonical Reported Language tag -> its primary language subtag, sorted by tag. */
export const SEED_LOCALES: Readonly<Record<string, string>> = Object.freeze({
${sortedLocales.map(([t, l]) => `  ${JSON.stringify(t)}: ${JSON.stringify(l)},`).join("\n")}
});
`;
const config = (await prettier.resolveConfig(OUT)) ?? {};
writeFileSync(OUT, await prettier.format(src, { ...config, filepath: OUT }));
console.log(
  `Wrote ${relative(ROOT, OUT)}: ${sortedZones.length} zones (geo-tz ${geoTzZones.length}, tzdata ${tzdataZones.length}), ${sortedLocales.length} locales`
);
