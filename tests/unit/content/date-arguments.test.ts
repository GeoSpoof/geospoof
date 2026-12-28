/**
 * The Date constructor, Date.parse and the local setters convert the page's
 * arguments once, with the realm's own builtins: a fake realm records which
 * builtin received which argument, so these pin who converts what, how often
 * and in what order.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import * as state from "@/content/injected/state";
import { installDateConstructorOn } from "@/content/injected/date-constructor";
import {
  installDateSetterOverridesOn,
  type DateSetterOriginals,
} from "@/content/injected/date-setters";

const TOKYO = { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 };
const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);

interface FakeRealm {
  Date: DateConstructor;
  /** Every call a realm builtin received: [builtin, arguments]. */
  log: Array<[string, unknown[]]>;
}

/** A realm whose Date, Date.UTC and Date.prototype[Symbol.toPrimitive] record their calls. */
function fakeRealm(): FakeRealm {
  const log: Array<[string, unknown[]]> = [];
  const RealmDate = function (this: unknown, ...a: unknown[]) {
    log.push(["Date", a]);
    return Reflect.construct(Date, a, (new.target as unknown as typeof Date) ?? Date) as object;
  } as unknown as DateConstructor;
  Object.defineProperty(RealmDate, "prototype", { value: Date.prototype });
  (RealmDate as unknown as Record<string, unknown>).parse = (s: unknown) => {
    log.push(["parse", [s]]);
    return Date.parse(s as string);
  };
  (RealmDate as unknown as Record<string, unknown>).UTC = Date.UTC;
  (RealmDate as unknown as Record<string, unknown>).now = Date.now;
  const target: Record<string, unknown> = {};
  const toPrimitive = (Date.prototype as unknown as Record<symbol, (h: string) => unknown>)[
    Symbol.toPrimitive
  ];
  installDateConstructorOn({
    target,
    originalDate: RealmDate,
    functionProto: Function.prototype,
    dateUTC: (...a: unknown[]) => {
      log.push(["UTC", a]);
      return (Date.UTC as (...x: unknown[]) => number)(...a);
    },
    dateToPrimitive: function (this: object, hint: string) {
      log.push(["toPrimitive", [hint]]);
      return toPrimitive.call(this, hint);
    },
  });
  return { Date: target.Date as DateConstructor, log };
}

beforeEach(() => {
  state.setSpoofingEnabled(true);
  state.setTimezoneData(TOKYO);
});
afterEach(() => {
  state.setSpoofingEnabled(false);
  state.setTimezoneData(null);
});

describe("the multi-argument constructor", () => {
  test("hands the page's arguments to the realm's Date.UTC, as given, once", () => {
    const { Date: D, log } = fakeRealm();
    const args = [2024, 0, null, undefined];
    const d = new D(...(args as [number, number]));
    expect(log[0]).toEqual(["UTC", args]);
    expect(log.filter(([k]) => k === "UTC")).toHaveLength(1);
    // The realm's Date receives only the resulting number.
    const ctor = log.filter(([k]) => k === "Date");
    expect(ctor).toHaveLength(1);
    expect(typeof ctor[0][1][0]).toBe("number");
    expect(d.getTime()).toBeNaN(); // a present undefined converts to NaN
  });

  test("local noon in the spoofed zone", () => {
    const { Date: D } = fakeRealm();
    expect(new D(2024, 0, 15, 12).getTime()).toBe(TOKYO_NOON);
  });

  test("a valueOf that throws is called once and its error propagates", () => {
    const { Date: D, log } = fakeRealm();
    let n = 0;
    const once = {
      valueOf() {
        n++;
        throw new SyntaxError("once");
      },
    };
    expect(() => new D(2024, 0, 15, once as unknown as number)).toThrow(SyntaxError);
    expect(n).toBe(1);
    expect(log.filter(([k]) => k === "Date")).toHaveLength(0);
  });
});

describe("the single-argument constructor", () => {
  test("reads Symbol.toPrimitive once and calls it with the default hint", () => {
    const { Date: D } = fakeRealm();
    let reads = 0;
    const hints: string[] = [];
    const o = {
      get [Symbol.toPrimitive]() {
        reads++;
        return (h: string) => (hints.push(h), "2024-01-15T12:00:00");
      },
    };
    expect(new D(o as unknown as string).getTime()).toBe(TOKYO_NOON);
    expect(reads).toBe(1);
    expect(hints).toEqual(["default"]);
  });

  test("an object without Symbol.toPrimitive goes to the realm's Date.prototype[Symbol.toPrimitive]", () => {
    const { Date: D, log } = fakeRealm();
    let calls = 0;
    const o = {
      toString() {
        calls++;
        return "2024-01-15T12:00:00";
      },
    };
    expect(new D(o as unknown as string).getTime()).toBe(TOKYO_NOON);
    expect(calls).toBe(1);
    expect(log.filter(([k]) => k === "toPrimitive")).toEqual([["toPrimitive", ["number"]]]);
  });

  test("a Date argument gives its time value without running its valueOf", () => {
    const { Date: D } = fakeRealm();
    const d = new Date(TOKYO_NOON);
    let calls = 0;
    d.valueOf = () => (calls++, 0);
    expect(new D(d).getTime()).toBe(TOKYO_NOON);
    expect(calls).toBe(0);
  });

  test("a non-callable Symbol.toPrimitive is raised by the realm's Date on a stand-in", () => {
    const { Date: D, log } = fakeRealm();
    class Foo {}
    const o = new Foo() as Record<symbol, unknown>;
    let reads = 0;
    Object.defineProperty(o, Symbol.toPrimitive, {
      get: () => (reads++, 1),
      configurable: true,
    });
    let native = "";
    try {
      new Date({ [Symbol.toPrimitive]: 1 } as unknown as string);
    } catch (e) {
      native = (e as Error).constructor.name;
    }
    expect(() => new D(o as unknown as string)).toThrow(TypeError);
    expect(native).toBe("TypeError");
    expect(reads).toBe(1);
    const stand = log.filter(([k]) => k === "Date")[0][1][0] as object;
    expect(stand).not.toBe(o);
    expect(Object.getPrototypeOf(stand)).toBe(Foo.prototype);
  });

  test("an array's stand-in is an array", () => {
    const { Date: D, log } = fakeRealm();
    const a = [1] as unknown as Record<symbol, unknown>;
    a[Symbol.toPrimitive] = 1;
    expect(() => new D(a as unknown as string)).toThrow(TypeError);
    expect(Array.isArray(log.filter(([k]) => k === "Date")[0][1][0])).toBe(true);
  });
});

