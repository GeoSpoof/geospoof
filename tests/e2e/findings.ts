/**
 * Differences from native Chromium that this suite found and that aren't
 * documented Known Limitations. Each is a real detection vector, recorded here
 * so the suite stays green while it's open and turns red the moment it's fixed
 * (the check asserts the difference is still there), at which point the entry
 * should be deleted.
 *
 * Keys are `"<realm>: <probe key>"`, as printed in a failing run. A shape key
 * not listed here must match native exactly.
 */

export interface Finding {
  summary: string;
  /** `"<realm label>": [probe keys]` that differ from native because of this finding. */
  shapeKeys: Record<string, string[]>;
}

/**
 * Open findings. F1–F8, found when the suite was added (2026-12-01), were
 * fixed on 2026-12-03 and their checks now assert the native shape; their
 * history is in `docs/API.md` ("Real-browser comparison (Chromium)").
 */
export const FINDINGS: Record<string, Finding> = {};
/** The finding ids whose shape keys include `"<realm>: <key>"`. */
export function findingsFor(realm: string, key: string): string[] {
  return Object.entries(FINDINGS)
    .filter(([, f]) => f.shapeKeys[realm]?.includes(key))
    .map(([id]) => id);
}
