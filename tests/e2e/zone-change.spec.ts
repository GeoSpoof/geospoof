/**
 * Frames GeoSpoof patches twice, once from the page around them and once from
 * their own scripts, follow a location change: local noon still reads as noon
 * in the new zone. The upper layer caches the zone below it as its real one,
 * and that zone changes with the location.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Settings } from "../../src/shared/types/settings";
import type { Page } from "@playwright/test";
const PARIS = "Europe/Paris";
/** What a window reports: its zone and the hour of local noon, from its own realm. */
const READ = `(w) => { try { return w.Intl.DateTimeFormat().resolvedOptions().timeZone + " h" + new w.Date(2024, 0, 15, 12).getHours(); } catch (e) { return "error " + e.name; } }`;
type Reads = Record<string, string>;
async function readAll(page: Page): Promise<Reads> {
  return page.evaluate(`(() => {
    const read = ${READ};
    const out = {};
    for (const [k, w] of Object.entries(window.__windows)) out[k] = w ? read(w) : "none";
    return out;
  })()`);
}
const every = (reads: Reads, zone: string) =>
  Object.fromEntries(Object.keys(reads).map((k) => [k, `${zone} h12`]));
test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});
test("frames patched twice follow a location change", async ({ context, extension, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  await page.evaluate(async () => {
    const loaded = (f: HTMLIFrameElement) =>
      new Promise<void>((resolve) => f.addEventListener("load", () => resolve(), { once: true }));
    const src = document.createElement("iframe");
    src.src = "/blank";
    const srcdoc = document.createElement("iframe");
    srcdoc.srcdoc = "<p>s</p>";
    const middle = document.createElement("iframe");
    middle.src = "/grandchildren";
    const all = [loaded(src), loaded(srcdoc), loaded(middle)];
    document.body.append(src, srcdoc, middle);
    const popup = window.open("/blank", "zonechange", "popup,width=300,height=300");
    await Promise.all(all);
    await new Promise((r) => setTimeout(r, 500));
    const m = middle.contentWindow as unknown as {
      __g: Record<string, HTMLIFrameElement>;
    } & Window;
    (window as unknown as { __windows: Record<string, Window | null> }).__windows = {
      src: src.contentWindow,
      srcdoc: srcdoc.contentWindow,
      popup,
      middle: m,
      grandchildSrc: m.__g.src.contentWindow,
      grandchildJavascript: m.__g.javascript.contentWindow,
      grandchildBlank: m.__g.blank.contentWindow,
    };
  });
  const tokyo = await readAll(page);
  expect(tokyo, "before the change").toEqual(every(tokyo, SPOOF.timezone.identifier));
  // Move to Paris the way a stored change reaches open tabs: store it, then
  // have the popup page ask the background to apply the protection state.
  await extension.serviceWorker.evaluate(async () => {
    const { settings } = (await browser.storage.local.get("settings")) as { settings: Settings };
    await browser.storage.local.set({
      settings: {
        ...settings,
        location: { latitude: 48.8566, longitude: 2.3522, accuracy: 45 },
        timezone: { identifier: "Europe/Paris", offset: 60, dstOffset: 60 },
        locationName: { city: "Paris", country: "France", displayName: "Paris, France" },
        lastUpdated: Date.now(),
      },
    });
  });
  const popup = await extension.openPopup();
  await popup.evaluate(() =>
    browser.runtime.sendMessage({ type: "SET_PROTECTION_STATUS", payload: { enabled: true } })
  );
  await popup.close();
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(PARIS);
  await expect.poll(() => readAll(page)).toEqual(every(tokyo, PARIS));
});
