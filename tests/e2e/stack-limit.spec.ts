/**
 * A read made near the stack limit gives the value it gives at normal depth,
 * or throws: never another value. Every spoofing path runs with nothing
 * caught, so a failure the page forces there propagates instead of reaching
 * the browser's own answer. Scanned over 1,500 depths below the limit in the
 * top page, a frame the page patches and a blob: worker.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

const SCAN = `(() => {
  const d = new Date(Date.UTC(2024, 0, 15, 3));
  const reads = {
    getHours: () => d.getHours(),
    getDate: () => d.getDate(),
    getTimezoneOffset: () => d.getTimezoneOffset(),
    toString: () => String(d),
    toDateString: () => d.toDateString(),
    toTimeString: () => d.toTimeString(),
    toLocaleString: () => d.toLocaleString(),
    dateTimeFormat: () => new Intl.DateTimeFormat().resolvedOptions().timeZone,
    numberToLocaleString: () => (1234.5).toLocaleString(),
    language: () => navigator.language,
    parse: () => Date.parse("2024-01-15T12:00:00"),
    construct: () => new Date(2024, 0, 15, 12).getTime(),
  };
  if (typeof document !== "undefined") reads.lastModified = () => document.lastModified.slice(11, 13);
  if (typeof Temporal !== "undefined") reads.temporal = () => Temporal.Instant.fromEpochMilliseconds(0).toLocaleString();
  const at = (n, target, f) => { if (n < target) return at(n + 1, target, f); try { return "v" + f(); } catch (e) { return "E"; } };
  const run = (target, f) => { try { return at(0, target, f); } catch (e) { return "E"; } };
  let lo = 0, hi = 1 << 20;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (run(mid, () => 0) === "v0") lo = mid; else hi = mid; }
  const out = {};
  for (const k in reads) {
    const normal = "v" + reads[k]();
    const others = {};
    for (let back = 0; back < 1500; back++) {
      const v = run(lo - back, reads[k]);
      if (v !== normal && v !== "E") others[v] = (others[v] || 0) + 1;
    }
    out[k] = others;
  }
  return out;
})()`;

async function scan(page: Page, realm: string): Promise<Record<string, Record<string, number>>> {
  if (realm === "top") return page.evaluate(SCAN);
  if (realm === "frame") {
    return page.evaluate(`(() => {
      const f = document.createElement("iframe");
      document.body.appendChild(f);
      return f.contentWindow.eval(${JSON.stringify(SCAN)});
    })()`);
  }
  return page.evaluate(`new Promise((resolve, reject) => {
    const w = new Worker(URL.createObjectURL(new Blob(
      ["postMessage(" + ${JSON.stringify(SCAN)} + ")"], { type: "text/javascript" })));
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
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "ja-JP" } });
});

for (const realm of ["top", "frame", "worker"] as const) {
  test(`reads near the stack limit give the spoofed value or throw (${realm})`, async ({
    context,
    server,
  }) => {
    test.setTimeout(120_000);
    const page = await spoofedPage(context, server.origin);
    const others = await scan(page, realm);
    const empty = Object.fromEntries(Object.keys(others).map((k) => [k, {}]));
    expect(others).toEqual(empty);
  });
}
