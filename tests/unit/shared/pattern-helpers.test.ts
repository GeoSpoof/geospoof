import { describe, it, expect, afterEach } from "vitest";
import {
  regExpTest,
  sequenceOf,
  stringMatch,
  stringReplace,
  stringSplit,
} from "@/shared/intrinsics";

/**
 * The string and pattern helpers give what the natives give, and still do
 * after the page replaces every method the natives look up when they run.
 */
const undo: Array<() => void> = [];
function replace(target: object, key: PropertyKey, value: unknown): void {
  const before = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  undo.push(() => {
    if (before) Object.defineProperty(target, key, before);
    else delete (target as Record<PropertyKey, unknown>)[key];
  });
}
function replaceEverything(): void {
  const iteratorProto = Object.getPrototypeOf([][Symbol.iterator]()) as object;
  replace(RegExp.prototype, "exec", () => null);
  replace(RegExp.prototype, "test", () => false);
  for (const s of [Symbol.match, Symbol.matchAll, Symbol.replace, Symbol.search, Symbol.split]) {
    replace(RegExp.prototype, s, () => "page");
    replace(String.prototype, s, () => "page");
  }
  for (const f of ["flags", "global", "sticky", "unicode"]) {
    const before = Object.getOwnPropertyDescriptor(RegExp.prototype, f)!;
    Object.defineProperty(RegExp.prototype, f, { configurable: true, get: () => true });
    undo.push(() => Object.defineProperty(RegExp.prototype, f, before));
  }
  replace(Array.prototype, Symbol.iterator, function* () {});
  replace(iteratorProto, "next", () => ({ done: true, value: undefined }));
}
afterEach(() => {
  while (undo.length) undo.pop()!();
});

const TEXTS = ["", "a", "GMT+09:00", "GMT-4:56:02", "a,b,,c,", ",", "2024-01-15", "x\ny\n", "aaa"];
const PATTERNS = [/^GMT([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?$/, /Z$/i, /\d/, /a/g, /(a)|(b)/g];
const SEPARATORS = [",", "\n", "a", "", "GMT", "zz"];
/** Every argument the native passes, joined without the array iterator. */
function replacer(...args: unknown[]): string {
  let out = "<";
  for (let i = 0; i < args.length; i++) out += String(args[i]) + "|";
  return out + ">";
}

describe("string and pattern helpers", () => {
  it("match the natives, with the page's replacements in place", () => {
    // Indexed loops: the test's own code runs with the replacements in place too.
    const plain = PATTERNS.map((p) => new RegExp(p.source, p.flags.replace("g", "")));
    const take = (): unknown[] => {
      const out: unknown[] = [];
      for (let t = 0; t < TEXTS.length; t++) {
        const text = TEXTS[t];
        for (let p = 0; p < PATTERNS.length; p++) {
          const match = stringMatch(text, plain[p]);
          out.push(regExpTest(PATTERNS[p], text), match ? Array.prototype.slice.call(match) : null);
          out.push(stringReplace(text, PATTERNS[p], replacer));
        }
        for (let s = 0; s < SEPARATORS.length; s++) {
          const sep = SEPARATORS[s];
          out.push(stringSplit(text, sep), stringSplit(text, sep, 2), stringSplit(text, sep, 0));
          out.push(stringReplace(text, sep, (m: string, at: number) => "[" + m + "@" + at + "]"));
        }
      }
      return out;
    };
    const expected: unknown[] = [];
    for (const text of TEXTS) {
      for (let p = 0; p < PATTERNS.length; p++) {
        const match = text.match(plain[p]);
        PATTERNS[p].lastIndex = 0;
        expected.push(PATTERNS[p].test(text), match ? match.slice() : null);
        expected.push(text.replace(PATTERNS[p], replacer));
      }
      for (const sep of SEPARATORS) {
        expected.push(text.split(sep), text.split(sep, 2), text.split(sep, 0));
        expected.push(text.replace(sep, (m: string, at: number) => `[${m}@${at}]`));
      }
    }
    expect(take()).toEqual(expected);
    replaceEverything();
    const replaced = take();
    while (undo.length) undo.pop()!();
    expect(replaced).toEqual(expected);
  });

  it("sequenceOf iterates its parts with its own iterator", () => {
    replaceEverything();
    const seen: unknown[] = [];
    const sequence = sequenceOf(["a", "b", "c"]) as unknown as Iterable<string>;
    const iterator = sequence[Symbol.iterator]();
    for (let step = iterator.next(); !step.done; step = iterator.next()) seen.push(step.value);
    while (undo.length) undo.pop()!();
    expect(seen).toEqual(["a", "b", "c"]);
    expect(Object.getPrototypeOf(sequence)).toBe(null);
  });
});
