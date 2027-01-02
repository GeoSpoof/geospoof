/**
 * Popup UI Script — Entry Point
 * Wires up event listeners and initializes the popup.
 */

import type { GeocodeResponse } from "@/shared/types/messages";
import {
  loadSettings,
  requestSettingsAfterWrites,
  applyTheme,
  trackSettingsWrite,
} from "./settings";
import { closeOnboarding } from "./onboarding";
import { displaySearchResults } from "./search";
import { announce } from "./announce";
import { updateStatusBadge, renderWebRTCDetails, clearChildren } from "./ui";
import { handleVpnSync } from "./vpn-sync";
import { wireEarlyProtectionToggle } from "./early-protection";
import { wireShowAddressToggle } from "./place-lines";
import { wireDebuggerModeToggle } from "./debugger-mode";
import { applyI18n, t, initI18n, resetI18nOverride, browserUiLanguage } from "./i18n";
import { localizeWebsiteLinks } from "./website-links";
import { initAccuracyControl } from "./accuracy";
import { initPrecisionCadenceControl, initPrecisionControl } from "./precision";
import { initLocaleControl } from "./locale";
import { wireCoordinatePaste } from "./coord-paste";
import { readActiveTabUrl } from "./active-tab";
import { restoreFiltersDraft } from "./drafts";
import { showPopupView, wireSettingsNav, renderSettingsBackLabel } from "./views";
import { initSettingsRows } from "./settings-rows";
import { wireInfoButtons } from "./settings-captions";
import { wireWebrtcInfo } from "./webrtc-info";
import { SUPPORTED_UI_LOCALES, resolveUiLocale } from "@/shared/i18n/locales";

// --- Location setting ---

async function setLocation(latitude: number, longitude: number): Promise<void> {
  const container = document.getElementById("searchResults");

  try {
    if (container) {
      clearChildren(container);
      const loadingDiv = document.createElement("div");
      loadingDiv.className = "loading";
      const spinner = document.createElement("div");
      spinner.className = "spinner";
      loadingDiv.appendChild(spinner);
      loadingDiv.appendChild(
        document.createTextNode(t("search_settingLocation") || "Setting location...")
      );
      container.appendChild(loadingDiv);
    }

    await browser.runtime.sendMessage({
      type: "SET_LOCATION",
      payload: { latitude, longitude },
    });

    const searchInput = document.getElementById("locationSearch") as HTMLInputElement | null;
    if (searchInput) searchInput.value = "";
    if (container) clearChildren(container);

    await loadSettings();
  } catch (error: unknown) {
    console.error("Failed to set location:", error);
    if (container) clearChildren(container);
    alert(t("search_setLocationFailed") || "Failed to set location. Please try again.");
  }
}

// --- Event Listeners ---

// Protection toggle
document.getElementById("protectionToggle")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLInputElement;
  const enabled = target.checked;

  void (async () => {
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_PROTECTION_STATUS",
          payload: { enabled },
        })
      );

      updateStatusBadge(enabled);
      await loadSettings();
    } catch (error: unknown) {
      console.error("Failed to set protection status:", error);
      target.checked = !enabled;
    }
  })();
});

// WebRTC toggle
document.getElementById("webrtcToggle")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLInputElement;
  const enabled = target.checked;

  void (async () => {
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_WEBRTC_PROTECTION",
          payload: { enabled },
        })
      );

      const detailWebRTC = document.getElementById("detailWebRTC");
      if (detailWebRTC) {
        renderWebRTCDetails(detailWebRTC, enabled);
      }
    } catch (error: unknown) {
      console.error("Failed to set WebRTC protection:", error);
      target.checked = !enabled;
      alert(
        t("webrtc_configFailed") ||
          "Failed to configure WebRTC protection. Check extension permissions."
      );
    }
  })();
});

// Preserve permission prompts toggle
document.getElementById("preserveGeoPromptToggle")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLInputElement;
  const enabled = target.checked;

  void (async () => {
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_PRESERVE_GEO_PROMPT",
          payload: { enabled },
        })
      );
    } catch (error: unknown) {
      console.error("Failed to set preserve-geolocation-prompt:", error);
      target.checked = !enabled;
    }
  })();
});

