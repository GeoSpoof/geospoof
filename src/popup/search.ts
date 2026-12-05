/**
 * Search & Location
 * Geocoding search results display and location setting.
 */

import type { GeocodeResult } from "@/shared/types/messages";
import { clearChildren } from "./ui";
import { t } from "./i18n";
import { announce } from "./announce";

/**
 * Display geocoding search results in the popup.
 * Each result is a real button, so it's reachable and operable from the
 * keyboard (as the per-site editor's results are), and calls `onSelect` with
 * the coordinates. The count, or "No locations found", is spoken through the
 * popup's one polite status region, since focus stays in the search field.
 */
export function displaySearchResults(
  results: GeocodeResult[],
  onSelect: (lat: number, lon: number) => void
): void {
  const container = document.getElementById("searchResults");
  if (!container) return;

  clearChildren(container);

  if (results.length === 0) {
    const noResultsText = t("search_noResults") || "No locations found";
    const noResults = document.createElement("div");
    noResults.className = "no-results";
    noResults.textContent = noResultsText;
    container.appendChild(noResults);
    announce(noResultsText);
    return;
  }

  results.forEach((result: GeocodeResult) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "search-result";
    button.dataset.lat = String(result.latitude);
    button.dataset.lon = String(result.longitude);

    const nameDiv = document.createElement("div");
    nameDiv.className = "result-name";
    nameDiv.textContent = result.name;

    const coordsDiv = document.createElement("div");
    coordsDiv.className = "result-coords";
    coordsDiv.textContent = `${result.latitude.toFixed(5)}, ${result.longitude.toFixed(5)}`;

    button.append(nameDiv, coordsDiv);
    container.appendChild(button);

    button.addEventListener("click", () => {
      const lat = parseFloat(button.dataset.lat ?? "0");
      const lon = parseFloat(button.dataset.lon ?? "0");
      onSelect(lat, lon);
    });
  });

  const count = String(results.length);
  announce(t("search_resultCount", [count]) || `Locations found: ${count}`);
}
