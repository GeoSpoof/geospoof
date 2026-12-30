/**
 * The date-string classifier reads each string the way each engine's
 * `Date.parse` does: local time, or a string that names its zone. The expected
 * answers were measured in the engines themselves (the fixture's comment says
 * how), so this checks the ports against the parsers rather than against a
 * hand-written rule.
 */
import { describe, expect, it } from "vitest";
import vm from "node:vm";
import fixture from "../../fixtures/date-string-zones.json";
import firefox140 from "../../fixtures/date-string-zones-firefox140.json";
import {
  dateStringGrammar,
  makeDateStringIsLocal,
  type CodeUnitAt,
} from "@/shared/date-string-zone";

type Reading = "local" | "zone" | null;
const ROWS = fixture.rows as [string, Reading, Reading, Reading][];
const cu: CodeUnitAt = (s, i) => s.charCodeAt(i);
const isLocal = makeDateStringIsLocal();

// The grammar each engine's Date.parse reports through dateStringGrammar: V8;
// SpiderMonkey; and JavaScriptCore with the ES5 rules of current WebKit
// (one-digit fields, no 24-hour offset, "+-" accepted). Safari 18's rules
// (3 | 8) read the same for every string that parses in both.
const ENGINES: [string, number, number][] = [
  ["V8", 1, 1],
  ["SpiderMonkey", 2, 2],
  ["JavaScriptCore", 3 | 4 | 16, 3],
];

describe("date strings are read as each engine reads them", () => {
  for (const [name, grammar, column] of ENGINES) {
    it(`${name}: every string the engine parses`, () => {
      const wrong: string[] = [];
      let checked = 0;
      for (const row of ROWS) {
        const reading = row[column];
        if (reading === null) continue;
        checked++;
        if (isLocal(grammar, row[0], cu) !== (reading === "local")) wrong.push(row[0]);
      }
      expect(checked).toBeGreaterThan(800);
      expect(wrong).toEqual([]);
    });
  }

  it("names a zone written as a US abbreviation, UT, a comment after an offset, or a bare year", () => {
    for (const [, grammar] of ENGINES) {
      for (const s of [
        "Jan 1 2021 00:00 EST",
        "Nov 7 2021 1:30 pdt",
        "1 June 2021 10:00 UT",
        "Sun, 07 Nov 2021 01:30:00 +0900 (JST)",
        "Fri Dec 31 2021 23:59:59 GMT-0800 (Pacific Standard Time)",
        "2021",
        "2021-11",
        "+002021-11-07",
      ]) {
        expect(isLocal(grammar, s, cu), `${grammar} ${s}`).toBe(false);
      }
      for (const s of [
        "Nov 7 2021 1:30",
        "2021-11-07T01:30",
        "Nov 7 2021 1:30 (EST)",
        "11/07/2021",
      ]) {
        expect(isLocal(grammar, s, cu), `${grammar} ${s}`).toBe(true);
      }
    }
  });
});

describe("SpiderMonkey before Firefox 151", () => {
  it("reads each string as Firefox 140 reads it, and as Firefox 153 where that parses it", () => {
    const rows = firefox140.rows as [string, "local" | "zone", Reading][];
    expect(rows.length).toBeGreaterThan(40);
    const wrong: string[] = [];
    for (const [s, old, current] of rows) {
      if (isLocal(2 | 4, s, cu) !== (old === "local")) wrong.push(`140 ${JSON.stringify(s)}`);
      if (current !== null && isLocal(2, s, cu) !== (current === "local")) {
        wrong.push(`153 ${JSON.stringify(s)}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
describe("dateStringGrammar", () => {
  it("tells V8 from what Node's own Date.parse accepts", () => {
    expect(dateStringGrammar((s) => Date.parse(s))).toBe(1);
  });

  it("tells the others apart by which probe strings they accept", () => {
    const accepting = (ok: string[]) => (s: string) => (ok.includes(s) ? 0 : NaN);
    expect(dateStringGrammar(accepting(["Nov 7 2021 Z"]))).toBe(2);
    expect(dateStringGrammar(accepting(["Nov 7 2021 Z", "Sat\u30001 Jan 2000"]))).toBe(2 | 4);
    expect(dateStringGrammar(accepting([]))).toBe(3);
    expect(dateStringGrammar(accepting(["2000-1-1", "Jan 1 2000 00:00 +-0500"]))).toBe(3 | 4 | 16);
    expect(dateStringGrammar(accepting(["2000-01-01T00:00+24:00"]))).toBe(3 | 8);
  });
});

describe("the classifier is self-contained", () => {
  it("works from its source text alone, as the worker payload embeds it", () => {
    const sandbox: Record<string, unknown> = {};
    vm.createContext(sandbox);
    const fromSource = vm.runInContext(`(${makeDateStringIsLocal.toString()})()`, sandbox) as (
      g: number,
      s: string,
      cu: CodeUnitAt
    ) => boolean;
    const grammar = vm.runInContext(
      `(${dateStringGrammar.toString()})(function (s) { return Date.parse(s); })`,
      sandbox
    ) as number;
    expect(grammar).toBe(1);
    for (const row of ROWS) {
      if (row[1] === null) continue;
      expect(fromSource(grammar, row[0], cu)).toBe(row[1] === "local");
    }
  });
});
