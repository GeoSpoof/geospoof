/**
 * Unit tests for Randomize location: the pure mapping and summary helpers,
 * and its Settings row, screen, Distance list and "Pick a new point" picker,
 * exercised in jsdom against the real `#settingsView` markup from
 * assets/popup.html.
 * Feature: location-precision (Task 8.3), its cadence (GeoSpoof/geospoof#1) and
 * the finer distances (2026-12-05).
 */

import { describe, test, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import { readFileSync } from "node:fs";
import {
  __resetPrecisionForTest,
  __setDistanceUnitsForTest,
  cadenceUiState,
  initPrecisionCadenceControl,
  initPrecisionControl,
  optionToLocationPrecision,
  locationPrecisionToOption,
  randomizeSpokenSummary,
  randomizeSummary,
  resetRandomizeScreen,
  restorePrecisionCadenceControl,
  restorePrecisionControl,
  type PrecisionOption,
} from "@/popup/precision";
import { RANDOMIZE_DISTANCES_M } from "@/shared/precision/distances";
import { SUPPORTED_UI_LOCALES } from "@/shared/i18n/locales";
import { initI18n, resetI18nOverride } from "@/popup/i18n";
import type { LocationPrecision } from "@/shared/types/settings";

describe("optionToLocationPrecision", () => {
  test("exact maps to { mode: 'exact' }", () => {
    expect(optionToLocationPrecision("exact")).toEqual({ mode: "exact" });
  });

  test("each distance maps to its radius in metres", () => {
    for (const meters of RANDOMIZE_DISTANCES_M) {
      expect(optionToLocationPrecision(meters)).toEqual({
        mode: "approximate",
        radiusMeters: meters,
      });
    }
  });
});

describe("locationPrecisionToOption", () => {
  test("exact / missing / unknown → 'exact'", () => {
    expect(locationPrecisionToOption({ mode: "exact" })).toBe("exact");
    expect(locationPrecisionToOption(undefined)).toBe("exact");
    expect(locationPrecisionToOption(null)).toBe("exact");
  });

  test("the old presets (500, 2000, 10000) are still stops", () => {
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 500 })).toBe(500);
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 2000 })).toBe(2000);
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 10000 })).toBe(10000);
  });

  test("off-stop radii snap to the nearest stop", () => {
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 150 })).toBe(100);
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 700 })).toBe(500);
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 1500 })).toBe(1000);
    expect(locationPrecisionToOption({ mode: "approximate", radiusMeters: 8000 })).toBe(10000);
  });
});

describe("round-trip", () => {
  test("every option survives option → setting → option", () => {
    const options: PrecisionOption[] = ["exact", ...RANDOMIZE_DISTANCES_M];
    for (const option of options) {
      const setting: LocationPrecision = optionToLocationPrecision(option);
      expect(locationPrecisionToOption(setting)).toBe(option);
    }
  });
});

describe("randomizeSummary", () => {
  test("Off for Exact, whatever the cadence", () => {
    expect(randomizeSummary("exact", "never", false, "metric")).toBe("Off");
    expect(randomizeSummary("exact", "hour", false, "imperial")).toBe("Off");
  });

  test("the distance alone under Never", () => {
    expect(randomizeSummary(100, "never", false, "metric")).toBe("100 m");
    expect(randomizeSummary(500, "never", false, "metric")).toBe("500 m");
    expect(randomizeSummary(2000, "never", false, "metric")).toBe("2 km");
    expect(randomizeSummary(10000, "never", false, "metric")).toBe("10 km");
  });

  test("the distance and the cadence otherwise", () => {
    expect(randomizeSummary(2000, "hour", false, "metric")).toBe("2 km · Hourly");
    expect(randomizeSummary(200, "session", false, "metric")).toBe("200 m · Each session");
    expect(randomizeSummary(5000, "day", false, "metric")).toBe("5 km · Daily");
  });

  test("feet and miles in imperial units", () => {
    expect(randomizeSummary(100, "day", false, "imperial")).toBe("330 ft · Daily");
    expect(randomizeSummary(1000, "never", false, "imperial")).toBe("0.6 mi");
  });

  test("Off under the Pro lock", () => {
    expect(randomizeSummary(2000, "hour", true, "metric")).toBe("Off");
  });

  test("the spoken form writes the unit out", () => {
    expect(randomizeSpokenSummary(100, "day", false, "imperial")).toBe("330 feet, Daily");
    expect(randomizeSpokenSummary(2000, "never", false, "metric")).toBe("2 kilometers");
    expect(randomizeSpokenSummary("exact", "day", false, "metric")).toBe("Off");
  });
});

