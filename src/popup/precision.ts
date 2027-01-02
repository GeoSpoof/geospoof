/**
 * Popup "Randomize location" (Settings screen, WHAT SITES SEE).
 *
 * The Location card has one value row, "Randomize location ›", whose value
 * sums up both settings ("Off", "2 km", "2 km · Hourly"). It opens a screen of
 * its own, inside the Settings view, with the house nav bar ("‹ Settings"):
 *
 *   - DISTANCE: a checkmark list (native radios) that maps onto the
 *     {@link LocationPrecision} model:
 *       - "Off (exact)" → { mode: "exact" }                    (default)
 *       - "Within 100 m" … "Within 10 km", the seven stops in
 *         {@link RANDOMIZE_DISTANCES_M} → { mode: "approximate", radiusMeters }
 *     The radios' values are the metres. Their labels are written here, in the
 *     user's units: feet and miles when the system timezone is in the US,
 *     Liberia or Myanmar, metres and kilometres elsewhere. The stored value is
 *     always metres. A stored radius that isn't a stop checks the nearest stop
 *     and is never rewritten. A choice persists via `SET_PRECISION`; the
 *     background applies the offset to every page-bound payload.
 *   - NEW POINT: the "Pick a new point" picker (Never / Each browser session /
 *     Every hour / Every day), persisted via `SET_PRECISION_CADENCE`. It shows
 *     only when Distance isn't Off; hiding it never changes the stored cadence.
 *   - one caption.
 *
 * This is distinct from Location Accuracy: precision moves the reported point
 * within a radius; accuracy sets the reported uncertainty number.
 *
 * Behind the Pro lock (Safari on iOS without Pro) the row is locked: it stays
 * a Tab stop (`aria-disabled`), shows Off with a 🔒, is described by the
 * Settings screen's one Pro note, and doesn't open. The background
 * independently forces `exact` for a non-Pro user, so this is UI clarity only.
 *
 * The screen's back row and Escape return to the Settings root with focus on
 * the row. Leaving Settings resets to the root ({@link resetRandomizeScreen}).
 *
 * The pure helpers are exported so they can be unit-tested without a DOM.
 */

import type { LocationPrecision, PrecisionCadence } from "@/shared/types/settings";
import type {
  Message,
  SetPrecisionCadencePayload,
  SetPrecisionPayload,
} from "@/shared/types/messages";
import { validatePrecisionCadence } from "@/shared/precision/cadence";
import {
  RANDOMIZE_DISTANCES_M,
  distanceDisplay,
  nearestRandomizeDistance,
  unitsForTimeZone,
  type DistanceDisplay,
  type DistanceUnits,
  type RandomizeDistanceM,
} from "@/shared/precision/distances";
import { t, uiLocale } from "./i18n";
import { fitNavBar, wireButtonRow } from "./filters-nav";
import { SETTINGS_PRO_NOTE_ID, syncValueRow } from "./settings-rows";
import { trackSettingsWrite } from "./settings";

/**
 * The Distance options: Off, or a stop in metres. A stop's radio has the metres
 * as its `value` in popup.html.
 */
export type PrecisionOption = "exact" | RandomizeDistanceM;

/** Map a Distance option onto a {@link LocationPrecision}. */
export function optionToLocationPrecision(option: PrecisionOption): LocationPrecision {
  if (option === "exact") {
    return { mode: "exact" };
  }
  return { mode: "approximate", radiusMeters: option };
}

/**
 * Reverse mapping used to restore the control from a stored
 * {@link LocationPrecision}: `exact` (or anything unrecognized) → "exact"; an
 * approximate setting maps to the stop nearest the stored `radiusMeters`
 * ({@link nearestRandomizeDistance}), so a hand-edited or older value still
 * checks a sensible option. Nothing is written back.
 */
export function locationPrecisionToOption(
  setting: LocationPrecision | undefined | null
): PrecisionOption {
  if (!setting || setting.mode !== "approximate") {
    return "exact";
  }
  return nearestRandomizeDistance(setting.radiusMeters);
}

/** Units forced by a test; `null` reads the system timezone. */
let unitsOverride: DistanceUnits | null = null;

/**
 * The units distances are shown in, from the real system timezone. The popup
 * is an extension page, so GeoSpoof's timezone spoof never reaches it.
 */
