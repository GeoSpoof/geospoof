/**
 * "Instant timezone protection" (Firefox only).
 *
 * On by default: the background registers packaged files so a page's first
 * script already sees the spoofed values (see
 * `background/bootstrap-register.ts`). This module wires the off switch and, for
 * people with large site lists, says what the memory costs: Firefox keeps the
 * lists' match patterns in every page process.
 */
import { t } from "./i18n";
import { revealSettingsGroup } from "./settings-rows";

/** Below this many patterns the cost is under 15 MB per site, and unsaid. */
export const MEMORY_NOTE_FROM = 30_000;

/** Measured at about 0.5 KB per pattern per page process (Firefox 162). */
const PATTERNS_PER_MB = 2000;

/** Show the note when the registered lists are large enough to matter. */
async function reflectMemoryNote(): Promise<void> {
  const note = document.getElementById("earlyTzMemoryNote");
  if (!note) return;
  let count = 0;
  try {
    const reply = (await browser.runtime.sendMessage({ type: "GET_EARLY_PROTECTION_COST" })) as
      { groupPatterns?: number } | undefined;
    count = reply?.groupPatterns ?? 0;
  } catch {
    /* no note */
  }
  note.hidden = count <= MEMORY_NOTE_FROM;
  if (!note.hidden) {
    note.textContent = t("earlyTz_memoryNote", [
      count.toLocaleString(),
      Math.round(count / PATTERNS_PER_MB).toLocaleString(),
    ]);
  }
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
  await reflectMemoryNote();
}

/** Attach the change handler. No-op on non-Firefox builds. */
export function wireEarlyProtectionToggle(): void {
  if (!__FIREFOX__) return;
  const toggle = document.getElementById("earlyTzToggle") as HTMLInputElement | null;
  if (!toggle) return;
  toggle.addEventListener("change", () => {
    const enabled = toggle.checked;
    void browser.runtime
      .sendMessage({ type: "SET_EARLY_PROTECTION", payload: { enabled } })
      .catch((error: unknown) => {
        console.error("Failed to set Instant timezone protection:", error);
        toggle.checked = !enabled;
      });
  });
}