// Advanced worker protection is now always-on on Firefox (and a no-op
// on Chromium / Safari), so there's no toggle to wire up. The feature
// is gated by manifest-declared webRequest permissions which the user
// accepts at install time.

// Location search with debounce
let searchTimeout: ReturnType<typeof setTimeout> | undefined;

document.getElementById("locationSearch")?.addEventListener("focus", () => {
  // On mobile, scroll the search input into view above the virtual keyboard.
  // Use "center" so it sits in the visible area between the header and keyboard.
  setTimeout(() => {
    document
      .getElementById("locationSearch")
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, 300);
});

// When the virtual keyboard opens/closes on Android, the visual viewport shrinks.
// Re-scroll the focused search input into view so it isn't hidden.
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", () => {
    const searchInput = document.getElementById("locationSearch");
    if (document.activeElement === searchInput) {
      searchInput?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });
}

document.getElementById("locationSearch")?.addEventListener("input", (e: Event) => {
  clearTimeout(searchTimeout);
  const target = e.target as HTMLInputElement;
  const query = target.value.trim();

  const container = document.getElementById("searchResults");
  if (!container) return;

  if (query.length < 3) {
    clearChildren(container);
    return;
  }

  clearChildren(container);
  const loadingDiv = document.createElement("div");
  loadingDiv.className = "loading";
  const spinner = document.createElement("div");
  spinner.className = "spinner";
  loadingDiv.appendChild(spinner);
  loadingDiv.appendChild(document.createTextNode(t("search_searching") || "Searching..."));
  container.appendChild(loadingDiv);

  searchTimeout = setTimeout(() => {
    void (async () => {
      try {
        const response = (await browser.runtime.sendMessage({
          type: "GEOCODE_QUERY",
          payload: { query },
        })) as GeocodeResponse;

        displaySearchResults(response.results ?? [], (lat, lon) => {
          void setLocation(lat, lon);
        });

        // On mobile, re-scroll the search input into view after results render
        // so the keyboard doesn't end up covering it.
        const isTouchDevice = window.matchMedia("(pointer: coarse)").matches;
        if (isTouchDevice) {
          const searchInput = document.getElementById("locationSearch");
          if (searchInput && document.activeElement === searchInput) {
            requestAnimationFrame(() => {
              searchInput.scrollIntoView({ behavior: "smooth", block: "center" });
            });
          }
        }
      } catch (error: unknown) {
        console.error("Geocoding failed:", error);
        clearChildren(container);
        const errorDiv = document.createElement("div");
        errorDiv.className = "no-results";
        errorDiv.textContent = t("search_failed") || "Search failed. Please try again.";
        container.appendChild(errorDiv);
        announce(errorDiv.textContent);
      }
    })();
  }, 300);
});

// Manual coordinates
document.getElementById("setManualCoords")?.addEventListener("click", () => {
  const latInput = document.getElementById("latitudeInput") as HTMLInputElement | null;
  const lonInput = document.getElementById("longitudeInput") as HTMLInputElement | null;

  if (!latInput || !lonInput) return;

  const lat = parseFloat(latInput.value);
  const lon = parseFloat(lonInput.value);

  if (isNaN(lat) || lat < -90 || lat > 90) {
    alert(t("coords_invalidLat") || "Invalid latitude. Must be between -90 and 90.");
    return;
  }

  if (isNaN(lon) || lon < -180 || lon > 180) {
    alert(t("coords_invalidLon") || "Invalid longitude. Must be between -180 and 180.");
    return;
  }

  void setLocation(lat, lon).then(() => {
    latInput.value = "";
    lonInput.value = "";
  });
});

// VPN Sync toggle
document.getElementById("vpnSyncToggle")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLInputElement;
  if (target.checked) {
    activateVpnSyncMode();
  } else {
    void deactivateVpnSyncMode();
  }
});

// Tab switching: search / coordinates. The pair is two toggle buttons, so the
// chosen one carries aria-pressed as well as the .active look.
function setInputModePressed(pressedId: string, otherId: string): void {
  const pressed = document.getElementById(pressedId);
  const other = document.getElementById(otherId);
  pressed?.classList.add("active");
  pressed?.setAttribute("aria-pressed", "true");
  other?.classList.remove("active");
  other?.setAttribute("aria-pressed", "false");
}
document.getElementById("searchModeTab")?.addEventListener("click", () => {
  setInputModePressed("searchModeTab", "coordsModeTab");
  const searchMode = document.getElementById("searchMode");
  const coordsMode = document.getElementById("coordsMode");
  if (searchMode) searchMode.style.display = "block";
  if (coordsMode) coordsMode.style.display = "none";
});

