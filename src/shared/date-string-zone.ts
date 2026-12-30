/**
 * Whether this engine's `Date.parse` reads a string as local time.
 *
 * A string the engine reads as local time names a wall clock in the engine's
 * own zone, so GeoSpoof moves the result into the spoofed zone; a string that
 * names its zone means the same instant everywhere and is left alone. Which
 * strings name a zone is the engine's decision, made by its own parser, and the
 * three engines' parsers differ. So the answer here follows each parser's
 * grammar as its source has it, step for step where a step decides the zone:
 *
 *   - V8: `src/date/dateparser-inl.h` (`DateParser::Parse`, `ParseES5DateTime`,
 *     the tokenizer) and `dateparser.cc` (the keyword table).
 *   - SpiderMonkey: `js/src/builtin/Date.cpp` (`ParseISOStyleDate`, then
 *     `ParseDate` with its dashed-date prefixes), Firefox ESR 153, and the
 *     character-set tests of Firefox 140 to 150.
 *   - JavaScriptCore: `Source/WTF/wtf/DateMath.cpp` (`parseES5Date`, then
 *     `parseDate`), with the ES5 rules of both current WebKit and Safari 18.
 *
 * Validation that only makes the engine return `NaN` is left out: callers ask
 * only about strings the engine parsed. Validation that makes an engine fall
 * back to another parser is kept.
 *
 * Both functions are self-contained, referring to nothing outside themselves,
 * because the worker payload embeds their source text: one implementation
 * serves the page and every worker. Characters are read only through the
 * `codeUnitAt` argument, a captured `String.prototype.charCodeAt`.
 */

/** `String.prototype.charCodeAt` as a plain function. */
export type CodeUnitAt = (s: string, i: number) => number;

/** `(grammar, s, codeUnitAt) => true` when the engine reads `s` as local time. */
export type DateStringIsLocal = (grammar: number, s: string, codeUnitAt: CodeUnitAt) => boolean;

