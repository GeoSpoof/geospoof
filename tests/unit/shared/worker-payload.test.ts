import { describe, it, expect } from "vitest";
import vm from "node:vm";
import { buildStandaloneWorkerPayload } from "@/shared/worker-payload";
import dateStringZones from "../../fixtures/date-string-zones.json";
import {
  LMT_CASES,
  TZP_INSTANTS,
  eastSecondsAt,
  expectedGto,
  gettersWestMinutes,
  gmtTokenEastMinutes,
} from "../../helpers/lmt-offsets";

/**
 * Executes the standalone worker payload (the string prepended to worker
 * scripts) inside an isolated `node:vm` realm and returns that realm's
 * (now spoofed) `Date` constructor.
 *
 * Isolation matters: the payload mutates `Function.prototype.toString`,
 * `Intl.DateTimeFormat`, `Date.prototype.*`, and the global `Date`. Running it
 * in a fresh vm context keeps those mutations out of the test process. The
 * realm inherits the standard intrinsics (Date, Intl, Object, …) but not
 * Node-specific globals, so we supply `self` for the payload's global install.
 *
 * The assertions are independent of the machine's timezone: the whole point of
 * the adjustment is to normalize an ambiguous local-time construction to the
 * spoofed zone regardless of what the host's real zone is.
 */
interface PayloadRealm {
  Date: DateConstructor;
  /** Evaluate an expression inside the worker realm (for realm-local checks). */
  evalInRealm: <T>(expr: string) => T;
}

function spoofedDateInRealm(
  timezone: string,
  fractionalOffset = false,
  prelude = "",
  engineZoneMayChange = false
): PayloadRealm {
  const sandbox: Record<string, unknown> = { self: {} };
  vm.createContext(sandbox);
  // Runs before the payload captures the realm's natives, to stand in for a
  // different engine or ICU build.
  if (prelude) vm.runInContext(prelude, sandbox);
  vm.runInContext(
    buildStandaloneWorkerPayload(timezone, null, fractionalOffset, engineZoneMayChange),
    sandbox
  );
  const self = sandbox.self as { Date?: DateConstructor };
  if (typeof self.Date !== "function") {
    throw new Error("payload did not install a spoofed Date on self");
  }
  return {
    Date: self.Date,
    evalInRealm: <T>(expr: string): T => vm.runInContext(expr, sandbox) as T,
  };
}

describe("worker payload SPOOF_CORE — Date constructor / Date.parse spoofing", () => {
  // Asia/Kolkata is a stable UTC+5:30 zone with no DST — deterministic.
  it("parses an ambiguous local-time string in the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    // 12:00 IST == 06:30 UTC
    expect(new D("2020-06-01T12:00:00").getTime()).toBe(Date.UTC(2020, 5, 1, 6, 30, 0));
  });

  it("applies the same adjustment via Date.parse", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    expect(D.parse("2020-06-01T12:00:00")).toBe(Date.UTC(2020, 5, 1, 6, 30, 0));
  });

  it("interprets multi-argument construction in the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    // (2020, 5=Jun, 1, 12:00) local IST == 06:30 UTC
    const got = new (D as unknown as new (...a: number[]) => Date)(2020, 5, 1, 12, 0, 0).getTime();
    expect(got).toBe(Date.UTC(2020, 5, 1, 6, 30, 0));
  });

  it("leaves explicit-UTC (Z) strings unadjusted", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    expect(new D("2020-06-01T12:00:00Z").getTime()).toBe(Date.UTC(2020, 5, 1, 12, 0, 0));
  });

  it("leaves ISO date-only strings unadjusted (spec: UTC)", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    expect(new D("2020-06-01").getTime()).toBe(Date.UTC(2020, 5, 1, 0, 0, 0));
  });

  it("handles a DST-observing spoofed zone at both seasons", () => {
    const { Date: D } = spoofedDateInRealm("America/New_York");
    // Summer: EDT = UTC-4 → 12:00 local == 16:00 UTC
    expect(new D("2020-06-01T12:00:00").getTime()).toBe(Date.UTC(2020, 5, 1, 16, 0, 0));
    // Winter: EST = UTC-5 → 12:00 local == 17:00 UTC
    expect(new D("2020-01-01T12:00:00").getTime()).toBe(Date.UTC(2020, 0, 1, 17, 0, 0));
  });

  it("prints the zone's own name in years Intl names only by offset", () => {
    const { Date: D } = spoofedDateInRealm("America/New_York");
    expect(new D(Date.UTC(1800, 0, 15, 12)).toString()).toMatch(/\(Eastern Standard Time\)$/);
    expect(new D(Date.UTC(1943, 6, 15, 12)).toTimeString()).toMatch(/\(Eastern Daylight Time\)$/);
    expect(new D(8.64e15).toString()).toMatch(/\(Eastern Daylight Time\)$/);
  });
  it("reads a repeated hour as the earlier instant and a skipped one after the gap", () => {
    const { Date: D } = spoofedDateInRealm("America/New_York");
    type Ctor = new (...a: number[]) => Date;
    // 7 Nov 2021, 1:30 happens twice in New York: EDT first.
    const fold = new (D as unknown as Ctor)(2021, 10, 7, 1, 30);
    expect(fold.getTime()).toBe(Date.UTC(2021, 10, 7, 5, 30));
    expect(fold.getTimezoneOffset()).toBe(240);
    // The same through a setter, from the second 1:15 (EST).
    const later = new D(Date.UTC(2021, 10, 7, 6, 15));
    expect(later.setMinutes(45)).toBe(Date.UTC(2021, 10, 7, 5, 45));
    // East of UTC too: 4 Apr 2021, 2:30 happens twice in Sydney, AEDT first.
    const sydney = spoofedDateInRealm("Australia/Sydney").Date as unknown as Ctor;
    expect(new sydney(2021, 3, 4, 2, 30).getTime()).toBe(Date.UTC(2021, 3, 3, 15, 30));
    // 14 Mar 2021, 2:30 doesn't exist: 3:30 EDT.
    expect(new (D as unknown as Ctor)(2021, 2, 14, 2, 30).getTime()).toBe(
      Date.UTC(2021, 2, 14, 7, 30)
    );
  });
  it("reads local strings as the spoofed zone does next to transitions of either zone", () => {
    const saved = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(new Date(2021, 0, 1).getTimezoneOffset()).toBe(480);
      const { Date: NY } = spoofedDateInRealm("America/New_York");
      // The repeated 1:30 is EDT; noon the day before is noon.
      expect(new NY("2021-11-07T01:30").getTimezoneOffset()).toBe(240);
      expect(NY.parse("2021-11-07T01:30")).toBe(Date.UTC(2021, 10, 7, 5, 30));
      expect(new NY("2021-11-06T12:00").getHours()).toBe(12);
      expect(NY.parse("Nov 06 2021 12:00:00")).toBe(Date.UTC(2021, 10, 6, 16));
      // A wall clock the real zone skips is the one the string names.
      const { Date: Tokyo } = spoofedDateInRealm("Asia/Tokyo");
      expect(new Tokyo("2021-03-14T02:30").getHours()).toBe(2);
      expect(new Tokyo("2021-03-14T03:30").getHours()).toBe(3);
      expect(Tokyo.parse("Mar 14 2021 02:30:00")).toBe(Date.UTC(2021, 2, 13, 17, 30));
      for (const s of [
        "Mar 14 2021 02:30 (x",
        "Mar 14 2021 02:30 ((x)",
        "Mar 14 2021 02:30\u0000 GMT",
        "2021-3-14 2:30",
      ]) {
        expect(new Tokyo(s).getHours(), s).toBe(2);
      }
      expect(new Tokyo("Mar 14 2021 03:30 (x").getHours()).toBe(3);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
  it("does not adjust the no-argument (current time) constructor", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const before = Date.now();
    const got = new D().getTime();
    const after = Date.now();
    // "now" is an absolute instant, not an ambiguous local reading — no shift.
    expect(got).toBeGreaterThanOrEqual(before - 1000);
    expect(got).toBeLessThanOrEqual(after + 1000);
  });

  it("returns a string when called without new", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    expect(typeof (D as unknown as () => unknown)()).toBe("string");
  });
});