describe("cadenceUiState", () => {
  test("row only for approximate outside the Pro lock", () => {
    expect(cadenceUiState("exact", false)).toEqual({ rowVisible: false });
    expect(cadenceUiState("exact", true)).toEqual({ rowVisible: false });
    for (const option of RANDOMIZE_DISTANCES_M) {
      expect(cadenceUiState(option, false)).toEqual({ rowVisible: true });
      expect(cadenceUiState(option, true)).toEqual({ rowVisible: false });
    }
  });
});

/** The real Settings view from the shipped popup. */
const SETTINGS_MARKUP = (() => {
  const html = readFileSync("assets/popup.html", "utf8");
  const view = new DOMParser().parseFromString(html, "text/html").querySelector("#settingsView");
  if (!view) throw new Error("#settingsView not found in assets/popup.html");
  return view.outerHTML;
})();

const byId = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
};
const row = () => byId("randomizeRow");
const screen = () => byId("randomizeScreen");
const newPoint = () => byId("randomizeNewPointGroup");
const cadence = () => byId<HTMLSelectElement>("precisionCadenceSelect");
const radios = () =>
  Array.from(document.querySelectorAll<HTMLInputElement>('input[name="randomizeDistance"]'));
const radio = (value: string) => radios().find((r) => r.value === value)!;
const checked = () => radios().find((r) => r.checked)?.value;
const labels = () =>
  radios().map((r) =>
    r.closest("label")!.querySelector(".check-row-label")!.textContent.replace(/\s+/g, " ").trim()
  );
const value = () => byId("randomizeValue").textContent;
/**
 * A distance radio's accessible name as the browser computes it here: no
 * `aria-label` or `aria-labelledby`, so it is its `<label for>`'s text, minus
 * anything hidden. tests/e2e/a11y.spec.ts reads the real one from Chromium.
 */
function nameOf(r: HTMLInputElement): string {
  expect(r.hasAttribute("aria-label")).toBe(false);
  expect(r.hasAttribute("aria-labelledby")).toBe(false);
  expect(r.labels).toHaveLength(1);
  const label = r.labels![0].cloneNode(true) as HTMLElement;
  label.querySelectorAll("[hidden], [aria-hidden='true'], input").forEach((n) => n.remove());
  return label.textContent.replace(/\s+/g, " ").trim();
}
/** A radio's accessible description: its `aria-describedby` targets' text. */
function descriptionOf(r: HTMLInputElement): string {
  return (r.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => byId(id).textContent)
    .join(" ");
}
const sendMessage = (): Mock => (browser.runtime as unknown as Record<string, Mock>)["sendMessage"];

function choose(select: HTMLSelectElement, v: string): void {
  select.value = v;
  select.dispatchEvent(new Event("change"));
}
function pick(v: string): void {
  radio(v).click();
}
function key(target: HTMLElement, k: string): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
}
function restore(precision: LocationPrecision, cadenceValue: unknown, locked = false): void {
  restorePrecisionControl(precision, locked);
  restorePrecisionCadenceControl(cadenceValue, locked);
}

beforeEach(() => {
  document.body.innerHTML = SETTINGS_MARKUP;
  byId("settingsView").style.display = "block";
  __resetPrecisionForTest();
  // The system timezone picks the units; pin them so the tests don't depend on it.
  __setDistanceUnitsForTest("metric");
  initPrecisionControl();
  initPrecisionCadenceControl();
});

