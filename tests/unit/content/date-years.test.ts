/**
 * Years: era-aware parts, literal years in the wall-clock arithmetic, the
 * native year format, and the 400-year shift at both ends of the time range.
 */
import { describe, test, expect } from "vitest";
import {
  resolvePartsForDate,
  deriveOffsetFromParts,
  formatDateYear,
  wallClockAt,
  spoofedWallClock,
  offsetAt,
  spoofedLocalToUtc,
  MAX_TIME_VALUE,
  FOUR_HUNDRED_YEARS_MS,
} from "@/content/injected/timezone-helpers";

const utcAt = (year: number, month0 = 5, day = 15, hour = 3): Date => {
  const d = new Date(0);
  d.setUTCFullYear(year, month0, day);
  d.setUTCHours(hour, 0, 0, 0);
  return d;
};

describe("resolvePartsForDate: years before 1", () => {
  test("year -1 and the first year of the range read astronomically", () => {
    expect(resolvePartsForDate(utcAt(-1), "UTC")?.year).toBe(-1);
    expect(resolvePartsForDate(utcAt(0), "UTC")?.year).toBe(0);
    expect(resolvePartsForDate(utcAt(1), "UTC")?.year).toBe(1);
    expect(resolvePartsForDate(new Date(-MAX_TIME_VALUE), "UTC")?.year).toBe(-271821);
  });
});

describe("deriveOffsetFromParts: years taken literally", () => {
  test.each([0, 1, 50, 99, 2024])("year %i in Tokyo is +9:18:59 or +9:00", (year) => {
    const offset = deriveOffsetFromParts(utcAt(year), "Asia/Tokyo")!;
    expect(offset).toBeCloseTo(year < 1888 ? 9 * 60 + 18 + 59 / 60 : 540, 6);
  });
  test("defined at both ends of the range", () => {
    expect(deriveOffsetFromParts(new Date(MAX_TIME_VALUE), "Asia/Tokyo")).toBe(540);
    expect(deriveOffsetFromParts(new Date(-MAX_TIME_VALUE), "America/Los_Angeles")).toBeCloseTo(
      -(7 * 60 + 52 + 58 / 60),
      6
    );
  });
});

describe("formatDateYear", () => {
  test.each([
    [-271821, "-271821"],
    [-1, "-0001"],
    [0, "0000"],
    [99, "0099"],
    [999, "0999"],
    [2024, "2024"],
    [12345, "12345"],
  ])("%i prints as %s", (year, printed) => {
    expect(formatDateYear(year)).toBe(printed);
  });
});

describe("the ends of the time range", () => {
  test("a wall clock past the end is held 400 years nearer zero", () => {
    const past = MAX_TIME_VALUE + 9 * 3600000;
    const at = wallClockAt(past);
    expect(at.years).toBe(400);
    expect(at.local.getTime()).toBe(past - FOUR_HUNDRED_YEARS_MS);
    // 146,097 days is a whole number of weeks: same weekday, month, day and time.
    const same = new Date(past - FOUR_HUNDRED_YEARS_MS);
    expect([same.getUTCDay(), same.getUTCMonth(), same.getUTCDate()]).toEqual([6, 8, 13]);
    expect(wallClockAt(-MAX_TIME_VALUE - 3600000).years).toBe(-400);
    expect(wallClockAt(0).years).toBe(0);
  });
  test("spoofedWallClock at 8.64e15 in Tokyo is 13 September 275760, 09:00", () => {
    const w = spoofedWallClock(new Date(MAX_TIME_VALUE), "Asia/Tokyo", 540);
    expect(w.local.getUTCFullYear() + w.years).toBe(275760);
    expect([w.local.getUTCMonth(), w.local.getUTCDate(), w.local.getUTCHours()]).toEqual([
      8, 13, 9,
    ]);
  });
  test("offsetAt takes the offset at the nearer end for a probe past it", () => {
    expect(offsetAt(MAX_TIME_VALUE + 1e9, "Asia/Tokyo", 540)).toBe(540);
    expect(offsetAt(-MAX_TIME_VALUE - 1e9, "Asia/Tokyo", 540)).toBeCloseTo(558.98, 1);
  });
  test("a wall clock just inside the start, east of UTC, gives an instant before it: NaN, not a throw", () => {
    // new Date(-271821, 3, 20, 5) in Tokyo is before the first valid instant.
    const raw = Date.UTC(-271821, 3, 20, 5);
    const utc = spoofedLocalToUtc(raw, "Asia/Tokyo", 540);
    expect(utc).toBeLessThan(-MAX_TIME_VALUE);
    expect(new Date(utc).getTime()).toBeNaN();
  });
  test("a wall clock just inside the end, west of UTC, gives an instant after it", () => {
    const raw = Date.UTC(275760, 8, 12, 20);
    expect(spoofedLocalToUtc(raw, "America/Los_Angeles", -480)).toBeGreaterThan(MAX_TIME_VALUE);
  });
});