describe("worker payload SPOOF_CORE — strings that name their zone", () => {
  // Node is V8, so the fixture's V8 column is how this realm's Date.parse reads
  // each string. A string that names its zone means the same instant in every
  // zone: the spoofed realm's answer is the host's. One read as local time is
  // the same wall clock in the spoofed zone.
  const rows = (dateStringZones.rows as [string, string | null][]).filter((r) => r[1] !== null);
  it("passes every string that names its zone through unchanged", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Tokyo");
    const wrong: string[] = [];
    for (const [s, reading] of rows) {
      if (reading !== "zone") continue;
      if (D.parse(s) !== Date.parse(s) || new D(s).getTime() !== new Date(s).getTime())
        wrong.push(s);
    }
    expect(wrong).toEqual([]);
  });
  it("moves a string read as local time into the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Tokyo");
    for (const s of [
      "Nov 7 2021 1:30",
      "Nov 7 2021 1:30 (EST)",
      "11/07/2021 01:30",
      "2021-11-07T01:30",
    ]) {
      expect(D.parse(s), s).toBe(Date.UTC(2021, 10, 6, 16, 30));
    }
  });
});

describe("worker payload SPOOF_CORE — Date getter spoofing", () => {
  it("reads every local getter in the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata"); // UTC+5:30, no DST
    // 2020-06-01T00:00:00Z == 2020-06-01T05:30:00 IST, a Monday.
    const d = new D(Date.UTC(2020, 5, 1, 0, 0, 0));
    expect(d.getFullYear()).toBe(2020);
    expect(d.getMonth()).toBe(5); // June (0-indexed)
    expect(d.getDate()).toBe(1);
    expect(d.getDay()).toBe(1); // Monday
    expect(d.getHours()).toBe(5);
    expect(d.getMinutes()).toBe(30);
    expect(d.getSeconds()).toBe(0);
    // getTimezoneOffset uses the positive-west convention: UTC+5:30 → -330.
    expect(d.getTimezoneOffset()).toBe(-330);
  });

  it("crosses a date boundary correctly in the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    // 2020-06-01T20:00:00Z == 2020-06-02T01:30:00 IST → next day, hour 1.
    const d = new D(Date.UTC(2020, 5, 1, 20, 0, 0));
    expect(d.getDate()).toBe(2);
    expect(d.getHours()).toBe(1);
    expect(d.getMinutes()).toBe(30);
  });
});

