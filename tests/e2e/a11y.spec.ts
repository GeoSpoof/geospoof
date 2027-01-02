/**
 * Accessibility of the popup's Main view, first-run onboarding, the review prompt
 * and the favorites menu, in Playwright's Chromium with the built extension:
 * axe-core's WCAG 2.x A/AA rules (contrast and names included) in light and dark,
 * plus the keyboard and screen-reader paths axe can't see (popup accessibility
 * audit, 2026-12-04), and the Randomize location distances' names (WCAG 2.5.3
 * Label in Name, PR #292's review).
 */
import AxeBuilder from "@axe-core/playwright";
import type { BrowserContext, Page } from "@playwright/test";
import { test, expect, SPOOF, type ExtensionHandle } from "./fixtures";
import { DEFAULT_SETTINGS, type Settings } from "../../src/shared/types/settings";
import { SUPPORTED_UI_LOCALES } from "../../src/shared/i18n/locales";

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
  colorScheme: "light" | "dark",
  settings: Settings = SETTINGS
): Promise<Page> {
  await extension.serviceWorker.evaluate(async (s) => {
    await browser.storage.local.set({ settings: s });
  }, settings);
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

/**
 * axe's WCAG A/AA rules, run once the popup has finished animating. The popup
 * fades in (`body` over 0.1s and `.tab-content` over 0.2s, together) and its
 * toggles animate to their stored state, and the readiness checks above can pass
 * while those are still running. axe blends an ancestor's opacity into the
 * colours it measures, so a fade caught near its end read the dark Restricted
 * page notice (4.53:1 at rest) as #7ea3cc on #0c3b5e, 4.43:1, in 1 e2e run in 3
 * (PR #298's run, 2026-12-12). Contrast is judged on what the user reads once the fade is
 * done, so wait for every finite animation and transition to finish; the
 * spinners' infinite ones never do and are left running.
 */
async function analyzeWcag(page: Page) {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity)
  );
  return new AxeBuilder({ page }).withTags(WCAG_AA).analyze();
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

      const atRest = await analyzeWcag(page);
      expect(summarize(atRest.violations)).toEqual([]);

      await searchTokyo(page);
      const withResults = await analyzeWcag(page);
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
    // Its ⓘ comes just before it, as Sync with VPN's does.
    await page.locator("#webrtcInfo").focus();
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
    await expect(page.getByRole("switch", { name: "WebRTC Protection", exact: true })).toHaveCount(
      1
    );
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

  test("the WebRTC Protection ⓘ opens the extension's explanation", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    const info = page.locator("#webrtcInfo");
    await expect(info).toHaveAccessibleName("More info about WebRTC Protection");
    await info.click();
    await expect(info).toHaveAttribute("aria-expanded", "true");
    // This build has content scripts, so it gets the extension's text, not GeoSpoof Browser's.
    await expect(page.locator("#webrtcTooltip")).toBeVisible();
    await expect(page.locator("#webrtcTooltip")).toContainText("those calls won't connect");
    await page.locator(".section-heading").first().click();
    await expect(info).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#webrtcTooltip")).toBeHidden();
    await expect(page.locator("#webrtcToggle")).not.toBeChecked();
  });
});

