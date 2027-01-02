/**
 * Keyboard and screen-reader basics on the Main view (popup accessibility audit,
 * 2026-12-04: V1, V3, V4, V8, V9, V10). The behaviour index.ts wires at load
 * (aria-pressed on the mode pair, aria-expanded on the ⓘ) is checked in a real
 * browser by tests/e2e/a11y.spec.ts.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { displaySearchResults } from "@/popup/search";
import { __resetAnnounceForTest } from "@/popup/announce";
import { applyI18n, initI18n, resetI18nOverride } from "@/popup/i18n";

const html = readFileSync("assets/popup.html", "utf8");
const css = readFileSync("assets/popup.css", "utf8");

function loadPopup(): void {
  document.documentElement.innerHTML = new DOMParser().parseFromString(
    html,
    "text/html"
  ).documentElement.innerHTML;
}

const RESULTS = [
  { name: "Tokyo, Japan", latitude: 35.6762, longitude: 139.6503, city: "Tokyo", country: "Japan" },
  { name: "Paris, France", latitude: 48.8566, longitude: 2.3522, city: "Paris", country: "France" },
];

describe("city search results (V1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    loadPopup();
  });
  afterEach(() => {
    __resetAnnounceForTest();
    vi.useRealTimers();
  });

  test("each result is a type=button <button>, so Tab reaches it and Enter/Space activate it", () => {
    displaySearchResults(RESULTS, vi.fn());
    const results = [...document.querySelectorAll("#searchResults .search-result")];
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.tagName).toBe("BUTTON");
      expect((result as HTMLButtonElement).type).toBe("button");
    }
    expect(results[0].textContent).toContain("Tokyo, Japan");
  });

  test("activating a result passes its coordinates", () => {
    const onSelect = vi.fn();
    displaySearchResults(RESULTS, onSelect);
    document.querySelectorAll<HTMLButtonElement>("#searchResults .search-result")[1].click();
    expect(onSelect).toHaveBeenCalledWith(48.8566, 2.3522);
  });

  test("the count is spoken through the popup's one status region", () => {
    displaySearchResults(RESULTS, vi.fn());
    vi.runAllTimers();
    const region = document.getElementById("siteLocationAnnouncer")!;
    expect(region.getAttribute("role")).toBe("status");
    // No browser.i18n catalog in unit tests, so the English fallback is spoken.
    expect(region.textContent).toBe("Locations found: 2");
  });

  test("no results is spoken too", () => {
    displaySearchResults([], vi.fn());
    vi.runAllTimers();
    expect(document.getElementById("siteLocationAnnouncer")!.textContent).toBe(
      "No locations found"
    );
  });
});

describe("Main view markup", () => {
  let doc: Document;
  beforeEach(() => {
    doc = new DOMParser().parseFromString(html, "text/html");
  });

  test("<html> declares the language of its static text (V8)", () => {
    expect(doc.documentElement.getAttribute("lang")).toBe("en");
  });

  test("every toggle is a switch (V3)", () => {
    const toggles = [...doc.querySelectorAll(".toggle-wrapper input[type='checkbox']")];
    expect(toggles.length).toBeGreaterThanOrEqual(7);
    for (const toggle of toggles) expect(toggle.getAttribute("role"), toggle.id).toBe("switch");
  });

  test("a focused toggle draws a ring on its track (V3)", () => {
    expect(css).toMatch(
      /\.toggle-wrapper input:focus-visible \+ \.toggle-slider\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/
    );
  });

  test("status and error messages are live regions (V4)", () => {
    for (const id of [
      "warningMessage",
      "injectionWarning",
      "vpnSyncStatus",
      "favoritesCapacityMsg",
    ]) {
      expect(doc.getElementById(id)?.getAttribute("role"), id).toBe("status");
    }
    expect(doc.getElementById("vpnSyncError")?.getAttribute("role")).toBe("alert");
  });

  test("the Search City / Enter Coordinates pair carries aria-pressed (V9)", () => {
    expect(doc.getElementById("searchModeTab")?.getAttribute("aria-pressed")).toBe("true");
    expect(doc.getElementById("coordsModeTab")?.getAttribute("aria-pressed")).toBe("false");
  });

  test("the Sync with VPN ⓘ is outside the switch's labels and says whether it is open (V10)", () => {
    const info = doc.getElementById("vpnSyncInfo")!;
    expect(info.closest("label")).toBeNull();
    expect(info.getAttribute("aria-expanded")).toBe("false");
    expect(info.getAttribute("aria-controls")).toBe("vpnSyncTooltip");
    // The switch's name is its labels' text: "Sync with VPN" and nothing else.
    const toggle = doc.getElementById("vpnSyncToggle") as HTMLInputElement;
    const labels = [...doc.querySelectorAll(`label[for="vpnSyncToggle"]`)];
    expect(labels.map((l) => l.textContent?.trim()).join("")).toBe("Sync with VPN");
    expect(toggle.closest("label")?.getAttribute("for")).toBe("vpnSyncToggle");
  });
  test("the WebRTC Protection ⓘ is outside the switch's labels and says whether it is open", () => {
    const info = doc.getElementById("webrtcInfo")!;
    expect(info.closest("label")).toBeNull();
    expect(info.getAttribute("aria-expanded")).toBe("false");
    expect(info.getAttribute("aria-controls")).toBe("webrtcTooltip");
    expect(info.getAttribute("data-i18n-aria-label")).toBe("webrtc_infoAriaLabel");
    const labels = [...doc.querySelectorAll(`label[for="webrtcToggle"]`)];
    expect(labels.map((l) => l.textContent?.trim()).join("")).toBe("WebRTC Protection");
    expect(doc.getElementById("webrtcTooltip")?.getAttribute("data-i18n")).toBe("webrtc_tooltip");
  });
});

describe("<html lang> follows the popup's language (V8)", () => {
  beforeEach(() => {
    resetI18nOverride();
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response)
    );
  });
  afterEach(() => resetI18nOverride());

  test("an override sets it, as a BCP 47 tag", async () => {
    await initI18n("pt_BR");
    applyI18n();
    expect(document.documentElement.lang).toBe("pt-BR");
  });

  test("with no override it is the browser's language as the popup resolves it, else English", () => {
    // The shared browser mock has no i18n namespace; give it one for this test.
    const mock = browser as unknown as { i18n?: Partial<typeof browser.i18n> };
    let uiLanguage = "de-AT";
    mock.i18n = { getUILanguage: () => uiLanguage, getMessage: () => "" };
    try {
      applyI18n();
      expect(document.documentElement.lang).toBe("de");
      uiLanguage = "ko"; // not shipped: the popup shows English (default_locale)
      applyI18n();
      expect(document.documentElement.lang).toBe("en");
    } finally {
      delete mock.i18n;
    }
  });
});