describe("the Randomize location screen's markup", () => {
  test("Distance is a labelled radiogroup with Off and the seven distances in order", () => {
    const group = byId("randomizeDistanceCard");
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(group.getAttribute("aria-labelledby")).toBe("randomizeHeadingDistance");
    expect(radios().map((r) => r.value)).toEqual([
      "exact",
      "100",
      "200",
      "500",
      "1000",
      "2000",
      "5000",
      "10000",
    ]);
    expect(labels()).toEqual([
      "Off (exact)",
      "Within 100 m",
      "Within 200 m",
      "Within 500 m",
      "Within 1 km",
      "Within 2 km",
      "Within 5 km",
      "Within 10 km",
    ]);
  });

  test("the static fallback text matches what the popup renders", () => {
    const html = new DOMParser().parseFromString(SETTINGS_MARKUP, "text/html");
    const fallback = Array.from(
      html.querySelectorAll<HTMLInputElement>('input[name="randomizeDistance"]')
    ).map((r) => r.closest("label")!.textContent.replace(/\s+/g, " ").trim());
    expect(fallback).toEqual(labels());
  });

  test("each radio is named by its visible label, and described with the unit written out", () => {
    for (const r of radios()) {
      expect(nameOf(r)).toBe(r.closest("label")!.querySelector(".check-row-label")!.textContent);
    }
    expect(nameOf(radio("100"))).toBe("Within 100 m");
    expect(descriptionOf(radio("100"))).toBe("100 meters");
    expect(descriptionOf(radio("1000"))).toBe("1 kilometer");
    expect(radio("exact").hasAttribute("aria-describedby")).toBe(false);
  });

  test("New point holds the labelled Pick a new point picker, options unchanged", () => {
    expect(newPoint().contains(cadence())).toBe(true);
    expect([...cadence().options].map((o) => o.value)).toEqual(["never", "session", "hour", "day"]);
    expect([...cadence().options].map((o) => o.textContent.trim())).toEqual([
      "Never",
      "Each browser session",
      "Every hour",
      "Every day",
    ]);
    const label = document.querySelector('label[for="precisionCadenceSelect"]');
    expect(label!.textContent).toContain("Pick a new point");
  });

  test("one caption, after both sections; a nav bar back to Settings", () => {
    const children = Array.from(screen().children);
    expect(children.map((c) => c.id || c.className)).toEqual([
      "nav-bar",
      "randomizeDistanceGroup",
      "randomizeNewPointGroup",
      "randomizeCaption",
    ]);
    expect(screen().querySelectorAll(".settings-caption").length).toBe(1);
    expect(byId("randomizeBack").textContent).toContain("Settings");
    expect(byId("randomizeTitle").textContent.trim()).toBe("Randomize location");
  });

  test("the root row is a named button described by its value", () => {
    expect(row().getAttribute("role")).toBe("button");
    expect(row().tabIndex).toBe(0);
    expect(row().getAttribute("aria-labelledby")).toBe("randomizeLabel");
    expect(row().getAttribute("aria-describedby")).toBe("randomizeRowDesc");
    expect(byId("randomizeLabel").textContent.trim()).toBe("Randomize location");
  });
});

describe("restoring", () => {
  test("Exact checks Off, hides New point, keeps the stored cadence; the row reads Off", () => {
    restore({ mode: "exact" }, "hour");
    expect(checked()).toBe("exact");
    expect(newPoint().hidden).toBe(true);
    expect(cadence().value).toBe("hour");
    expect(value()).toBe("Off");
  });

  test("an approximate setting checks its distance; the row sums up both", () => {
    restore({ mode: "approximate", radiusMeters: 2000 }, "hour");
    expect(checked()).toBe("2000");
    expect(newPoint().hidden).toBe(false);
    expect(value()).toBe("2 km · Hourly");
    expect(byId("randomizeRowDesc").textContent).toBe("2 kilometers, Hourly");
  });

  test("an unknown stored cadence selects never", () => {
    restore({ mode: "approximate", radiusMeters: 500 }, "page");
    expect(cadence().value).toBe("never");
    expect(value()).toBe("500 m");
  });

  test("a radius that isn't a stop checks the nearest and isn't rewritten", () => {
    restore({ mode: "approximate", radiusMeters: 700 }, "never");
    expect(checked()).toBe("500");
    expect(value()).toBe("500 m");
    expect(sendMessage()).not.toHaveBeenCalled();
  });
});

