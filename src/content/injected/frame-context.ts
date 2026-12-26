/**
 * What kind of frame the injected script is running in, for the decisions that
 * depend on who made it. Pure reads of `location`, taken before any page
 * script can run in this realm.
 */

/** Protocols of documents whose content the embedding page supplies. */
import { nativeCall } from "@/shared/intrinsics";
function isOpaqueProtocol(protocol: string): boolean {
  return protocol === "data:" || protocol === "about:" || protocol === "blob:";
}

/** `location.ancestorOrigins` as an array, or null where the engine lacks it. */
function ancestorOrigins(loc: Location): string[] | null {
  try {
    const list = (loc as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
    if (!list || typeof list.length !== "number") return null;
    const out: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const origin = list.item(i);
      if (typeof origin !== "string") return null;
      out.push(origin);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * A `data:` or `srcdoc` document the page wrote itself: no ancestor with an
 * origin other than the top page's. A `data:` frame that a third-party frame
 * creates names that frame's origin among its ancestors and isn't one. Where
 * the engine has no `ancestorOrigins`, the protocol decides alone.
 */
export function isPageAuthoredOpaqueDocument(loc: Location = location): boolean {
  if (loc.protocol !== "data:" && loc.href !== "about:srcdoc") return false;
  const origins = ancestorOrigins(loc);
  if (origins === null || origins.length === 0) return true;
  const top = origins[origins.length - 1];
  for (let i = 0; i < origins.length; i++) {
    const origin = origins[i];
    if (origin !== "null" && origin !== top) return false;
  }
  return true;
}

/**
 * Whether a seed registered for the top page's origin is right for this frame
 * when Filters or per-site locations make the values depend on the top page
 * (scope `top` in `shared/seed/catalog.ts`).
 *
 * The top frame: yes. A subframe: only an opaque one (`data:`, `about:`,
 * `blob:`), which the registration matched by the origin that created it, and
 * only when every ancestor has that one origin, so the creator is the top
 * page. A `data:` frame inside a third-party frame, or nested inside another
 * opaque frame (an ancestor reads `"null"`), gets no seed: absent, never wrong.
 */
export function topScopedSeedApplies(win: Window = window): boolean {
  try {
    if (win === win.top) return true;
    const loc = win.location;
    if (!isOpaqueProtocol(loc.protocol)) return false;
    const origins = ancestorOrigins(loc);
    if (origins === null || origins.length === 0) return false;
    const first = origins[0];
    if (first === "null") return false;
    for (let i = 0; i < origins.length; i++) {
      const origin = origins[i];
      if (origin !== first) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the seeds that arrive with scope `value` (`a` any, `t` top in
 * `shared/seed/catalog.ts`) apply in this frame.
 *
 * Never under an opaque top-level document: a window from `window.open('')`,
 * `about:blank` or a `blob:` URL. The registration matches such a window by
 * its opener's origin, but the background judges the settings by the top
 * document's own URL and turns GeoSpoof off there, so a seed would switch the
 * zone back to the real one moments later. Frames inside such a window are
 * covered where they can read the top window's location; a cross-origin frame
 * inside one can't tell and follows the scope.
 */
export function seedScopeApplies(value: string, win: Window = window): boolean {
  try {
    if (isOpaqueProtocol(win.top?.location.protocol ?? "")) return false;
  } catch {
    // A cross-origin top window: an http(s) page, which the scope handles.
  }
  if (value === "a") return true;
  return value === "t" && topScopedSeedApplies(win);
}

/**
 * Whether the document's Permissions Policy forbids geolocation, so the
 * browser would refuse every request with `PERMISSION_DENIED` and answer
 * `permissions.query` with its own state. That is the case in a cross-origin,
 * `data:` or sandboxed frame without `allow="geolocation"`. Read from
 * `document.featurePolicy.allowsFeature` (Chromium); other engines don't
 * expose a policy, and this returns false there. Call before any page script
 * runs in the document's realm.
 */
export function geolocationBlockedByPolicy(doc: Document = document): boolean {
  try {
    const policy = (doc as Document & { featurePolicy?: { allowsFeature?: unknown } })
      .featurePolicy;
    if (!policy || typeof policy.allowsFeature !== "function") return false;
    return (
      nativeCall(policy.allowsFeature as (feature: string) => boolean, policy, "geolocation") ===
      false
    );
  } catch {
    return false;
  }
}

/** Whether this realm's document has an opaque origin (`data:`, sandboxed). */
export function hasOpaqueOrigin(win: Window = window): boolean {
  try {
    return win.origin === "null";
  } catch {
    return false;
  }
}
