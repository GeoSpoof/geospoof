/**
 * A wall clock in the spoofed zone becomes the instant an engine in that zone
 * gives it (ECMA-262 `UTC(t)`): the only instant with that wall clock; the
 * earlier of two where a transition repeats it; and, where a transition skips
 * it, the wall clock read at the offset before the transition, which lands
 * after the gap.
 *
 * The oracle is independent of `spoofedLocalToUtc`: it collects every offset
 * the zone has within a day and a half either side, keeps each instant whose
 * own offset gives back the wall clock, and finds a skipped wall clock's
 * transition by bisection.
 */
import { describe, expect, test } from "vitest";
import fc from "fast-check";
import { spoofedLocalToUtc } from "@/content/injected/timezone-helpers";

const ZONES = [
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Paris",
  "Australia/Sydney",
  "Australia/Lord_Howe",
  "America/Santiago",
  "Pacific/Auckland",
  "America/Sao_Paulo",
  "Asia/Tokyo",
] as const;

const formatters = new Map<string, Intl.DateTimeFormat>();
function offsetMinutes(ms: number, zone: string): number {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" });
    formatters.set(zone, f);
  }
  const name = f.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? "";
  const m = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?$/.exec(name);
  if (!m?.[1]) return 0;
  return (m[1] === "+" ? 1 : -1) * (+m[2] * 60 + +(m[3] ?? 0) + +(m[4] ?? 0) / 60);
}

const HOUR = 3600000;
function expected(raw: number, zone: string): number {
  const offsets = new Set<number>();
  for (let t = raw - 36 * HOUR; t <= raw + 36 * HOUR; t += HOUR / 4)
    offsets.add(offsetMinutes(t, zone));
  const valid = [...offsets]
    .map((o) => raw - o * 60000)
    .filter((t) => raw - offsetMinutes(t, zone) * 60000 === t);
  if (valid.length) return Math.min(...valid);
  // Skipped: the offset just before the transition the gap belongs to.
  let lo = raw - 36 * HOUR;
  let hi = raw + 36 * HOUR;
  const first = offsetMinutes(lo, zone);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetMinutes(mid, zone) === first) lo = mid;
    else hi = mid;
  }
  return raw - offsetMinutes(lo, zone) * 60000;
}

/** Every offset change between 1900 and 2040, found by bisection from daily steps. */
function transitions(zone: string): number[] {
  const out: number[] = [];
  const start = Date.UTC(1900, 0, 1);
  const end = Date.UTC(2040, 0, 1);
  let prev = offsetMinutes(start, zone);
  for (let t = start + 24 * HOUR; t <= end; t += 24 * HOUR) {
    const o = offsetMinutes(t, zone);
    if (o === prev) continue;
    let lo = t - 24 * HOUR;
    let hi = t;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offsetMinutes(mid, zone) === prev) lo = mid;
      else hi = mid;
    }
    out.push(hi);
    prev = o;
  }
  return out;
}

const TRANSITIONS = new Map(ZONES.map((z) => [z, transitions(z)] as const));

describe("spoofedLocalToUtc: wall clocks around transitions", () => {
  test("each wall clock within three hours of a transition gives the engine's instant", () => {
    const arb = fc.constantFrom(...ZONES.filter((z) => TRANSITIONS.get(z)!.length)).chain((zone) =>
      fc.record({
        zone: fc.constant(zone),
        at: fc.constantFrom(...TRANSITIONS.get(zone)!),
        // Minutes from the transition's wall clock, on the minute.
        delta: fc.integer({ min: -180, max: 180 }),
      })
    );
    fc.assert(
      fc.property(arb, ({ zone, at, delta }) => {
        // The wall clock just before the transition, as if it were UTC, moved.
        const raw =
          Math.floor((at - 1 + offsetMinutes(at - 1, zone) * 60000) / 60000) * 60000 +
          delta * 60000;
        expect(spoofedLocalToUtc(raw, zone, 0)).toBe(expected(raw, zone));
      }),
      { numRuns: 400 }
    );
  });

  test("a repeated hour is the earlier instant (New York, 7 November 2021, 1:30)", () => {
    const raw = Date.UTC(2021, 10, 7, 1, 30);
    expect(spoofedLocalToUtc(raw, "America/New_York", -300)).toBe(Date.UTC(2021, 10, 7, 5, 30));
  });

  test("a skipped hour lands after the gap (New York, 14 March 2021, 2:30)", () => {
    const raw = Date.UTC(2021, 2, 14, 2, 30);
    expect(spoofedLocalToUtc(raw, "America/New_York", -300)).toBe(Date.UTC(2021, 2, 14, 7, 30));
  });
});
