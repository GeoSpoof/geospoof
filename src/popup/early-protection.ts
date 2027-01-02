/**
 * "Instant timezone protection" (Firefox only).
 *
 * On by default: the background registers packaged files so a page's first
 * script already sees the spoofed values (see
 * `background/bootstrap-register.ts`). This module wires the off switch and,
 * for people with large site groups or lists, says what the memory costs, or
 * that they are past what it covers: Firefox keeps the lists' match patterns in
 * every page process.
 */
import { t } from "./i18n";
import { revealSettingsGroup } from "./settings-rows";
import { trackSettingsWrite } from "./settings";

/** Below this many patterns the cost is under 15 MB per site, and unsaid. */
export const MEMORY_NOTE_FROM = 30_000;

/** Measured at about 0.5 KB per pattern per page process (Firefox 162). */
const PATTERNS_PER_MB = 2000;

/**
 * Say what large site groups and lists cost in memory, or, past what the
 * background registers, that the pages they decide go without the early values.
 */
async function reflectGroupsNote(): Promise<void> {
  const note = document.getElementById("earlyTzGroupsNote");
  if (!note) return;
  let count = 0;
  let limit = 0;
  try {
    const reply = (await browser.runtime.sendMessage({ type: "GET_EARLY_PROTECTION_COST" })) as
      { groupPatterns?: number; limit?: number } | undefined;
    count = reply?.groupPatterns ?? 0;
    limit = reply?.limit ?? 0;
  } catch {
    /* no note */
  }
  note.hidden = limit <= 0 || count <= MEMORY_NOTE_FROM;
  if (note.hidden) return;
  note.textContent =
    count > limit
      ? t("earlyTz_groupsTooLarge", [count.toLocaleString(), limit.toLocaleString()])
      : t("earlyTz_memoryNote", [
          count.toLocaleString(),
          Math.round(count / PATTERNS_PER_MB).toLocaleString(),
        ]);
}

/** Show the row (Firefox only) with the stored setting. No-op elsewhere. */
export async function reflectEarlyProtectionState(enabled: boolean): Promise<void> {
  if (!__FIREFOX__) return;
  const row = document.getElementById("earlyTzRow");
  const toggle = document.getElementById("earlyTzToggle") as HTMLInputElement | null;
  if (!row || !toggle) return;
  row.style.display = "";
  revealSettingsGroup("settingsAdvancedGroup");
  toggle.checked = enabled;
  await reflectGroupsNote();
}

/** Attach the change handler. No-op on non-Firefox builds. */
export function wireEarlyProtectionToggle(): void {
  if (!__FIREFOX__) return;
  const toggle = document.getElementById("earlyTzToggle") as HTMLInputElement | null;
  if (!toggle) return;
  toggle.addEventListener("change", () => {
    const enabled = toggle.checked;
    void trackSettingsWrite(
      browser.runtime.sendMessage({ type: "SET_EARLY_PROTECTION", payload: { enabled } })
    ).catch((error: unknown) => {
      console.error("Failed to set Instant timezone protection:", error);
      toggle.checked = !enabled;
    });
  });
}