/** Build the classifier. `grammar` comes from {@link dateStringGrammar}. */
export function makeDateStringIsLocal(): DateStringIsLocal {
  const NONE = 2147483647;
  const MONTHS = "janfebmaraprmayjunjulaugsepoctnovdec";

  // V8.
  function v8(s: string, cu: CodeUnitAt): boolean {
    const len = s.length;
    let pos = 0;
    let ch = 0;
    function adv(): void {
      ch = pos < len ? cu(s, pos) : 0;
      pos++;
    }
    // IsWhiteSpace: Zs plus TAB, VT, FF and BOM. Line terminators are separate.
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
    // Tokens: tag -5 unknown, -4 white space, -3 number, -2 symbol, -1 end;
    // 0..4 a word of that keyword type (0 none, 1 month, 2 zone, 3 the time
    // separator, 4 am/pm). n* is the scanner's lookahead, c* the current token.
    let nT = 0;
    let nL = 0;
    let nV = 0;
    let cT = 0;
    let cL = 0;
    let cV = 0;
    function scan(): void {
      const pre = pos;
      if (ch === 0) {
        nT = -1;
        nL = 0;
        nV = -1;
        return;
      }
      if (ch >= 48 && ch <= 57) {
        let n = 0;
        let i = 0;
        while (ch === 48) adv();
        while (ch >= 48 && ch <= 57) {
          if (i < 9) n = n * 10 + ch - 48;
          i++;
          adv();
        }
        nT = -3;
        nL = pos - pre;
        nV = n;
        return;
      }
      if (ch === 58 || ch === 45 || ch === 43 || ch === 46 || ch === 41) {
        nT = -2;
        nL = 1;
        nV = ch;
        adv();
        return;
      }
      if (ch >= 65 && !white(ch)) {
        let p0 = 0;
        let p1 = 0;
        let p2 = 0;
        let l = 0;
        for (; ch >= 65 && !white(ch); adv(), l++) {
          if (l === 0) p0 = ch | 32;
          else if (l === 1) p1 = ch | 32;
          else if (l === 2) p2 = ch | 32;
        }
        nL = l;
        nT = 0;
        nV = 0;
        for (let m = 0; m < 12; m++) {
          if (
            p0 === cu(MONTHS, m * 3) &&
            p1 === cu(MONTHS, m * 3 + 1) &&
            p2 === cu(MONTHS, m * 3 + 2)
          ) {
            nT = 1;
            nV = m + 1;
            return;
          }
        }
        if (l > 3) return;
        if (p2 === 0) {
          if (p1 === 109 && (p0 === 97 || p0 === 112)) {
            nT = 4; // am, pm
          } else if ((p0 === 117 && p1 === 116) || (p0 === 122 && p1 === 0)) {
            nT = 2; // ut, z
          } else if (p0 === 116 && p1 === 0) {
            nT = 3; // t
          }
          return;
        }
        if ((p0 === 117 && p1 === 116 && p2 === 99) || (p0 === 103 && p1 === 109 && p2 === 116)) {
          nT = 2; // utc, gmt
          return;
        }
        if (p2 === 116 && (p1 === 100 || p1 === 115)) {
          const dst = p1 === 100 ? 1 : 0;
          if (p0 === 99) {
            nT = 2;
            nV = -6 + dst;
          } else if (p0 === 101) {
            nT = 2;
            nV = -5 + dst;
          } else if (p0 === 109) {
            nT = 2;
            nV = -7 + dst;
          } else if (p0 === 112) {
            nT = 2;
            nV = -8 + dst;
          }
        }
        return;
      }
      if (white(ch) || ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) {
        adv();
        nT = -4;
        nL = pos - pre;
        nV = -1;
        return;
      }
      if (ch === 40) {
        let bal = 0;
        // ch changes in adv(), which the compiler's narrowing can't see.
        let c = ch as number;
        do {
          if (c === 41) --bal;
          else if (c === 40) ++bal;
          adv();
          c = ch;
        } while (bal > 0 && c);
      } else {
        adv();
      }
      nT = -5;
      nL = 1;
      nV = -1;
    }
    function next(): void {
      cT = nT;
      cL = nL;
      cV = nV;
      scan();
    }
    function skipSym(c: number): boolean {
      if (nT === -2 && nV === c) {
        scan();
        return true;
      }
      return false;
    }
    // The lookahead's tag, read through a call: next() and scan() change it.
    function tag(): number {
      return nT;
    }
    function fixed(n: number): boolean {
      return nT === -3 && nL === n;
    }
    function between(x: number, lo: number, hi: number): boolean {
      return x >= lo && x <= hi;
    }
    function isZ(): boolean {
      return nT === 2 && nL === 1 && nV === 0;
    }
    function isSign(t: number, v: number): boolean {
      return t === -2 && (v === 43 || v === 45);
    }
    let dayN = 0;
    let timeN = 0;
    let tzSign = NONE;
    let tzHour = NONE;
    let tzMin = NONE;
    function tzSet(h: number): void {
      tzSign = h < 0 ? -1 : 1;
      tzHour = h * tzSign;
      tzMin = 0;
    }
    function timeExpecting(n: number): boolean {
      return (
        (timeN === 1 && between(n, 0, 59)) ||
        (timeN === 2 && between(n, 0, 59)) ||
        (timeN === 3 && between(n, 0, 999))
      );
    }
    function timeAdd(): boolean {
      if (timeN < 4) {
        timeN++;
        return true;
      }
      return false;
    }
    // ParseES5DateTime: -1 the string is invalid, 1 it parsed the whole
    // string, 0 the current token is where the legacy parser starts.
    function es5(): number {
      if (isSign(nT, nV)) {
        next();
        const sT = cT;
        const sL = cL;
        const sV = cV;
        if (!fixed(6)) return 0;
        next();
        if (sV === 45 && cV === 0) {
          cT = sT;
          cL = sL;
          cV = sV;
          return 0;
        }
        dayN++;
      } else if (fixed(4)) {
        next();
        dayN++;
      } else {
        next();
        return 0;
      }
      if (skipSym(45)) {
        if (!fixed(2) || !between(nV, 1, 12)) {
          next();
          return 0;
        }
        next();
        dayN++;
        if (skipSym(45)) {
          if (!fixed(2) || !between(nV, 1, 31)) {
            next();
            return 0;
          }
          next();
          dayN++;
        }
      }
      if (nT !== 3) {
        if (nT !== -1) {
          next();
          return 0;
        }
      } else {
        next();
        if (!fixed(2) || !between(nV, 0, 24)) return -1;
        const h24 = nV === 24;
        next();
        timeN++;
        if (!skipSym(58)) return -1;
        if (!fixed(2) || !between(nV, 0, 59) || (h24 && nV > 0)) return -1;
        next();
        timeN++;
        if (skipSym(58)) {
          if (!fixed(2) || !between(nV, 0, 59) || (h24 && nV > 0)) return -1;
          next();
          timeN++;
          if (skipSym(46)) {
            if (tag() !== -3 || (h24 && nV > 0)) return -1;
            next();
            timeN++;
          }
        }
        if (isZ()) {
          next();
          tzSet(0);
        } else if (isSign(nT, nV)) {
          next();
          tzSign = cV === 43 ? 1 : -1;
          if (fixed(4)) {
            next();
            const hh = (cV / 100) | 0;
            const mm = cV % 100;
            if (!between(hh, 0, 23) || !between(mm, 0, 59)) return -1;
            tzHour = hh;
            tzMin = mm;
          } else {
            if (!fixed(2) || !between(nV, 0, 23)) return -1;
            next();
            tzHour = cV;
            if (!skipSym(58)) return -1;
            if (!fixed(2) || !between(nV, 0, 59)) return -1;
            next();
            tzMin = cV;
          }
        }
        if (tag() !== -1) return -1;
      }
      if (tzHour === NONE && timeN === 0) tzSet(0);
      return 1;
    }
    adv();
    scan();
    const r = es5();
    if (r < 0) return true;
    if (r === 1) return tzSign === NONE;
    let readNumber = dayN !== 0;
    for (; cT !== -1; next()) {
      if (cT === -3) {
        readNumber = true;
        const n = cV;
        if (skipSym(58)) {
          if (skipSym(58)) {
            if (timeN !== 0) return true;
            timeAdd();
            timeAdd();
          } else {
            if (!timeAdd()) return true;
            if (nT === -2 && nV === 46) next();
          }
        } else if (skipSym(46) && timeExpecting(n)) {
          timeAdd();
          if (nT !== -3) return true;
          next();
          timeN = 4;
        } else if (tzHour !== NONE && tzMin === NONE && between(n, 0, 59)) {
          tzMin = n;
        } else if (timeExpecting(n)) {
          timeN = 4;
          if (nT !== -1 && nT !== -4 && !isZ() && !isSign(nT, nV)) return true;
        } else {
          if (dayN >= 3) return true;
          dayN++;
          skipSym(45);
        }
      } else if (cT >= 0) {
        if (cT === 4 && timeN !== 0) {
          // am or pm after a time
        } else if (cT === 1) {
          skipSym(45);
        } else if (cT === 2 && readNumber) {
          tzSet(cV);
        } else if (readNumber || nT === -3) {
          return true;
        }
      } else if (isSign(cT, cV) && ((tzHour === 0 && tzMin === 0) || timeN !== 0)) {
        tzSign = cV === 43 ? 1 : -1;
        let v = 0;
        let l2 = 0;
        if (nT === -3) {
          next();
          l2 = cL;
          v = cV;
        }
        readNumber = true;
        if (nT === -2 && nV === 58) {
          tzHour = v;
          tzMin = NONE;
        } else if (l2 === 2 || l2 === 1) {
          tzHour = v;
          tzMin = 0;
        } else if (l2 === 4 || l2 === 3) {
          tzHour = (v / 100) | 0;
          tzMin = v % 100;
        } else {
          return true;
        }
      } else if ((isSign(cT, cV) || (cT === -2 && cV === 41)) && readNumber) {
        return true;
      }
    }
    return tzSign === NONE;
  }

  // SpiderMonkey. Before Firefox 151 `ParseDate` tested its character sets
  // with C's `strchr`, which takes a character's low byte and finds a zero
  // byte too (`legacy`).
  function sm(s: string, cu: CodeUnitAt, legacy: boolean): boolean {
    const len = s.length;
    function at(i: number): number {
      return cu(s, i);
    }
    function digit(c: number): boolean {
      return c >= 48 && c <= 57;
    }
    function alpha(c: number): boolean {
      return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    }
    function lower(c: number): number {
      return c >= 65 && c <= 90 ? c + 32 : c;
    }
    function anyOf(set: string, c: number): boolean {
      const v = legacy ? c & 0xff : c;
      if (legacy && v === 0) return true;
      for (let k = 0; k < set.length; k++) if (cu(set, k) === v) return true;
      return false;
    }
    function monthAt(start: number, l: number): number {
      if (l < 3) return -1;
      const a = lower(at(start));
      const b = lower(at(start + 1));
      const c = lower(at(start + 2));
      for (let m = 0; m < 12; m++) {
        if (a === cu(MONTHS, m * 3) && b === cu(MONTHS, m * 3 + 1) && c === cu(MONTHS, m * 3 + 2)) {
          return m + 1;
        }
      }
      return -1;
    }
    // ParseISOStyleDate: 0 not this form, 1 local time, 2 a zone.
    function iso(): number {
      let i = 0;
      function digitsN(n: number): number {
        if (i + n > len) return -1;
        let acc = 0;
        for (let k = 0; k < n; k++) {
          const c = at(i + k);
          if (!digit(c)) return -1;
          acc = acc * 10 + c - 48;
        }
        i += n;
        return acc;
      }
      let month = 1;
      let day = 1;
      let hour = 0;
      let min = 0;
      let sec = 0;
      let msec = 0;
      let tzHour = 0;
      let tzMin = 0;
      let local = false;
      const c0 = len ? at(0) : -1;
      if (c0 === 43 || c0 === 45) {
        i++;
        const y6 = digitsN(6);
        if (y6 < 0 || (y6 === 0 && c0 === 45)) return 0;
      } else if (digitsN(4) < 0) {
        return 0;
      }
      if (i < len && at(i) === 45) {
        i++;
        month = digitsN(2);
        if (month < 0) return 0;
        if (i < len && at(i) === 45) {
          i++;
          day = digitsN(2);
          if (day < 0) return 0;
        }
      }
      if (i < len && at(i) === 84) {
        i++;
        hour = digitsN(2);
        if (hour < 0 || !(i < len && at(i) === 58)) return 0;
        i++;
        min = digitsN(2);
        if (min < 0) return 0;
        if (i < len && at(i) === 58) {
          i++;
          sec = digitsN(2);
          if (sec < 0) return 0;
          if (i < len && at(i) === 46) {
            i++;
            let f = 0;
            let fv = 0;
            for (; i + f < len && digit(at(i + f)); f++) if (f < 3) fv = fv * 10 + at(i + f) - 48;
            if (!f) return 0;
            msec = f === 1 ? fv * 100 : f === 2 ? fv * 10 : fv;
            i += f;
          }
        }
        const cz = i < len ? at(i) : -1;
        if (cz === 90) {
          i++;
        } else if (cz === 43 || cz === 45) {
          i++;
          tzHour = digitsN(2);
          if (tzHour < 0) return 0;
          if (i < len && at(i) === 58) i++;
          tzMin = digitsN(2);
          if (tzMin < 0) return 0;
        } else {
          local = true;
        }
      }
      if (
        month === 0 ||
        month > 12 ||
        day === 0 ||
        day > 31 ||
        hour > 24 ||
        (hour === 24 && (min > 0 || sec > 0 || msec > 0)) ||
        min > 59 ||
        sec > 59 ||
        tzHour > 23 ||
        tzMin > 59 ||
        i !== len
      ) {
        return 0;
      }
      return local ? 1 : 2;
    }
    if (len === 0) return true;
    const r = iso();
    if (r) return r === 1;
    // ParseDigitsNOrLess: the count, with the value in gotV.
    let gotV = 0;
    function upTo(n: number, start: number): number {
      let k = 0;
      let acc = 0;
      for (; k < n && start + k < len && digit(at(start + k)); k++)
        acc = acc * 10 + at(start + k) - 48;
      gotV = acc;
      return k;
    }
    let index = 0;
    let mon = -1;
    let seenMonthName = false;
    for (; index < len; index++) {
      const c = at(index);
      if (anyOf(" ,.-/", c)) continue;
      if (!alpha(c)) break;
      const start = index;
      index++;
      for (; index < len; index++) if (!alpha(at(index))) break;
      if (index >= len) return true;
      const m = monthAt(start, index - start);
      if (m > 0) {
        mon = m;
        seenMonthName = true;
        if (digit(at(index))) break;
      } else if (!anyOf(" ,.-/", at(index))) {
        return true;
      }
    }
    let year = -1;
    let mday = -1;
    let hour = -1;
    let min = -1;
    let sec = -1;
    let tzOffset = -1;
    let prevc = 0;
    let seenPlusMinus = false;
    let seenGmtAbbr = false;
    // TryParseDashedDatePrefix
    function dashed(): boolean {
      let i = index;
      let dd = upTo(6, i);
      if (!dd) return false;
      let md = gotV;
      i += dd;
      if (i >= len || at(i) !== 45) return false;
      ++i;
      let m2 = 0;
      if (mon === -1) {
        const st = i;
        for (; i < len; i++) if (!alpha(at(i))) break;
        m2 = monthAt(st, i - st);
        if (m2 < 0 || i >= len || at(i) !== 45) return false;
        ++i;
      }
      let yd = upTo(6, i);
      if (!yd) return false;
      let yv = gotV;
      i += yd;
      if (i < len && digit(at(i))) return false;
      if (md > 31 && yv <= 31 && yd < 4) {
        const t = md;
        md = yv;
        yv = t;
        const u = dd;
        dd = yd;
        yd = u;
      }
      if (md > 31 || dd > 2) return false;
      index = i;
      year = yv;
      if (mon === -1) mon = m2;
      mday = md;
      return true;
    }
    // TryParseDashedNumericDatePrefix
    function dashedNumeric(): boolean {
      let i = index;
      let d = upTo(6, i);
      if (!d) return false;
      const first = gotV;
      i += d;
      if (i >= len || at(i) !== 45) return false;
      ++i;
      d = upTo(2, i);
      if (!d) return false;
      const second = gotV;
      i += d;
      if (i >= len || at(i) !== 45) return false;
      ++i;
      d = upTo(6, i);
      if (!d) return false;
      const third = gotV;
      i += d;
      let y = 0;
      let mo = -1;
      let md = -1;
      if (first >= 1 && first <= 12) mo = first;
      else if (first === 0 || first > 31) y = first;
      else return false;
      if (mo < 0) mo = second;
      else md = second;
      if (md < 0) md = third;
      else y = third;
      if (mo < 1 || mo > 12 || md < 1 || md > 31) return false;
      index = i;
      year = y;
      mon = mo;
      mday = md;
      return true;
    }
    const isDashed = dashed() || dashedNumeric();
    if (isDashed && index < len && anyOf("T:+", at(index))) return true;
    while (index < len) {
      let c = at(index);
      index++;
      if (c === 0x202f) c = 32;
      if (
        (c === 43 || c === 45) &&
        ((seenPlusMinus && year !== -1) ||
          (year !== -1 && hour === -1 && !seenGmtAbbr && !digit(at(index - 2))))
      ) {
        return true;
      }
      if (c <= 32 || c === 46 || c === 44) continue;
      if (c === 47 || c === 58 || c === 43) {
        prevc = c;
        continue;
      }
      if (c === 45) {
        if (index < len && digit(at(index))) prevc = c;
        continue;
      }
      if (c === 40) {
        let depth = 1;
        while (index < len) {
          c = at(index);
          index++;
          if (c === 40) depth++;
          else if (c === 41 && --depth <= 0) break;
        }
        continue;
      }
      if (digit(c)) {
        const partStart = index - 1;
        let u = c - 48;
        while (index < len) {
          c = at(index);
          if (!digit(c)) break;
          u = (u * 10 + (c - 48)) >>> 0;
          index++;
        }
        const partLength = index - partStart;
        if (c === 0x202f) c = 32;
        let n = u | 0;
        if (prevc === 45 && (tzOffset !== 0 || seenPlusMinus) && partLength >= 4 && year < 0) {
          year = n;
        } else if ((prevc === 43 || prevc === 45) && (seenGmtAbbr || hour !== -1)) {
          seenPlusMinus = true;
          n = n < 24 && partLength <= 2 ? n * 60 : (n % 100) + ((n / 100) | 0) * 60;
          if (prevc === 43) n = -n;
          if (tzOffset !== 0 && tzOffset !== -1) return true;
          tzOffset = n;
        } else if (prevc === 47 && mon >= 0 && mday >= 0 && year < 0) {
          if (c <= 32 || c === 44 || c === 47 || index >= len) year = n;
          else return true;
        } else if (c === 58) {
          if (hour < 0) hour = n;
          else if (min < 0) min = n;
          else return true;
        } else if (c === 47) {
          if (mon < 0) mon = n;
          else if (mday < 0) mday = n;
          else return true;
        } else if (
          index < len &&
          c !== 44 &&
          c > 32 &&
          c !== 45 &&
          c !== 40 &&
          (c !== 46 || sec !== -1) &&
          !(hour !== -1 && anyOf("Zz+", c)) &&
          (!alpha(c) ||
            (mon !== -1 && !(anyOf("AaPp", c) && index < len - 1 && anyOf("Mm", at(index + 1)))))
        ) {
          return true;
        } else if (seenPlusMinus && n < 60) {
          tzOffset = tzOffset < 0 ? tzOffset - n : tzOffset + n;
        } else if (hour >= 0 && min < 0) {
          min = n;
        } else if (prevc === 58 && min >= 0 && sec < 0) {
          sec = n;
          if (c === 46) {
            index++;
            let fd = 0;
            while (index + fd < len && digit(at(index + fd))) fd++;
            if (!fd) return true;
            index += fd;
          }
        } else if (mon < 0) {
          mon = n;
        } else if (mday < 0) {
          mday = n;
        } else if (year < 0) {
          year = n;
        } else {
          return true;
        }
        prevc = 0;
        continue;
      }
      if (alpha(c)) {
        const ws = index - 1;
        while (index < len) {
          c = at(index);
          if (!alpha(c)) break;
          index++;
        }
        const wl = index - ws;
        const tm = monthAt(ws, wl);
        if (tm > 0) {
          if (!seenMonthName) {
            seenMonthName = true;
            if (mon < 0) {
              // the month
            } else if (mday < 0) {
              mday = mon;
            } else if (year < 0) {
              if (mday > 0) {
                year = mday;
                mday = mon;
              } else {
                year = mon;
              }
            } else {
              return true;
            }
          }
          mon = tm;
          prevc = 0;
          continue;
        }
        const a0 = lower(at(ws));
        const a1 = wl > 1 ? lower(at(ws + 1)) : 0;
        const a2 = wl > 2 ? lower(at(ws + 2)) : 0;
        // The keyword's action: -1 am, -2 pm, minutes west for a zone, -3 none.
        let act = -3;
        if (wl === 2 && a1 === 109 && (a0 === 97 || a0 === 112)) {
          act = a0 === 97 ? -1 : -2;
        } else if (
          (wl === 1 && a0 === 122) ||
          (wl === 2 && a0 === 117 && a1 === 116) ||
          (wl === 3 &&
            ((a0 === 117 && a1 === 116 && a2 === 99) || (a0 === 103 && a1 === 109 && a2 === 116)))
        ) {
          act = 0;
        } else if (wl === 3 && a2 === 116 && (a1 === 100 || a1 === 115)) {
          const dst = a1 === 100 ? 60 : 0;
          if (a0 === 101) act = 300 - dst;
          else if (a0 === 99) act = 360 - dst;
          else if (a0 === 109) act = 420 - dst;
          else if (a0 === 112) act = 480 - dst;
        }
        if (act === -3) return true;
        if (act === 0) seenGmtAbbr = true;
        if (act < 0) {
          if (hour > 12 || hour < 0) return true;
          if (act === -1 && hour === 12) hour = 0;
          else if (act === -2 && hour !== 12) hour += 12;
        } else {
          tzOffset = act;
        }
        prevc = 0;
        continue;
      }
      return true;
    }
    return tzOffset === -1;
  }

  // JavaScriptCore. Grammar flags: 4 one-digit ES5 fields and the relaxed
  // widths after a ' ' separator; 8 an ES5 offset of 24 hours; 16 "+-" before
  // a number (std::from_chars after a skipped '+', where strtol refuses it).
  function jsc(g: number, s: string, cu: CodeUnitAt): boolean {
    const len = s.length;
    const newES5 = (g & 4) !== 0;
    const tz24 = (g & 8) !== 0;
    const plusMinus = (g & 16) !== 0;
    // The parser reads UTF-8 bytes after U+202F becomes a space; no byte of a
    // non-ASCII character is a digit, letter, space or delimiter.
    function at(i: number): number {
      const c = cu(s, i);
      return c === 0x202f ? 32 : c < 128 ? c : 128;
    }
    function digit(c: number): boolean {
      return c >= 48 && c <= 57;
    }
    function white(c: number): boolean {
      return c === 32 || (c >= 9 && c <= 13);
    }
    function lower(c: number): number {
      return c >= 65 && c <= 90 ? c + 32 : c;
    }
    const LMAX = "9223372036854775807";
    const LMIN = "9223372036854775808";
    // parseInt / parseLong at p: false when it fails, else numEnd and numV.
    let numEnd = 0;
    let numV = 0;
    function num(p: number, isInt: boolean): boolean {
      let i = p;
      while (i < len && white(at(i))) i++;
      let neg = false;
      if (i < len && at(i) === 43) {
        i++;
        if (plusMinus && i < len && at(i) === 45) {
          neg = true;
          i++;
        }
      } else if (i < len && at(i) === 45) {
        neg = true;
        i++;
      }
      const ds = i;
      while (i < len && at(i) === 48) i++;
      const sig = i;
      while (i < len && digit(at(i))) i++;
      if (i === ds) return false;
      const nd = i - sig;
      let v = 0;
      for (let k = sig; k < i; k++) v = v * 10 + at(k) - 48;
      if (isInt) {
        if (nd > 10 || v >= (neg ? 2147483648 : 2147483647)) return false;
      } else if (nd > 19) {
        return false;
      } else if (nd === 19) {
        let cmp = 0;
        for (let q = 0; q < 19 && !cmp; q++) cmp = at(sig + q) - cu(neg ? LMIN : LMAX, q);
        if (cmp >= 0) return false;
      }
      numEnd = i;
      numV = neg ? -v : v;
      return true;
    }
    function digitAt(p: number): boolean {
      return p < len && digit(at(p));
    }
    // parseES5Date: 0 NaN, 1 local time, 2 a zone.
    function es5(): number {
      let p = 0;
      let single = false;
      const negYear = len > 0 && at(0) === 45;
      if (!num(p, true)) return 0;
      const year = numV;
      p = numEnd;
      if (!year && negYear) return 0;
      let month = 1;
      let day = 1;
      if (p < len && at(p) === 45) {
        p++;
        if (!digitAt(p) || !num(p, false)) return 0;
        let w = numEnd - p;
        if (newES5 && w === 1) single = true;
        else if (w !== 2) return 0;
        month = numV;
        p = numEnd;
        if (p < len && at(p) === 45) {
          p++;
          if (!digitAt(p) || !num(p, false)) return 0;
          w = numEnd - p;
          if (newES5 && w === 1) single = true;
          else if (w !== 2) return 0;
          day = numV;
          p = numEnd;
        }
      }
      let local = false;
      let hours = 0;
      let minutes = 0;
      let seconds = 0;
      if (p < len && (at(p) === 84 || at(p) === 116 || at(p) === 32)) {
        // Safari 18 holds every field to two digits whatever the separator.
        const strict = !newES5 || at(p) !== 32;
        p++;
        if (newES5 && single && strict) return 0;
        if (!digitAt(p) || !num(p, false)) return 0;
        if (!(numEnd < len && at(numEnd) === 58) || (strict && numEnd - p !== 2)) return 0;
        hours = numV;
        p = numEnd + 1;
        if (!digitAt(p) || !num(p, false)) return 0;
        if (strict && numEnd - p !== 2) return 0;
        minutes = numV;
        p = numEnd;
        if (p < len && at(p) === 58) {
          p++;
          if (!digitAt(p) || !num(p, false)) return 0;
          if (strict && numEnd - p !== 2) return 0;
          seconds = numV;
          let pp = numEnd;
          if (pp < len && at(pp) === 46) {
            p = pp + 1;
            if (!digitAt(p) || !num(p, false)) return 0;
            pp = numEnd;
          }
          p = pp;
        }
        if (p < len && at(p) === 90) {
          p++;
        } else if (p < len && (at(p) === 45 || at(p) === 43)) {
          p++;
          if (!digitAt(p) || !num(p, false)) return 0;
          let tzh = numV < 0 ? -numV : numV;
          let tzm = 0;
          const tw = numEnd - p;
          if (!(numEnd < len && at(numEnd) === 58)) {
            if (tw === 4) {
              tzm = tzh % 100;
              tzh = (tzh / 100) | 0;
            } else if (tw !== 2 || (newES5 && strict)) {
              return 0;
            }
            p = numEnd;
          } else {
            if (strict && tw !== 2) return 0;
            p = numEnd + 1;
            if (!digitAt(p) || !num(p, false)) return 0;
            if (strict && numEnd - p !== 2) return 0;
            tzm = numV;
            p = numEnd;
          }
          if (tzh > (tz24 ? 24 : 23) || tzm < 0 || tzm > 59) return 0;
        } else {
          local = true;
        }
      }
      if (p !== len) return 0;
      if (single) local = true;
      if (month < 1 || month > 12) return 0;
      const dim =
        month === 2 ? 29 : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
      if (day < 1 || day > dim) return 0;
      if (month === 2 && day > 28 && !(year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0))) {
        return 0;
      }
      if (hours < 0 || hours > 24 || (hours === 24 && (minutes || seconds))) return 0;
      if (minutes < 0 || minutes > 59 || seconds < 0 || seconds >= 61) return 0;
      return local ? 1 : 2;
    }
    const e = es5();
    if (e) return e === 1;
    // parseDate, the legacy parser.
    let p = 0;
    function skipSpacesAndComments(): void {
      let nest = 0;
      while (p < len) {
        const c = at(p);
        if (!white(c)) {
          if (c === 40) nest++;
          else if (c === 41 && nest > 0) nest--;
          else if (nest === 0) break;
        }
        p++;
      }
    }
    function findMonth(q: number): number {
      if (len - q < 3) return -1;
      const a = lower(at(q));
      const b = lower(at(q + 1));
      const c = lower(at(q + 2));
      for (let k = 0; k <= 33; k++) {
        if (cu(MONTHS, k) === a && cu(MONTHS, k + 1) === b && cu(MONTHS, k + 2) === c) {
          return k % 3 ? -1 : k / 3;
        }
      }
      return -1;
    }
    // A word's length as the parser counts it, in UTF-8 bytes (U+202F is a
    // space by then, and a lone surrogate becomes U+FFFD), up to 3.
    function wordBytes(from: number, to: number): number {
      let b = 0;
      for (let i = from; i < to && b < 3; i++) {
        const c = cu(s, i);
        if (c < 0x80 || c === 0x202f) b += 1;
        else if (c < 0x800) b += 2;
        else b += 3;
      }
      return b;
    }
    function letters(word: string): boolean {
      if (len - p < word.length) return false;
      for (let k = 0; k < word.length; k++) if (lower(at(p + k)) !== cu(word, k)) return false;
      p += word.length;
      return true;
    }
    let local = true;
    skipSpacesAndComments();
    let month = -1;
    let wordStart = p;
    while (p < len && !digit(at(p))) {
      if (white(at(p)) || at(p) === 40) {
        if (wordBytes(wordStart, p) >= 3) month = findMonth(wordStart);
        skipSpacesAndComments();
        wordStart = p;
      } else {
        p++;
      }
    }
    if (month === -1 && wordStart !== p) month = findMonth(wordStart);
    skipSpacesAndComments();
    if (p >= len || !num(p, false)) return true;
    let day = numV;
    p = numEnd;
    if (day < 0) return true;
    let hasYear = false;
    if (day > 31) {
      if (!(p < len && at(p) === 47)) return true;
      p++;
      if (p >= len || day >= 2147483647 || !num(p, false)) return true;
      hasYear = true;
      month = numV - 1;
      p = numEnd;
      if (!(p < len && at(p) === 47)) return true;
      p++;
      if (p >= len || !num(p, false)) return true;
      day = numV;
      p = numEnd;
    } else if (p < len && at(p) === 47 && month === -1) {
      p++;
      month = day - 1;
      if (!num(p, false)) return true;
      day = numV;
      p = numEnd;
      if (day < 1 || day > 31) return true;
      if (p < len && at(p) === 47) p++;
      if (p >= len) return true;
    } else {
      if (p < len && at(p) === 45) p++;
      skipSpacesAndComments();
      if (p < len && at(p) === 44) p++;
      if (month === -1) {
        month = findMonth(p);
        if (month === -1) return true;
        while (p < len && at(p) !== 45 && at(p) !== 44 && !white(at(p))) p++;
        if (p >= len) return true;
        p++;
      }
    }
    if (month < 0 || month > 11) return true;
    let np = p;
    if (p < len && !hasYear) {
      if (!num(np, true)) return true;
      np = numEnd;
      hasYear = true;
    }
    if (np >= len) {
      p = np;
    } else {
      if (!(white(at(np)) || at(np) === 44)) {
        // No year: the number was the hour.
        if (at(np) !== 58) return true;
        hasYear = false;
      } else {
        np +=
          len - np >= 3 && lower(at(np + 1)) === 97 && lower(at(np + 2)) === 116 && white(at(np))
            ? 3
            : 1;
        p = np;
        skipSpacesAndComments();
      }
      if (num(p, false) && numEnd !== p) {
        const hour = numV;
        p = numEnd;
        if (hour < 0 || hour > 23 || p >= len || at(p) !== 58) return true;
        p++;
        if (!num(p, false)) return true;
        p = numEnd;
        if (numV < 0 || numV > 59 || (p < len && at(p) !== 58 && !white(at(p)))) return true;
        if (p < len && at(p) === 58) {
          p++;
          if (!num(p, false)) return true;
          p = numEnd;
          if (numV < 0 || numV > 59) return true;
        }
        skipSpacesAndComments();
        if (letters("am") || letters("pm")) {
          if (hour > 12) return true;
          skipSpacesAndComments();
        }
      }
    }
    // The year may be after the time but before the time zone.
    if (p < len && digit(at(p)) && !hasYear) {
      if (!num(p, true)) return true;
      p = numEnd;
      hasYear = true;
      skipSpacesAndComments();
    }
    if (p < len) {
      if (letters("gmt") || letters("utc")) local = false;
      if (p < len && (at(p) === 43 || at(p) === 45)) {
        if (!num(p, true)) return true;
        p = numEnd;
        if (numV < -9959 || numV > 9959) return true;
        if (p < len && at(p) === 58) {
          p++;
          if (!num(p, true)) return true;
        }
        local = false;
      } else if (
        letters("ut") ||
        letters("gmt") ||
        letters("est") ||
        letters("edt") ||
        letters("cst") ||
        letters("cdt") ||
        letters("mst") ||
        letters("mdt") ||
        letters("pst") ||
        letters("pdt")
      ) {
        local = false;
      }
    }
    return local;
  }

  return function dateStringIsLocal(grammar: number, s: string, cu: CodeUnitAt): boolean {
    const engine = grammar & 3;
    if (engine === 1) return v8(s, cu);
    if (engine === 2) return sm(s, cu, (grammar & 4) !== 0);
    return jsc(grammar, s, cu);
  };
}

