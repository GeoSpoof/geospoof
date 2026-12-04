/**
 * Contract tests for `mirrorConstructorShape` and `adoptOverridesInto`.
 *
 * The real-browser suite (`tests/e2e`, findings F1–F8) compares these shapes
 * against Chromium, but it isn't a required check. These pin the two helpers in
 * the required Vitest gate: the constructor override's `prototype` descriptor,
 * static own-key order and descriptors, [[Prototype]] and
 * `prototype.constructor`, and the iframe patcher's move of the overrides it
 * installs onto the iframe realm's `Function.prototype`.
 */
import { describe, test, expect, beforeAll } from "vitest";

type MaskingModule = typeof import("@/content/injected/function-masking");
let mirrorConstructorShape: MaskingModule["mirrorConstructorShape"];
let adoptOverridesInto: MaskingModule["adoptOverridesInto"];
let registerOverride: MaskingModule["registerOverride"];
let disguiseAsNative: MaskingModule["disguiseAsNative"];

beforeAll(async () => {
  // function-masking imports state.ts, which captures navigator.geolocation at
  // module scope; jsdom has none (see function-masking-construct.test.ts).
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
  ({ mirrorConstructorShape, adoptOverridesInto, registerOverride, disguiseAsNative } =
    await import("@/content/injected/function-masking"));
});

type AnyFn = (...args: unknown[]) => unknown;

const shape = (o: object): string[] =>
  Reflect.ownKeys(o).map((k) => {
    const d = Object.getOwnPropertyDescriptor(o, k)!;
    return `${String(k)}:${d.writable ? "w" : ""}${d.enumerable ? "e" : ""}${d.configurable ? "c" : ""}`;
  });

/** A fresh native-like constructor with statics, a class so its `prototype` is non-writable. */
function makeNative(): AnyFn {
  class Base {}
  class Native extends Base {
    static now(): number {
      return 1;
    }
    static parse(): number {
      return 2;
    }
    static UTC(): number {
      return 3;
    }
  }
  return Native as unknown as AnyFn;
}

function makeOverride(): AnyFn {
  const fn = function Native(): void {
    /* no-op */
  };
  disguiseAsNative(fn, "Native", 0);
  return fn;
}

describe("mirrorConstructorShape", () => {
  test("own keys, descriptors and order match the native", () => {
    const native = makeNative();
    const override = makeOverride();
    mirrorConstructorShape(override, native);
    expect(shape(override)).toEqual(shape(native));
  });

  test("a replaced static keeps its native position and descriptor", () => {
    const native = makeNative();
    const override = makeOverride();
    const parse = (): number => 42;
    mirrorConstructorShape(override, native, { parse });
    expect(Reflect.ownKeys(override)).toEqual(Reflect.ownKeys(native));
    expect((override as unknown as { parse: unknown }).parse).toBe(parse);
    expect(shape(override)).toEqual(shape(native));
  });

  test("prototype is the native's, non-writable, and points back at the override", () => {
    const native = makeNative();
    const override = makeOverride();
    mirrorConstructorShape(override, native);
    const proto = (native as unknown as { prototype: object }).prototype;
    expect((override as unknown as { prototype: object }).prototype).toBe(proto);
    expect(Object.getOwnPropertyDescriptor(override, "prototype")?.writable).toBe(false);
    expect((proto as { constructor: unknown }).constructor).toBe(override);
  });

  test("[[Prototype]] is the native's", () => {
    const native = makeNative();
    const override = makeOverride();
    mirrorConstructorShape(override, native);
    expect(Object.getPrototypeOf(override)).toBe(Object.getPrototypeOf(native));
  });
});

describe("adoptOverridesInto", () => {
  test("moves only functions registered during the install that inherit this realm's Function.prototype", () => {
    const realmProto = Object.create(Function.prototype) as object;
    const plain = function plain(): void {} as AnyFn;
    const ownRealm = function ownRealm(): void {} as AnyFn;
    Object.setPrototypeOf(ownRealm, realmProto);
    const elsewhere = function elsewhere(): void {} as AnyFn;
    const unregistered = function unregistered(): void {} as AnyFn;
    const before = function before(): void {} as AnyFn;
    registerOverride(before, "before");

    adoptOverridesInto(realmProto, () => {
      registerOverride(plain, "plain");
      registerOverride(ownRealm, "ownRealm");
      Object.setPrototypeOf(elsewhere, EventTarget);
      registerOverride(elsewhere, "elsewhere");
    });

    expect(Object.getPrototypeOf(plain)).toBe(realmProto);
    expect(Object.getPrototypeOf(ownRealm)).toBe(realmProto);
    expect(Object.getPrototypeOf(elsewhere)).toBe(EventTarget);
    expect(Object.getPrototypeOf(unregistered)).toBe(Function.prototype);
    expect(Object.getPrototypeOf(before)).toBe(Function.prototype);
  });

  test("a nested call collects its own functions, and the outer still gets the rest", () => {
    const outerProto = Object.create(Function.prototype) as object;
    const innerProto = Object.create(Function.prototype) as object;
    const a = function a(): void {} as AnyFn;
    const b = function b(): void {} as AnyFn;
    const c = function c(): void {} as AnyFn;
    adoptOverridesInto(outerProto, () => {
      registerOverride(a, "a");
      adoptOverridesInto(innerProto, () => registerOverride(b, "b"));
      registerOverride(c, "c");
    });
    expect(Object.getPrototypeOf(a)).toBe(outerProto);
    expect(Object.getPrototypeOf(b)).toBe(innerProto);
    expect(Object.getPrototypeOf(c)).toBe(outerProto);
  });

  test("functions registered after the install aren't moved, even if it threw", () => {
    const realmProto = Object.create(Function.prototype) as object;
    const during = function during(): void {} as AnyFn;
    const after = function after(): void {} as AnyFn;
    expect(() =>
      adoptOverridesInto(realmProto, () => {
        registerOverride(during, "during");
        throw new Error("install failed");
      })
    ).toThrow("install failed");
    registerOverride(after, "after");
    expect(Object.getPrototypeOf(during)).toBe(realmProto);
    expect(Object.getPrototypeOf(after)).toBe(Function.prototype);
  });
});
