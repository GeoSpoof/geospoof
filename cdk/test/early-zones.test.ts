/**
 * The extension ships one early-timezone file per name in
 * `src/shared/early-zones.json`. This package is where the geo-tz data is
 * installed, so it checks that every zone a lookup can return has one.
 * Regenerate with `node scripts/generate-early-zones.mjs`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { resolveGeoTzData } from "../lib/util/geo-tz-data";

const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf-8")) as T;

describe("early-zones.json", () => {
  it("has every zone the pinned geo-tz data can return", () => {
    const { dataDir, version } = resolveGeoTzData();
    const list = read<{ geoTzVersion: string; zones: string[] }>(
      resolve(__dirname, "../../src/shared/early-zones.json")
    );
    const index = read<{ timezones: string[] }>(resolve(dataDir, "timezones.geojson.index.json"));

    expect(list.geoTzVersion).toBe(version);
    const listed = new Set(list.zones);
    expect(index.timezones.filter((zone) => !listed.has(zone))).toEqual([]);
  });
});