export function currentUnits(): DistanceUnits {
  if (unitsOverride) return unitsOverride;
  let zone: string | undefined;
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    zone = undefined;
  }
  return unitsForTimeZone(zone);
}

/** The catalog key for a distance alone ("500 m", "330 ft"), by stop and units. */
function distanceKey(meters: RandomizeDistanceM, units: DistanceUnits): string {
  const stop = meters < 1000 ? `${meters}m` : `${meters / 1000}km`;
  return units === "imperial" ? `randomize_value_${stop}_imperial` : `randomize_value_${stop}`;
}

const FALLBACK_SYMBOL: Record<DistanceDisplay["unit"], string> = {
  meter: "m",
  kilometer: "km",
  foot: "ft",
  mile: "mi",
};

/** A distance alone, in the user's units and language ("500 m", "0,3 mi"). */
export function distanceLabel(meters: RandomizeDistanceM, units: DistanceUnits): string {
  const fallback = () => {
    const { value, unit } = distanceDisplay(meters, units);
    return `${value} ${FALLBACK_SYMBOL[unit]}`;
  };
  return t(distanceKey(meters, units)) || fallback();
}

/**
 * A distance as a screen reader should speak it, with the unit written out
 * ("330 feet", "2 kilometers"), in the popup's language. Falls back to the
 * short label where `Intl` can't format the unit.
 */
export function spokenDistance(meters: RandomizeDistanceM, units: DistanceUnits): string {
  const { value, unit } = distanceDisplay(meters, units);
  try {
    return new Intl.NumberFormat(uiLocale() || undefined, {
      style: "unit",
      unit,
      unitDisplay: "long",
    }).format(value);
  } catch {
    return distanceLabel(meters, units);
  }
}

/** "Within 500 m", from the localized template. */
function withinLabel(distance: string): string {
  return t("randomize_distance_within", [distance]) || `Within ${distance}`;
}

/** The short value-row words, with English fallbacks. */
const SUMMARY_WORDS: Record<string, { key: string; fallback: string }> = {
  exact: { key: "randomize_value_off", fallback: "Off" },
  session: { key: "randomize_value_session", fallback: "Each session" },
  hour: { key: "randomize_value_hour", fallback: "Hourly" },
  day: { key: "randomize_value_day", fallback: "Daily" },
};

function word(id: string): string {
  const { key, fallback } = SUMMARY_WORDS[id];
  return t(key) || fallback;
}

/**
 * The root row's value: "Off" for Exact (or under the Pro lock), else the
 * distance in the given units, then " · " and the cadence unless it's Never
 * ("2 km · Hourly", "330 ft").
 */
export function randomizeSummary(
  option: PrecisionOption,
  cadence: PrecisionCadence,
  proLocked = false,
  units: DistanceUnits = currentUnits()
): string {
  if (proLocked || option === "exact") return word("exact");
  const distance = distanceLabel(option, units);
  return cadence === "never" ? distance : `${distance} · ${word(cadence)}`;
}

/**
 * {@link randomizeSummary} as a screen reader should speak it: the unit written
 * out, and ", " for " · ", which screen readers usually skip ("330 feet, Daily").
 */
export function randomizeSpokenSummary(
  option: PrecisionOption,
  cadence: PrecisionCadence,
  proLocked = false,
  units: DistanceUnits = currentUnits()
): string {
  if (proLocked || option === "exact") return word("exact");
  const distance = spokenDistance(option, units);
  return cadence === "never" ? distance : `${distance}, ${word(cadence)}`;
}

/**
 * Pure visibility rule for the NEW POINT section: it shows only for an
 * approximate option outside the Pro lock.
 */
export function cadenceUiState(
  option: PrecisionOption,
  proLocked: boolean
): { rowVisible: boolean } {
  return { rowVisible: !proLocked && option !== "exact" };
}

// ── DOM ──────────────────────────────────────────────────────────────────────

const el = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;

function distanceRadios(): HTMLInputElement[] {
  return Array.from(
    document.querySelectorAll<HTMLInputElement>('input[type="radio"][name="randomizeDistance"]')
  );
}

/** The option a radio stands for: "exact", or a stop from its metres value. */
function radioOption(radio: HTMLInputElement): PrecisionOption | null {
  if (radio.value === "exact") return "exact";
  const meters = Number(radio.value);
  return (RANDOMIZE_DISTANCES_M as readonly number[]).includes(meters)
    ? (meters as RandomizeDistanceM)
    : null;
}

