/**
 * The "Randomize location" distances the UI offers, and how each one is shown.
 *
 * The stored value is always the metric radius (`LocationPrecision.radiusMeters`);
 * units only change the label. Every stop is at or below 10 km, the cap that keeps
 * the drawn point in the chosen location's timezone (location-precision spec,
 * Requirements 3.4 and 6.2; the "Finer radius options (2026-12-05)" section has
 * the measurement behind dropping 25 and 50 km).
 *
 * Cross-repo coupling: `geospoof-ios:tests/unit/randomize-distance-parity.unit.test.ts`
 * regex-reads `RANDOMIZE_DISTANCES_M`, `IMPERIAL_DISPLAY` and `IMPERIAL_COUNTRIES`
 * here and compares them with the app's `RandomizeStop`. Keep each literal on the
 * lines it is on now; changing a stop is a two-repo change.
 *
 * Pure: no DOM, no browser APIs.
 */
import { countryForTimezone } from "@/shared/locale/zone-country";

/** The offered radii in metres, ascending. Kept on one line for the app's parity test. */
export const RANDOMIZE_DISTANCES_M = [100, 200, 500, 1000, 2000, 5000, 10000] as const;

export type RandomizeDistanceM = (typeof RANDOMIZE_DISTANCES_M)[number];

export type DistanceUnits = "metric" | "imperial";

/** A distance as a number and an `Intl` unit identifier. */
export interface DistanceDisplay {
  value: number;
  unit: "meter" | "kilometer" | "foot" | "mile";
}

/**
 * The imperial label for each stop. Produced by {@link imperialLabelRule}; written
 * out so the app's parity test can read it and the labels can't drift silently.
 */
export const IMPERIAL_DISPLAY: Readonly<Record<RandomizeDistanceM, DistanceDisplay>> = {
  100: { value: 330, unit: "foot" },
  200: { value: 660, unit: "foot" },
  500: { value: 0.3, unit: "mile" },
  1000: { value: 0.6, unit: "mile" },
  2000: { value: 1.2, unit: "mile" },
  5000: { value: 3.1, unit: "mile" },
  10000: { value: 6.2, unit: "mile" },
};

/** Metres below 1 km, kilometres from 1 km. */
export function metricDisplay(meters: number): DistanceDisplay {
  return meters < 1000
    ? { value: meters, unit: "meter" }
    : { value: meters / 1000, unit: "kilometer" };
}

const FEET_PER_METER = 1 / 0.3048;
const METERS_PER_MILE = 1609.344;

/**
 * The rule that chose {@link IMPERIAL_DISPLAY}: convert exactly, then below
 * 1,000 ft round to the nearest 10 ft, and from 1,000 ft up give miles to one
 * decimal. The largest error over the stops is 3.5% (2 km → 1.2 mi). Used only
 * by tests, to prove the table.
 */
export function imperialLabelRule(meters: number): DistanceDisplay {
  const feet = meters * FEET_PER_METER;
  if (feet < 1000) return { value: Math.round(feet / 10) * 10, unit: "foot" };
  return { value: Math.round((meters / METERS_PER_MILE) * 10) / 10, unit: "mile" };
}

/** How a stop is shown in the given units. */
export function distanceDisplay(meters: RandomizeDistanceM, units: DistanceUnits): DistanceDisplay {
  return units === "imperial" ? IMPERIAL_DISPLAY[meters] : metricDisplay(meters);
}

/**
 * The stop nearest a stored radius (linear distance; a tie goes to the smaller
 * stop). Used to show a hand-edited or older value; the stored value is never
 * rewritten from this.
 */
export function nearestRandomizeDistance(radiusMeters: number): RandomizeDistanceM {
  let nearest: RandomizeDistanceM = RANDOMIZE_DISTANCES_M[0];
  let nearestDelta = Infinity;
  for (const stop of RANDOMIZE_DISTANCES_M) {
    const delta = Math.abs(stop - radiusMeters);
    if (delta < nearestDelta) {
      nearestDelta = delta;
      nearest = stop;
    }
  }
  return nearest;
}

/** The countries that use US customary units for everyday distances. */
export const IMPERIAL_COUNTRIES: readonly string[] = ["US", "LR", "MM"];

/**
 * Zones `countryForTimezone` leaves out because tzdata shares them across
 * countries, but which browsers report. Chromium and Node report Myanmar as
 * `Asia/Rangoon`, an alias tzdata also uses for the Cocos Islands (about 600
 * people, metric); for a units label, Myanmar is the right reading.
 */
const UNITS_ONLY_ALIASES: Readonly<Record<string, string>> = { "Asia/Rangoon": "MM" };

/**
 * The units for a system timezone: imperial when the zone belongs to a country in
 * {@link IMPERIAL_COUNTRIES}, metric otherwise (including an unknown or empty zone).
 *
 * The popup passes the real system zone. Browsers expose no region or
 * measurement setting, and `navigator.language` is the browser's own UI language
 * (Chrome on Windows reports `en-US` for many users outside the US).
 */
export function unitsForTimeZone(timeZone: string | undefined | null): DistanceUnits {
  const zone = timeZone ?? "";
  const country = countryForTimezone(zone) ?? UNITS_ONLY_ALIASES[zone] ?? null;
  return country !== null && IMPERIAL_COUNTRIES.includes(country) ? "imperial" : "metric";
}
