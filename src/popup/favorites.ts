/**
 * Popup Favorites
 * UI logic for the saved favorites feature: star button, chip row, and related interactions.
 */

import type { Favorite, Location, LocationName, Settings } from "@/shared/types/settings";
import type {
  SaveFavoritePayload,
  RemoveFavoritePayload,
  RenameFavoritePayload,
  FavoriteResponse,
} from "@/shared/types/messages";
import { loadSettings } from "./settings";
import { t } from "./i18n";

// ── Module-level timer state ──────────────────────────────────────────────────

let capacityHideTimer: ReturnType<typeof setTimeout> | null = null;

// ── Pure Utility Functions ────────────────────────────────────────────────────

/**
 * Round a coordinate value to 4 decimal places.
 * Used for deduplication and active-chip matching (Requirements 10.2, 1.5).
 */
export function roundCoord(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Check whether a location matches any entry in the favorites list.
 * Comparison is performed on coordinates rounded to 4 decimal places.
 * Returns the first matching Favorite, or null if none match.
 * (Requirements 10.2, 1.5)
 */
export function isFavorite(
  location: { latitude: number; longitude: number },
  favorites: Favorite[]
): Favorite | null {
  const lat = roundCoord(location.latitude);
  const lon = roundCoord(location.longitude);
  return (
    favorites.find((f) => roundCoord(f.latitude) === lat && roundCoord(f.longitude) === lon) ?? null
  );
}

/**
 * Resolve the display text for a chip.
 * Priority order (Requirements 6.1, 6.2, 6.3):
 *   1. `label` — if non-empty after trimming
 *   2. `city`  — if non-empty
 *   3. `displayName` truncated to 20 characters, with "…" appended if truncated
 */
export function getChipDisplayText(favorite: Favorite): string {
  if (favorite.label !== null && favorite.label.trim().length > 0) {
    return favorite.label;
  }
  if (favorite.city.length > 0) {
    return favorite.city;
  }
  const name = favorite.displayName;
  if (name.length > 20) {
    return name.slice(0, 20) + "…";
  }
  return name;
}

// ── Star Button ───────────────────────────────────────────────────────────────

/**
 * Render or update the star button based on current location and favorites list.
 * Hides the button when no location is set or VPN sync is active.
 * Wires the click handler idempotently via cloneNode.
 * (Requirements 1.1, 1.2, 1.5, 9.3)
 */
export function renderStarButton(
  location: Location | null,
  favorites: Favorite[],
  vpnSyncEnabled: boolean,
  locationName: LocationName | null
): void {
  const btn = document.getElementById("starFavoriteBtn") as HTMLButtonElement | null;
  if (!btn) return;

  // Hide when no location or VPN sync is active (Req 1.2)
  if (!location || vpnSyncEnabled) {
    btn.style.display = "none";
    return;
  }

  // Show: clear inline display so CSS (`display: inline-flex`) wins.
  btn.style.display = "";

  const match = isFavorite(location, favorites);

  if (match) {
    // Saved state (Req 1.5, 9.3)
    btn.classList.add("saved");
    btn.setAttribute("aria-label", t("favorites_starAriaLabelRemove") || "Remove from favorites");
  } else {
    // Unsaved state (Req 1.5, 9.3)
    btn.classList.remove("saved");
    btn.setAttribute("aria-label", t("favorites_starAriaLabelSave") || "Save as favorite");
  }

  // Wire click handler idempotently: replace the node to remove old listeners
  const newBtn = btn.cloneNode(true) as HTMLButtonElement;
  btn.parentNode?.replaceChild(newBtn, btn);

  newBtn.addEventListener("click", () => {
    void handleStarClick(location, locationName, favorites);
  });
}

// ── Handle Star Click ─────────────────────────────────────────────────────────

/**
 * Handle star button click: save or remove the active location as a favorite.
 * (Requirements 1.3, 1.4, 7.1)
 */
export async function handleStarClick(
  location: Location,
  locationName: LocationName | null,
  favorites: Favorite[]
): Promise<void> {
  const match = isFavorite(location, favorites);

  if (match) {
    // Already a favorite — remove it (Req 1.4)
    const payload: RemoveFavoritePayload = { id: match.id };
    try {
      const response = (await browser.runtime.sendMessage({
        type: "REMOVE_FAVORITE",
        payload,
      })) as FavoriteResponse;

      if ("success" in response && response.success) {
        await loadSettings();
      } else if ("error" in response) {
        console.error("REMOVE_FAVORITE error:", response.error);
      }
    } catch (err: unknown) {
      console.error("Failed to send REMOVE_FAVORITE:", err);
    }
  } else {
    // Not a favorite — save it (Req 1.3)
    const city = locationName?.city ?? "";
    const country = locationName?.country ?? "";
    const rawDisplayName =
      locationName?.displayName ??
      `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}`;
    const displayName = rawDisplayName.slice(0, 100);

    const savePayload: SaveFavoritePayload = {
      id: Date.now().toString(),
      latitude: location.latitude,
      longitude: location.longitude,
      city,
      country,
      displayName,
      label: null,
    };

    try {
      const response = (await browser.runtime.sendMessage({
        type: "SAVE_FAVORITE",
        payload: savePayload,
      })) as FavoriteResponse;

      if ("success" in response && response.success) {
        // Req 1.3: reload to reflect saved state
        await loadSettings();
      } else if ("error" in response) {
        if (response.error === "AT_CAPACITY") {
          // Req 7.1: show inline capacity message
          showCapacityMessage();
        } else if (response.error === "STORAGE_ERROR") {
          // Log and no-op (Req 8.4)
          console.error("SAVE_FAVORITE storage error");
        }
      }
    } catch (err: unknown) {
      console.error("Failed to send SAVE_FAVORITE:", err);
    }
  }
}

// ── Capacity Message ──────────────────────────────────────────────────────────

/**
 * Show the AT_CAPACITY inline message for 3 seconds.
 * (Requirement 7.1, 7.2)
 */
export function showCapacityMessage(): void {
  const msg = document.getElementById("favoritesCapacityMsg");
  if (!msg) return;

  msg.style.display = "inline";

  // Clear any existing hide timer (Req 7.2)
  if (capacityHideTimer !== null) {
    clearTimeout(capacityHideTimer);
  }

  capacityHideTimer = setTimeout(() => {
    hideCapacityMessage();
  }, 3000);
}

/**
 * Hide the AT_CAPACITY inline message immediately.
 * (Requirement 7.3)
 */
export function hideCapacityMessage(): void {
  const msg = document.getElementById("favoritesCapacityMsg");
  if (msg) {
    msg.style.display = "none";
  }

  if (capacityHideTimer !== null) {
    clearTimeout(capacityHideTimer);
    capacityHideTimer = null;
  }
}

// ── Forward References (implemented in tasks 6.10 and 6.14) ──────────────────

/**
 * Handle chip click: set location to the favorite's coordinates.
 * (Requirements 3.5, 3.6)
 */
async function handleChipClick(favorite: Favorite): Promise<void> {
  try {
    await browser.runtime.sendMessage({
      type: "SET_LOCATION",
      payload: { latitude: favorite.latitude, longitude: favorite.longitude },
    });
    await loadSettings();
  } catch (err: unknown) {
    console.error("Failed to set location from favorite:", err);
  }
}

// ── Focus across re-renders ───────────────────────────────────────────────────

/**
 * Where keyboard focus goes after the next chip-row render. Every change
 * (activate, rename, delete) ends in loadSettings(), which rebuilds the row, so
 * without this a keyboard or screen-reader user is dropped onto <body>.
 * `id: null` means "no chip": focus the star button instead (the last
 * favorite was deleted).
 */
let pendingChipFocus: { id: string | null; menu: boolean } | null = null;

/** The chip control holding focus, if any, as a pendingChipFocus value. */
function focusedChipControl(row: HTMLElement): { id: string | null; menu: boolean } | null {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !row.contains(focused)) return null;
  const chip = focused.closest<HTMLElement>(".favorite-chip");
  if (!chip?.dataset.favoriteId) return null;
  return { id: chip.dataset.favoriteId, menu: focused.classList.contains("chip-menu-btn") };
}