document.getElementById("coordsModeTab")?.addEventListener("click", () => {
  setInputModePressed("coordsModeTab", "searchModeTab");
  const coordsMode = document.getElementById("coordsMode");
  const searchMode = document.getElementById("searchMode");
  if (coordsMode) coordsMode.style.display = "block";
  if (searchMode) searchMode.style.display = "none";
});

// VPN Sync / Re-sync buttons
document.getElementById("vpnSyncButton")?.addEventListener("click", () => {
  void handleVpnSync(false);
});

document.getElementById("vpnResyncButton")?.addEventListener("click", () => {
  void handleVpnSync(true);
});

// Clear location button
document.getElementById("clearLocationBtn")?.addEventListener("click", () => {
  void (async () => {
    try {
      await browser.runtime.sendMessage({ type: "CLEAR_LOCATION" });
      await loadSettings();
    } catch (error: unknown) {
      console.error("Failed to clear location:", error);
    }
  })();
});

/** Activate VPN sync mode: hide tabs and search/coords, show VPN panel, trigger sync */
function activateVpnSyncMode(): void {
  const inputModeTabs = document.getElementById("inputModeTabs");
  const searchMode = document.getElementById("searchMode");
  const coordsMode = document.getElementById("coordsMode");
  const vpnSyncMode = document.getElementById("vpnSyncMode");

  if (inputModeTabs) inputModeTabs.style.display = "none";
  if (searchMode) searchMode.style.display = "none";
  if (coordsMode) coordsMode.style.display = "none";
  if (vpnSyncMode) vpnSyncMode.style.display = "block";

  void handleVpnSync(false);
}

/** Deactivate VPN sync mode: hide VPN panel, show tabs with search as default, notify background */
async function deactivateVpnSyncMode(): Promise<void> {
  const inputModeTabs = document.getElementById("inputModeTabs");
  const searchMode = document.getElementById("searchMode");
  const coordsMode = document.getElementById("coordsMode");
  const vpnSyncMode = document.getElementById("vpnSyncMode");

  if (vpnSyncMode) vpnSyncMode.style.display = "none";
  if (inputModeTabs) inputModeTabs.style.display = "flex";
  if (searchMode) searchMode.style.display = "block";
  if (coordsMode) coordsMode.style.display = "none";

  // Reset tab active states
  setInputModePressed("searchModeTab", "coordsModeTab");

  try {
    await trackSettingsWrite(browser.runtime.sendMessage({ type: "DISABLE_VPN_SYNC" }));
  } catch {
    // Best-effort
  }

  // Reset VPN panel UI state
  const statusEl = document.getElementById("vpnSyncStatus");
  const syncBtn = document.getElementById("vpnSyncButton");
  const resyncBtn = document.getElementById("vpnResyncButton");
  const errorEl = document.getElementById("vpnSyncError");
  if (statusEl) statusEl.style.display = "none";
  if (syncBtn) syncBtn.style.display = "block";
  if (resyncBtn) resyncBtn.style.display = "none";
  if (errorEl) errorEl.style.display = "none";

  // Reload settings so the location display reflects the cleared state
  await loadSettings();
}

document.getElementById("mainTab")?.addEventListener("click", () => {
  showPopupView("main");
});

document.getElementById("filtersTab")?.addEventListener("click", () => {
  showPopupView("filters");
});

document.getElementById("detailsTab")?.addEventListener("click", () => {
  showPopupView("details");
});

// The gear and the Settings back row: Settings returns to the tab it was
// opened from (views.ts).
wireSettingsNav();

// NOTE: the old "Advanced" accordion inside the Details tab is gone. Those
// controls now live in their own Settings tab, so collapsing them behind a
// disclosure toggle would just add a click to reach what the tab is for. The
// `#advancedContent` id is retained as the section wrapper so existing styling
// and any external references keep working.

