/**
 * Which realms the parent patches.
 *
 * A frame's own content scripts install GeoSpoof's overrides wherever the
 * browser runs them, so the realm the parent reaches (a frame, an opened
 * window, an `<object>` window) may already have its own layer, with or
 * without its settings yet. The parent's layer computes local time from its
 * own closure (see `date-constructor.ts`), so patching over any layer is
 * single. The parent patches every realm it reaches, even one whose own layer
 * already spoofs: only then are the realm's functions the parent's own, which
 * the parent's `Function.prototype.toString` masks. A frame layer's functions
 * read through the top's `toString` would otherwise print their source.
 *
 * Decided once per document, the key a page can't forge (`Window`'s
 * `document` is unforgeable). Every navigation gives a frame a new document,
 * including the one where the browser keeps the frame's window for it (a
 * frame's first document after its initial `about:blank`, same origin). The
 * new document's own scripts then install over the parent's earlier patch in
 * that same window, so the parent patches it again when it next reaches it.
 */
import { NativeWeakSet, weakSetAdd, weakSetHas } from "@/shared/intrinsics";

/** Documents patched already. */
const decided = new NativeWeakSet<object>();

/** The key: the window's current document, or null (cross-origin, gone). */
export function realmKey(win: Window): object | null {
  try {
    const doc: unknown = win.document;
    return doc !== null && typeof doc === "object" ? doc : null;
  } catch {
    return null;
  }
}

/**
 * Whether the parent should patch `win` now: true the first time its
 * document is seen; false for a document seen before, or a cross-origin one.
 */
export function claimRealm(win: Window): boolean {
  const key = realmKey(win);
  return key !== null && claimDocument(key);
}
/** `claimRealm` for a window whose key (`realmKey`) the caller read already. */
export function claimDocument(key: object): boolean {
  if (weakSetHas(decided, key)) return false;
  weakSetAdd(decided, key);
  return true;
}