function restoreChipFocus(row: HTMLElement, target: { id: string | null; menu: boolean }): void {
  const chip =
    target.id === null
      ? null
      : Array.from(row.querySelectorAll<HTMLElement>(".favorite-chip")).find(
          (el) => el.dataset.favoriteId === target.id
        );
  if (chip) {
    chip.querySelector<HTMLElement>(target.menu ? ".chip-menu-btn" : ".chip-label")?.focus();
    return;
  }
  const star = document.getElementById("starFavoriteBtn");
  if (star && star.style.display !== "none") star.focus();
}

/**
 * Handle chip remove (the menu's Delete, or the Delete key on a chip): send
 * REMOVE_FAVORITE and update DOM.
 * On success: removes chip from DOM, hides row if empty, clears capacity message.
 * With `keepFocus`, focus then moves to the next chip (or the previous one, or
 * the star button when none is left).
 * On error: chip stays in DOM (no-op).
 * (Requirements 5.3, 5.4, 5.5)
 */
async function handleChipRemove(
  favorite: Favorite,
  chipEl: HTMLElement,
  keepFocus: boolean
): Promise<void> {
  const payload: RemoveFavoritePayload = { id: favorite.id };
  const neighbor = (chipEl.nextElementSibling ??
    chipEl.previousElementSibling) as HTMLElement | null;
  try {
    const response = (await browser.runtime.sendMessage({
      type: "REMOVE_FAVORITE",
      payload,
    })) as FavoriteResponse;

    if ("success" in response && response.success) {
      // Remove chip from DOM (Req 5.3, 5.4)
      chipEl.parentNode?.removeChild(chipEl);

      // Hide wrapper if row is now empty (Req 5.4)
      const row = document.getElementById("favoritesChipRow");
      const wrapper = document.getElementById("favoritesChipWrapper");
      if (row && wrapper && row.children.length === 0) {
        wrapper.style.display = "none";
      }

      if (keepFocus) {
        pendingChipFocus = { id: neighbor?.dataset.favoriteId ?? null, menu: false };
        if (row) restoreChipFocus(row, pendingChipFocus);
      }
      // Clear any capacity message and re-render star button (Req 7.3)
      hideCapacityMessage();
      await loadSettings();
    } else if (keepFocus) {
      // On error: do nothing — chip stays in DOM (Req 5.5)
      chipEl.querySelector<HTMLElement>(".chip-label")?.focus();
    }
  } catch (err: unknown) {
    console.error("Failed to send REMOVE_FAVORITE:", err);
    // Chip stays in DOM on network/runtime error (Req 5.5)
    if (keepFocus) chipEl.querySelector<HTMLElement>(".chip-label")?.focus();
  }
}