describe("worker payload SPOOF_CORE — sub-minute historical offsets", () => {
  // Same cases and oracle as tests/unit/content/timezone-fractional-offset.test.ts,
  // so the worker and the main realm are checked against identical values.
  const realms = new Map<string, PayloadRealm>();
  function realmFor(zone: string, fractional: boolean): PayloadRealm {
    const key = `${zone}|${fractional}`;
    let realm = realms.get(key);
    if (!realm) {
      realm = spoofedDateInRealm(zone, fractional);
      realms.set(key, realm);
    }
    return realm;
  }

  for (const fractional of [true, false]) {
    describe(fractional ? "native keeps the fraction" : "native truncates", () => {
      for (const zone of LMT_CASES) {
        for (const t of TZP_INSTANTS) {
          it(`${zone.identifier} ${new Date(t).toISOString().slice(0, 10)}`, () => {
            const { Date: D } = realmFor(zone.identifier, fractional);
            const d = new D(t);
            const eastSec = eastSecondsAt(zone.identifier, t);
            const gto = d.getTimezoneOffset();

            expect(gto).toBe(expectedGto(eastSec, fractional));
            expect(gettersWestMinutes(d)).toBe(expectedGto(eastSec, true));

            // toString / toTimeString print whole minutes truncated toward zero,
            // like every engine; never "GMT+0918.98…".
            for (const str of [d.toString(), d.toTimeString()]) {
              expect(str).toMatch(/ GMT[+-]\d{4} \(/);
              expect(gmtTokenEastMinutes(str)).toBe(Math.trunc(eastSec / 60));
            }
          });
        }
      }
    });
  }

  it("prints 1879 Tokyo as GMT+0918 under both decisions", () => {
    for (const fractional of [true, false]) {
      const { Date: D } = realmFor("Asia/Tokyo", fractional);
      expect(new D(Date.UTC(1879, 0, 15, 13)).toString()).toContain(" GMT+0918 ");
    }
  });

  it("substitutes the decision as a literal and leaves no placeholder", () => {
    for (const fractional of [true, false]) {
      const payload = buildStandaloneWorkerPayload("Asia/Tokyo", null, fractional, false);
      expect(payload).toContain(`var __fractionalOffset = ${String(fractional)};`);
      expect(payload).not.toContain("__NATIVE_FRACTIONAL_OFFSET__");
      expect(payload).not.toContain("__SPOOF_TZ_ID__");
    }
  });
});

// Engine-level Spoofing can change the engine's zone under a worker after it
// cached the real zone (an override that lands after the worker started). The
// prelude stands in for that: the first default-zone resolvedOptions call
// (the payload's cache fill) reports a stale zone whose offset differs from the
// host's, while the engine's Date keeps using the host zone.
describe("worker payload SPOOF_CORE — a real zone that changes under the worker", () => {
  const HOST_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const hostOffsetNow = new Date().getTimezoneOffset();
  const STALE_ZONE = hostOffsetNow === -330 ? "Pacific/Chatham" : "Asia/Kolkata";
  const prelude = `
    (function () {
      var orig = Intl.DateTimeFormat.prototype.resolvedOptions;
      var served = false;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        var r = orig.call(this);
        if (!served && r.timeZone === ${JSON.stringify(HOST_ZONE)}) {
          served = true;
          r.timeZone = ${JSON.stringify(STALE_ZONE)};
        }
        return r;
      };
    })();
  `;
  // An ambiguous local-time string in the spoofed zone equals the host-zone
  // construction when the spoofed zone IS the host zone (the engine reports
  // it already). The string path is the one that parses in the real zone;
  // the multi-argument path doesn't read the real zone at all.
  const expected = new Date("2026-01-15T12:00:00").getTime();

  it("with engineZoneMayChange, re-checks the cached zone and constructs in the engine's zone", () => {
    const { Date: D } = spoofedDateInRealm(HOST_ZONE, false, prelude, true);
    expect(new D("2026-01-15T12:00:00").getTime()).toBe(expected);
  });

  it("without it, keeps the cached zone, as before", () => {
    const { Date: D } = spoofedDateInRealm(HOST_ZONE, false, prelude, false);
    // The adjustment shifts by the stale zone's offset minus the host's.
    expect(new D("2026-01-15T12:00:00").getTime()).not.toBe(expected);
  });

  it("bakes the flag in as a literal", () => {
    for (const flag of [true, false]) {
      const payload = buildStandaloneWorkerPayload("Asia/Tokyo", null, false, flag);
      expect(payload).toContain(`var __engineZoneMayChange = ${String(flag)};`);
      expect(payload).not.toContain("__ENGINE_ZONE_MAY_CHANGE__");
    }
  });
});

describe("worker payload SPOOF_CORE — zero offset", () => {
  // A zero shortOffset is "GMT" under ICU 77 (Node 24.12) and "GMT+0" under
  // ICU 78 (Node 24.22; also measured in Chrome 156 and Firefox 159), and the
  // payload negated "GMT+0" into -0. Native getTimezoneOffset returns +0 either
  // way, and so does the page realm, so a page comparing the two with Object.is
  // would see the worker differ.
  //
  // The prelude rewrites the realm's zero-offset timeZoneName to each rendering,
  // so both are tested whichever ICU this Node carries.
  function renderZeroOffsetAs(rendering: string): string {
    return `(function () {
      var native = Intl.DateTimeFormat.prototype.formatToParts;
      Intl.DateTimeFormat.prototype.formatToParts = function formatToParts(d) {
        var parts = native.call(this, d);
        for (var i = 0; i < parts.length; i++) {
          if (parts[i].type === "timeZoneName" && /^GMT(?:[+-]0)?$/.test(parts[i].value)) {
            parts[i].value = ${JSON.stringify(rendering)};
          }
        }
        return parts;
      };
    })();`;
  }

  const ZERO_OFFSET_CASES: ReadonlyArray<{ zone: string; t: number }> = [
    { zone: "UTC", t: Date.UTC(2025, 0, 15, 13) },
    { zone: "UTC", t: Date.UTC(1879, 0, 15, 13) },
    { zone: "Europe/London", t: Date.UTC(2025, 0, 15, 13) },
    { zone: "Africa/Abidjan", t: 0 },
  ];

  for (const rendering of ["GMT", "GMT+0"]) {
    for (const fractional of [true, false]) {
      describe(`rendered "${rendering}", ${fractional ? "native keeps the fraction" : "native truncates"}`, () => {
        for (const { zone, t } of ZERO_OFFSET_CASES) {
          it(`${zone} ${new Date(t).toISOString().slice(0, 10)} returns +0`, () => {
            const realm = spoofedDateInRealm(zone, fractional, renderZeroOffsetAs(rendering));
            const d = new realm.Date(t);
            // toBe is Object.is, so -0 fails here.
            expect(d.getTimezoneOffset()).toBe(0);
            expect(d.toString()).toContain(" GMT+0000 (");
            // The prelude really is what the payload read.
            expect(
              realm.evalInRealm<string | undefined>(
                `new Intl.DateTimeFormat("en-US", { timeZone: ${JSON.stringify(zone)}, timeZoneName: "shortOffset" })` +
                  `.formatToParts(new Date(${t}))` +
                  `.find(function (p) { return p.type === "timeZoneName"; }).value`
              )
            ).toBe(rendering);
          });
        }
      });
    }
  }
});

describe("worker payload SPOOF_CORE — Date setter spoofing", () => {
  it("round-trips setHours against the spoofed getters", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const d = new D(Date.UTC(2020, 5, 1, 0, 0, 0));
    d.setHours(9, 30, 15, 0);
    // set in spoofed zone → read back in spoofed zone → must agree
    expect(d.getHours()).toBe(9);
    expect(d.getMinutes()).toBe(30);
    expect(d.getSeconds()).toBe(15);
  });

  it("round-trips every local setter against its getter", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const base = (): Date => new D(Date.UTC(2020, 5, 1, 0, 0, 0));
    let d: Date;
    d = base();
    d.setHours(9);
    expect(d.getHours()).toBe(9);
    d = base();
    d.setMinutes(45);
    expect(d.getMinutes()).toBe(45);
    d = base();
    d.setSeconds(20);
    expect(d.getSeconds()).toBe(20);
    d = base();
    d.setDate(15);
    expect(d.getDate()).toBe(15);
    d = base();
    d.setMonth(0);
    expect(d.getMonth()).toBe(0);
    d = base();
    d.setFullYear(1999);
    expect(d.getFullYear()).toBe(1999);
  });

  it("honors multi-argument setter forms (setHours h,m,s)", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const d = new D(Date.UTC(2020, 5, 1, 0, 0, 0));
    d.setMinutes(12, 34);
    expect(d.getMinutes()).toBe(12);
    expect(d.getSeconds()).toBe(34);
  });

  it("produces a deterministic UTC epoch for setHours (spoofed zone)", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata"); // UTC+5:30
    const d = new D(Date.UTC(2020, 5, 1, 0, 0, 0));
    d.setHours(9, 30, 15, 0);
    // 09:30:15 IST == 04:00:15 UTC, independent of the host's real zone
    expect(d.getTime()).toBe(Date.UTC(2020, 5, 1, 4, 0, 15, 0));
  });

  it("round-trips setFullYear / setDate", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const d = new D(Date.UTC(2020, 5, 1, 6, 0, 0));
    d.setFullYear(1999);
    expect(d.getFullYear()).toBe(1999);
    d.setDate(15);
    expect(d.getDate()).toBe(15);
  });

  it("preserves native setter arity (.length)", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const proto = D.prototype as unknown as Record<string, { length: number }>;
    expect(proto.setHours.length).toBe(4);
    expect(proto.setMinutes.length).toBe(3);
    expect(proto.setSeconds.length).toBe(2);
    expect(proto.setDate.length).toBe(1);
    expect(proto.setMonth.length).toBe(2);
    expect(proto.setFullYear.length).toBe(3);
  });

  it("masks the spoofed setters' toString as native (within the realm)", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    expect(
      realm.evalInRealm<string>("Function.prototype.toString.call(Date.prototype.setHours)")
    ).toContain("[native code]");
  });
});

