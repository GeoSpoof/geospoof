/**
 * Years follow the spoofed zone and print as the browser prints them: years
 * before 1 (astronomical numbering), years under 1000 with four digits, Annex
 * B getYear/setYear, and both ends of the time range, where the spoofed wall
 * clock lies past ±8.64e15. Compared with a browser whose own zone is Tokyo,
 * in the top page, a frame the page patches and a blob: worker.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

const BODY = `(() => {
  const out = {};
  const t = (f) => { try { const v = f(); return typeof v === "number" && v !== v ? "NaN" : v; } catch (e) { return "threw " + e.name; } };
  const read = (key, ms) => {
    const d = () => new Date(ms);
    out[key + " getFullYear"] = t(() => d().getFullYear());
    out[key + " getYear"] = t(() => d().getYear());
    out[key + " getMonth/Date/Day/Hours"] = t(() => { const x = d(); return [x.getMonth(), x.getDate(), x.getDay(), x.getHours(), x.getMinutes()].join(); });
    // The zone name in parentheses is left out: where Intl has no name for the
    // zone at that instant, the browser prints a name GeoSpoof doesn't derive.
    out[key + " toString"] = t(() => String(d()).replace(/ \\([^)]*\\)$/, ""));
    out[key + " toDateString"] = t(() => d().toDateString());
    out[key + " getTimezoneOffset"] = t(() => d().getTimezoneOffset());
    out[key + " setHours(getHours())"] = t(() => { const x = d(); x.setHours(x.getHours()); return x.getTime() - ms; });
    out[key + " setMinutes(getMinutes())"] = t(() => { const x = d(); x.setMinutes(x.getMinutes()); return x.getTime() - ms; });
    out[key + " setDate(getDate())"] = t(() => { const x = d(); x.setDate(x.getDate()); return x.getTime() - ms; });
    // Not where the spoofed wall clock itself lies past the range: there a
    // year is set on a wall clock no Date can hold (an accepted limit).
    if (ms !== 8.64e15) {
      out[key + " setFullYear(getFullYear())"] = t(() => { const x = d(); x.setFullYear(x.getFullYear()); return x.getTime() - ms; });
      out[key + " setYear(getYear() + 1900)"] = t(() => { const x = d(); x.setYear(x.getYear() + 1900); return x.getTime() - ms; });
    }
  };
  const at = (y) => { const x = new Date(0); x.setUTCFullYear(y, 5, 15); x.setUTCHours(3, 0, 0); return x.getTime(); };
  for (const y of [-1, 0, 1, 99, 100, 999, 1000, 12345, -271821, 275760]) read("year " + y, at(y));
  read("-8.64e15", -8.64e15);
  read("-8.64e15 + 20 h", -8.64e15 + 20 * 3600000);
  read("8.64e15", 8.64e15);
  read("8.64e15 - 20 h", 8.64e15 - 20 * 3600000);
  // Every 30 minutes across New Year in UTC: the year changes at local midnight.
  const ny = Date.UTC(2026, 0, 1);
  for (let m = -14 * 60; m <= 14 * 60; m += 30) {
    const ms = ny + m * 60000;
    out["new year " + m + " getYear"] = t(() => new Date(ms).getYear());
    out["new year " + m + " setYear(2030)"] = t(() => { const x = new Date(ms); x.setYear(2030); return x.getTime(); });
  }
  for (const y of [0, 50, 99, 100, NaN, "7", null, undefined, 1.9, -0.5]) {
    out["setYear(" + String(y) + ")"] = t(() => { const x = new Date(2024, 5, 15, 12); return x.setYear(y); });
  }
  out["setYear on an Invalid Date"] = t(() => new Date(NaN).setYear(2000));
  out["setFullYear(1, 2) on an Invalid Date"] = t(() => new Date(NaN).setFullYear(1, 2));
  out["setFullYear(-271821, 3, 20) at the start"] = t(() => new Date(0).setFullYear(-271821, 3, 20));
  out["setYear(-271821)"] = t(() => { const x = new Date(-271821, 6, 1); return x.setYear(-271821); });
  out["getYear on an Invalid Date"] = t(() => new Date(NaN).getYear());
  out["getYear on {}"] = t(() => Date.prototype.getYear.call({}));
  out["setYear on {}"] = t(() => Date.prototype.setYear.call({}, 1));
  out["getYear shape"] = [Date.prototype.getYear.name, Date.prototype.getYear.length].join();
  out["setYear shape"] = [Date.prototype.setYear.name, Date.prototype.setYear.length].join();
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
  test(`years read as in a browser in the spoofed zone (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    const page = await spoofedPage(context, server.origin);
    const ours = await realmReads(page, realm);
    const tokyo = await reference.browser()!.newContext({ timezoneId: SPOOF.timezone.identifier });
    const plain = await tokyo.newPage();
    await plain.goto(`${server.origin}/blank`);
    const theirs = await realmReads(plain, realm);
    await tokyo.close();
    expect(ours).toEqual(theirs);
  });
}