/**
 * Rename a chip in place: the chip's button is hidden and a text input takes
 * its place (an input can't live inside a <button>). Enter or ✓ saves, Escape
 * cancels; both put focus back on the chip. Focus leaving the chip cancels.
 */
function enterRenameMode(favorite: Favorite, chipEl: HTMLElement, labelEl: HTMLElement): void {
  // Already in rename mode — don't stack inputs
  if (chipEl.querySelector(".chip-rename-input")) return;

  const currentDisplayText = getChipDisplayText(favorite);

  // ── Input ──────────────────────────────────────────────────────
  const input = document.createElement("input");
  input.className = "chip-rename-input";
  input.type = "text";
  input.value = currentDisplayText;
  input.maxLength = 50;
  input.setAttribute("aria-label", t("favorites_rename") || "Rename");

  // Size the input to exactly fit its text content using a hidden mirror span
  const mirror = document.createElement("span");
  mirror.className = "chip-rename-mirror";
  mirror.style.cssText =
    "position:absolute;visibility:hidden;white-space:pre;font-size:13px;font-weight:500;font-family:inherit;";
  document.body.appendChild(mirror);

  const syncWidth = (): void => {
    mirror.textContent = input.value || " ";
    input.style.width = `${mirror.offsetWidth + 2}px`;
  };

  syncWidth();
  input.addEventListener("input", syncWidth);

  // Clean up mirror when done
  const removeMirror = (): void => mirror.remove();

  // ── Confirm button ─────────────────────────────────────────────
  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "chip-confirm-btn";
  confirmBtn.setAttribute("aria-label", t("favorites_confirmRename") || "Confirm rename");
  confirmBtn.textContent = "✓";

  labelEl.hidden = true;
  chipEl.insertBefore(input, labelEl);

  const menuBtn = chipEl.querySelector(".chip-menu-btn");
  if (menuBtn) {
    chipEl.insertBefore(confirmBtn, menuBtn);
  } else {
    chipEl.appendChild(confirmBtn);
  }

  input.focus();
  input.select();

  let done = false;

  /** Put the chip's button back, and focus it unless focus already left the chip. */
  const finish = (refocus: boolean): void => {
    done = true;
    input.remove();
    confirmBtn.remove();
    removeMirror();
    labelEl.hidden = false;
    if (refocus) labelEl.focus();
  };

  const confirm = (): void => {
    if (done) return;
    const trimmedValue = input.value.trim();
    finish(true);
    const payload: RenameFavoritePayload = { id: favorite.id, label: trimmedValue };
    browser.runtime.sendMessage({ type: "RENAME_FAVORITE", payload }).then(
      (response) => {
        const res = response as FavoriteResponse;
        if ("success" in res && res.success) {
          void loadSettings();
        } else if ("error" in res) {
          console.error("RENAME_FAVORITE error:", res.error);
        }
      },
      (err: unknown) => {
        console.error("Failed to send RENAME_FAVORITE:", err);
      }
    );
  };

  const cancel = (refocus: boolean): void => {
    if (done) return;
    finish(refocus);
  };

  confirmBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  confirmBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    confirm();
  });

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    // Stop propagation so chip-level Delete/Backspace/Enter don't fire
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      confirm();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel(true);
    }
  });

  // Cancel only if focus leaves the chip entirely
  input.addEventListener("blur", (e: FocusEvent) => {
    const relatedTarget = e.relatedTarget as Node | null;
    if (!relatedTarget || !chipEl.contains(relatedTarget)) {
      cancel(false);
    }
  });
}