describe("the screen", () => {
  test("a click on the row opens it, hides the Settings root and focuses the title", () => {
    restore({ mode: "exact" }, "never");
    row().click();
    expect(screen().hidden).toBe(false);
    expect(byId("advancedContent").hidden).toBe(true);
    expect(byId("settingsNavBar").hidden).toBe(true);
    expect(document.activeElement?.id).toBe("randomizeTitle");
  });

  test.each(["Enter", " "])("%j on the row opens it", (k) => {
    restore({ mode: "exact" }, "never");
    row().focus();
    key(row(), k);
    expect(screen().hidden).toBe(false);
  });

  test("Back returns to the root with focus on the row", () => {
    restore({ mode: "exact" }, "never");
    row().click();
    byId("randomizeBack").click();
    expect(screen().hidden).toBe(true);
    expect(byId("advancedContent").hidden).toBe(false);
    expect(byId("settingsNavBar").hidden).toBe(false);
    expect(document.activeElement?.id).toBe("randomizeRow");
  });

  test("Escape returns too", () => {
    restore({ mode: "exact" }, "never");
    row().click();
    key(radio("exact"), "Escape");
    expect(screen().hidden).toBe(true);
    expect(document.activeElement?.id).toBe("randomizeRow");
  });

  test("resetRandomizeScreen shows the root without moving focus", () => {
    restore({ mode: "exact" }, "never");
    row().click();
    resetRandomizeScreen();
    expect(screen().hidden).toBe(true);
    expect(byId("advancedContent").hidden).toBe(false);
    expect(document.activeElement?.id).toBe("randomizeTitle");
  });
});

describe("choosing", () => {
  test("each distance sends SET_PRECISION and updates New point and the row at once", () => {
    restore({ mode: "exact" }, "never");
    row().click();
    const cases: Array<[string, LocationPrecision, string]> = [
      ["100", { mode: "approximate", radiusMeters: 100 }, "100 m"],
      ["200", { mode: "approximate", radiusMeters: 200 }, "200 m"],
      ["500", { mode: "approximate", radiusMeters: 500 }, "500 m"],
      ["1000", { mode: "approximate", radiusMeters: 1000 }, "1 km"],
      ["2000", { mode: "approximate", radiusMeters: 2000 }, "2 km"],
      ["5000", { mode: "approximate", radiusMeters: 5000 }, "5 km"],
      ["10000", { mode: "approximate", radiusMeters: 10000 }, "10 km"],
      ["exact", { mode: "exact" }, "Off"],
    ];
    for (const [option, precision, shown] of cases) {
      sendMessage().mockClear();
      pick(option);
      expect(sendMessage()).toHaveBeenCalledWith({ type: "SET_PRECISION", payload: { precision } });
      expect(newPoint().hidden).toBe(option === "exact");
      expect(value()).toBe(shown);
    }
  });

  test("a cadence change sends SET_PRECISION_CADENCE and updates the row", () => {
    restore({ mode: "approximate", radiusMeters: 500 }, "never");
    choose(cadence(), "day");
    expect(sendMessage()).toHaveBeenCalledWith({
      type: "SET_PRECISION_CADENCE",
      payload: { cadence: "day" },
    });
    expect(value()).toBe("500 m · Daily");
    expect(cadence().hasAttribute("aria-describedby")).toBe(false);
  });
});