describe("worker payload SPOOF_CORE — getMilliseconds", () => {
  it("passes through the millisecond component", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    expect(new D(Date.UTC(2020, 5, 1, 0, 0, 0, 123)).getMilliseconds()).toBe(123);
  });

  it("masks getMilliseconds toString as native (within the realm)", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    expect(
      realm.evalInRealm<string>("Function.prototype.toString.call(Date.prototype.getMilliseconds)")
    ).toContain("[native code]");
    expect(realm.evalInRealm<string>("Date.prototype.getMilliseconds.name")).toBe(
      "getMilliseconds"
    );
  });
});

describe("worker payload SPOOF_CORE — Date formatters", () => {
  // 2020-06-01T00:00:00Z == 2020-06-01T05:30:00 IST (Monday), UTC+5:30, no DST.
  const BASE = Date.UTC(2020, 5, 1, 0, 0, 0);

  it("toDateString / toTimeString / toString render in the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const d = new D(BASE);
    expect(d.toDateString()).toBe("Mon Jun 01 2020");
    expect(d.toTimeString()).toMatch(/^05:30:00 GMT\+0530 \(.+\)$/);
    expect(d.toString()).toMatch(/^Mon Jun 01 2020 05:30:00 GMT\+0530 \(.+\)$/);
  });

  it("toLocale* default to the spoofed zone", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const d = new D(BASE);
    const ref = new Date(BASE);
    expect(d.toLocaleString("en-US")).toBe(
      ref.toLocaleString("en-US", { timeZone: "Asia/Kolkata" })
    );
    expect(d.toLocaleDateString("en-US")).toBe(
      ref.toLocaleDateString("en-US", { timeZone: "Asia/Kolkata" })
    );
    expect(d.toLocaleTimeString("en-US")).toBe(
      ref.toLocaleTimeString("en-US", { timeZone: "Asia/Kolkata" })
    );
  });

  it("toLocaleString honors an explicit timeZone (not overridden)", () => {
    const { Date: D } = spoofedDateInRealm("Asia/Kolkata");
    const d = new D(BASE);
    const ref = new Date(BASE);
    expect(d.toLocaleString("en-US", { timeZone: "UTC" })).toBe(
      ref.toLocaleString("en-US", { timeZone: "UTC" })
    );
  });

  it("masks formatter toString as native (within the realm)", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    for (const name of ["toString", "toDateString", "toTimeString", "toLocaleString"]) {
      expect(
        realm.evalInRealm<string>(`Function.prototype.toString.call(Date.prototype.${name})`)
      ).toContain("[native code]");
    }
  });
});

describe("worker payload SPOOF_CORE — Intl.DateTimeFormat", () => {
  it("resolvedOptions().timeZone reports the spoofed zone", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    expect(realm.evalInRealm<string>("new Intl.DateTimeFormat().resolvedOptions().timeZone")).toBe(
      "Asia/Kolkata"
    );
  });

  it("injects the spoofed zone into formatToParts when none is given", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    const hour = realm.evalInRealm<string>(
      `new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false })` +
        `.formatToParts(new Date(${Date.UTC(2020, 5, 1, 0, 0, 0)}))` +
        `.find(function (p) { return p.type === "hour"; }).value`
    );
    // 00:00 UTC == 05:30 IST → hour "5" (or "05")
    expect(parseInt(hour, 10)).toBe(5);
  });

  it("respects an explicit timeZone", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    expect(
      realm.evalInRealm<string>(
        'new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }).resolvedOptions().timeZone'
      )
    ).toBe("UTC");
  });

  it("masks Intl.DateTimeFormat + resolvedOptions toString as native (within the realm)", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    expect(
      realm.evalInRealm<string>("Function.prototype.toString.call(Intl.DateTimeFormat)")
    ).toContain("[native code]");
    expect(
      realm.evalInRealm<string>(
        "Function.prototype.toString.call(Intl.DateTimeFormat.prototype.resolvedOptions)"
      )
    ).toContain("[native code]");
  });
});