// ── Chip Menu ─────────────────────────────────────────────────────────────────

/**
 * The open ⋯ menu, if any. Its items are `role="menuitem"` buttons in a
 * `role="menu"` container (modern-web-guidance `menu`: the roles and arrow keys
 * that `focusgroup` would give, which Firefox and Safari don't have yet).
 */
let openMenu: { dropdown: HTMLElement; trigger: HTMLElement; teardown: () => void } | null = null;

/** Close the open chip menu; with `refocus`, focus goes back to its ⋯ button. */
function closeChipMenu(refocus = false): void {
  if (!openMenu) return;
  const { dropdown, trigger, teardown } = openMenu;
  openMenu = null;
  teardown();
  dropdown.remove();
  trigger.setAttribute("aria-expanded", "false");
  if (refocus) trigger.focus();
}

/**
 * Open the Rename / Delete menu for a chip and move focus to an item (`focus`
 * picks the first or last, for ArrowDown and ArrowUp on the ⋯ button).
 * Appended to document.body and positioned with fixed coords to escape
 * the overflow:auto chip row container.
 * Arrow keys, Home and End move between the items; Escape closes it and returns
 * focus to the ⋯ button; Tab closes it and moves on from the ⋯ button; a click
 * outside closes it.
 */
function openChipMenu(
  favorite: Favorite,
  chipEl: HTMLElement,
  labelEl: HTMLElement,
  menuBtn: HTMLElement,
  focus: "first" | "last" = "first"
): void {
  // Close any already-open menu first
  closeChipMenu();

  const dropdown = document.createElement("div");
  dropdown.className = "chip-dropdown";
  dropdown.setAttribute("role", "menu");
  dropdown.setAttribute("aria-label", menuBtn.getAttribute("aria-label") ?? "");

  const makeItem = (label: string, className: string, run: () => void): HTMLButtonElement => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = className;
    item.setAttribute("role", "menuitem");
    item.tabIndex = -1;
    item.textContent = label;
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      closeChipMenu();
      run();
    });
    return item;
  };

  const items = [
    makeItem(t("favorites_rename") || "Rename", "chip-dropdown-item", () =>
      enterRenameMode(favorite, chipEl, labelEl)
    ),
    makeItem(t("favorites_delete") || "Delete", "chip-dropdown-item danger", () => {
      void handleChipRemove(favorite, chipEl, true);
    }),
  ];
  for (const item of items) dropdown.appendChild(item);

  dropdown.addEventListener("keydown", (e: KeyboardEvent) => {
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (e.key === "ArrowDown") next = (current + 1) % items.length;
    else if (e.key === "ArrowUp") next = (current - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeChipMenu(true);
      return;
    } else if (e.key === "Tab") {
      // Leave from the ⋯ button, so Tab carries on to the next control and
      // Shift+Tab back to the chip, instead of off the end of <body>.
      closeChipMenu(true);
      return;
    }
    if (next === null) return;
    e.preventDefault();
    items[next]?.focus();
  });

  // Append to body so it escapes overflow:auto on the chip row
  document.body.appendChild(dropdown);

  // Position below the menu button using fixed coords
  const rect = menuBtn.getBoundingClientRect();
  dropdown.style.top = `${rect.bottom + 4}px`;
  // Align right edge of dropdown with right edge of button, clamped to viewport
  const dropWidth = 110;
  const left = Math.min(rect.right - dropWidth, window.innerWidth - dropWidth - 4);
  dropdown.style.left = `${Math.max(4, left)}px`;

  // Close on a click or focus anywhere outside the menu and its ⋯ button.
  const isOutside = (target: EventTarget | null): boolean =>
    !dropdown.contains(target as Node) && !menuBtn.contains(target as Node);
  const onOutsideClick = (e: MouseEvent): void => {
    if (isOutside(e.target)) closeChipMenu();
  };
  const onFocusIn = (e: FocusEvent): void => {
    if (isOutside(e.target)) closeChipMenu();
  };

  // Defer so the current click doesn't immediately close it
  const deferred = setTimeout(() => document.addEventListener("click", onOutsideClick), 0);
  document.addEventListener("focusin", onFocusIn);
  openMenu = {
    dropdown,
    trigger: menuBtn,
    teardown: () => {
      clearTimeout(deferred);
      document.removeEventListener("click", onOutsideClick);
      document.removeEventListener("focusin", onFocusIn);
    },
  };
  menuBtn.setAttribute("aria-expanded", "true");
  items[focus === "first" ? 0 : items.length - 1]?.focus();
}

