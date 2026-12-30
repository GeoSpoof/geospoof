/**
 * The zone name toString and toTimeString print reads as in a browser whose
 * own zone is the spoofed one, in every year: before standard time, in war
 * time, in years Intl names only by offset, far in the future and at both ends
 * of the time range. In the top page and a blob: worker, for zones with and
 * without daylight time, east and west of UTC, and zones Intl names only by
 * offset or whose names changed.
 */
import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";
import type { Settings } from "../../src/shared/types/settings";

const ZONES = [
  { identifier: "America/New_York", offset: -300, dstOffset: 60 },
  { identifier: "America/Los_Angeles", offset: -480, dstOffset: 60 },
  { identifier: "America/Sao_Paulo", offset: -180, dstOffset: 0 },
  { identifier: "Europe/London", offset: 0, dstOffset: 60 },
  { identifier: "Europe/Dublin", offset: 0, dstOffset: 60 },
  { identifier: "Europe/Paris", offset: 60, dstOffset: 60 },
  { identifier: "Asia/Kolkata", offset: 330, dstOffset: 0 },
  { identifier: "Asia/Kathmandu", offset: 345, dstOffset: 0 },
  { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
  { identifier: "Australia/Lord_Howe", offset: 630, dstOffset: 30 },
  { identifier: "Pacific/Apia", offset: 780, dstOffset: 0 },
  { identifier: "Europe/Istanbul", offset: 180, dstOffset: 0 },
  { identifier: "America/Whitehorse", offset: -420, dstOffset: 0 },
] as const;

const BODY = `(() => {
  const out = {};
  const name = (s) => s.slice(s.indexOf("("));
  const years = [1800, 1850, 1883, 1900, 1918, 1943, 1945, 1950, 1970, 1974, 2005, 2018, 2021, 2037, 2039, 2100, 2500, 10000, 85354, 100000, 275000];
  for (const y of years) {
    for (const m of [0, 3, 6, 9]) {
      const d = new Date(2000, m, 15, 12);
      d.setFullYear(y);
      out[y + "-" + (m + 1)] = name(d.toString()) + " " + name(d.toTimeString());
    }
  }
  out.min = name(new Date(-8.64e15).toString());
  out.max = name(new Date(8.64e15).toString());
  return out;
})()`;

async function realmReads(page: Page, realm: string): Promise<Record<string, unknown>> {
  if (realm === "top") return page.evaluate<Record<string, unknown>>(BODY);
  return page.evaluate<Record<string, unknown>>(`new Promise((resolve, reject) => {
    const w = new Worker(URL.createObjectURL(new Blob(
      ["postMessage(" + ${JSON.stringify(BODY)} + ")"], { type: "text/javascript" })));
    w.onmessage = (e) => resolve(e.data);
    w.onerror = (e) => reject(new Error("worker error " + e.message));
  })`);
}

for (const realm of ["top", "worker"] as const) {
  test(`zone names read as in a browser in the spoofed zone (${realm})`, async ({
    context,
    extension,
    reference,
    server,
  }) => {
    test.setTimeout(180_000);
    await extension.setUpSpoof();
    const differ: string[] = [];
    for (const zone of ZONES) {
      await extension.serviceWorker.evaluate(async (tz) => {
        const { settings } = (await browser.storage.local.get("settings")) as {
          settings: Settings;
        };
        await browser.storage.local.set({
          settings: { ...settings, timezone: tz, lastUpdated: Date.now() },
        });
      }, zone);
      const popup = await extension.openPopup();
      await popup.evaluate(() =>
        browser.runtime.sendMessage({ type: "SET_PROTECTION_STATUS", payload: { enabled: true } })
      );
      await popup.close();
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      await expect
        .poll(() =>
          page.evaluate(
            (id) =>
              Intl.DateTimeFormat().resolvedOptions().timeZone ===
              new Intl.DateTimeFormat("en-US", { timeZone: id }).resolvedOptions().timeZone,
            zone.identifier
          )
        )
        .toBe(true);
      const ours = await realmReads(page, realm);
      await page.close();
      const native = await reference.browser()!.newContext({ timezoneId: zone.identifier });
      const plain = await native.newPage();
      await plain.goto(`${server.origin}/blank`);
      const theirs = await realmReads(plain, realm);
      await native.close();
      for (const k of Object.keys(theirs)) {
        if (ours[k] !== theirs[k]) differ.push(`${zone.identifier} ${k}: ${String(ours[k])}`);
      }
    }
    expect(differ).toEqual([]);
  });
}