describe("Date.parse", () => {
  test("converts with the string hint, once, and parses that string", () => {
    const { Date: D, log } = fakeRealm();
    let k = 0;
    const toggle = {
      toString: () => (k++ === 0 ? "2024-01-15T12:00:00Z" : "2024-01-15T12:00:00"),
    };
    expect(D.parse(toggle as unknown as string)).toBe(Date.UTC(2024, 0, 15, 12));
    expect(k).toBe(1);
    expect(log).toContainEqual(["toPrimitive", ["string"]]);
    // The string is parsed by GeoSpoof's own Date.parse, not the realm's.
    expect(log.filter(([k]) => k === "parse")).toEqual([]);
  });

  test("a symbol is the realm's own TypeError", () => {
    const { Date: D, log } = fakeRealm();
    expect(() => D.parse(Symbol() as unknown as string)).toThrow(TypeError);
    expect(log.some(([k, a]) => k === "parse" && typeof a[0] === "symbol")).toBe(true);
  });
});

describe("the local setters", () => {
  type Log = Array<[string, unknown[]]>;
  function setterRealm(): { proto: Date; log: Log } {
    const log: Log = [];
    const proto = Object.create(Date.prototype) as Date;
    const rec = (name: string, fn: (...a: unknown[]) => number) =>
      function (this: Date, ...a: unknown[]): number {
        log.push([name, a]);
        return fn.apply(this, a);
      };
    const P = Date.prototype as unknown as Record<string, (...a: unknown[]) => number>;
    const names = ["setHours", "setMinutes", "setSeconds", "setDate", "setMonth", "setFullYear"];
    const originals: Record<string, unknown> = { setTime: P.setTime };
    for (const n of names) {
      originals[n] = rec(n, P[n]);
      const utc = "setUTC" + n.slice(3);
      originals[utc] = rec(utc, P[utc]);
    }
    installDateSetterOverridesOn(proto, originals as unknown as DateSetterOriginals);
    return { proto, log };
  }
  const call = (proto: Date, name: string, self: unknown, ...a: unknown[]) =>
    (proto as unknown as Record<string, (...x: unknown[]) => number>)[name].apply(self, a);

  test("the UTC twin converts the page's arguments, once, as given", () => {
    const { proto, log } = setterRealm();
    const d = new Date(TOKYO_NOON);
    const args = [9, null, undefined];
    expect(call(proto, "setHours", d, ...args)).toBeNaN();
    expect(log).toEqual([["setUTCHours", args]]);
  });

  test("setHours(7) in the spoofed zone keeps the other components", () => {
    const { proto } = setterRealm();
    const d = new Date(TOKYO_NOON + 1234);
    call(proto, "setHours", d, 7);
    expect(d.getTime()).toBe(TOKYO_NOON + 1234 - 5 * 3600000);
  });

  test("an Invalid Date: the arguments are converted, the result is NaN", () => {
    const { proto, log } = setterRealm();
    const d = new Date(NaN);
    let c = 0;
    const counting = { valueOf: () => (c++, 1) };
    expect(call(proto, "setMinutes", d, counting, counting)).toBeNaN();
    expect(c).toBe(2);
    expect(log.map(([k]) => k)).toEqual(["setUTCMinutes"]);
    expect(d.getTime()).toBeNaN();
  });

  test("setFullYear on an Invalid Date starts from +0 in the spoofed zone", () => {
    const { proto } = setterRealm();
    const d = new Date(NaN);
    call(proto, "setFullYear", d, 2000);
    // 1 January 2000, 00:00 in Tokyo.
    expect(d.getTime()).toBe(Date.UTC(1999, 11, 31, 15));
  });

  test("a receiver that isn't a Date goes to the native, which reads no argument", () => {
    const { proto, log } = setterRealm();
    let c = 0;
    const counting = { valueOf: () => (c++, 1) };
    expect(() => call(proto, "setHours", {}, counting)).toThrow(TypeError);
    expect(c).toBe(0);
    expect(log.map(([k]) => k)).toEqual(["setHours"]);
  });

  test("a failing conversion isn't retried", () => {
    const { proto, log } = setterRealm();
    let n = 0;
    const once = {
      valueOf() {
        if (n++ === 0) throw new SyntaxError("once");
        return 12;
      },
    };
    const d = new Date(TOKYO_NOON);
    expect(() => call(proto, "setHours", d, once)).toThrow(SyntaxError);
    expect(n).toBe(1);
    expect(log.map(([k]) => k)).toEqual(["setUTCHours"]);
    expect(d.getTime()).toBe(TOKYO_NOON);
  });
});
