/**
 * Date strings parse as in a browser whose own zone is the spoofed one: a
 * string read as local time names a wall clock in the spoofed zone, and one
 * that names its zone (an abbreviation, UT, an offset before a comment, a bare
 * year) the instant it names. The strings are the fixture's, whose V8 column is
 * how this browser reads each. In the top page, a frame the page patches and a
 * blob: worker.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";

const FIXTURE = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "../fixtures/date-string-zones.json"), "utf8")
) as { rows: [string, string | null][] };
const STRINGS = FIXTURE.rows.filter((r) => r[1] !== null).map((r) => r[0]);

const BODY = `(() => {
  const out = {};
  const show = (v) => (v !== v ? "NaN" : v);
  for (const s of ${JSON.stringify(STRINGS)}) out[s] = [show(Date.parse(s)), show(new Date(s).getTime())];
  return out;
})()`;

async function realmReads(page: Page, realm: string): Promise<Record<string, unknown>> {
  if (realm === "top") return page.evaluate<Record<string, unknown>>(BODY);
  if (realm === "frame") {
    return page.evaluate<Record<string, unknown>>(`(() => {
      const f = document.createElement("iframe");
      document.body.appendChild(f);
      return f.contentWindow.eval(${JSON.stringify(BODY)});
    })()`);
  }
  return page.evaluate<Record<string, unknown>>(`new Promise((resolve, reject) => {
    const w = new Worker(URL.createObjectURL(new Blob(
      ["postMessage(" + ${JSON.stringify(BODY)} + ")"], { type: "text/javascript" })));
    w.onmessage = (e) => resolve(e.data);
    w.onerror = (e) => reject(new Error("worker error " + e.message));
  })`);
}

async function spoofedPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  return page;
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

for (const realm of ["top", "frame", "worker"] as const) {
  test(`date strings parse as in a browser in the spoofed zone (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    expect(STRINGS.length).toBeGreaterThan(2000);
    const page = await spoofedPage(context, server.origin);
    const ours = await realmReads(page, realm);
    const tokyo = await reference.browser()!.newContext({ timezoneId: SPOOF.timezone.identifier });
    const plain = await tokyo.newPage();
    await plain.goto(`${server.origin}/blank`);
    const theirs = await realmReads(plain, realm);
    await tokyo.close();
    const differ = STRINGS.filter((s) => JSON.stringify(ours[s]) !== JSON.stringify(theirs[s]));
    expect(differ).toEqual([]);
  });
}
