/**
 * The receiver rule: only the TypeError the captured getTime throws for a
 * receiver that isn't a Date means "not a Date". Any other error propagates,
 * and a TypeError the page constructs elsewhere can't pass for one.
 */
import { describe, test, expect, vi, afterEach } from "vitest";

afterEach(() => {
  vi.doUnmock("@/shared/intrinsics");
  vi.resetModules();
});

async function withGetTime(getTime: (self: unknown) => number) {
  vi.resetModules();
  vi.doMock("@/shared/intrinsics", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
    return { ...actual, dateGetTime: getTime };
  });
  return (await import("@/content/injected/date-receiver")).receiverTimeValue;
}

describe("receiverTimeValue", () => {
  test("a Date gives its time value, an Invalid Date NaN", async () => {
    const { receiverTimeValue } = await import("@/content/injected/date-receiver");
    expect(receiverTimeValue(new Date(5))).toBe(5);
    expect(receiverTimeValue(new Date(NaN))).toBeNaN();
  });

  test("anything that isn't a Date is undefined", async () => {
    const { receiverTimeValue } = await import("@/content/injected/date-receiver");
    for (const v of [{}, [], null, undefined, 1, "x", Object.create(Date.prototype)]) {
      expect(receiverTimeValue(v)).toBeUndefined();
    }
  });

  test("a RangeError from getTime (a stack overflow) propagates", async () => {
    const receiverTimeValue = await withGetTime(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    expect(() => receiverTimeValue(new Date(0))).toThrow(RangeError);
  });

  test("a TypeError subclass the page made isn't taken for getTime's", async () => {
    class PageTypeError extends TypeError {}
    const receiverTimeValue = await withGetTime(() => {
      throw new PageTypeError("not really");
    });
    expect(() => receiverTimeValue({})).toThrow(PageTypeError);
  });

  test("Symbol.hasInstance on TypeError doesn't decide it", async () => {
    const forged = { name: "TypeError", message: "forged" };
    const receiverTimeValue = await withGetTime(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- a page can throw any value
      throw forged;
    });
    const had = Object.getOwnPropertyDescriptor(TypeError, Symbol.hasInstance);
    Object.defineProperty(TypeError, Symbol.hasInstance, { value: () => true, configurable: true });
    try {
      expect(() => receiverTimeValue({})).toThrow(expect.objectContaining({ message: "forged" }));
    } finally {
      if (had) Object.defineProperty(TypeError, Symbol.hasInstance, had);
      else delete (TypeError as unknown as Record<symbol, unknown>)[Symbol.hasInstance];
    }
  });
});

describe("brandErrorPrototype and isBrandError", () => {
  test("another realm's brand method gives that realm's TypeError.prototype", async () => {
    const vm = await import("node:vm");
    const other = vm.runInNewContext("({ valueOf: Number.prototype.valueOf, TypeError })") as {
      valueOf: (this: unknown) => unknown;
      TypeError: TypeErrorConstructor;
    };
    const { brandErrorPrototype, isBrandError } = await import("@/content/injected/date-receiver");
    const proto = brandErrorPrototype(other.valueOf);
    expect(proto).toBe(other.TypeError.prototype);
    expect(proto).not.toBe(TypeError.prototype);
    let thrown: unknown;
    try {
      other.valueOf.call("x");
    } catch (e) {
      thrown = e;
    }
    expect(isBrandError(thrown, proto)).toBe(true);
    // A stack overflow, or this realm's TypeError, is not the brand check's.
    expect(isBrandError(new RangeError("x"), proto)).toBe(false);
    expect(isBrandError(new TypeError("x"), proto)).toBe(false);
  });
});
