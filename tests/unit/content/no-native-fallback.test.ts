/**
 * In a path that spoofs, nothing is caught: a failure inside a spoofing step
 * (here a captured formatToParts that throws, as it can near the stack limit)
 * propagates instead of reaching the browser's own answer. Only the captured
 * getTime's TypeError means "not a Date", and the native answers it; spoofing
 * off still answers natively.
 */
import { describe, test, expect, vi, afterEach } from "vitest";

const TOKYO = { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 };
let armed = false;

/** `state.ts` captures navigator.geolocation at import time and jsdom has none. */
function polyfillGeolocation(): void {
  if (!("geolocation" in navigator)) {
    Object.defineProperty(navigator, "geolocation", {
      value: {
        getCurrentPosition: () => undefined,
        watchPosition: () => 0,
        clearWatch: () => undefined,
      },
      configurable: true,
    });
  }
}

async function load() {
  vi.resetModules();
  polyfillGeolocation();
  vi.doMock("@/shared/intrinsics", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
    return {
      ...actual,
      dateTimeFormatFormatToParts: (fmt: Intl.DateTimeFormat, d?: Date) => {
        if (armed) throw new RangeError("Maximum call stack size exceeded");
        return actual.dateTimeFormatFormatToParts(fmt, d);
      },
    };
  });
  const state = await import("@/content/injected/state");
  const helpers = await import("@/content/injected/timezone-helpers");
  const getters = await import("@/content/injected/date-getters");
  const formatting = await import("@/content/injected/date-formatting");
  const offsets = await import("@/content/injected/timezone-overrides");
  state.setSpoofingEnabled(true);
  state.setTimezoneData(TOKYO);
  return { state, helpers, getters, formatting, offsets };
}

afterEach(() => {
  armed = false;
  vi.doUnmock("@/shared/intrinsics");
  vi.resetModules();
});

/** A Date.prototype stand-in whose natives record that they answered. */
function protoWithNatives(names: string[]) {
  const calls: string[] = [];
  const natives: Record<string, (this: Date) => unknown> = {};
  const P = Date.prototype as unknown as Record<string, (this: Date) => unknown>;
  for (const n of names) {
    natives[n] = function (this: Date) {
      calls.push(n);
      return P[n].call(this);
    };
  }
  return {
    proto: Object.create(Date.prototype) as Record<string, (this: unknown) => unknown>,
    natives,
    calls,
  };
}

describe("getters", () => {
  test("a failure inside the spoofing step propagates; the native isn't asked", async () => {
    const { getters } = await load();
    const names = [
      "getHours",
      "getMinutes",
      "getSeconds",
      "getMilliseconds",
      "getDate",
      "getDay",
      "getMonth",
      "getFullYear",
    ];
    const { proto, natives, calls } = protoWithNatives(names);
    getters.installDateGetterOverridesOn(proto, natives as never);
    const d = new Date(Date.UTC(2024, 0, 15, 3));
    expect(proto.getHours.call(d)).toBe(12);
    armed = true;
    // A new instant each time: the offset of the last one read is remembered.
    let ms = d.getTime();
    for (const n of ["getHours", "getDate", "getFullYear"]) {
      ms += 60000;
      expect(() => proto[n].call(new Date(ms)), n).toThrow(RangeError);
    }
    expect(calls).toEqual([]);
  });

  test("a receiver that isn't a Date and an Invalid Date go to the native", async () => {
    const { getters } = await load();
    const { proto, natives, calls } = protoWithNatives([
      "getHours",
      "getMinutes",
      "getSeconds",
      "getMilliseconds",
      "getDate",
      "getDay",
      "getMonth",
      "getFullYear",
    ]);
    getters.installDateGetterOverridesOn(proto, natives as never);
    armed = true;
    expect(() => proto.getHours.call({})).toThrow(TypeError);
    expect(proto.getHours.call(new Date(NaN))).toBeNaN();
    expect(calls).toEqual(["getHours", "getHours"]);
  });

  test("spoofing off answers natively", async () => {
    const { getters, state } = await load();
    const { proto, natives, calls } = protoWithNatives([
      "getHours",
      "getMinutes",
      "getSeconds",
      "getMilliseconds",
      "getDate",
      "getDay",
      "getMonth",
      "getFullYear",
    ]);
    getters.installDateGetterOverridesOn(proto, natives as never);
    state.setSpoofingEnabled(false);
    armed = true;
    proto.getHours.call(new Date(0));
    expect(calls).toEqual(["getHours"]);
  });
});

describe("toString, toDateString, toTimeString and getTimezoneOffset", () => {
  test("a failure propagates; an Invalid Date and {} are the native's", async () => {
    const { formatting, offsets } = await load();
    const names = [
      "toString",
      "toDateString",
      "toTimeString",
      "toLocaleString",
      "toLocaleDateString",
      "toLocaleTimeString",
      "getTimezoneOffset",
    ];
    const { proto, natives, calls } = protoWithNatives(names);
    formatting.installDateFormattingOverridesOn(proto, natives as never);
    offsets.installGetTimezoneOffsetOverrideOn(proto, natives.getTimezoneOffset as never, true);
    let ms = Date.UTC(2024, 0, 15, 3);
    armed = true;
    for (const n of ["toString", "toDateString", "toTimeString", "getTimezoneOffset"]) {
      ms += 60000;
      expect(() => proto[n].call(new Date(ms)), n).toThrow(RangeError);
    }
    expect(calls).toEqual([]);
    for (const n of ["toString", "toDateString", "toTimeString", "getTimezoneOffset"]) {
      proto[n].call(new Date(NaN));
      expect(() => proto[n].call({})).toThrow(TypeError);
    }
    expect(calls).toHaveLength(8);
  });
});

describe("timezone helpers", () => {
  test("getIntlBasedOffset keeps nothing after a failure", async () => {
    const { helpers } = await load();
    const d = new Date(Date.UTC(2024, 0, 15, 3));
    armed = true;
    expect(() => helpers.getIntlBasedOffset(d, "Asia/Tokyo", 999)).toThrow(RangeError);
    armed = false;
    expect(helpers.getIntlBasedOffset(d, "Asia/Tokyo", 999)).toBe(540);
  });

  test("computeEpochAdjustment and getLongTimezoneName have no fallback", async () => {
    const { helpers } = await load();
    const d = new Date(2024, 0, 15, 12);
    armed = true;
    expect(() => helpers.computeEpochAdjustment(d, "Asia/Tokyo", 540)).toThrow(RangeError);
    expect(() => helpers.getLongTimezoneName(d, "Asia/Tokyo")).toThrow(RangeError);
  });
});

describe("zoneThisEngineHas", () => {
  test.each([
    [540, "Etc/GMT-9"],
    [330, "Etc/GMT-6"],
    [-210, "Etc/GMT+3"],
    [900, "Etc/GMT-14"],
    [-780, "Etc/GMT+12"],
    [0, "Etc/GMT"],
  ])("Mars/Olympus at offset %i is %s (Math.round, clamped)", async (offset, identifier) => {
    const { helpers } = await load();
    const zone = helpers.zoneThisEngineHas({ identifier: "Mars/Olympus", offset, dstOffset: 60 });
    expect(zone.identifier).toBe(identifier);
    expect(zone.dstOffset).toBe(0);
    expect(
      new Intl.DateTimeFormat("en-US", { timeZone: zone.identifier }).resolvedOptions().timeZone
    ).toBeTruthy();
  });

  test("a zone this engine has is kept as it is", async () => {
    const { helpers } = await load();
    expect(helpers.zoneThisEngineHas(TOKYO)).toBe(TOKYO);
  });
});
