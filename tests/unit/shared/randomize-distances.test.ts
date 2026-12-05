/**
 * The Randomize location distances: the stops, their imperial labels and the
 * rule behind them, snapping a stored radius to a stop, and choosing units from
 * the system timezone.
 * Feature: location-precision, "Finer radius options (2026-12-05)".
 */
import { describe, expect, test } from "vitest";
import {
  IMPERIAL_COUNTRIES,
  IMPERIAL_DISPLAY,
  RANDOMIZE_DISTANCES_M,
  distanceDisplay,
  imperialLabelRule,
  metricDisplay,
  nearestRandomizeDistance,
  unitsForTimeZone,
} from "@/shared/precision/distances";
import { MAX_PRECISION_RADIUS_M, MIN_PRECISION_RADIUS_M } from "@/shared/types/settings";

describe("RANDOMIZE_DISTANCES_M", () => {
  test("the seven stops, ascending", () => {
    expect([...RANDOMIZE_DISTANCES_M]).toEqual([100, 200, 500, 1000, 2000, 5000, 10000]);
  });

  test("every stop is inside the clamp and at or below 10 km", () => {
    for (const stop of RANDOMIZE_DISTANCES_M) {
      expect(stop).toBeGreaterThanOrEqual(MIN_PRECISION_RADIUS_M);
      expect(stop).toBeLessThanOrEqual(Math.min(MAX_PRECISION_RADIUS_M, 10000));
    }
  });
});

describe("labels", () => {
  test("the imperial table is what the rule gives", () => {
    for (const stop of RANDOMIZE_DISTANCES_M) {
      expect(IMPERIAL_DISPLAY[stop]).toEqual(imperialLabelRule(stop));
    }
  });

  test("every imperial label is within 3.5% of the exact distance", () => {
    for (const stop of RANDOMIZE_DISTANCES_M) {
      const { value, unit } = IMPERIAL_DISPLAY[stop];
      const meters = unit === "foot" ? value * 0.3048 : value * 1609.344;
      expect(Math.abs(meters - stop) / stop).toBeLessThan(0.036);
    }
  });

  test("metric: metres below 1 km, kilometres from 1 km", () => {
    expect(metricDisplay(100)).toEqual({ value: 100, unit: "meter" });
    expect(metricDisplay(500)).toEqual({ value: 500, unit: "meter" });
    expect(metricDisplay(1000)).toEqual({ value: 1, unit: "kilometer" });
    expect(metricDisplay(10000)).toEqual({ value: 10, unit: "kilometer" });
  });

  test("distanceDisplay picks the table by units", () => {
    expect(distanceDisplay(200, "metric")).toEqual({ value: 200, unit: "meter" });
    expect(distanceDisplay(200, "imperial")).toEqual({ value: 660, unit: "foot" });
    expect(distanceDisplay(5000, "imperial")).toEqual({ value: 3.1, unit: "mile" });
  });
});

describe("nearestRandomizeDistance", () => {
  test.each([
    [50, 100],
    [100, 100],
    [150, 100],
    [151, 200],
    [700, 500],
    [750, 500],
    [1500, 1000],
    [2000, 2000],
    [8000, 10000],
    [50000, 10000],
  ])("%i m shows as %i m", (radius, stop) => {
    expect(nearestRandomizeDistance(radius)).toBe(stop);
  });
});

describe("unitsForTimeZone", () => {
  test("the imperial countries", () => {
    expect([...IMPERIAL_COUNTRIES]).toEqual(["US", "LR", "MM"]);
  });

  test.each([
    "America/New_York",
    "America/Phoenix",
    "Pacific/Honolulu",
    "America/Indianapolis",
    "Africa/Monrovia",
    "Asia/Yangon",
    "Asia/Rangoon",
  ])("%s is imperial", (zone) => {
    expect(unitsForTimeZone(zone)).toBe("imperial");
  });

  test.each(["Asia/Kolkata", "Asia/Calcutta", "Europe/London", "Etc/UTC", "", "Mars/Base"])(
    "%j is metric",
    (zone) => {
      expect(unitsForTimeZone(zone)).toBe("metric");
    }
  );

  test("a missing zone is metric", () => {
    expect(unitsForTimeZone(undefined)).toBe("metric");
    expect(unitsForTimeZone(null)).toBe("metric");
  });
});
