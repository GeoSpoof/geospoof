/**
 * The zone namer gives the name V8's own toString prints, checked against Node
 * (V8 with full ICU) running in each zone; its source text works on its own,
 * as the worker payload embeds it.
 */
import { afterAll, describe, expect, it } from "vitest";
import vm from "node:vm";
import { makeZoneNamer } from "@/shared/zone-name";

const ZONES = [
  "America/New_York",
  "America/Los_Angeles",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Asia/Kolkata",
  "Asia/Tokyo",
  "Australia/Lord_Howe",
  "Pacific/Apia",
  "Europe/Istanbul",
  "America/Whitehorse",
  "America/Punta_Arenas",
];
const YEARS = [
  1800, 1883, 1918, 1943, 1945, 1950, 1970, 1974, 2005, 2021, 2039, 2500, 10000, 275000,
];

function part(zone: string, style: "long" | "longOffset" | "shortOffset") {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: style });
  return (t: number) =>
    f
      .formatToParts(new Date(Math.max(-8.64e15, Math.min(8.64e15, t))))
      .find((p) => p.type === "timeZoneName")?.value ?? "";
}
function offsetOf(zone: string) {
  const short = part(zone, "shortOffset");
  return (t: number) => {
    const m = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?$/.exec(short(t));
    if (!m?.[1]) return 0;
    return (m[1] === "+" ? 1 : -1) * (+m[2] * 60 + +(m[3] ?? 0) + +(m[4] ?? 0) / 60);
  };
}
function instants(): number[] {
  const out: number[] = [-8.64e15, 8.64e15];
  for (const y of YEARS) {
    for (const m of [0, 3, 6, 9]) {
      const d = new Date(Date.UTC(2000, m, 15, 12));
      d.setUTCFullYear(y);
      out.push(d.getTime());
    }
  }
  return out;
}

const savedTz = process.env.TZ;
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe("makeZoneNamer", () => {
  for (const zone of ZONES) {
    it(`names ${zone} as V8's toString does`, () => {
      const name = makeZoneNamer(
        part(zone, "long"),
        offsetOf(zone),
        part(zone, "longOffset"),
        true,
        Date.now()
      );
      process.env.TZ = zone;
      const wrong: string[] = [];
      for (const t of instants()) {
        const s = new Date(t).toString();
        const native = s.slice(s.indexOf("(") + 1, -1);
        if (name(t) !== native) wrong.push(`${new Date(t).toISOString()} ${name(t)} / ${native}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  it("works from its source text alone", () => {
    const sandbox: Record<string, unknown> = {
      long: part("America/New_York", "long"),
      offset: offsetOf("America/New_York"),
      longOffset: part("America/New_York", "longOffset"),
    };
    vm.createContext(sandbox);
    const name = vm.runInContext(
      `(${makeZoneNamer.toString()})(long, offset, longOffset, true, ${Date.now()})`,
      sandbox
    ) as (t: number) => string;
    expect(name(Date.UTC(1800, 0, 15))).toBe("Eastern Standard Time");
    expect(name(Date.UTC(1943, 6, 15))).toBe("Eastern Daylight Time");
  });
});
