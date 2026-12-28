/**
 * Adoption: a subframe's content script starts with the settings its parent
 * frame already applied.
 *
 * A frame's settings normally arrive by `GET_SETTINGS`, a round trip that
 * lands after the frame's first scripts have run. A subframe's settings follow
 * its tab's top page, so the payload its same-origin parent already applied is
 * the one `GET_SETTINGS` will return. The content script keeps the newest
 * payload it applied on its isolated-world `window` under {@link ADOPT_KEY},
 * and a subframe reads its parent's there at `document_start`, before any of
 * its own page's scripts. The isolated world belongs to the extension: a page
 * can't read or write it. Chromium and WebKit let a same-origin frame's
 * content script read its parent's; Firefox gives each frame its own sandbox,
 * so there `undefined` comes back and nothing is adopted. A cross-origin parent
 * throws, and nothing is adopted. An opener is never read: a pop-up is judged
 * by its own page.
 *
 * `GET_SETTINGS` is still sent, and the revision ordering keeps the newer of
 * the two, except while Chrome prerenders the page (see
 * {@link heldByPrerenderAdoption}).
 */
import { readRevision } from "@/shared/settings-revision";

/** Where the content script keeps the newest payload it applied. */
export const ADOPT_KEY = "__gsApplied";

/** A payload as applied, with the settings revision it was built from. */
export interface AppliedDelivery<T> {
  settings: T;
  revision: unknown;
}

/** Keep `settings` (the newest applied) where this frame's subframes can adopt it. */
export function publishApplied<T>(win: Window, settings: T, revision: unknown): void {
  (win as unknown as Record<string, unknown>)[ADOPT_KEY] = { settings, revision };
}

/**
 * The payload this subframe's parent applied, or null: in a top frame, under
 * a cross-origin parent, in Firefox, or before the parent had any.
 */
export function parentDelivery<T>(win: Window): AppliedDelivery<T> | null {
  try {
    const parent = win.parent;
    if (!parent || parent === win) return null;
    const applied = (parent as unknown as Record<string, unknown>)[ADOPT_KEY] as
      AppliedDelivery<T> | undefined;
    if (!applied || typeof applied !== "object" || !applied.settings) return null;
    return applied;
  } catch {
    return null;
  }
}

/** The parts of a payload the seed messages carry. */
export interface SeedablePayload {
  enabled: boolean;
  timezone: { identifier: string } | null;
  locale?: { tag: string; languages: readonly string[] } | null;
  webrtcProtection?: boolean;
}

/**
 * The adopted payload as seed messages (the format of `seedMessage` in
 * `shared/seed/catalog.ts`, kept here so the content script doesn't carry the
 * catalog): scope "any", then the zone, the Reported Language and WebRTC
 * Protection where the payload has them. The settings channel hands a payload
 * over in a microtask, after the insertion that created the frame has
 * returned; the seed channel applies synchronously before the document's
 * first script, so page code that runs inside the insertion already reads
 * them. Nothing for a payload with protection off.
 */
export function seedMessagesFor(settings: SeedablePayload): string[] {
  if (!settings.enabled) return [];
  const out = ["s:a"];
  if (settings.timezone) out.push(`z:${settings.timezone.identifier}`);
  if (settings.locale) out.push(`l:${settings.locale.tag}|${settings.locale.languages.join(",")}`);
  if (settings.webrtcProtection === true) out.push("w:1");
  return out;
}

/**
 * Whether to drop a reply or push of `revision` because this subframe adopted
 * a payload of revision `held` while the page was prerendering.
 *
 * While Chrome prerenders a page, the top document is judged by its own URL
 * and its subframes by the page being left (Known Limitation 14). An adopted
 * payload came from the prerendered top page's own judgement, so a reply or
 * push of the same or an older revision, judged by the page being left, is
 * dropped until `prerenderingchange`, when the frame asks again. A newer
 * revision is a settings change made during the prerender, and applies.
 * `held` is null when nothing was adopted while prerendering.
 */
export function heldByPrerenderAdoption(held: number | null, revision: unknown): boolean {
  if (held === null) return false;
  const r = readRevision(revision);
  return r === undefined || r <= held;
}