/** The checked Distance option ("exact" when none is checked). */
function selectedOption(): PrecisionOption {
  const checked = distanceRadios().find((radio) => radio.checked);
  return (checked && radioOption(checked)) ?? "exact";
}

function selectOption(option: PrecisionOption): void {
  for (const radio of distanceRadios()) radio.checked = radio.value === String(option);
}

/**
 * Write each distance radio's label ("Within 330 ft") in the current units and
 * language. Off keeps its `data-i18n` label.
 *
 * The visible label is the radio's accessible name, word for word, so a
 * voice-control user can say what they see (WCAG 2.5.3 Label in Name). The
 * spoken form ("330 feet") goes in the radio's description instead, from its
 * hidden `randomizeDistanceDesc<metres>` span, only where it differs from the
 * shown distance: a description repeating the label adds nothing.
 */
export function renderDistanceLabels(units: DistanceUnits = currentUnits()): void {
  for (const radio of distanceRadios()) {
    const option = radioOption(radio);
    if (option === null || option === "exact") continue;
    const shown = distanceLabel(option, units);
    const label = radio.closest("label")?.querySelector(".check-row-label");
    if (label) label.textContent = withinLabel(shown);
    const descId = `randomizeDistanceDesc${option}`;
    const desc = el(descId);
    const spoken = spokenDistance(option, units);
    if (desc && spoken !== shown) {
      desc.textContent = spoken;
      radio.setAttribute("aria-describedby", descId);
    } else {
      if (desc) desc.textContent = "";
      radio.removeAttribute("aria-describedby");
    }
  }
}

function getCadenceSelect(): HTMLSelectElement | null {
  return el<HTMLSelectElement>("precisionCadenceSelect");
}

/** Pro lock, set on restore. */
let proLock = false;

/** Write the summary into the root row, and its spoken form into the row's description. */
function renderRow(): void {
  const cadence = validatePrecisionCadence(getCadenceSelect()?.value);
  const option = selectedOption();
  const units = currentUnits();
  const value = el("randomizeValue");
  if (value) value.textContent = randomizeSummary(option, cadence, proLock, units);
  const desc = el("randomizeRowDesc");
  if (desc) desc.textContent = randomizeSpokenSummary(option, cadence, proLock, units);

  const row = el("randomizeRow");
  if (!row) return;
  if (proLock) {
    row.setAttribute("aria-disabled", "true");
    row.setAttribute("aria-describedby", `randomizeRowDesc ${SETTINGS_PRO_NOTE_ID}`);
    row.classList.add("is-locked");
  } else {
    row.removeAttribute("aria-disabled");
    row.setAttribute("aria-describedby", "randomizeRowDesc");
    row.classList.remove("is-locked");
  }
}

/**
 * Apply {@link cadenceUiState} to the DOM from the checked Distance option and
 * the Pro lock, and refresh the root row.
 */
export function syncPrecisionCadenceUi(): void {
  const select = getCadenceSelect();
  const group = el("randomizeNewPointGroup");
  if (select && group) {
    group.hidden = !cadenceUiState(selectedOption(), proLock).rowVisible;
    select.disabled = proLock;
  }
  renderRow();
}

// ── The Randomize location screen ────────────────────────────────────────────

function isScreenOpen(): boolean {
  const screen = el("randomizeScreen");
  return !!screen && !screen.hidden;
}

function showScreen(open: boolean): void {
  const screen = el("randomizeScreen");
  const navBar = el("settingsNavBar");
  const content = el("advancedContent");
  if (!screen || !navBar || !content) return;
  screen.hidden = !open;
  navBar.hidden = open;
  content.hidden = open;
}

/** Open the screen, scrolled to the top, with focus on its title. */
export function openRandomizeScreen(): void {
  if (proLock) return;
  showScreen(true);
  const container = document.querySelector<HTMLElement>(".popup-container");
  if (container) container.scrollTop = 0;
  const bar = el("randomizeScreen")?.querySelector<HTMLElement>(".nav-bar");
  if (bar) fitNavBar(bar);
  el("randomizeTitle")?.focus();
}

/** Back to the Settings root, with focus on the row that opened the screen. */
export function closeRandomizeScreen(): void {
  if (!isScreenOpen()) return;
  showScreen(false);
  el("randomizeRow")?.focus();
}

