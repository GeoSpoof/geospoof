/**
 * Whether a type names JavaScript is decided as Fetch's "extract a MIME type"
 * decides it, the way the browser reads the type of a script it loads: the
 * value is split at commas outside quoted strings and the last part that parses
 * as a MIME type (other than the wildcard) wins.
 */
import { isJavaScriptMimeType } from "@/shared/js-mime";

const cu = (s: string, i: number): number => s.charCodeAt(i);

const CASES: [string, boolean][] = [
  ["text/javascript", true],
  ["application/javascript", true],
  [" TEXT/JavaScript ;x=1", true],
  ["text/javascript;charset=utf-8", true],
  ["\ttext/ecmascript\t", true],
  ["text/javascript1.5", true],
  ["text/html", false],
  ["text/plain", false],
  ["", false],
  ["javascript", false],
  ["text/", false],
  ["/javascript", false],
  ["text /javascript", false],
  ["text/java script", false],
  ["text/html, text/javascript", true],
  ["text/javascript, text/html", false],
  ["text/javascript, nonsense", true],
  ["text/javascript, */*", true],
  ["text/javascript,", true],
  ["text/html, text/javascript;a=1", true],
  ['text/javascript;a="x, text/html"', true],
  ['text/html;a="x, y", text/javascript', true],
  ['text/html;a="x\\", text/javascript"', false],
  ["text/javascript, text/plain;charset=utf-8", false],
  ["application/json", false],
];

describe("isJavaScriptMimeType", () => {
  test.each(CASES)("%j -> %s", (value, expected) => {
    expect(isJavaScriptMimeType(value, cu)).toBe(expected);
  });

  test("reads characters only through the function it is given", () => {
    const seen: number[] = [];
    const counting = (s: string, i: number): number => {
      seen.push(i);
      return s.charCodeAt(i);
    };
    expect(isJavaScriptMimeType("text/html, text/javascript", counting)).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
  });

  test("refers to nothing outside itself, so its source can be embedded in a worker", () => {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the embedded form
    const embedded = new Function(`return (${isJavaScriptMimeType.toString()})`)() as (
      v: string,
      c: typeof cu
    ) => boolean;
    for (const [value, expected] of CASES) expect(embedded(value, cu), value).toBe(expected);
  });
});