describe("worker payload SPOOF_CORE — the page's options, read once", () => {
  const BASE = Date.UTC(2020, 5, 1, 0, 0, 0);
  const formatters = [
    "new Date(BASE).toLocaleString('en-US', OPTS)",
    "new Date(BASE).toLocaleDateString('en-US', OPTS)",
    "new Date(BASE).toLocaleTimeString('en-US', OPTS)",
    "new Intl.DateTimeFormat('en-US', OPTS).format(new Date(BASE))",
  ];
  const run = (realm: PayloadRealm, formatter: string, opts: string): string =>
    realm.evalInRealm<string>(
      `(function () { var BASE = ${BASE}; var OPTS = ${opts}; return ${formatter}; })()`
    );
  const spoofed = (formatter: string, opts: string): string =>
    run(spoofedDateInRealm("Asia/Kolkata"), formatter, opts);
  const explicit = (formatter: string, opts: string): string => run(plainRealm(), formatter, opts);
  /** A realm with no payload, to format with explicit options. */
  function plainRealm(): PayloadRealm {
    const sandbox: Record<string, unknown> = {};
    vm.createContext(sandbox);
    return {
      Date: vm.runInContext("Date", sandbox) as DateConstructor,
      evalInRealm: <T>(expr: string): T => vm.runInContext(expr, sandbox) as T,
    };
  }
  const KOLKATA_LONG = "{ timeZoneName: 'long', timeZone: 'Asia/Kolkata' }";

  it.each(formatters)("%s: timeZone undefined is the spoofed zone", (formatter) => {
    expect(spoofed(formatter, "{ timeZoneName: 'long', timeZone: undefined }")).toBe(
      explicit(formatter, KOLKATA_LONG)
    );
  });
  it.each(formatters)("%s: a timeZone read twice keeps the first answer", (formatter) => {
    const flipping =
      "(function () { var n = 0; return { timeZoneName: 'long', get timeZone() { return n++ ? undefined : 'UTC'; } }; })()";
    expect(spoofed(formatter, flipping)).toBe(
      explicit(formatter, "{ timeZoneName: 'long', timeZone: 'UTC' }")
    );
  });
  it.each(formatters)("%s: inherited options and function options are options", (formatter) => {
    expect(spoofed(formatter, "Object.create({ timeZoneName: 'long' })")).toBe(
      explicit(formatter, KOLKATA_LONG)
    );
    expect(spoofed(formatter, "Object.assign(function () {}, { timeZoneName: 'long' })")).toBe(
      explicit(formatter, KOLKATA_LONG)
    );
  });
  it.each(formatters)("%s: an option that throws once makes the call throw", (formatter) => {
    const throwsOnce =
      "(function () { var n = 0; return { get hour() { if (!n++) throw new Error('once'); return 'numeric'; } }; })()";
    expect(() => spoofed(formatter, throwsOnce)).toThrow("once");
  });
  // calendar is read before timeZone with the options being converted as this.
  const unsetting = {
    "own assigning":
      "{ timeZoneName: 'long', get calendar() { try { this.timeZone = undefined; } catch (e) {} return undefined; } }",
    "own defining":
      "{ timeZoneName: 'long', get calendar() { try { Object.defineProperty(this, 'timeZone', { value: undefined, writable: true, configurable: true }); } catch (e) {} return undefined; } }",
    "inherited assigning":
      "Object.create({ get calendar() { try { this.timeZone = undefined; } catch (e) {} return undefined; } }, { timeZoneName: { value: 'long', enumerable: true } })",
    "inherited defining":
      "Object.create({ get calendar() { try { Object.defineProperty(this, 'timeZone', { value: undefined, writable: true, configurable: true }); } catch (e) {} return undefined; } }, { timeZoneName: { value: 'long', enumerable: true } })",
  };
  it.each(formatters)("%s: an option getter can't unset the spoofed zone", (formatter) => {
    for (const opts of Object.values(unsetting)) {
      expect(spoofed(formatter, opts)).toBe(explicit(formatter, KOLKATA_LONG));
    }
  });
  it("an option getter can't unset the zone resolvedOptions reports", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    for (const opts of Object.values(unsetting)) {
      expect(
        realm.evalInRealm<string>(
          `new Intl.DateTimeFormat('en-US', ${opts}).resolvedOptions().timeZone`
        )
      ).toBe("Asia/Kolkata");
    }
  });
  it.each(formatters)("%s: a null timeZone throws a RangeError, as natively", (formatter) => {
    expect(() => spoofed(formatter, "{ timeZone: null }")).toThrow(/time ?zone/i);
    expect(() => explicit(formatter, "{ timeZone: null }")).toThrow(/time ?zone/i);
  });
  it("reads no arguments for a receiver that isn't a valid Date", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    const seen = realm.evalInRealm<string>(`(function () {
      var reads = 0;
      var opts = function () { return { get timeZone() { reads++; throw new Error("read"); } }; };
      var list = function () { return { get length() { reads++; throw new Error("read"); } }; };
      var out = [];
      ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"].forEach(function (m) {
        out.push(new Date(NaN)[m](list(), opts()));
        try { Date.prototype[m].call({}, list(), opts()); out.push("returned"); }
        catch (e) { out.push(e.name); }
      });
      out.push(String(reads));
      return out.join("|");
    })()`);
    expect(seen).toBe("Invalid Date|TypeError|Invalid Date|TypeError|Invalid Date|TypeError|0");
  });
  it("reports an explicit zone from resolvedOptions, read once", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    expect(
      realm.evalInRealm<string>(
        "(function () { var n = 0; return new Intl.DateTimeFormat('en-US', { get timeZone() { return n++ ? undefined : 'UTC'; } }).resolvedOptions().timeZone; })()"
      )
    ).toBe("UTC");
    expect(
      realm.evalInRealm<string>(
        "new Intl.DateTimeFormat('en-US', { timeZone: undefined }).resolvedOptions().timeZone"
      )
    ).toBe("Asia/Kolkata");
  });
  it("still throws for null options", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    // The realm's own TypeError, so compared by name.
    const thrown = (expr: string): string =>
      realm.evalInRealm<string>(
        `(function () { try { ${expr}; return "returned"; } catch (e) { return e.name; } })()`
      );
    expect(thrown("new Date(0).toLocaleString('en-US', null)")).toBe("TypeError");
    expect(thrown("new Intl.DateTimeFormat('en-US', null)")).toBe("TypeError");
  });
});
describe("worker payload SPOOF_CORE — Temporal.Now", () => {
  it("spoofs Temporal.Now.timeZoneId + zonedDateTimeISO when Temporal is present", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    if (realm.evalInRealm<string>("typeof Temporal") === "undefined") {
      // The Node VM realm has no Temporal; this surface is covered by the
      // in-browser probe and the /test dashboard card on Temporal-capable engines.
      return;
    }
    expect(realm.evalInRealm<string>("Temporal.Now.timeZoneId()")).toBe("Asia/Kolkata");
    expect(realm.evalInRealm<string>("Temporal.Now.zonedDateTimeISO().timeZoneId")).toBe(
      "Asia/Kolkata"
    );
  });
});