/** Show the Settings root without moving focus (leaving Settings). */
export function resetRandomizeScreen(): void {
  if (isScreenOpen()) showScreen(false);
}

/** Persist a LocationPrecision via the background. */
async function sendPrecision(precision: LocationPrecision): Promise<void> {
  const message: Message<SetPrecisionPayload> = {
    type: "SET_PRECISION",
    payload: { precision },
  };
  try {
    await trackSettingsWrite(browser.runtime.sendMessage(message));
  } catch (error: unknown) {
    console.error("Failed to set location precision:", error);
  }
}

function handleDistanceChange(): void {
  // Show or hide NEW POINT before the round-trip, so it tracks the choice
  // synchronously.
  syncPrecisionCadenceUi();
  void sendPrecision(optionToLocationPrecision(selectedOption()));
}

/**
 * Wire the root row, the screen's back row and Escape, and the Distance
 * radios. Idempotent: guarded by a data flag so repeated calls (the markup is
 * static) don't stack listeners.
 */
export function initPrecisionControl(): void {
  const row = el("randomizeRow");
  if (!row || row.dataset.wired === "1") return;
  row.dataset.wired = "1";

  // Inert while aria-disabled (the Pro lock).
  wireButtonRow(row, openRandomizeScreen);

  el("randomizeBack")?.addEventListener("click", closeRandomizeScreen);
  el("randomizeScreen")?.addEventListener("keydown", (e: KeyboardEvent) => {
    // A select's own Escape (closing its menu) never reaches the page.
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    closeRandomizeScreen();
  });

  for (const radio of distanceRadios()) {
    radio.addEventListener("change", handleDistanceChange);
  }
  renderDistanceLabels();
}

/**
 * Restore the Distance choice from a stored {@link LocationPrecision}. Called
 * from `loadSettings` each time settings are (re)loaded; only sets the
 * value/lock state, never persists.
 *
 * `proLocked` (iOS Safari non-Pro) checks Off, matching what the background
 * enforces, locks the root row, and closes the screen if it's open.
 */
export function restorePrecisionControl(
  setting: LocationPrecision | undefined | null,
  proLocked = false
): void {
  proLock = proLocked;
  // Labels follow the UI language, which `loadSettings` may just have changed.
  renderDistanceLabels();
  selectOption(proLocked ? "exact" : locationPrecisionToOption(setting));
  if (proLocked && isScreenOpen()) closeRandomizeScreen();
  syncPrecisionCadenceUi();
}

// ── Cadence ("Pick a new point") ─────────────────────────────────────────────

/** Persist a cadence via the background. */
async function sendPrecisionCadence(cadence: PrecisionCadence): Promise<void> {
  const message: Message<SetPrecisionCadencePayload> = {
    type: "SET_PRECISION_CADENCE",
    payload: { cadence },
  };
  try {
    await trackSettingsWrite(browser.runtime.sendMessage(message));
  } catch (error: unknown) {
    console.error("Failed to set location precision cadence:", error);
  }
}

function handleCadenceChange(): void {
  const select = getCadenceSelect();
  if (!select) return;
  syncValueRow(select);
  syncPrecisionCadenceUi();
  void sendPrecisionCadence(validatePrecisionCadence(select.value));
}

/**
 * Wire the cadence control's change listener. Idempotent, like
 * {@link initPrecisionControl}.
 */
export function initPrecisionCadenceControl(): void {
  const select = getCadenceSelect();
  if (!select || select.dataset.wired === "1") return;
  select.dataset.wired = "1";
  select.addEventListener("change", handleCadenceChange);
}

/**
 * Restore the cadence control from the stored value. Call after
 * {@link restorePrecisionControl}, since NEW POINT's visibility and the root
 * row's value depend on the Distance choice. Only sets value/visibility/lock
 * state, never persists.
 */
export function restorePrecisionCadenceControl(cadence: unknown, proLocked = false): void {
  const select = getCadenceSelect();
  if (!select) return;
  proLock = proLocked;
  select.value = validatePrecisionCadence(cadence);
  syncValueRow(select);
  syncPrecisionCadenceUi();
}

/** Test hook: forget the Pro lock and any forced units. */
export function __resetPrecisionForTest(): void {
  proLock = false;
  unitsOverride = null;
}

/** Test hook: show distances in these units, whatever the system timezone. */
export function __setDistanceUnitsForTest(units: DistanceUnits | null): void {
  unitsOverride = units;
}