/** The element holding focus, described by id or class, for readable failures. */
async function focusedElement(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return "body";
    return el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}.${el.className}`;
  });
}

async function storedOnboardingCompleted(extension: ExtensionHandle): Promise<boolean> {
  return extension.serviceWorker.evaluate(async () => {
    const { settings } = (await browser.storage.local.get("settings")) as {
      settings?: { onboardingCompleted?: boolean };
    };
    return settings?.onboardingCompleted === true;
  });
}

const FIRST_RUN: Settings = { ...SETTINGS, onboardingCompleted: false };

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`Dialogs and the favorites menu, ${colorScheme}`, () => {
    test("first-run onboarding has no WCAG A/AA violations", async ({ context, extension }) => {
      const page = await openMain(context, extension, colorScheme, FIRST_RUN);
      await expect(page.getByRole("dialog", { name: /Welcome to GeoSpoof/ })).toBeVisible();
      const results = await analyzeWcag(page);
      expect(summarize(results.violations)).toEqual([]);
    });

    test("the review prompt has no WCAG A/AA violations", async ({ context, extension }) => {
      const page = await openMain(context, extension, colorScheme);
      await page.locator("#reviewLink").click();
      await expect(page.getByRole("dialog", { name: /Love GeoSpoof/ })).toBeVisible();
      const results = await analyzeWcag(page);
      expect(summarize(results.violations)).toEqual([]);
    });

    test("the favorites menu has no WCAG A/AA violations", async ({ context, extension }) => {
      const page = await openMain(context, extension, colorScheme);
      // The ⋯ button shows on hover, as a pointer user would find it.
      await page.getByRole("listitem").filter({ hasText: "Paris" }).hover();
      await page.getByRole("button", { name: "Options for Paris" }).click();
      await expect(page.getByRole("menu", { name: "Options for Paris" })).toBeVisible();
      const results = await analyzeWcag(page);
      expect(summarize(results.violations)).toEqual([]);
    });
  });
}

test.describe("First-run onboarding, keyboard", () => {
  test("opens as a modal dialog with focus on Get Started, and keeps Tab inside", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light", FIRST_RUN);
    const dialog = page.getByRole("dialog", { name: /Welcome to GeoSpoof/ });
    await expect(dialog).toBeVisible();
    await expect(page.locator("#closeOnboarding")).toBeFocused();
    // Nothing behind the dialog can take focus: Tab stays on its one button or
    // leaves the page, never landing on the popup underneath.
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Tab");
      expect(["#closeOnboarding", "body"]).toContain(await focusedElement(page));
    }
  });

  test("Escape closes it and records onboarding as done", async ({ context, extension }) => {
    const page = await openMain(context, extension, "light", FIRST_RUN);
    await expect(page.locator("#closeOnboarding")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#onboardingDialog")).toBeHidden();
    await expect.poll(() => storedOnboardingCompleted(extension)).toBe(true);
  });

  test("Get Started closes it and records onboarding as done", async ({ context, extension }) => {
    const page = await openMain(context, extension, "light", FIRST_RUN);
    await expect(page.locator("#closeOnboarding")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#onboardingDialog")).toBeHidden();
    await expect.poll(() => storedOnboardingCompleted(extension)).toBe(true);
  });
});

test.describe("Review prompt, keyboard", () => {
  test("the footer button opens it, Escape closes it and focus returns", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    const invoker = page.getByRole("button", { name: "Love GeoSpoof?" });
    await invoker.focus();
    // Space proves it's a real button: the old role="button" link ignored it.
    await page.keyboard.press("Space");
    const dialog = page.getByRole("dialog", { name: /Love GeoSpoof/ });
    await expect(dialog).toBeVisible();
    await expect(page.locator("#reviewCtaLink")).toBeFocused();
    // The two choices are the only stops; the popup behind it is inert.
    await page.keyboard.press("Tab");
    await expect(page.locator("#reviewModalDismiss")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(invoker).toBeFocused();
  });

  test("Maybe later closes it and focus returns", async ({ context, extension }) => {
    const page = await openMain(context, extension, "light");
    const invoker = page.getByRole("button", { name: "Love GeoSpoof?" });
    await invoker.focus();
    await page.keyboard.press("Enter");
    await page.locator("#reviewModalDismiss").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#reviewDialog")).toBeHidden();
    await expect(invoker).toBeFocused();
  });

  test("a click on the backdrop closes it", async ({ context, extension }) => {
    const page = await openMain(context, extension, "light");
    await page.locator("#reviewLink").click();
    await expect(page.locator("#reviewDialog")).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(page.locator("#reviewDialog")).toBeHidden();
  });
});

test.describe("Favorites menu, keyboard only", () => {
  test("chips are buttons in list items, and each has a reachable ⋯ menu button", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    const tokyo = page
      .getByRole("listitem")
      .getByRole("button", { name: "Tokyo, currently active" });
    const options = page.getByRole("button", { name: "Options for Tokyo" });
    await tokyo.focus();
    await page.keyboard.press("Tab");
    await expect(options).toBeFocused();
    await expect(options).toHaveAttribute("aria-haspopup", "menu");
    await expect(options).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Paris", exact: true })).toBeFocused();
  });

  test("opens into the menu, moves with arrows, and Escape returns to ⋯", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    const options = page.getByRole("button", { name: "Options for Tokyo" });
    await options.focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu", { name: "Options for Tokyo" });
    await expect(menu).toBeVisible();
    await expect(options).toHaveAttribute("aria-expanded", "true");
    const rename = menu.getByRole("menuitem", { name: "Rename" });
    const remove = menu.getByRole("menuitem", { name: "Delete" });
    await expect(rename).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(remove).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(rename).toBeFocused();
    await page.keyboard.press("End");
    await expect(remove).toBeFocused();
    await page.keyboard.press("Home");
    await expect(rename).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(options).toBeFocused();
    await expect(options).toHaveAttribute("aria-expanded", "false");
    // ArrowUp opens it on the last item.
    await page.keyboard.press("ArrowUp");
    await expect(remove).toBeFocused();
    // Tab closes it and carries on from ⋯ to the next chip.
    await page.keyboard.press("Tab");
    await expect(menu).toBeHidden();
    await expect(page.getByRole("button", { name: "Paris", exact: true })).toBeFocused();
  });

  test("Rename and Delete work from the keyboard, and focus stays on a chip", async ({
    context,
    extension,
  }) => {
    const page = await openMain(context, extension, "light");
    await page.getByRole("button", { name: "Options for Tokyo" }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter"); // Rename
    const input = page.getByRole("textbox", { name: "Rename" });
    await expect(input).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Home");
    await page.keyboard.press("Enter");
    const home = page.getByRole("button", { name: "Home, currently active" });
    await expect(home).toBeVisible();
    await expect(home).toBeFocused();
    // Delete from the menu: focus moves to the chip that takes its place.
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Options for Home" })).toBeFocused();
    await page.keyboard.press("ArrowUp"); // opens on Delete
    await expect(page.getByRole("menuitem", { name: "Delete" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#favoritesChipRow [role='listitem']")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Paris", exact: true })).toBeFocused();
  });
});

/**
 * Each Randomize location distance is named by its visible text, word for word,
 * so a voice-control user can say what they see (WCAG 2.5.3 Label in Name). The
 * names come from Chromium's own accessibility tree, in every popup language,
 * with the system timezone picking metric (Asia/Kolkata) or imperial
 * (America/New_York) units.
 */
test.describe("Randomize location distances, Label in Name", () => {
  for (const [units, timezoneId] of [
    ["metric", "Asia/Kolkata"],
    ["imperial", "America/New_York"],
  ] as const) {
    test(`every distance is named by its visible text, in ${units} units and every language`, async ({
      context,
      extension,
    }) => {
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setTimezoneOverride", { timezoneId });
      await cdp.send("Accessibility.enable");
      for (const { code } of SUPPORTED_UI_LOCALES) {
        await extension.serviceWorker.evaluate(
          async (s) => {
            await browser.storage.local.set({ settings: s });
          },
          { ...SETTINGS, uiLanguage: code }
        );
        await page.goto(`chrome-extension://${extension.id}/popup/popup.html`);
        await expect(page.locator("#locationName")).toContainText("Tokyo");
        await page.locator("#settingsTab").click();
        await page.locator("#randomizeRow").click();
        await expect(page.locator("#randomizeScreen")).toBeVisible();
        const radios = page.locator('input[name="randomizeDistance"]');
        await expect(radios).toHaveCount(8);
        if (code === "en") {
          // The first stop reads in the expected units (the timezone took effect).
          await expect(page.locator('label[for="randomizeDistance100"]')).toContainText(
            units === "imperial" ? "330 ft" : "100 m"
          );
        }
        for (const radio of await radios.all()) {
          const id = await radio.getAttribute("id");
          const visible = (await page.locator(`label[for="${id}"] .check-row-label`).innerText())
            .replace(/\s+/g, " ")
            .trim();
          const { node } = await cdp.send("DOM.describeNode", {
            objectId: (
              await cdp.send("Runtime.evaluate", {
                expression: `document.getElementById(${JSON.stringify(id)})`,
              })
            ).result.objectId,
          });
          const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
            backendNodeId: node.backendNodeId,
            fetchRelatives: false,
          });
          const name = String(nodes[0].name?.value ?? "");
          expect(visible, `${code} ${units} ${id}`).not.toBe("");
          expect(name, `${code} ${units} ${id}`).toBe(visible);
          if (code === "en" && id === "randomizeDistance100") {
            // The unit, written out, is still spoken: as the description.
            expect(String(nodes[0].description?.value ?? "")).toBe(
              units === "imperial" ? "330 feet" : "100 meters"
            );
          }
        }
      }
      // axe's own Label in Name rule (experimental, so named here) agrees.
      const results = await new AxeBuilder({ page })
        .include("#randomizeScreen")
        .withRules(["label-content-name-mismatch", "label", "aria-allowed-attr"])
        .analyze();
      expect(summarize(results.violations)).toEqual([]);
    });
  }
});