describe("worker payload SPOOF_CORE — constructor toString masking", () => {
  it("masks the spoofed Date constructor's toString as native (within the realm)", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    // Masking is per-realm (each realm has its own Function.prototype), so the
    // check must run inside the worker realm — exactly where a page would see it.
    expect(realm.evalInRealm<string>("Function.prototype.toString.call(self.Date)")).toContain(
      "[native code]"
    );
    expect(realm.evalInRealm<string>("self.Date.name")).toBe("Date");
    expect(
      realm.evalInRealm<string>("Function.prototype.toString.call(self.Date.parse)")
    ).toContain("[native code]");
  });
});

describe("worker payload SPOOF_CORE — new.target / subclassing fidelity", () => {
  it("preserves the subclass prototype for Date (extends + Reflect.construct)", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    const r = realm.evalInRealm<{
      subInstance: boolean;
      subProto: boolean;
      reflectProto: boolean;
      noNewString: boolean;
    }>(`(function () {
      // Use self.Date — in this VM harness the spoofed constructor is installed
      // on self, whereas the VM's global Date stays native. In a real worker
      // self IS the global, so self.Date === Date.
      var SpoofedDate = self.Date;
      class MyDate extends SpoofedDate {}
      var d = new MyDate();
      function Fake() {}
      var x = Reflect.construct(SpoofedDate, [0], Fake);
      return {
        subInstance: d instanceof MyDate,
        subProto: Object.getPrototypeOf(d) === MyDate.prototype,
        reflectProto: Object.getPrototypeOf(x) === Fake.prototype,
        noNewString: typeof SpoofedDate() === "string",
      };
    })()`);
    expect(r.subInstance).toBe(true);
    expect(r.subProto).toBe(true);
    expect(r.reflectProto).toBe(true);
    expect(r.noNewString).toBe(true);
  });

  it("still spoofs the zone on a Date subclass instance", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    // 12:00 IST == 06:30 UTC — the epoch adjustment must still apply through
    // the subclass path.
    const epoch = realm.evalInRealm<number>(`(function () {
      class MyDate extends self.Date {}
      return new MyDate("2020-06-01T12:00:00").getTime();
    })()`);
    expect(epoch).toBe(Date.UTC(2020, 5, 1, 6, 30, 0));
  });

  it("preserves the subclass prototype for Intl.DateTimeFormat and still spoofs", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    const r = realm.evalInRealm<{
      subInstance: boolean;
      subProto: boolean;
      tz: string;
    }>(`(function () {
      class MyDTF extends Intl.DateTimeFormat {}
      var f = new MyDTF();
      return {
        subInstance: f instanceof MyDTF,
        subProto: Object.getPrototypeOf(f) === MyDTF.prototype,
        tz: f.resolvedOptions().timeZone,
      };
    })()`);
    expect(r.subInstance).toBe(true);
    expect(r.subProto).toBe(true);
    expect(r.tz).toBe("Asia/Kolkata");
  });
});