// ── Chip Row ─────────────────────────────────────────────────────────────────

/**
 * Render the chip row from the favorites list.
 * Hides the wrapper when the list is empty; shows and populates it otherwise.
 * Applies the `active` CSS class to the chip whose coordinates match `activeLocation`.
 * Keyboard focus on a chip survives the rebuild (see pendingChipFocus).
 */
function renderChipRow(favorites: Favorite[], activeLocation: Location | null): void {
  const wrapper = document.getElementById("favoritesChipWrapper");
  const row = document.getElementById("favoritesChipRow");
  if (!row || !wrapper) return;

  // A menu open over a chip being rebuilt is stale: close it, keeping focus on
  // that chip's ⋯ button if focus was in the menu.
  const menuChip = openMenu?.dropdown.contains(document.activeElement)
    ? openMenu.trigger.closest<HTMLElement>(".favorite-chip")?.dataset.favoriteId
    : undefined;
  const refocus =
    pendingChipFocus ?? (menuChip ? { id: menuChip, menu: true } : null) ?? focusedChipControl(row);
  pendingChipFocus = null;
  closeChipMenu();

  if (favorites.length === 0) {
    wrapper.style.display = "none";
    while (row.firstChild) row.removeChild(row.firstChild);
    if (refocus) restoreChipFocus(row, refocus);
    return;
  }

  wrapper.style.display = "block";
  while (row.firstChild) row.removeChild(row.firstChild);

  const activeMatch = activeLocation ? isFavorite(activeLocation, favorites) : null;

  for (const favorite of favorites) {
    const isActive = activeMatch !== null && activeMatch.id === favorite.id;
    const chipEl = buildChip(favorite, isActive);
    row.appendChild(chipEl);
  }
  if (refocus) restoreChipFocus(row, refocus);

  // Update fade gradients based on scroll position
  const updateFades = (): void => {
    wrapper.classList.toggle("fade-left", row.scrollLeft > 4);
    wrapper.classList.toggle("fade-right", row.scrollLeft + row.clientWidth < row.scrollWidth - 4);
  };

  // Only attach the scroll listener once — guard with a data attribute
  if (!row.dataset.scrollListenerAttached) {
    row.dataset.scrollListenerAttached = "1";
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    row.addEventListener(
      "scroll",
      () => {
        row.classList.add("is-scrolling");
        updateFades();
        if (scrollTimer !== null) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          row.classList.remove("is-scrolling");
          scrollTimer = null;
        }, 600);
      },
      { passive: true }
    );
  }

  // Preserve scroll position across re-renders, update fades after layout
  requestAnimationFrame(updateFades);
}

