/**
 * Whether a classic script's directive prologue holds a Use Strict Directive:
 * whether the script runs in strict mode (ECMA-262, "Directive Prologues and
 * the Use Strict Directive"). The prologue is the run of statements at the
 * start of the script that are each a single string literal; the directive is
 * one of them written exactly `"use strict"` or `'use strict'`.
 *
 * GeoSpoof puts its payload ahead of a patched classic worker's code, which
 * would leave the page's directive behind the start of the script. Where this
 * says the page's code is strict, the composed script starts with the
 * directive instead, so the page's code keeps its mode (the payload runs in
 * strict mode too, as it does in every module worker).
 *
 * `undefined` when `source` ends before the prologue does: the caller read
 * only a prefix and should read more.
 *
 * Self-contained, referring to nothing outside itself, because the worker
 * wrapper and the relay embed its source text. Characters are read only
 * through `codeUnitAt`, a captured `String.prototype.charCodeAt`.
 */
export function usesStrict(
  source: string,
  codeUnitAt: (s: string, i: number) => number,
  complete: boolean
): boolean | undefined {
  const n = source.length;
  function lineTerminator(c: number): boolean {
    return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
  }
  function white(c: number): boolean {
    return (
      c === 9 ||
      c === 11 ||
      c === 12 ||
      c === 32 ||
      c === 0xa0 ||
      c === 0xfeff ||
      c === 0x1680 ||
      (c >= 0x2000 && c <= 0x200a) ||
      c === 0x202f ||
      c === 0x205f ||
      c === 0x3000
    );
  }
  // Skips white space, line terminators and comments from i: the next
  // position, or n + 1 when a comment runs past the end. `crossed` tells
  // whether a line terminator was crossed.
  let crossed = false;
  function skip(i: number): number {
    crossed = false;
    while (i < n) {
      const c = codeUnitAt(source, i);
      if (white(c)) {
        i++;
      } else if (lineTerminator(c)) {
        crossed = true;
        i++;
      } else if (c === 47 && i + 1 < n && codeUnitAt(source, i + 1) === 47) {
        i += 2;
        while (i < n && !lineTerminator(codeUnitAt(source, i))) i++;
      } else if (c === 47 && i + 1 < n && codeUnitAt(source, i + 1) === 42) {
        i += 2;
        for (;;) {
          if (i + 1 >= n) return n + 1;
          const d = codeUnitAt(source, i);
          if (lineTerminator(d)) crossed = true;
          if (d === 42 && codeUnitAt(source, i + 1) === 47) break;
          i++;
        }
        i += 2;
      } else {
        break;
      }
    }
    return i;
  }
  // Whether the token at i continues an expression ended before a line
  // terminator, so no semicolon is inserted there.
  function continues(i: number): boolean {
    const c = codeUnitAt(source, i);
    const next = i + 1 < n ? codeUnitAt(source, i + 1) : -1;
    if (c === 43 || c === 45) return next !== c; // ++ and -- start a new statement
    if (c === 33) return next === 61; // !=
    if (
      c === 40 ||
      c === 91 ||
      c === 46 ||
      c === 42 ||
      c === 47 ||
      c === 37 ||
      c === 44 ||
      c === 63 ||
      c === 61 ||
      c === 60 ||
      c === 62 ||
      c === 38 ||
      c === 124 ||
      c === 94 ||
      c === 96
    ) {
      return true;
    }
    if (c === 105 && next === 110) {
      // `in` or `instanceof`
      const after = i + 2 < n ? codeUnitAt(source, i + 2) : -1;
      const word =
        (after >= 48 && after <= 57) ||
        (after >= 65 && after <= 90) ||
        (after >= 97 && after <= 122) ||
        after === 36 ||
        after === 95;
      if (!word) return true;
      const rest = "stanceof";
      if (i + 2 + rest.length > n) return false;
      for (let k = 0; k < rest.length; k++) {
        if (codeUnitAt(source, i + 2 + k) !== codeUnitAt(rest, k)) return false;
      }
      return true;
    }
    return false;
  }
  const more = complete ? false : undefined;
  let i = 0;
  // A hashbang comment, only at the very start.
  if (n >= 2 && codeUnitAt(source, 0) === 35 && codeUnitAt(source, 1) === 33) {
    while (i < n && !lineTerminator(codeUnitAt(source, i))) i++;
  }
  const directive = "use strict";
  for (;;) {
    i = skip(i);
    if (i >= n) return more;
    const quote = codeUnitAt(source, i);
    if (quote !== 34 && quote !== 39) return false;
    const start = i + 1;
    let j = start;
    let plain = true;
    for (;;) {
      if (j >= n) return more;
      const c = codeUnitAt(source, j);
      if (c === quote) break;
      if (c === 92) {
        plain = false;
        j += 2;
        continue;
      }
      if (c === 10 || c === 13) return false;
      j++;
    }
    let strict = plain && j - start === directive.length;
    for (let k = 0; strict && k < directive.length; k++) {
      strict = codeUnitAt(source, start + k) === codeUnitAt(directive, k);
    }
    const after = skip(j + 1);
    if (after > n) return more;
    if (after === n) return complete ? strict : undefined;
    // What follows decides; a prefix that ends this close can't show it.
    if (!complete && after + 12 > n) return undefined;
    const c = codeUnitAt(source, after);
    if (c === 59) {
      if (strict) return true;
      i = after + 1;
      continue;
    }
    if (crossed && !continues(after)) {
      if (strict) return true;
      i = after;
      continue;
    }
    return false;
  }
}