describe("worker payload SPOOF_CORE — native-method fidelity ([[Construct]] / prototype / arity)", () => {
  // A native prototype method / static is not a constructor: no own "prototype"
  // property, no [[Construct]] slot, and a spec-defined arity. Each spoofed
  // override must match, or a worker-side fingerprinter can distinguish it.
  const METHOD_CASES: ReadonlyArray<{ expr: string; name: string; length: number }> = [
    { expr: "Date.prototype.getHours", name: "getHours", length: 0 },
    { expr: "Date.prototype.getMinutes", name: "getMinutes", length: 0 },
    { expr: "Date.prototype.getSeconds", name: "getSeconds", length: 0 },
    { expr: "Date.prototype.getMilliseconds", name: "getMilliseconds", length: 0 },
    { expr: "Date.prototype.getDate", name: "getDate", length: 0 },
    { expr: "Date.prototype.getDay", name: "getDay", length: 0 },
    { expr: "Date.prototype.getMonth", name: "getMonth", length: 0 },
    { expr: "Date.prototype.getFullYear", name: "getFullYear", length: 0 },
    { expr: "Date.prototype.getTimezoneOffset", name: "getTimezoneOffset", length: 0 },
    { expr: "Date.prototype.toString", name: "toString", length: 0 },
    { expr: "Date.prototype.toTimeString", name: "toTimeString", length: 0 },
    { expr: "Date.prototype.toDateString", name: "toDateString", length: 0 },
    { expr: "Date.prototype.toLocaleString", name: "toLocaleString", length: 0 },
    { expr: "Date.prototype.toLocaleDateString", name: "toLocaleDateString", length: 0 },
    { expr: "Date.prototype.toLocaleTimeString", name: "toLocaleTimeString", length: 0 },
    { expr: "Date.prototype.setHours", name: "setHours", length: 4 },
    { expr: "Date.prototype.setMinutes", name: "setMinutes", length: 3 },
    { expr: "Date.prototype.setSeconds", name: "setSeconds", length: 2 },
    { expr: "Date.prototype.setDate", name: "setDate", length: 1 },
    { expr: "Date.prototype.setMonth", name: "setMonth", length: 2 },
    { expr: "Date.prototype.setFullYear", name: "setFullYear", length: 3 },
    {
      expr: "Intl.DateTimeFormat.prototype.resolvedOptions",
      name: "resolvedOptions",
      length: 0,
    },
    { expr: "self.Date.parse", name: "parse", length: 1 },
    { expr: "Function.prototype.toString", name: "toString", length: 0 },
  ];

  it.each(METHOD_CASES)(
    "$expr is non-constructable, prototype-less, native-looking (name/length)",
    ({ expr, name, length }) => {
      const realm = spoofedDateInRealm("Asia/Kolkata");
      const r = realm.evalInRealm<{
        hasProto: boolean;
        constructable: boolean;
        name: string;
        length: number;
        native: boolean;
      }>(`(function () {
        var fn = ${expr};
        // Isolate [[Construct]] from the body: fn as new.target against Array
        // throws ONLY if fn lacks [[Construct]] — fn's own body never runs.
        var constructable = false;
        try { Reflect.construct(Array, [], fn); constructable = true; } catch (e) {}
        return {
          hasProto: Object.prototype.hasOwnProperty.call(fn, "prototype"),
          constructable: constructable,
          name: fn.name,
          length: fn.length,
          native: Function.prototype.toString.call(fn).indexOf("[native code]") !== -1,
        };
      })()`);
      expect(r.hasProto).toBe(false);
      expect(r.constructable).toBe(false);
      expect(r.name).toBe(name);
      expect(r.length).toBe(length);
      expect(r.native).toBe(true);
    }
  );

  it("keeps the spoofed constructors (Date, Intl.DateTimeFormat) constructable with an own prototype", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    const r = realm.evalInRealm<{
      dateProto: boolean;
      dateConstructable: boolean;
      dtfProto: boolean;
      dtfConstructable: boolean;
    }>(`(function () {
      var okDate = false;
      try { Reflect.construct(Array, [], self.Date); okDate = true; } catch (e) {}
      var okDTF = false;
      try { Reflect.construct(Array, [], Intl.DateTimeFormat); okDTF = true; } catch (e) {}
      return {
        dateProto: Object.prototype.hasOwnProperty.call(self.Date, "prototype"),
        dateConstructable: okDate,
        dtfProto: Object.prototype.hasOwnProperty.call(Intl.DateTimeFormat, "prototype"),
        dtfConstructable: okDTF,
      };
    })()`);
    expect(r.dateProto).toBe(true);
    expect(r.dateConstructable).toBe(true);
    expect(r.dtfProto).toBe(true);
    expect(r.dtfConstructable).toBe(true);
  });

  it("strips prototype + [[Construct]] from Temporal.Now.* when Temporal is present", () => {
    const realm = spoofedDateInRealm("Asia/Kolkata");
    if (realm.evalInRealm<string>("typeof Temporal") === "undefined") {
      // The Node VM realm has no Temporal; covered in-browser + on the /test
      // dashboard for Temporal-capable engines.
      return;
    }
    const r = realm.evalInRealm<Array<{ name: string; hasProto: boolean; constructable: boolean }>>(
      `["timeZoneId","plainDateTimeISO","plainDateISO","plainTimeISO","zonedDateTimeISO"].map(
        function (n) {
          var fn = Temporal.Now[n];
          var constructable = false;
          try { Reflect.construct(Array, [], fn); constructable = true; } catch (e) {}
          return {
            name: n,
            hasProto: Object.prototype.hasOwnProperty.call(fn, "prototype"),
            constructable: constructable,
          };
        }
      )`
    );
    for (const entry of r) {
      expect(entry.hasProto, entry.name).toBe(false);
      expect(entry.constructable, entry.name).toBe(false);
    }
  });
});

describe("worker payload SPOOF_CORE — the page's Date arguments, read once", () => {
  // Asia/Tokyo: no DST, so local components are the same as a Tokyo engine's.
  // The payload installs its Date on `self`, which isn't this realm's global.
  const run = <T>(expr: string): T =>
    spoofedDateInRealm("Asia/Tokyo").evalInRealm<T>(`((Date) => ${expr})(self.Date)`);
  const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);

  it("a valueOf that throws once is called once, and the constructor throws", () => {
    expect(
      run(`(() => { let n = 0; const v = { valueOf() { if (n++ === 0) throw new Error("once"); return 12; } };
        try { new Date(2024, 0, 15, v); return "built c" + n; } catch (e) { return "threw c" + n; } })()`)
    ).toBe("threw c1");
  });

  it("a setter whose argument throws once isn't retried", () => {
    expect(
      run(`(() => { let n = 0; const v = { valueOf() { if (n++ === 0) throw new Error("once"); return 12; } };
        const d = new Date(${TOKYO_NOON}); try { d.setHours(v); } catch (e) {} return d.getTime() + " c" + n; })()`)
    ).toBe(`${TOKYO_NOON} c1`);
  });

  it("Date.parse reads a toggling toString once and parses its first answer", () => {
    expect(
      run(`(() => { let k = 0; const s = { toString() { return k++ === 0 ? "2024-01-15T12:00:00Z" : "2024-01-15T12:00:00"; } };
        return Date.parse(s) + " c" + k; })()`)
    ).toBe(`${Date.UTC(2024, 0, 15, 12)} c1`);
  });

  it("an object argument is converted once, in the spoofed zone", () => {
    expect(
      run(`(() => { let c = 0; const o = { toString() { c++; return "2024-01-15T12:00:00"; } };
        return new Date(o).getTime() + " c" + c; })()`)
    ).toBe(`${TOKYO_NOON} c1`);
    expect(run(`new Date(new String("2024-01-15T12:00:00")).getTime()`)).toBe(TOKYO_NOON);
  });

  it("null and undefined arguments convert as the native converts them", () => {
    const parts = (d: string) =>
      `(() => { const d = ${d}; const v = d.getTime(); return v !== v ? "invalid" : [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()].join(); })()`;
    expect(run(parts("new Date(2024, 0, null)"))).toBe("2023,11,31,0,0");
    expect(run(parts("new Date(2024, 0, undefined)"))).toBe("invalid");
    expect(run(parts("new Date(2024, 0, 15, null)"))).toBe("2024,0,15,0,0");
    expect(
      run(
        parts(
          "(() => { const d = new Date(2024, 0, 15, 12, 30); d.setHours(12, null); return d; })()"
        )
      )
    ).toBe("2024,0,15,12,0");
    expect(
      run(
        parts(
          "(() => { const d = new Date(2024, 0, 15, 12, 30); d.setMonth(0, undefined); return d; })()"
        )
      )
    ).toBe("invalid");
  });

  it("an Invalid Date converts each argument and stays invalid; {} converts none", () => {
    expect(
      run(`(() => { let c = 0; const v = { valueOf() { c++; return 1; } };
        const r = new Date(NaN).setHours(v, v, v, v); return String(r) + " c" + c; })()`)
    ).toBe("NaN c4");
    expect(
      run(`(() => { let c = 0; const v = { valueOf() { c++; return 1; } };
        try { Date.prototype.setHours.call({}, v); } catch (e) { return e.name + " c" + c; } })()`)
    ).toBe("TypeError c0");
  });
});

