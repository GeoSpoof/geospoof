/**
 * A typed pattern's port is the port the page is served on, written or not.
 * The URL parser drops a scheme's default port (`http://host:80/` parses with
 * port ""), so `host:80` has to match `http://host/` and `host:443` has to
 * match `https://host/`, while `host:80` still misses `https://host/` (port
 * 443). Special schemes and their default ports follow the WHATWG URL
 * Standard: ftp 21, http 80, https 443, ws 80, wss 443.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { URLPattern as PolyfillURLPattern } from "urlpattern-polyfill/urlpattern";
import { parseFilterEntry } from "@/shared/utils/filter-entries";
import {
  __resetPatternCacheForTest,
  matchesPattern,
  matchesPatternList,
  patternToInits,
} from "@/shared/utils/scope";

type URLPatternCtor = typeof PolyfillURLPattern;
const NativeURLPattern = (globalThis as { URLPattern?: URLPatternCtor }).URLPattern;

/** Canonicalize an entry the way the background stores it; fail loudly when it isn't one. */
function entry(raw: string): string {
  const parsed = parseFilterEntry(raw);
  if (parsed === null) throw new Error(`not a Filters entry: ${raw}`);
  return parsed;
}

const CASES: [pattern: string, url: string, matches: boolean][] = [
  // No scheme: http and https, on the port written.
  ["example.com:80", "http://example.com/", true],
  ["example.com:80", "http://example.com:80/", true],
  ["example.com:80", "http://www.example.com/a", true],
  ["example.com:80", "https://example.com/", false],
  ["example.com:80", "https://example.com:80/", true],
  ["example.com:443", "https://example.com/", true],
  ["example.com:443", "https://example.com:443/x?y#z", true],
  ["example.com:443", "http://example.com/", false],
  ["example.com:443", "http://example.com:443/", true],
  ["example.com:8080", "http://example.com/", false],
  ["example.com:21", "http://example.com/", false],
  ["127.0.0.1:80", "http://127.0.0.1/", true],
  ["127.0.0.1:80", "https://127.0.0.1/", false],
  ["*.example.com:443", "https://a.example.com/", true],
  ["*.example.com:443", "https://example.com/", false],
  ["=example.com:443", "https://example.com/", true],
  ["=example.com:443", "https://www.example.com/", false],
  ["example.com:443/app/*", "https://example.com/app/x", true],
  ["example.com:443/app/*", "https://example.com/other", false],
  ["münchen.de:443", "https://xn--mnchen-3ya.de/", true],
  // An explicit scheme: only its own default.
  ["http://example.com:80", "http://example.com/", true],
  ["https://example.com:443", "https://example.com/", true],
  ["https://example.com:80", "https://example.com/", false],
  ["http://example.com:443", "http://example.com/", false],
  // `*://`: every scheme, so every scheme whose default is the port.
  ["*://example.com:80", "http://example.com/", true],
  ["*://example.com:80", "ws://example.com/", true],
  ["*://example.com:80", "https://example.com/", false],
  ["*://example.com:443", "https://example.com/", true],
  ["*://example.com:443", "wss://example.com/", true],
  ["*://example.com:443", "http://example.com/", false],
  ["*://example.com:21", "ftp://example.com/", true],
  ["*://example.com:21", "http://example.com:21/", true],
  ["*://example.com:21", "http://example.com/", false],
];

beforeEach(() => {
  __resetPatternCacheForTest();
});

describe("a pattern's port matches the page's port, default or not", () => {
  it.each(CASES)("%s against %s → %s", (raw, url, expected) => {
    const pattern = entry(raw);
    expect(matchesPattern(url, pattern)).toBe(expected);
    expect(matchesPatternList(url, [pattern])).toBe(expected);
  });

  it.each(CASES)("the polyfill agrees: %s against %s → %s", (raw, url, expected) => {
    const inits = patternToInits(entry(raw));
    expect(inits.some((init) => new PolyfillURLPattern(init).test(url))).toBe(expected);
  });

  it.runIf(typeof NativeURLPattern === "function")("the native engine agrees", () => {
    for (const [raw, url, expected] of CASES) {
      const inits = patternToInits(entry(raw));
      const Native = NativeURLPattern as URLPatternCtor;
      expect(
        inits.some((init) => new Native(init).test(url)),
        `${raw} ${url}`
      ).toBe(expected);
    }
  });

  it("adds a pattern per scheme whose default is the port, and none otherwise", () => {
    expect(patternToInits(entry("example.com")).map((i) => [i.protocol, i.port])).toEqual([
      ["http{s}?", "*"],
    ]);
    expect(patternToInits(entry("example.com:8080")).map((i) => [i.protocol, i.port])).toEqual([
      ["http{s}?", "8080"],
    ]);
    expect(patternToInits(entry("example.com:80")).map((i) => [i.protocol, i.port])).toEqual([
      ["http{s}?", "80"],
      ["http", ""],
    ]);
    expect(patternToInits(entry("*://example.com:443")).map((i) => [i.protocol, i.port])).toEqual([
      ["*", "443"],
      ["https", ""],
      ["wss", ""],
    ]);
    // URLPattern already drops a literal special scheme's default port itself.
    expect(patternToInits(entry("https://example.com:443")).map((i) => i.protocol)).toEqual([
      "https",
    ]);
    expect(patternToInits("geosite:google")).toEqual([]);
  });
});
