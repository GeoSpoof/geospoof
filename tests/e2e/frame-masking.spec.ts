/**
 * A same-origin frame's own copy of GeoSpoof can install its overrides before
 * the parent's copy reaches the frame. Read from the parent, through the
 * parent's `Function.prototype.toString`, they print as the browser's own
 * functions do, as they do through the frame's.
 */
/* eslint-disable @typescript-eslint/unbound-method -- the functions are only printed, never called */
import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";
/** Insert a slow-loading frame and print its functions as soon as its first script ran. */
function printFrameFunctions(page: Page): Promise<Record<string, string>> {
  return page.evaluate(async () => {
    const f = document.createElement("iframe");
    f.src = "/slow-frame";
    document.body.append(f);
    const index = frames.length - 1;
    const w = () => frames[index] as unknown as typeof globalThis & { __early?: boolean };
    for (let i = 0; i < 2000 && !w().__early; i++) await new Promise((r) => setTimeout(r, 1));
    const ts = Function.prototype.toString;
    const frame = w();
    const language = Object.getOwnPropertyDescriptor(frame.Navigator.prototype, "language")?.get;
    const fns: Record<string, unknown> = {
      Date: frame.Date,
      DateTimeFormat: frame.Intl.DateTimeFormat,
      NumberFormat: frame.Intl.NumberFormat,
      getTimezoneOffset: frame.Date.prototype.getTimezoneOffset,
      "navigator.language getter": language,
      "Function.prototype.toString": frame.Function.prototype.toString,
    };
    const out: Record<string, string> = { early: String(frame.__early) };
    for (const [k, fn] of Object.entries(fns)) out[k] = ts.call(fn as () => void);
    return out;
  });
}
test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "ja-JP" } });
});
test("a frame's own overrides print natively through the parent's toString", async ({
  context,
  reference,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect.poll(() => page.evaluate(() => navigator.language)).toBe("ja-JP");
  const native = await reference.newPage();
  await native.goto(`${server.origin}/blank`);
  const actual = await printFrameFunctions(page);
  const expected = await printFrameFunctions(native);
  await native.close();
  expect(expected.early).toBe("true");
  for (const key of Object.keys(expected)) {
    expect.soft(actual[key], key).toBe(expected[key]);
  }
});