describe("worker payload SPOOF_CORE — years", () => {
  // Node runs in the host's zone; the expectations are Tokyo's, from UTC arithmetic.
  const run = <T>(expr: string): T =>
    spoofedDateInRealm("Asia/Tokyo").evalInRealm<T>(`((Date) => ${expr})(self.Date)`);
  const at = (y: number) =>
    `(() => { const x = new Date(0); x.setUTCFullYear(${y}, 5, 15); x.setUTCHours(3); return x; })()`;

  it("years before 1 read astronomically", () => {
    expect(run(`${at(-1)}.getFullYear()`)).toBe(-1);
    expect(run(`${at(0)}.getFullYear()`)).toBe(0);
    expect(run(`new Date(-8.64e15).getFullYear()`)).toBe(-271821);
  });

  it("toString and toDateString print the year as the browser does", () => {
    expect(run<string>(`${at(-1)}.toDateString()`)).toBe("Tue Jun 15 -0001");
    expect(run<string>(`${at(99)}.toDateString()`)).toBe("Mon Jun 15 0099");
    expect(run<string>(`String(${at(999)})`).slice(0, 15)).toBe("Sat Jun 15 0999");
  });

  it("getYear and setYear follow the spoofed zone", () => {
    // 31 December 2025, 20:00 UTC is 1 January 2026 in Tokyo.
    const ms = Date.UTC(2025, 11, 31, 20);
    expect(run(`new Date(${ms}).getYear()`)).toBe(126);
    expect(
      run(`(() => { const d = new Date(${ms}); d.setYear(99); return d.getFullYear(); })()`)
    ).toBe(1999);
    expect(run(`(() => { const d = new Date(${ms}); return String(d.setYear(NaN)); })()`)).toBe(
      "NaN"
    );
    // setYear on an Invalid Date starts from +0 as a wall clock: 1 January 00:00 Tokyo.
    expect(run(`new Date(NaN).setYear(2000)`)).toBe(Date.UTC(1999, 11, 31, 15));
  });

  it("the round trips hold at the end of the range", () => {
    expect(
      run(
        `(() => { const d = new Date(8.64e15); d.setHours(d.getHours()); return d.getTime(); })()`
      )
    ).toBe(8.64e15);
    expect(run(`new Date(8.64e15).getFullYear()`)).toBe(275760);
  });
});

describe("worker payload SPOOF_CORE — the browser's answer only where it has no zone", () => {
  const realm = () => spoofedDateInRealm("Asia/Tokyo");
  const run = <T>(expr: string): T => realm().evalInRealm<T>(`((Date) => ${expr})(self.Date)`);

  it("toString, toDateString and toTimeString on {} throw the native's error", () => {
    const native = (m: string) => {
      try {
        (Date.prototype as unknown as Record<string, () => string>)[m].call({});
      } catch (e) {
        return (e as Error).message;
      }
      return "returned";
    };
    for (const m of ["toString", "toDateString", "toTimeString", "getHours", "getTimezoneOffset"]) {
      expect(
        run(
          `(() => { try { Date.prototype.${m}.call({}); } catch (e) { return e.message; } return "returned"; })()`
        ),
        m
      ).toBe(native(m));
    }
  });

  it("an Invalid Date's getters and strings are the native's", () => {
    expect(run(`String(new Date(NaN))`)).toBe("Invalid Date");
    expect(run(`String(new Date(NaN).getHours())`)).toBe("NaN");
    expect(run(`String(new Date(NaN).getTimezoneOffset())`)).toBe("NaN");
  });
});
describe("worker payload SPOOF_CORE — the worker's own RegExp and String methods", () => {
  it("replacing them changes no date the payload parses or builds", () => {
    const realm = spoofedDateInRealm("Asia/Tokyo");
    const read = `[Date.parse("2024-01-15T12:00:00Z"), Date.parse("2024-01-15"),
      Date.parse("2024-01-15T12:00:00"), Date.parse("Mon, 15 Jan 2024 12:00:00 GMT"),
      new Date(2024, 0, 15).getTime(), new Date(2024, 0, 15, 12).getTimezoneOffset()].join("|")`;
    const before = realm.evalInRealm<string>(`((Date) => ${read})(self.Date)`);
    const after = realm.evalInRealm<string>(`((Date) => {
      RegExp.prototype.exec = () => null;
      RegExp.prototype.test = () => false;
      RegExp.prototype[Symbol.split] = RegExp.prototype[Symbol.replace] = () => "page";
      String.prototype[Symbol.split] = String.prototype[Symbol.replace] = () => "page";
      return ${read};
    })(self.Date)`);
    expect(before).toBe(
      [
        Date.UTC(2024, 0, 15, 12),
        Date.UTC(2024, 0, 15),
        Date.UTC(2024, 0, 15, 3),
        Date.UTC(2024, 0, 15, 12),
        Date.UTC(2024, 0, 14, 15),
        -540,
      ].join("|")
    );
    expect(after).toBe(before);
  });
});