// Debug logging toggle
document.getElementById("debugLoggingToggle")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLInputElement;
  const enabled = target.checked;

  const verbositySelector = document.getElementById("verbositySelector");
  if (verbositySelector) {
    verbositySelector.style.display = enabled ? "block" : "none";
  }

  void (async () => {
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_DEBUG_LOGGING",
          payload: { enabled },
        })
      );
    } catch (error: unknown) {
      console.error("Failed to set debug logging:", error);
      target.checked = !enabled;
      if (verbositySelector) {
        verbositySelector.style.display = !enabled ? "block" : "none";
      }
    }
  })();
});

// Verbosity level dropdown
document.getElementById("verbosityLevel")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLSelectElement;
  const level = target.value;

  void (async () => {
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_VERBOSITY_LEVEL",
          payload: { level },
        })
      );
    } catch (error: unknown) {
      console.error("Failed to set verbosity level:", error);
    }
  })();
});

// Theme selector
document.getElementById("themeSelect")?.addEventListener("change", (e: Event) => {
  const target = e.target as HTMLSelectElement;
  const theme = target.value as "system" | "light" | "dark";

  applyTheme(theme);

  void (async () => {
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_THEME",
          payload: { theme },
        })
      );
    } catch (error: unknown) {
      console.error("Failed to save theme:", error);
    }
  })();
});

// Language selector — override the popup UI language independently of the
// browser. Value "" means "follow the browser" (native browser.i18n path);
// otherwise it's a supported _locales code. Applied live and persisted.
document.getElementById("languageSelect")?.addEventListener("change", (e: Event) => {
  const value = (e.target as HTMLSelectElement).value;

  void (async () => {
    // Persist first so the reload below restores the just-picked value.
    try {
      await trackSettingsWrite(
        browser.runtime.sendMessage({
          type: "SET_UI_LANGUAGE",
          payload: { language: value },
        })
      );
    } catch (error: unknown) {
      console.error("Failed to save UI language:", error);
    }

    // Swap the active catalog (or clear it for "System"), then re-translate the
    // static DOM and re-render dynamic strings via loadSettings().
    if (value) {
      await initI18n(resolveUiLocale(value, browserUiLanguage()));
    } else {
      resetI18nOverride();
    }
    applyI18n();
    // The back label has no data-i18n (it names the origin tab), so re-render it.
    renderSettingsBackLabel();
    // Keep the outbound geospoof.com links (Verify, Need help?) pointed at the
    // just-picked language's page — the effective locale mirrors the text.
    localizeWebsiteLinks(resolveUiLocale(value, browserUiLanguage()));
    await loadSettings();
  })();
});

/**
 * Populate the language picker with one option per supported locale (labelled
 * by endonym, never translated). The "System" option ships in the HTML; this
 * appends the rest from the single shared locale list. Idempotent.
 */
function populateLanguageOptions(): void {
  const select = document.getElementById("languageSelect") as HTMLSelectElement | null;
  if (!select || select.dataset.populated === "true") return;

  for (const locale of SUPPORTED_UI_LOCALES) {
    const option = document.createElement("option");
    option.value = locale.code;
    option.textContent = locale.endonym;
    select.appendChild(option);
  }
  select.dataset.populated = "true";
}

// Onboarding close
document.getElementById("closeOnboarding")?.addEventListener("click", () => {
  closeOnboarding();
});

// "Love GeoSpoof?" review prompt. It opens only when the user presses the
// footer button of that name, and asks nothing before it: no rating, no
// "are you enjoying it" step, and the same two choices for everyone. It's a
// native <dialog> opened with showModal(), so the browser handles focus
// containment, Escape and returning focus to the footer button. The CTA is a
// normal target="_blank" anchor (href set per-platform in init), so clicking
// it opens the store in a new tab; we close the dialog too.
const reviewDialog = document.getElementById("reviewDialog") as HTMLDialogElement | null;
document.getElementById("reviewLink")?.addEventListener("click", () => {
  if (reviewDialog && !reviewDialog.open) reviewDialog.showModal();
});

document.getElementById("reviewModalDismiss")?.addEventListener("click", () => {
  reviewDialog?.close();
});

document.getElementById("reviewCtaLink")?.addEventListener("click", () => {
  reviewDialog?.close();
});

