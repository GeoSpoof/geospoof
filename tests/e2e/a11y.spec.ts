/**
 * Accessibility of the popup's Main view, in Playwright's Chromium with the built
 * extension: axe-core's WCAG 2.x A/AA rules (contrast and names included) in light
 * and dark, plus the keyboard and screen-reader paths axe can't see (popup
 * accessibility audit, 2026-12-04).
 */
import AxeBuilder from "@axe-core/playwright";
import type { BrowserContext, Page } from "@playwright/test";
import { test, expect, SPOOF, type ExtensionHandle } from "./fixtures";
import { DEFAULT_SETTINGS, type Settings } from "../../src/shared/types/settings";

/** Every WCAG 2.0–2.2 level A and AA rule axe has. Best-practice rules are left out. */
const WCAG_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"];

/** Protection on, Tokyo set and saved as the active favorite, so badge, chips and toggles all render. */
const SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  enabled: true,
  onboardingCompleted: true,
  location: { latitude: SPOOF.latitude, longitude: SPOOF.longitude, accuracy: SPOOF.accuracy },
  timezone: { ...SPOOF.timezone },
  locationName: { city: "Tokyo", country: "Japan", displayName: "Tokyo, Japan" },
  favorites: [
    {
      id: "1",
      latitude: SPOOF.latitude,
      longitude: SPOOF.longitude,
      city: "Tokyo",
      country: "Japan",
      displayName: "Tokyo, Japan",
      label: null,
    },
    {
      id: "2",
      latitude: 48.8566,
      longitude: 2.3522,
      city: "Paris",
      country: "France",
      displayName: "Paris, France",
      label: null,
    },
  ],
  lastUpdated: Date.now(),
};

/** What the geocoder would answer for "Tokyo", in Nominatim's search format. */
const NOMINATIM_TOKYO = [
  {
    display_name: "Tokyo, Japan",
    lat: "35.6762",
    lon: "139.6503",
    type: "city",
    class: "place",
    importance: 0.9,
    address: { city: "Tokyo", country: "Japan" },
  },
  {
    display_name: "Tokyo Station, Chiyoda, Japan",
    lat: "35.6812",
    lon: "139.7671",
    type: "station",
    class: "railway",
    importance: 0.5,
    address: { city: "Tokyo", country: "Japan" },
  },
];

async function openMain(
  context: BrowserContext,
  extension: ExtensionHandle,
  colorScheme: "light" | "dark"
): Promise<Page> {
  await extension.serviceWorker.evaluate(async (s) => {
    await browser.storage.local.set({ settings: s });
  }, SETTINGS);
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme });
  await page.goto(`chrome-extension://${extension.id}/popup/popup.html`);
  await expect(page.locator("#locationName")).toContainText("Tokyo");
  await expect(page.locator("#favoritesChipRow [role='listitem']")).toHaveCount(2);
  return page;
}

/**
 * Answer the background's geocoder requests from NOMINATIM_TOKYO. The context's
 * route doesn't reach the extension's service worker, so its fetch is replaced
 * instead; every other request still goes to the real fetch (and is aborted).
 */
async function stubGeocoder(extension: ExtensionHandle): Promise<void> {
  await extension.serviceWorker.evaluate((body) => {
    const realFetch = self.fetch.bind(self);
    self.fetch = (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).includes("nominatim")
        ? Promise.resolve(new Response(body, { headers: { "content-type": "application/json" } }))
        : realFetch(input, init);
  }, JSON.stringify(NOMINATIM_TOKYO));
}

async function searchTokyo(page: Page): Promise<void> {
  await page.locator("#locationSearch").fill("Tokyo");
  await expect(page.locator("#searchResults .search-result")).toHaveCount(2);
}

function summarize(violations: Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"]) {
  return violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target.join(" ")) }));
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`Main view, ${colorScheme}`, () => {
    test("has no WCAG A/AA violations, at rest and with search results open", async ({
      context,
      extension,
    }) => {
      await stubGeocoder(extension);
      const page = await openMain(context, extension, colorScheme);

      const atRest = await new AxeBuilder({ page }).withTags(WCAG_AA).analyze();
      expect(summarize(atRest.violations)).toEqual([]);

      await searchTokyo(page);
      const withResults = await new AxeBuilder({ page }).withTags(WCAG_AA).analyze();
      expect(summarize(withResults.violations)).toEqual([]);
    });
  });
}

test.describe("Main view, keyboard and screen reader", () => {
  test("<html lang> is set to the popup's language", async ({ context, extension }) => {
    const page = await openMain(context, extension, "light");
    // Playwright's Chromium runs in en-US, which the popup resolves to English.
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });

  test("Tab moves from the search field into the results, and the count is spoken", async ({
    context,
    extension,
  }) => {
    await stubGeocoder(extension);
    const page = await openMain(context, extension, "light");
    await searchTokyo(page);
    await page.keyboard.press("Tab");
    const first = page.locator("#searchResults .search-result").first();
    await expect(first).toBeFocused();
    await expect(first).toHaveAccessibleName(/Tokyo, Japan/);
    await expect(page.locator("#siteLocationAnnouncer")).toHaveText(/2/);
  });

  test("a focused toggle draws a ring on its track", async ({ context, extension }) => {
    const page = await openMain(context, extension, "light");
    // Tab onto it, so focus comes from the keyboard and :focus-visible matches.
    await page.locator("#protectionToggle").focus();
    await page.keyboard.press("Tab");
    await expect(page.locator("#webrtcToggle")).toBeFocused();
    const ring = await page
      .locator("#webrtcToggle + .toggle-slider")
      .evaluate(
        (el) => getComputedStyle(el).outlineStyle + " " + getComputedStyle(el).outlineWidth
      );
    expect(ring).toBe("solid 2px");
  });

  test("the toggles are switches, and Sync with VPN is named by its label alone", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    await expect(page.getByRole("switch", { name: "Location Protection" })).toBeChecked();
    await expect(page.getByRole("switch", { name: "WebRTC Protection" })).toHaveCount(1);
    await expect(page.getByRole("switch", { name: "Sync with VPN", exact: true })).toHaveCount(1);
  });

  test("Search City / Enter Coordinates report which is pressed", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    const search = page.locator("#searchModeTab");
    const coords = page.locator("#coordsModeTab");
    await expect(search).toHaveAttribute("aria-pressed", "true");
    await coords.click();
    await expect(coords).toHaveAttribute("aria-pressed", "true");
    await expect(search).toHaveAttribute("aria-pressed", "false");
    await search.click();
    await expect(search).toHaveAttribute("aria-pressed", "true");
    await expect(coords).toHaveAttribute("aria-pressed", "false");
  });

  test("the Sync with VPN ⓘ says whether its explanation is open", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    const info = page.locator("#vpnSyncInfo");
    await expect(info).toHaveAttribute("aria-expanded", "false");
    await info.click();
    await expect(info).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#vpnSyncTooltip")).toBeVisible();
    // Clicking elsewhere closes it, and it says so.
    await page.locator(".section-heading").first().click();
    await expect(info).toHaveAttribute("aria-expanded", "false");
    // Opening it doesn't flip the switch next to it.
    await expect(page.locator("#vpnSyncToggle")).not.toBeChecked();
  });
});
