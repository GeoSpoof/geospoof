/**
 * The chosen location in the popup: "City, Country" in bold, the rest of the
 * address under it in at most two lines, then the coordinates.
 *
 * The address line is the reverse geocoder's display name without the parts
 * that are the city or the country. Nominatim builds that name and the city and
 * country fields from the same response, in the same language, joined with
 * ", ", so a whole-part comparison is exact in every script: no transliteration
 * or fuzzy matching. A part that only contains the city ("Rue de Paris") stays.
 *
 * "Show full address" (Settings ▸ General, `Settings.showAddress`) turns the
 * address line off. Off means off: the full name isn't shown on hover either.
 */
import type { Location, LocationName } from "@/shared/types/settings";
import { t } from "./i18n";
import { trackSettingsWrite } from "./settings";

export interface PlaceLines {
  /** The first line, or null for a place with no name ("Custom Location"). */
  title: string | null;
  /** The second line, or null when it would add nothing to the first. */
  address: string | null;
}

/** The geocoder's fallback name for a place it can't name, e.g. the ocean. */
const COORDINATE_PAIR = /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/;

const fold = (s: string): string => s.normalize("NFC").trim().toLocaleLowerCase();

/** Split a place name into the two lines the popup shows. */
export function placeLines(name: LocationName | null): PlaceLines {
  const city = name?.city.trim() ?? "";
  const country = name?.country.trim() ?? "";
  const full = name?.displayName.trim() ?? "";
  const named = full.length > 0 && !COORDINATE_PAIR.test(full);

  const titleParts = city && country && fold(city) === fold(country) ? [city] : [city, country];
  const title = titleParts.filter(Boolean).join(", ");
  if (!title) {
    // No city or country (a name from the app, or nothing): the name is the
    // first line, or there is no name at all.
    return { title: named ? full : null, address: null };
  }
  if (!named) return { title, address: null };

  const drop = new Set(titleParts.filter(Boolean).map(fold));
  const rest = full
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !drop.has(fold(part)));
  return { title, address: rest.length > 0 ? rest.join(", ") : null };
}

let shown: { location: Location; name: LocationName | null } | null = null;

/** Render the chosen location into #locationName, #locationAddress and #locationCoords. */
export function renderPlace(
  location: Location,
  name: LocationName | null,
  showAddress: boolean
): void {
  shown = { location, name };
  const lines = placeLines(name);
  const nameEl = document.getElementById("locationName");
  if (nameEl) nameEl.textContent = lines.title ?? (t("location_custom") || "Custom Location");
  const addressEl = document.getElementById("locationAddress");
  if (addressEl) {
    const address = showAddress ? lines.address : null;
    addressEl.textContent = address ?? "";
    addressEl.title = address && name ? name.displayName : "";
    addressEl.hidden = address === null;
  }
  const coordsEl = document.getElementById("locationCoords");
  if (coordsEl) {
    coordsEl.textContent = `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}`;
  }
}

/** Clear the address line, for when no location is set. */
export function clearPlaceAddress(): void {
  shown = null;
  const addressEl = document.getElementById("locationAddress");
  if (addressEl) {
    addressEl.textContent = "";
    addressEl.title = "";
    addressEl.hidden = true;
  }
}

/** Set the switch from the stored setting; absent reads as on. */
export function reflectShowAddress(stored: boolean | undefined): void {
  const toggle = document.getElementById("showAddressToggle") as HTMLInputElement | null;
  if (toggle) toggle.checked = stored !== false;
}

/** Save the switch and show or hide the address line at once. */
export function wireShowAddressToggle(): void {
  const toggle = document.getElementById("showAddressToggle") as HTMLInputElement | null;
  if (!toggle) return;
  toggle.addEventListener("change", () => {
    const enabled = toggle.checked;
    if (shown) renderPlace(shown.location, shown.name, enabled);
    void trackSettingsWrite(
      browser.runtime.sendMessage({ type: "SET_SHOW_ADDRESS", payload: { enabled } })
    ).catch((error: unknown) => {
      console.error("Failed to save Show full address:", error);
      toggle.checked = !enabled;
      if (shown) renderPlace(shown.location, shown.name, !enabled);
    });
  });
}
