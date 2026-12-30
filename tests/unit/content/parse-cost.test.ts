/**
 * Parsing a local date string does the same work wherever the real zone's
 * transitions fall: the same number of offset reads and of native calls for a
 * wall clock in the real zone's spring-forward gap, one a few hours after the
 * transition, and one on a plain day.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
let calls = 0;
const restore: Array<() => void> = [];
const saved = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "America/Los_Angeles";
  // Counted before the extension's modules capture the natives.
  for (const [proto, key] of [
    [Intl.DateTimeFormat.prototype, "formatToParts"],
    [Date.prototype, "getTimezoneOffset"],
    [Date.prototype, "getTime"],
  ] as const) {
    const d = Object.getOwnPropertyDescriptor(proto, key)!;
    const native = d.value as (...a: unknown[]) => unknown;
    Object.defineProperty(proto, key, {
      ...d,
      value: function (this: unknown, ...a: unknown[]) {
        calls++;
        return Reflect.apply(native, this, a);
      },
    });
    restore.push(() => Object.defineProperty(proto, key, d));
  }
});
afterAll(() => {
  for (const r of restore) r();
  if (saved === undefined) delete process.env.TZ;
  else process.env.TZ = saved;
});
describe("local date strings cost the same on every night", () => {
  it("counts the same native calls in the gap, after it and on a plain day", async () => {
    const { computeEpochAdjustment } = await import("@/content/injected/timezone-helpers");
    const cost = (s: string): number => {
      const parsed = new Date(s);
      computeEpochAdjustment(parsed, "Asia/Tokyo", 540, s);
      calls = 0;
      computeEpochAdjustment(parsed, "Asia/Tokyo", 540, s);
      return calls;
    };
    const counts = [
      "Mar 14 2021 02:30",
      "Mar 14 2021 12:00",
      "Mar 10 2021 12:00",
      "Nov 7 2021 10:00",
      "Nov 3 2021 10:00",
    ].map(cost);
    expect(new Set(counts).size, String(counts)).toBe(1);
  });
});
