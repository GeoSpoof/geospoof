/**
 * A page that tries to identify GeoSpoof or pick the values it reads by
 * forging GeoSpoof's events (issue #295 verification, P1 and P2). Before the
 * private channel, the seed and settings events had the build's name, which
 * is the same in every release (`_gsu`), so a page's first script could:
 *   - forge a seed (`_gsu_s`): change `navigator.languages`, and with
 *     protection off, the zone;
 *   - forge settings (`_gsu`): pick the zone it reads, at any time, with
 *     protection on or off.
 * Either told the page GeoSpoof is installed.
 */
import { test, expect, REAL_TZ, SPOOF } from "./fixtures";
import type { Settings } from "../../src/shared/types/settings";

const TOKYO = SPOOF.timezone.identifier;

interface ForgeReport {
  before: string;
  comments: number;
  afterSeeds: string;
  afterSettings: string;
  later: string;
  afterLateSettings: string;
}

async function forgeReport(
  context: import("@playwright/test").BrowserContext,
  url: string
): Promise<ForgeReport> {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => (window as unknown as { __forge?: unknown }).__forge);
  const r = await page.evaluate(() => (window as unknown as { __forge: ForgeReport }).__forge);
  await page.close();
  return r;
}

function expectUnmoved(r: ForgeReport): void {
  expect(r.comments, "no channel comment is visible to the page").toBe(0);
  expect(r.afterSeeds, "forged seeds").toBe(r.before);
  expect(r.afterSettings, "forged settings in the first script").toBe(r.before);
  expect(r.later).toBe(r.before);
  expect(r.afterLateSettings, "forged settings after the real ones").toBe(r.before);
}

test("protection on: forged seeds and settings change nothing from the first script on", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  for (let i = 0; i < 3; i++) {
    const r = await forgeReport(context, `${server.origin}/forge`);
    expect(r.before.split(" ")[0]).toBe(TOKYO);
    expectUnmoved(r);
  }
});

test("protection off: forged seeds and settings change nothing", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  const popup = await extension.openPopup();
  await popup.locator("#mainView").getByText("Location Protection", { exact: true }).click();
  await expect(popup.locator("#protectionToggle")).not.toBeChecked();
  await expect
    .poll(() =>
      extension.serviceWorker.evaluate(async () => {
        const { settings } = (await browser.storage.local.get("settings")) as {
          settings: Settings;
        };
        return settings.enabled;
      })
    )
    .toBe(false);
  await popup.close();
  for (let i = 0; i < 3; i++) {
    const r = await forgeReport(context, `${server.origin}/forge`);
    expect(r.before.split(" ")[0]).toBe(REAL_TZ);
    expectUnmoved(r);
  }
});

// While a listener runs,
// `window.event` names its event, so a page function the settings listener
// reached could learn the private name.
test("a page that hooks built-ins can't learn the settings event or forge it", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(TOKYO);

  // Hook what the listener's work might reach. The extension calls no built-in
  // a page replaces (intrinsics.spec.ts), so most of these should never fire.
  await page.evaluate(() => {
    const names = new Set<string>();
    (window as unknown as { __names: Set<string> }).__names = names;
    const grab = (): void => {
      if (window.event) names.add(window.event.type);
    };
    const hook = (target: object, key: string): void => {
      const record = target as Record<string, (...a: unknown[]) => unknown>;
      const original = record[key];
      record[key] = function (this: unknown, ...args: unknown[]): unknown {
        grab();
        return original.apply(this, args);
      };
    };
    hook(Set.prototype, "has");
    hook(Map.prototype, "has");
    hook(Number.prototype, "toFixed");
    hook(Performance.prototype, "now");
    hook(window, "setTimeout");
    Object.defineProperty(Object.prototype, "then", { get: grab, configurable: true });
  });

  // Turn protection off and on again, so the page is sent settings while
  // hooked; the zone it reads shows each delivery arrived.
  const zone = (): Promise<string> =>
    page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const popup = await extension.openPopup();
  const toggle = popup.locator("#mainView").getByText("Location Protection", { exact: true });
  await toggle.click();
  await expect.poll(zone).toBe(REAL_TZ);
  await toggle.click();
  await expect.poll(zone).toBe(TOKYO);
  await popup.close();

  const result = await page.evaluate(async () => {
    delete (Object.prototype as { then?: unknown }).then;
    const names = [...(window as unknown as { __names: Set<string> }).__names];
    // Forge "off" on every name seen, and on the build's public ones.
    const off = { enabled: false, location: null, timezone: null, locale: null };
    for (const name of [...names, "__x_evt", "_gsu"]) {
      dispatchEvent(new CustomEvent(name, { detail: off }));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      names,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      offset: new Date().getTimezoneOffset(),
    };
  });
  expect(result.names.filter((name) => /^g[a-z0-9]{8,}$/.test(name))).toEqual([]);
  expect(result.zone).toBe(TOKYO);
  expect(result.offset).toBe(SPOOF.getTimezoneOffset);
});
