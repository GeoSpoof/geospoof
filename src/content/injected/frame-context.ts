/**
 * What kind of frame the injected script is running in, for the decisions that
 * depend on who made it. Pure reads of `location`, taken before any page
 * script can run in this realm.
 */

/** Protocols of documents whose content the embedding page supplies. */
import { nativeCall, stringStartsWith } from "@/shared/intrinsics";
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
      // Firefox lists an opaque ancestor as `moz-nullprincipal:{…}?<creator>`
      // where Chromium lists `"null"`. Read both as opaque.
      out.push(stringStartsWith(origin, "moz-nullprincipal:") ? "null" : origin);
    }
    return out;
  } catch {
    return null;
  }
}

/** Whether every ancestor is the top page's origin or opaque (`"null"`). */
function ancestorsAreThePage(origins: readonly string[]): boolean {
  const top = origins[origins.length - 1];
  for (let i = 0; i < origins.length; i++) {
    const origin = origins[i];
    if (origin !== "null" && origin !== top) return false;
  }
  return true;
}

/**
 * A document the page wrote itself that is cross-origin to the top only because
 * it's opaque, so its workers would keep the real zone (issue #295 and its
 * verification, P8):
 *   - `data:` and `srcdoc` documents;
 *   - `blob:` documents (one a `data:` frame made, whose origin is opaque);
 *   - `about:blank` with an opaque origin (one a `data:` frame wrote into);
 *   - an http(s) document of the top page's own origin that the browser
 *     sandboxed (CSP `sandbox`, or a sandboxed frame of the page's own URL).
 * In each case no ancestor may have an origin other than the top page's: a
 * third-party frame's own opaque children are left alone, as the frame is.
 * Where the engine has no `ancestorOrigins`, the first three are decided by
 * the protocol alone and the last isn't accepted.
 */
export function isPageAuthoredOpaqueDocument(
  loc: Location = location,
  win: Window = window
): boolean {
  const origins = ancestorOrigins(loc);
  const protocol = loc.protocol;
  if (protocol === "http:" || protocol === "https:") {
    if (!hasOpaqueOrigin(win) || origins === null || origins.length === 0) return false;
    return loc.origin === origins[origins.length - 1] && ancestorsAreThePage(origins);
  }
  const opaque =
    protocol === "data:" ||
    protocol === "blob:" ||
    loc.href === "about:srcdoc" ||
    (protocol === "about:" && hasOpaqueOrigin(win));
  if (!opaque) return false;
  if (origins === null || origins.length === 0) return true;
  return ancestorsAreThePage(origins);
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
 *
 * Firefox before 148 has no `location.ancestorOrigins`. There a frame of the
 * top page's own origin (its `self.origin` isn't `"null"` and equals
 * `top.location.origin`, which reads only when the two can script each other)
 * gets the seed: a registration matches such a frame by the origin that made
 * it, which is its own, and the seed registered for the top page's origin
 * carries the values its settings will have (a subframe's settings follow
 * its top page). Only `top` is read, which a page can't replace, and never
 * `parent`, which it can: a frame's ancestors in between don't change which
 * seed is right.
 */
export function topScopedSeedApplies(win: Window = window): boolean {
  try {
    if (win === win.top) return true;
    const loc = win.location;
    if (!isOpaqueProtocol(loc.protocol)) return false;
    const origins = ancestorOrigins(loc);
    if (origins === null) {
      const own = win.origin;
      if (own === "null") return false;
      return win.top !== null && win.top.location.origin === own;
    }
    if (origins.length === 0) return false;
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
 * Never under an `about:` or `data:` top-level document. The registration
 * matches such a window by its opener's origin, but the background judges the
 * settings by the top document's own URL and turns GeoSpoof off there, so a
 * seed would switch the zone back to the real one moments later. (A window from
 * `window.open('')` still gets its opener's overrides, `window-open.ts`.) Frames inside such a window are
 * covered where they can read the top window's location; a cross-origin frame
 * inside one can't tell and follows the scope.
 */
export function seedScopeApplies(value: string, win: Window = window): boolean {
  try {
    const top = win.top?.location;
    // A blob: page made by a site follows that site's settings, and so does a
    // top-level about: window (a pop-up), which has the origin of the page
    // that made it (`pageUrlForScope`).
    const site = (origin: unknown): boolean =>
      typeof origin === "string" &&
      (stringStartsWith(origin, "http:") || stringStartsWith(origin, "https:"));
    const siteBlob = top?.protocol === "blob:" && site(top.origin);
    const siteAbout = top?.protocol === "about:" && site(win.top?.origin);
    if (!siteBlob && !siteAbout && isOpaqueProtocol(top?.protocol ?? "")) return false;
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
