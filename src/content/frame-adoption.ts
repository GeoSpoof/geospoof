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
 * its own page's scripts. Only the content script's own data property counts:
 * what the window's prototype chain holds (the document's named elements and
 * frames, which every world sees) is the page's, and a record that isn't one
 * the content script wrote is refused. Chromium and WebKit let a same-origin
 * frame's content script read its parent's; Firefox gives each frame its own
 * sandbox, so there nothing is found and nothing is adopted. A cross-origin
 * parent throws, and nothing is adopted. An opener is never read: a pop-up is
 * judged by its own page.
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

/** The fields a published payload always has; adoption checks them first. */
export interface AdoptablePayload {
  enabled: boolean;
}
/**
 * The payload this subframe's parent applied, or null: in a top frame, under
 * a cross-origin parent, in Firefox, before the parent had any, or when what
 * the parent's window holds under {@link ADOPT_KEY} isn't a record
 * {@link publishApplied} wrote (an own data property holding an object with a
 * usable revision and a payload whose `enabled` is a boolean).
 */
export function parentDelivery<T extends AdoptablePayload>(win: Window): AppliedDelivery<T> | null {
  try {
    const parent = win.parent;
    if (!parent || parent === win) return null;
    // Own only: named access to the document's elements and frames resolves
    // through the window's prototype chain, in every world.
    const desc = Object.getOwnPropertyDescriptor(parent, ADOPT_KEY);
    if (!desc || !("value" in desc)) return null;
    const applied: unknown = desc.value;
    if (!isRecord(applied)) return null;
    const revision = ownValue(applied, "revision");
    const settings = ownValue(applied, "settings");
    if (readRevision(revision) === undefined) return null;
    if (!isRecord(settings) || typeof ownValue(settings, "enabled") !== "boolean") {
      return null;
    }
    return { settings: settings as unknown as T, revision };
  } catch {
    return null;
  }
}
/**
 * Whether `value` is an object. Not compared with this realm's
 * `Object.prototype`: the parent's record was built in the parent's realm.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
/** `key`'s value when it's an own data property of `record`, else undefined. */
function ownValue(record: object, key: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(record, key);
  return desc && "value" in desc ? desc.value : undefined;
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
 * them. Nothing for a payload with protection off. A part not in the shape
 * the background sends is left out rather than read, so this never throws.
 */
export function seedMessagesFor(settings: SeedablePayload): string[] {
  if (settings.enabled !== true) return [];
  const out = ["s:a"];
  const zone: unknown = settings.timezone;
  if (isRecord(zone) && typeof zone.identifier === "string" && zone.identifier) {
    out.push(`z:${zone.identifier}`);
  }
  const locale: unknown = settings.locale;
  if (isRecord(locale) && typeof locale.tag === "string" && locale.tag) {
    const languages: unknown = locale.languages;
    if (Array.isArray(languages) && languages.every((l) => typeof l === "string")) {
      out.push(`l:${locale.tag}|${languages.join(",")}`);
    }
  }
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
