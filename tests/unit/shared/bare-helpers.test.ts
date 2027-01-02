import { describe, it, expect, afterEach } from "vitest";
import { argAt, arrayFilter, arraySlice, bareJSON } from "@/shared/intrinsics";

/**
 * The array and JSON helpers reach no accessor the page puts on
 * `Object.prototype` or `Array.prototype`, and give what the natives give.
 */
/** A string, not an array: pushing to an array would run the traps. */
let fired = "";
/** Every trapped key with what it held, gathered before any trap is in place. */
const TRAPPED: Array<[object, PropertyKey]> = [
  [Object.prototype, "0"],
  [Object.prototype, "1"],
  [Object.prototype, "2"],
  [Object.prototype, "toJSON"],
  [Array.prototype, "0"],
  [Array.prototype, "1"],
  [Array.prototype, "2"],
  [Array.prototype, "constructor"],
  [Array, Symbol.species],
];
const saved = TRAPPED.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));
function trapAll(): void {
  for (let i = 0; i < TRAPPED.length; i++) {
    const [target, key] = TRAPPED[i];
    const before = saved[i];
    Object.defineProperty(target, key, {
      configurable: true,
      get() {
        fired += "get " + String(key) + ";";
        return before?.get ? before.get.call(this) : before?.value;
      },
      set() {
        fired += "set " + String(key) + ";";
      },
    });
  }
}
function restoreAll(): void {
  for (let i = TRAPPED.length - 1; i >= 0; i--) {
    const [target, key] = TRAPPED[i];
    const before = saved[i];
    if (before) Object.defineProperty(target, key, before);
    else delete (target as Record<PropertyKey, unknown>)[key];
  }
}
afterEach(() => {
  restoreAll();
  fired = "";
});

describe("array and JSON helpers", () => {
  it("match the natives and reach no inherited accessor", () => {
    const list = ["a", "b", "c"];
    const data = { tag: "en-US", languages: ["en-US", "en"], nested: { n: 1 } };
    const expected = [
      list.slice(),
      list.slice(1),
      list.slice(-2),
      list.slice(0, -1),
      list.filter((v) => v !== "b"),
      JSON.stringify(data),
    ];
    function args(..._rest: unknown[]): unknown[] {
      // eslint-disable-next-line prefer-rest-params
      return [argAt(arguments, 0), argAt(arguments, 1), argAt(arguments, 2)];
    }
    let got: unknown[] = [];
    let read: unknown[] = [];
    let seen = "";
    let error: unknown = null;
    trapAll();
    try {
      got = [
        arraySlice(list),
        arraySlice(list, 1),
        arraySlice(list, -2),
        arraySlice(list, 0, -1),
        arrayFilter(list, (v) => v !== "b"),
        bareJSON(data),
      ];
      read = args("x");
    } catch (e) {
      error = e;
    } finally {
      seen = fired;
      restoreAll();
    }
    expect(error).toBe(null);
    expect(seen).toBe("");
    expect(got).toEqual(expected);
    expect(read).toEqual(["x", undefined, undefined]);
  });
});
