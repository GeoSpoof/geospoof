/**
 * Parsing a local date string in a worker does the same work wherever the
 * real zone's transitions fall: the same number of offset reads and of native
 * calls for a wall clock in the real zone's spring-forward gap, one a few hours
 * after the transition, and one on a plain day.
 */
import { describe, it, expect } from "vitest";
import vm from "node:vm";
import { buildStandaloneWorkerPayload } from "@/shared/worker-payload";
/** Counters on the natives the payload captures, installed before it runs. */
const COUNTERS = `
globalThis.__calls = 0;
for (const [proto, key] of [
  [Intl.DateTimeFormat.prototype, "formatToParts"],
  [Date.prototype, "getTimezoneOffset"],
  [Date.prototype, "getTime"],
]) {
  const native = proto[key];
  Object.defineProperty(proto, key, {
    value: { [key](...a) { globalThis.__calls++; return Reflect.apply(native, this, a); } }[key],
    writable: true, configurable: true, enumerable: false,
  });
}`;
describe("worker payload — local date strings cost the same on every night", () => {
  it("counts the same native calls in the gap, after it and on a plain day", () => {
    const saved = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const sandbox: Record<string, unknown> = { self: {} };
      vm.createContext(sandbox);
      vm.runInContext(COUNTERS, sandbox);
      vm.runInContext(buildStandaloneWorkerPayload("Asia/Tokyo", null, false, false), sandbox);
      const cost = (s: string): number =>
        vm.runInContext(
          `(() => { self.Date.parse(${JSON.stringify(s)}); __calls = 0; self.Date.parse(${JSON.stringify(s)}); return __calls; })()`,
          sandbox
        ) as number;
      const counts = [
        "Mar 14 2021 02:30",
        "Mar 14 2021 12:00",
        "Mar 10 2021 12:00",
        "Nov 7 2021 10:00",
        "Nov 3 2021 10:00",
      ].map(cost);
      expect(new Set(counts).size, String(counts)).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});