// ── Chip Builder ──────────────────────────────────────────────────────────────

/**
 * Build a single chip element for a favorite.
 * The list item holds two buttons: the chip itself (sets the location; the
 * Delete key removes it, double-click renames it) and a ⋯ menu button with
 * Rename and Delete. Both are Tab stops; the ⋯ button is dimmed at rest and
 * shows on hover or when either button has focus.
 */
function buildChip(favorite: Favorite, isActive: boolean): HTMLElement {
  const displayText = getChipDisplayText(favorite);

  // ── Chip container ────────────────────────────────────────────────────────
  const chipEl = document.createElement("div");
  chipEl.setAttribute("role", "listitem");
  chipEl.className = isActive ? "favorite-chip active" : "favorite-chip";
  chipEl.dataset.favoriteId = favorite.id;

  chipEl.title = favorite.country;

  // ── Chip button ───────────────────────────────────────────────────────────
  const labelEl = document.createElement("button");
  labelEl.type = "button";
  labelEl.className = "chip-label";
  labelEl.textContent = displayText;
  labelEl.setAttribute(
    "aria-label",
    isActive
      ? t("favorites_chipActiveAriaLabel", [displayText]) || `${displayText}, currently active`
      : displayText
  );
  chipEl.appendChild(labelEl);

  // ── Menu button (⋯) ──────────────────────────────────────────────────────
  const menuBtn = document.createElement("button");
  menuBtn.type = "button";
  menuBtn.className = "chip-menu-btn";
  menuBtn.setAttribute(
    "aria-label",
    t("favorites_optionsAriaLabel", [displayText]) || `Options for ${displayText}`
  );
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.textContent = "···";
  chipEl.appendChild(menuBtn);

  // ── Event wiring ──────────────────────────────────────────────────────────

  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (openMenu?.trigger === menuBtn) {
      closeChipMenu(true);
    } else {
      openChipMenu(favorite, chipEl, labelEl, menuBtn);
    }
  });

  menuBtn.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    openChipMenu(favorite, chipEl, labelEl, menuBtn, e.key === "ArrowDown" ? "first" : "last");
  });

  // On the list item, so a click on the chip's padding counts too. Enter and
  // Space on the chip button arrive here as its click.
  chipEl.addEventListener("click", (e) => {
    // Don't activate location if rename input is active
    if (chipEl.querySelector(".chip-rename-input")) return;
    // Don't activate if the click was on the menu button (it has its own handler)
    if (menuBtn.contains(e.target as Node)) return;
    void handleChipClick(favorite);
  });

  chipEl.addEventListener("dblclick", () => {
    if (chipEl.querySelector(".chip-rename-input")) return;
    closeChipMenu();
    enterRenameMode(favorite, chipEl, labelEl);
  });

  labelEl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      void handleChipRemove(favorite, chipEl, true);
    }
  });

  return chipEl;
}

// ── Public Entry Point ────────────────────────────────────────────────────────

/**
 * Main entry point called from loadSettings() after settings are received.
 * Renders the star button state and the chip row.
 * (Requirements 1.1, 1.2, 1.5, 2.5)
 */
export function renderFavorites(settings: Settings): void {
  const favorites = settings.favorites ?? [];
  renderStarButton(settings.location, favorites, settings.vpnSyncEnabled, settings.locationName);
  renderChipRow(favorites, settings.location);
}