// A click on the backdrop closes it, as the old scrim did. closedby="any" does
// that natively; Safari and Firefox before 141 don't have closedby, so test the
// pointer position there (modern-web-guidance `dialog`: the <dialog> is also the
// target for clicks on its own padding, so a target check isn't enough). The
// press and the release must both be outside, so a drag that ends on the
// backdrop doesn't dismiss it.
if (reviewDialog && !("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (e: PointerEvent): boolean => {
    const r = reviewDialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  reviewDialog.addEventListener("pointerdown", (e) => {
    pressedOutside = outside(e);
  });
  reviewDialog.addEventListener("pointerup", (e) => {
    if (pressedOutside && outside(e)) reviewDialog.close();
  });
}

// VPN Sync info tooltip — tap to toggle on mobile, click on desktop
document.getElementById("vpnSyncInfo")?.addEventListener("click", (e: Event) => {
  e.preventDefault();
  e.stopPropagation();
  const tooltip = document.getElementById("vpnSyncTooltip");
  const open = tooltip?.classList.toggle("visible") ?? false;
  (e.currentTarget as HTMLElement).setAttribute("aria-expanded", String(open));
});

// Dismiss tooltip when tapping elsewhere
document.addEventListener("click", (e: Event) => {
  const tooltip = document.getElementById("vpnSyncTooltip");
  const infoBtn = document.getElementById("vpnSyncInfo");
  if (tooltip && e.target !== infoBtn && !infoBtn?.contains(e.target as Node)) {
    tooltip.classList.remove("visible");
    infoBtn?.setAttribute("aria-expanded", "false");
  }
});

// WebRTC Protection ⓘ: its text for this build, and the same tap-to-toggle.
// Runs at module evaluation, before DOMContentLoaded's applyI18n() fills it in.
wireWebrtcInfo();
// Initialize
document.addEventListener("DOMContentLoaded", () => {
  document.body.classList.add("loaded");

  // Translate all [data-i18n*] nodes once the DOM is parsed. Happens
  // before loadSettings() so any text we later overwrite dynamically
  // inherits the localized copy rather than the English fallback. This first
  // pass uses the native browser-UI-locale path; if the user has a stored
  // language override, initPopupSettings() re-applies it below.
  applyI18n();

  // Localize the outbound geospoof.com links (Verify, Need help?) to match this
  // first, browser-UI-locale pass. With no stored override this is the final
  // locale; initPopupSettings() re-runs it below when an override is set
  // (idempotent — it recomputes from the stashed English href).
  localizeWebsiteLinks(resolveUiLocale(undefined, browserUiLanguage()));

  // Fill the Advanced-section language picker from the shared locale list.
  populateLanguageOptions();

  // Wire the Firefox-only "Instant timezone protection" off switch. Compiles
  // out / no-ops elsewhere.
  wireEarlyProtectionToggle();
  wireShowAddressToggle();

  // Wire the Chrome-only "Browser-level spoofing" (chrome.debugger) toggle.
  // Compiles out / no-ops elsewhere.
  wireDebuggerModeToggle();

  // Settings rows (value rows, the Pro lock) and the one-caption-per-card ⓘ
  // buttons, before the controls that use them.
  initSettingsRows();
  wireInfoButtons(document.getElementById("advancedContent"));

  // Wire the accuracy control (Advanced accordion). State is restored later in
  // loadSettings() from the stored accuracySetting.
  initAccuracyControl();

  // Wire Randomize location (its Settings row, its screen and Distance). State
  // is restored later in loadSettings() from the stored locationPrecision.
  initPrecisionControl();
  // And the "Pick a new point" cadence control under it (restored from the
  // stored precisionCadence).
  initPrecisionCadenceControl();

  // Wire the Reported Language control (Advanced accordion) and populate its
  // typeahead suggestions. State is restored later in loadSettings() from the
  // stored localeSpoofing.
  initLocaleControl();

  // Wire convenient coordinate pasting: pasting a "lat, lon" pair, a DMS string,
  // or a geohash into the manual-coordinates inputs parses it and applies the
  // location. Permission-free (uses the paste event, not clipboard.readText()).
  wireCoordinatePaste((latitude, longitude) => {
    void setLocation(latitude, longitude);
  });

  const versionLabel = document.getElementById("versionLabel");
  if (versionLabel) {
    const manifest = browser.runtime.getManifest();
    versionLabel.textContent = `v${manifest.version}`;
  }

  // Hide the coffee link on Safari (App Store guidelines prohibit external
  // payment/donation links in distributed apps).
  if (__SAFARI__) {
    const coffeeRow = document.getElementById("coffeeRow");
    if (coffeeRow) coffeeRow.style.display = "none";
  }

  // Point the "Love GeoSpoof?" modal CTA at the current platform's store
  // review flow. Reviews are our biggest growth lever, so the footer link
  // opens a short personal ask (see the click handlers above) and this button
  // deep-links straight to the right store. The HTML ships the Chromium URL
  // as the static default; override it for Safari/Firefox.
  const reviewCta = document.getElementById("reviewCtaLink") as HTMLAnchorElement | null;
  if (reviewCta) {
    if (__SAFARI__) {
      // App Store: opens the write-a-review composer directly. pt is our
      // provider token; ct=ext-popup tags this as the in-popup review prompt
      // so it shows up under Campaigns in App Store Connect → App Analytics.
      reviewCta.href =
        "https://apps.apple.com/app/apple-store/id6765719745?action=write-review&pt=128299974&ct=ext-popup";
    } else if (__FIREFOX__) {
      reviewCta.href =
        "https://addons.mozilla.org/firefox/addon/geo-spoof/reviews/?utm_source=extension&utm_medium=popup&utm_campaign=ext-popup";
    } else {
      reviewCta.href =
        "https://chromewebstore.google.com/detail/geospoof/dgdbdodafgaeifgajaajohkjjgobcgje/reviews?utm_source=extension&utm_medium=popup&utm_campaign=ext-popup";
    }
  }

  // Adjust the modal's first line per platform. The default copy speaks to the
  // desktop builds (Chromium, Firefox, and Safari on macOS); the iOS build is
  // freemium and gets its own privacy-focused variant. The Safari build ships
  // to both iOS and macOS from one bundle, so we detect iOS at runtime via the
  // user agent.
  const isIOS = __SAFARI__ && /iPhone|iPad|iPod/.test(navigator.userAgent);
  if (isIOS) {
    const body1 = document.getElementById("reviewModalBody1");
    const iosCopy = t("review_modal_body1_ios");
    if (body1 && iosCopy) body1.textContent = iosCopy;
  }

  // Footer ecosystem cross-link. Shown on every platform: the App Store is
  // where GeoSpoof Pro is bought, and Pro is what unlocks device GPS no matter
  // which desktop build drives it, so the link is relevant even to someone on
  // Windows or Linux. Its label names only the iPhone and states the outcome,
  // so it reads correctly on every host OS and needs no runtime narrowing —
  // see the rationale on the anchor in popup.html. The Proton VPN affiliate
  // slot (vpnPromoLink) stays hidden.
  void initPopupSettings();
});

/**
 * Fetch settings once, apply any stored UI-language override (re-translating
 * the static DOM into the chosen language), then hand the same settings to
 * loadSettings() so it renders dynamic strings in that language without a
 * second GET_SETTINGS round-trip.
 *
 * The common case (no override) skips the catalog fetch entirely: the earlier
 * synchronous applyI18n() already rendered the browser UI locale, so there's no
 * extra work and no flash.
 */
async function initPopupSettings(): Promise<void> {
  // A snapshot, so loadSettings() reads again if a control was changed and
  // written after this read (the user can click before the popup has loaded).
  const snapshot = await requestSettingsAfterWrites();
  const { settings } = snapshot;

  if (settings.uiLanguage) {
    await initI18n(resolveUiLocale(settings.uiLanguage, browserUiLanguage()));
    applyI18n();
    // Re-point the outbound links at the overridden language (the initial
    // DOMContentLoaded pass used the browser UI locale). Idempotent.
    localizeWebsiteLinks(resolveUiLocale(settings.uiLanguage, browserUiLanguage()));
  }

  await loadSettings(snapshot);

  // Bring back an unfinished Filters screen or editor kept for this site (S7).
  const proLocked = __SAFARI__ && settings.proFeaturesBlocked === true;
  // The tab read is passed unresolved, so the restore can tell whether the
  // user moved while it was pending.
  await restoreFiltersDraft(settings, readActiveTabUrl(), proLocked);
}
