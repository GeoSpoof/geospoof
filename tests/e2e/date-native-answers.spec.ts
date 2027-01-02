/**
 * What carries no zone is the browser's own answer: an Invalid Date's getters
 * and strings, the error for a receiver that isn't a Date, and toLocale*'s
 * refusal to read its arguments for an Invalid Date. And a stored zone this
 * browser doesn't have is replaced by the nearest Etc/GMT zone, so nothing
 * throws and local time follows its offset. In the top page, a frame the page
 * patches and a blob: worker.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Settings } from "../../src/shared/types/settings";
import type { BrowserContext, Page } from "@playwright/test";

const METHODS = [
  "getHours",
  "getMinutes",
  "getSeconds",
  "getMilliseconds",
  "getDate",
  "getDay",
  "getMonth",
  "getFullYear",
  "getYear",
  "getTimezoneOffset",
  "toString",
  "toDateString",
  "toTimeString",
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
  "setHours",
  "setMinutes",
  "setSeconds",
  "setDate",
  "setMonth",
  "setFullYear",
  "setYear",
];

const NATIVE = `(() => {
  const methods = ${JSON.stringify(METHODS)};
  const out = {};
  const show = (v) => typeof v === "number" && v !== v ? "NaN" : v;
  for (const m of methods) {
    if (typeof Date.prototype[m] !== "function") continue;
    for (const [k, mk] of [["NaN", () => new Date(NaN)], ["'x'", () => new Date("x")]]) {
      // setFullYear and setYear start an Invalid Date from local midnight,
      // which depends on the zone (date-years.spec.ts compares those).
      const zoned = m === "setFullYear" || m === "setYear";
      try { const v = mk()[m](1); out[m + " of new Date(" + k + ")"] = zoned ? typeof v : show(v); } catch (e) { out[m + " of new Date(" + k + ")"] = "threw " + e.name; }
    }
    let c = 0;
    const counting = { valueOf() { c++; return 1; } };
    try { Date.prototype[m].call({}, counting); out[m + " on {}"] = "returned c" + c; }
    catch (e) { out[m + " on {}"] = e.name + ": " + e.message + " c" + c; }
  }
  out["new Date(String(new Date(NaN)))"] = show(new Date(String(new Date(NaN))).getTime());
  for (const m of ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]) {
    let reads = 0;
    const options = new Proxy({}, { get(t, p) { reads++; return undefined; } });
    const locales = { get length() { reads++; return 0; } };
    out[m + " on an Invalid Date reads"] = new Date(NaN)[m](locales, options) + " " + reads;
  }
  return out;
})()`;

/** Under a stored zone this browser lacks: nothing throws, the Etc/GMT zone, local noon. */
const ZONE = `(() => {
  const out = {};
  const t = (f) => { try { return f(); } catch (e) { return "threw " + e.name; } };
  out.zone = t(() => new Intl.DateTimeFormat().resolvedOptions().timeZone);
  out.noon = t(() => (new Date(2024, 0, 15, 12).getTime() - Date.UTC(2024, 0, 15, 3)) / 60000);
  out.hours = t(() => new Date(Date.UTC(2024, 0, 15, 3)).getHours());
  out.setHours = t(() => { const d = new Date(Date.UTC(2024, 0, 15)); d.setHours(12, 0, 0, 0); return d.getTime() === Date.UTC(2024, 0, 15, 3); });
  out.toString = t(() => String(new Date(Date.UTC(2024, 0, 15, 3))).slice(16, 33));
  out.toLocaleString = t(() => typeof new Date().toLocaleString());
  out.offset = t(() => new Date().getTimezoneOffset());
  return out;
})()`;

async function inRealm<T>(page: Page, realm: string, body: string): Promise<T> {
  if (realm === "top") return page.evaluate<T>(body);
  if (realm === "frame") {
    return page.evaluate<T>(`(() => {
      const f = document.createElement("iframe");
      document.body.appendChild(f);
      return f.contentWindow.eval(${JSON.stringify(body)});
    })()`);
  }
  return page.evaluate<T>(`new Promise((resolve, reject) => {
    const w = new Worker(URL.createObjectURL(new Blob(
      ["postMessage(" + ${JSON.stringify(body)} + ")"], { type: "text/javascript" })));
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

for (const realm of ["top", "frame", "worker"] as const) {
  test(`answers without a zone are the browser's (${realm})`, async ({
    context,
    extension,
    reference,
    server,
  }) => {
    await extension.setUpSpoof();
    const page = await spoofedPage(context, server.origin, SPOOF.timezone.identifier);
    const ours = await inRealm<Record<string, unknown>>(page, realm, NATIVE);
    const plain = await reference.newPage();
    await plain.goto(`${server.origin}/blank`);
    const theirs = await inRealm<Record<string, unknown>>(plain, realm, NATIVE);
    await plain.close();
    expect(ours).toEqual(theirs);
  });

  test(`a stored zone this browser doesn't have becomes Etc/GMT-9 (${realm})`, async ({
    context,
    extension,
    server,
  }) => {
    await extension.setUpSpoof();
    await extension.serviceWorker.evaluate(async () => {
      const { settings } = (await browser.storage.local.get("settings")) as { settings: Settings };
      await browser.storage.local.set({
        settings: {
          ...settings,
          timezone: { identifier: "Mars/Olympus", offset: 540, dstOffset: 0 },
          lastUpdated: Date.now(),
        },
      });
    });
    const popup = await extension.openPopup();
    await popup.evaluate(() =>
      browser.runtime.sendMessage({ type: "SET_PROTECTION_STATUS", payload: { enabled: true } })
    );
    await popup.close();
    const page = await spoofedPage(context, server.origin, "Etc/GMT-9");
    expect(await inRealm(page, realm, ZONE)).toEqual({
      zone: "Etc/GMT-9",
      noon: 0,
      hours: 12,
      setHours: true,
      toString: "12:00:00 GMT+0900",
      toLocaleString: "string",
      offset: -540,
    });
  });
}
