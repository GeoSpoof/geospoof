/**
 * Whether a classic script's directive prologue makes it strict, as
 * ECMA-262's "Directive Prologues and the Use Strict Directive" decides it.
 */
import { usesStrict } from "@/shared/use-strict";

const cu = (s: string, i: number): number => s.charCodeAt(i);

const CASES: [string, boolean][] = [
  ['"use strict";', true],
  ["'use strict';", true],
  ['"use strict"', true],
  ['"use strict"\nfoo()', true],
  ['  \n// c\n/* c\n */ "use strict"; x', true],
  ['#!/usr/bin/env node\n"use strict";', true],
  ['"use asm"; "use strict"; x', true],
  ['"a"\n"use strict"\n', true],
  ['"use strict"/* c */;', true],
  ['"use strict" /* \n */ foo', true],
  ["\uFEFF'use strict';", true],
  ['"use strict"\n++x', true],
  ['"use strict"\ninfo()', true],
  ["x; 'use strict';", false],
  ['"use\\x20strict";', false],
  ['"use strict " ;', false],
  ['"Use strict";', false],
  ['"use strict" + x;', false],
  ['"use strict"\n+ x;', false],
  ['"use strict"\n(x)', false],
  ['"use strict"\n.length', false],
  ['"use strict"\nin x', false],
  ['"use strict"\ninstanceof X', false],
  ['"a" + "b"; "use strict";', false],
  ["var x; 'use strict'", false],
  ["", false],
  ["/* 'use strict'; */ x", false],
  ["function f() { 'use strict'; }", false],
  ['"a";\n"b";\n"use strict";\nx', true],
  ["`use strict`;", false],
];

describe("usesStrict", () => {
  test.each(CASES)("%j -> %s", (source, expected) => {
    expect(usesStrict(source, cu, true)).toBe(expected);
  });

  test("a prefix too short to decide asks for more", () => {
    expect(usesStrict("/* long comment", cu, false)).toBeUndefined();
    expect(usesStrict('"use str', cu, false)).toBeUndefined();
    expect(usesStrict('"use strict"', cu, false)).toBeUndefined();
    expect(usesStrict('"use strict"; var x = 1;', cu, false)).toBe(true);
    expect(usesStrict("var x = 1; // and more", cu, false)).toBe(false);
  });

  test("refers to nothing outside itself, so its source can be embedded in a worker", () => {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the embedded form
    const embedded = new Function(`return (${usesStrict.toString()})`)() as typeof usesStrict;
    for (const [source, expected] of CASES)
      expect(embedded(source, cu, true), source).toBe(expected);
  });
});