describe("the Pro lock", () => {
  test("the row is aria-disabled, reads Off, is described by the Pro note and doesn't open", () => {
    restore({ mode: "approximate", radiusMeters: 2000 }, "hour", true);
    expect(row().getAttribute("aria-disabled")).toBe("true");
    expect(row().classList.contains("is-locked")).toBe(true);
    expect(row().getAttribute("aria-describedby")).toBe("randomizeRowDesc settingsProNote");
    expect(row().tabIndex).toBe(0);
    expect(value()).toBe("Off");
    expect(checked()).toBe("exact");
    expect(newPoint().hidden).toBe(true);
    expect(cadence().disabled).toBe(true);

    row().click();
    key(row(), "Enter");
    expect(screen().hidden).toBe(true);
    expect(sendMessage()).not.toHaveBeenCalled();
  });

  test("a lock that arrives while the screen is open closes it", () => {
    restore({ mode: "approximate", radiusMeters: 2000 }, "hour");
    row().click();
    restore({ mode: "approximate", radiusMeters: 2000 }, "hour", true);
    expect(screen().hidden).toBe(true);
  });

  test("unlocking restores the row", () => {
    restore({ mode: "exact" }, "never", true);
    restore({ mode: "approximate", radiusMeters: 10000 }, "session");
    expect(row().hasAttribute("aria-disabled")).toBe(false);
    expect(row().classList.contains("is-locked")).toBe(false);
    expect(row().getAttribute("aria-describedby")).toBe("randomizeRowDesc");
    expect(value()).toBe("10 km · Each session");
  });
});

describe("imperial units", () => {
  beforeEach(() => {
    __setDistanceUnitsForTest("imperial");
    restore({ mode: "approximate", radiusMeters: 100 }, "day");
  });

  test("the distances read in feet and miles", () => {
    expect(labels()).toEqual([
      "Off (exact)",
      "Within 330 ft",
      "Within 660 ft",
      "Within 0.3 mi",
      "Within 0.6 mi",
      "Within 1.2 mi",
      "Within 3.1 mi",
      "Within 6.2 mi",
    ]);
  });

  test("the row reads in feet, and is spoken with the unit written out", () => {
    expect(value()).toBe("330 ft · Daily");
    expect(byId("randomizeRowDesc").textContent).toBe("330 feet, Daily");
    expect(nameOf(radio("100"))).toBe("Within 330 ft");
    expect(descriptionOf(radio("100"))).toBe("330 feet");
    expect(nameOf(radio("5000"))).toBe("Within 3.1 mi");
    expect(descriptionOf(radio("5000"))).toBe("3.1 miles");
  });

  test("choosing still sends metres", () => {
    row().click();
    pick("200");
    expect(sendMessage()).toHaveBeenCalledWith({
      type: "SET_PRECISION",
      payload: { precision: { mode: "approximate", radiusMeters: 200 } },
    });
    expect(value()).toBe("660 ft · Daily");
  });
});

/**
 * WCAG 2.5.3 Label in Name: a voice-control user says what they see, so each
 * distance's accessible name must contain its visible text, word for word. Here
 * it is the visible text, in every popup language and both units, read from the
 * shipped catalogs.
 */
describe("Label in Name, every language and both units", () => {
  beforeEach(() => {
    // initI18n fetches browser.runtime.getURL("_locales/<code>/messages.json").
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const path = url.replace(/^moz-extension:\/\/test\//, "");
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(JSON.parse(readFileSync(path, "utf8")) as unknown),
        } as Response);
      })
    );
  });
  afterEach(() => {
    resetI18nOverride();
    vi.unstubAllGlobals();
  });
  for (const { code } of SUPPORTED_UI_LOCALES) {
    for (const units of ["metric", "imperial"] as const) {
      test(`${code}, ${units}`, async () => {
        await initI18n(code);
        __setDistanceUnitsForTest(units);
        restore({ mode: "approximate", radiusMeters: 100 }, "never");
        for (const r of radios().filter((x) => x.value !== "exact")) {
          const visible = r.closest("label")!.querySelector(".check-row-label")!.textContent;
          expect(visible, `${code} ${units} ${r.value}`).not.toBe("");
          expect(nameOf(r), `${code} ${units} ${r.value}`).toBe(visible);
          // The description, when there is one, is the distance written out, never empty.
          if (r.hasAttribute("aria-describedby")) {
            expect(descriptionOf(r)).not.toBe("");
            expect(visible).not.toContain(descriptionOf(r));
          }
        }
      });
    }
  }
});
