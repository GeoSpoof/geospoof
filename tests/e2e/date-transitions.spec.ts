/**
 * Wall clocks next to a transition in the spoofed zone read as in a browser in
 * that zone: a wall clock a transition repeats is the earlier instant, one it
 * skips lands after the gap. Construction from components, local date strings
 * in several forms (new Date and Date.parse) on the day of a transition, the day before and the
 * days the real zone's transitions fall on, the local setters from noon, and
 * setMinutes from each instant around the transition, in the top page, a frame
 * the page patches and a blob: worker.
 */
import { test, expect } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";
import type { Settings } from "../../src/shared/types/settings";

const ZONES = [
  { identifier: "America/New_York", offset: -300, dstOffset: 60 },
  { identifier: "Australia/Lord_Howe", offset: 630, dstOffset: 30 },
  { identifier: "Europe/London", offset: 0, dstOffset: 60 },
] as const;

const BODY = `(() => {
  const out = {};
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset", year: "numeric", month: "numeric", day: "numeric" });
  const offsetName = (t) => f.formatToParts(new Date(t)).find((p) => p.type === "timeZoneName").value;
  const localDay = (t) => { const p = f.formatToParts(new Date(t)); const g = (k) => +p.find((x) => x.type === k).value; return [g("year"), g("month") - 1, g("day")]; };
  const pad = (n, w) => String(n).padStart(w, "0");
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const strings = (y, m, d) => {
    for (let h = 0; h < 24; h++) {
      for (let mi = 0; mi < 60; mi += 15) {
        const hm = pad(h, 2) + ":" + pad(mi, 2);
        for (const s of [
          pad(y, 4) + "-" + pad(m + 1, 2) + "-" + pad(d, 2) + "T" + hm,
          pad(y, 4) + "/" + pad(m + 1, 2) + "/" + pad(d, 2) + " " + hm,
          MONTHS[m] + " " + pad(d, 2) + " " + y + " " + hm + ":00",
          MONTHS[m] + " " + d + " " + y + " " + hm + " (x",
          MONTHS[m] + " " + d + " " + y + " " + hm + "\\u0000 GMT",
          y + "-" + (m + 1) + "-" + d + " " + h + ":" + pad(mi, 2),
        ]) {
          const c = new Date(s);
          out["string " + s] = c.getTime() + " " + c.getTimezoneOffset() + " " + c.getHours();
          out["parse " + s] = Date.parse(s);
        }
      }
    }
  };
  // Days a transition of the fixture's real zone falls on, whatever zone is spoofed.
  for (const [y, m, d] of [[1918, 2, 31], [1974, 0, 6], [2021, 2, 14], [2021, 10, 7], [2030, 2, 10], [2030, 10, 3]]) {
    strings(y, m, d);
  }
  for (const year of [1918, 1945, 1974, 2021, 2030]) {
    let prev = offsetName(Date.UTC(year, 0, 1));
    for (let t = Date.UTC(year, 0, 1) + 3600000; t < Date.UTC(year + 1, 0, 1); t += 3600000) {
      const o = offsetName(t);
      if (o === prev) continue;
      prev = o;
      const [y, m, d] = localDay(t);
      for (let h = -2; h < 28; h++) {
        for (let mi = 0; mi < 60; mi += 15) {
          const key = [y, m, d, h, mi].join("/");
          const c = new Date(y, m, d, h, mi);
          out["new " + key] = c.getTime() + " " + c.getTimezoneOffset();
          const s = new Date(y, m, d, 12);
          out["setHours " + key] = s.setHours(h, mi);
        }
      }
      strings(y, m, d);
      const [py, pm, pd] = localDay(t - 86400000);
      strings(py, pm, pd);
      for (let u = t - 4 * 3600000; u <= t + 4 * 3600000; u += 15 * 60000) {
        out["setMinutes " + u] = new Date(u).setMinutes(7);
      }
    }
  }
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

async function spoofedPage(context: BrowserContext, origin: string, zone: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(zone);
  return page;
}

for (const zone of ZONES) {
  for (const realm of ["top", "frame", "worker"] as const) {
    test(`wall clocks next to a transition read as in ${zone.identifier} (${realm})`, async ({
      context,
      extension,
      reference,
      server,
    }) => {
      await extension.setUpSpoof();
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
      const page = await spoofedPage(context, server.origin, zone.identifier);
      const ours = await realmReads(page, realm);
      const native = await reference.browser()!.newContext({ timezoneId: zone.identifier });
      const plain = await native.newPage();
      await plain.goto(`${server.origin}/blank`);
      const theirs = await realmReads(plain, realm);
      await native.close();
      expect(Object.keys(theirs).length).toBeGreaterThan(1000);
      const differ = Object.keys(theirs).filter((k) => ours[k] !== theirs[k]);
      expect(differ).toEqual([]);
    });
  }
}
