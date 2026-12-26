/**
 * Write `src/shared/early-zones.json`: every timezone name that gets a packaged
 * early-timezone file (see `src/shared/early-files.ts`).
 *
 * Run after changing the geo-tz version, with `npm ci` done in `cdk/`:
 *
 *   node scripts/generate-early-zones.mjs
 *
 * The names are those the pinned geo-tz data can return, plus the runtime's own
 * list, which holds older spellings a geo-IP service may still send.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (path) => JSON.parse(readFileSync(resolve(root, path), "utf-8"));

const { version } = read("src/shared/geo-tz-data.json");
const installed = read("cdk/node_modules/geo-tz/package.json").version;
if (installed !== version) {
  throw new Error(`cdk/ has geo-tz ${installed}, but src/shared/geo-tz-data.json says ${version}`);
}

const geoTz = read("cdk/node_modules/geo-tz/data/timezones.geojson.index.json").timezones;
const zones = [...new Set([...geoTz, ...Intl.supportedValuesOf("timeZone")])].sort();

writeFileSync(
  resolve(root, "src/shared/early-zones.json"),
  JSON.stringify({ geoTzVersion: version, zones }, null, 2) + "\n"
);
console.log(`early-zones.json: ${zones.length} zones for geo-tz ${version}`);
