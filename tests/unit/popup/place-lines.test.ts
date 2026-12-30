/**
 * The popup's chosen-location block: a bold "City, Country" line, the rest of
 * the address under it (at most two lines, hidden when it adds nothing), then
 * the coordinates. The "Show full address" setting turns the address line off.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { placeLines, reflectShowAddress, wireShowAddressToggle } from "@/popup/place-lines";
import { displayLocation } from "@/popup/ui";
import type { LocationName } from "@/shared/types/settings";

const name = (city: string, country: string, displayName: string): LocationName => ({
  city,
  country,
  displayName,
});

describe("placeLines", () => {
  test("a long reverse-geocoded address: city and country on top, the rest below", () => {
    const lines = placeLines(
      name(
        "Paris",
        "France",
        "6, Parvis Notre-Dame - Place Jean-Paul II, Quartier Notre-Dame, 4th Arrondissement, Paris, Île-de-France, Metropolitan France, 75004, France"
      )
    );
    expect(lines).toEqual({
      title: "Paris, France",
      address:
        "6, Parvis Notre-Dame - Place Jean-Paul II, Quartier Notre-Dame, 4th Arrondissement, Île-de-France, Metropolitan France, 75004",
    });
  });

  test("a VPN sync name adds nothing over the first line", () => {
    expect(placeLines(name("Paris", "France", "Paris, France"))).toEqual({
      title: "Paris, France",
      address: null,
    });
  });

  test("Japanese: city and country are dropped from the address", () => {
    expect(placeLines(name("渋谷区", "日本", "道玄坂, 渋谷区, 東京都, 150-0043, 日本"))).toEqual({
      title: "渋谷区, 日本",
      address: "道玄坂, 東京都, 150-0043",
    });
  });

  test("Arabic: city and country are dropped from the address", () => {
    expect(placeLines(name("القاهرة", "مصر", "شارع التحرير, القاهرة, مصر"))).toEqual({
      title: "القاهرة, مصر",
      address: "شارع التحرير",
    });
  });

  test("matching ignores case and Unicode normalization", () => {
    const nfd = "Zu\u0308rich";
    expect(
      placeLines(name("Zürich", "Switzerland", `Bahnhofstrasse, ${nfd}, SWITZERLAND`))
    ).toEqual({ title: "Zürich, Switzerland", address: "Bahnhofstrasse" });
  });

  test("only whole parts are dropped, never a city inside a street name", () => {
    expect(placeLines(name("Paris", "France", "Rue de Paris, Paris, France")).address).toBe(
      "Rue de Paris"
    );
  });

  test("a city that shares the country's name is named once", () => {
    expect(placeLines(name("Singapore", "Singapore", "Singapore, Singapore"))).toEqual({
      title: "Singapore",
      address: null,
    });
  });

  test("a rural point with no city: the country on top, the rest below", () => {
    expect(
      placeLines(name("", "United States", "Route 66, Mohave County, Arizona, United States"))
    ).toEqual({ title: "United States", address: "Route 66, Mohave County, Arizona" });
  });

  test("a city with no country", () => {
    expect(placeLines(name("Gaza", "", "Omar Al Mukhtar Street, Gaza"))).toEqual({
      title: "Gaza",
      address: "Omar Al Mukhtar Street",
    });
  });

  test("the ocean: the geocoder's coordinate fallback becomes no name at all", () => {
    expect(placeLines(name("", "", "12.00000, -40.00000"))).toEqual({
      title: null,
      address: null,
    });
  });

  test("a name from the app with no city or country is the first line", () => {
    expect(placeLines(name("", "", "Paris, France"))).toEqual({
      title: "Paris, France",
      address: null,
    });
  });

  test("no name", () => {
    expect(placeLines(null)).toEqual({ title: null, address: null });
    expect(placeLines(name("", "", ""))).toEqual({ title: null, address: null });
  });
});

describe("displayLocation", () => {
  const HTML = readFileSync("assets/popup.html", "utf8");
  const BODY = new DOMParser().parseFromString(HTML, "text/html").body.innerHTML;
  const PARIS = { latitude: 48.853, longitude: 2.3499, accuracy: 45 };
  const LONG = name(
    "Paris",
    "France",
    "6, Parvis Notre-Dame - Place Jean-Paul II, 4th Arrondissement, Paris, 75004, France"
  );
  const el = (id: string): HTMLElement => document.getElementById(id)!;

  beforeEach(() => {
    document.body.innerHTML = BODY;
  });

  test("the address sits between the name and the coordinates", () => {
    const info = el("locationName").parentElement!;
    expect(Array.from(info.children).map((c) => c.id)).toEqual([
      "locationName",
      "locationAddress",
      "locationCoords",
    ]);
  });

  test("shows the three lines, with the full name on hover", () => {
    displayLocation(PARIS, LONG, true);
    expect(el("locationName").textContent).toBe("Paris, France");
    expect(el("locationAddress").hidden).toBe(false);
    expect(el("locationAddress").textContent).toBe(
      "6, Parvis Notre-Dame - Place Jean-Paul II, 4th Arrondissement, 75004"
    );
    expect(el("locationAddress").title).toBe(LONG.displayName);
    expect(el("locationCoords").textContent).toBe("48.85300, 2.34990");
  });

  test("with the setting off, no address, not even on hover", () => {
    displayLocation(PARIS, LONG, true);
    displayLocation(PARIS, LONG, false);
    expect(el("locationName").textContent).toBe("Paris, France");
    expect(el("locationAddress").hidden).toBe(true);
    expect(el("locationAddress").textContent).toBe("");
    expect(el("locationAddress").title).toBe("");
    expect(el("locationName").title).toBe("");
  });

  test("a VPN sync name hides the address line", () => {
    displayLocation(PARIS, name("Paris", "France", "Paris, France"), true);
    expect(el("locationAddress").hidden).toBe(true);
  });

  test("a place with no name reads as a custom location", () => {
    displayLocation(
      { latitude: 12, longitude: -40, accuracy: 45 },
      name("", "", "12.00000, -40.00000"),
      true
    );
    expect(el("locationName").textContent).toBe("Custom Location");
    expect(el("locationAddress").hidden).toBe(true);
    expect(el("locationCoords").textContent).toBe("12.00000, -40.00000");
  });
});

describe("the Show full address setting", () => {
  const HTML = readFileSync("assets/popup.html", "utf8");
  const BODY = new DOMParser().parseFromString(HTML, "text/html").body.innerHTML;
  const PARIS = { latitude: 48.853, longitude: 2.3499, accuracy: 45 };
  const LONG = name("Paris", "France", "Quai de Montebello, Paris, France");
  const toggle = (): HTMLInputElement =>
    document.getElementById("showAddressToggle") as HTMLInputElement;

  beforeEach(() => {
    document.body.innerHTML = BODY;
  });

  test("is a switch in the General card, after Language", () => {
    const card = document.getElementById("settingsGeneralCard")!;
    const ids = Array.from(card.querySelectorAll("select, input")).map((el) => el.id);
    expect(ids.indexOf("showAddressToggle")).toBe(ids.indexOf("languageSelect") + 1);
    expect(toggle().getAttribute("role")).toBe("switch");
  });

  test("is translated, with a translator note, in every locale", () => {
    const en = JSON.parse(readFileSync("_locales/en/messages.json", "utf8")) as Record<
      string,
      { message: string; description?: string }
    >;
    expect(en.advanced_showAddress.message).toBe("Show full address");
    expect(en.advanced_showAddress.description).toBeTruthy();
    for (const dir of readdirSync("_locales", { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name === "en") continue;
      const m = JSON.parse(readFileSync(`_locales/${dir.name}/messages.json`, "utf8")) as Record<
        string,
        { message: string }
      >;
      expect(m.advanced_showAddress?.message, dir.name).toBeTruthy();
      expect(m.advanced_showAddress.message, dir.name).not.toBe(en.advanced_showAddress.message);
    }
  });

  test("reflects the stored setting, on when absent", () => {
    reflectShowAddress(false);
    expect(toggle().checked).toBe(false);
    reflectShowAddress(undefined);
    expect(toggle().checked).toBe(true);
  });

  test("turning it off saves it and hides the address at once", () => {
    const send = vi.fn().mockResolvedValue({ success: true });
    browser.runtime.sendMessage = send;
    displayLocation(PARIS, LONG, true);
    wireShowAddressToggle();
    toggle().checked = false;
    toggle().dispatchEvent(new Event("change"));
    expect(send).toHaveBeenCalledWith({ type: "SET_SHOW_ADDRESS", payload: { enabled: false } });
    expect(document.getElementById("locationAddress")!.hidden).toBe(true);
    toggle().checked = true;
    toggle().dispatchEvent(new Event("change"));
    expect(document.getElementById("locationAddress")!.textContent).toBe("Quai de Montebello");
  });
});