/** `String.prototype.substring` as a plain function. */
export type Substring = (s: string, start: number, end?: number) => string;
/**
 * The `k`-th re-reading of a local string `s` with a UTC designator: the same
 * fields, written so that the engine reads them as UTC, which makes the result
 * the wall clock `s` named. `undefined` past the last, `""` for a `k` that has
 * no form for this string.
 *
 * The designator has to land where each parser reads it: after every comment
 * `s` leaves open (all three engines nest them), before a NUL (V8 stops
 * reading there), after a time where a date has none (JavaScriptCore reads no
 * zone after a date without a year or a time), and after a year-month-day date
 * with a two-digit month and day or written with slashes (JavaScriptCore reads
 * a dashed date with a one-digit month or day as local time whatever follows
 * it). Self-contained, like the classifier, so the worker payload embeds the
 * same source.
 */
export function zonedForm(
  s: string,
  k: number,
  cu: CodeUnitAt,
  sub: Substring
): string | undefined {
  const len = s.length;
  let nul = len;
  for (let i = 0; i < len; i++) {
    if (cu(s, i) === 0) {
      nul = i;
      break;
    }
  }
  if (k > 23 || (k > 11 && nul === len)) return undefined;
  const head = k > 11 ? sub(s, 0, nul) : s;
  const n = head.length;
  let close = "";
  let depth = 0;
  for (let i = 0; i < n; i++) {
    const c = cu(head, i);
    if (c === 40) depth++;
    else if (c === 41 && depth > 0) depth--;
  }
  // A parenthesis a parser takes as part of a word opens no comment, so the
  // forms are tried both with the comments closed and as written.
  if ((k / 6) % 2 >= 1) {
    if (depth === 0) return "";
  } else {
    for (; depth > 0; depth--) close += ")";
  }
  const kind = k % 6;
  if (kind === 0) return head + close + "Z";
  if (kind === 1) return head + close + " GMT";
  if (kind === 5) return head + close + " 00:00 GMT";
  // A leading [sign]year-month-day: the dashes' positions and the field ends.
  let p = 0;
  for (
    let c = n > 0 ? cu(head, 0) : 0;
    p < n && (c === 32 || (c >= 9 && c <= 13) || c === 0x202f);
  ) {
    c = ++p < n ? cu(head, p) : 0;
  }
  if (p < n && (cu(head, p) === 43 || cu(head, p) === 45)) p++;
  const digits = (from: number): number => {
    let q = from;
    while (q < n && cu(head, q) >= 48 && cu(head, q) <= 57) q++;
    return q > from ? q : -1;
  };
  const y = digits(p);
  if (y < 0 || y >= n || cu(head, y) !== 45) return "";
  const m = digits(y + 1);
  if (m < 0 || m >= n || cu(head, m) !== 45) return "";
  const d = digits(m + 1);
  if (d < 0) return "";
  const rest = sub(head, d) + close;
  if (kind === 4)
    return sub(head, 0, y) + "/" + sub(head, y + 1, m) + "/" + sub(head, m + 1, d) + rest + " GMT";
  const mm = m - y === 2 ? "-0" : "-";
  const dd = d - m === 2 ? "-0" : "-";
  const padded = sub(head, 0, y) + mm + sub(head, y + 1, m) + dd + sub(head, m + 1, d) + rest;
  return kind === 2 ? padded + "Z" : padded;
}
/**
 * Which parser this engine's `Date.parse` (the native, passed in) follows,
 * told apart by strings only one of them accepts. None depends on the zone.
 */
export function dateStringGrammar(parse: (s: string) => number): number {
  function accepts(x: string): boolean {
    const v = parse(x);
    return v === v;
  }
  if (accepts("Nov 7 2021Z")) return 1;
  if (accepts("Nov 7 2021 Z")) return 2 | (accepts("Sat\u30001 Jan 2000") ? 4 : 0);
  return (
    3 |
    (accepts("2000-1-1") ? 4 : 0) |
    (accepts("2000-01-01T00:00+24:00") ? 8 : 0) |
    (accepts("Jan 1 2000 00:00 +-0500") ? 16 : 0)
  );
}
