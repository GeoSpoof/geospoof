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
import {
  NativeWeakMap,
  documentElementOf,
  weakMapGet,
  weakMapHas,
  weakMapSet,
} from "@/shared/intrinsics";
/**
 * Documents patched already, each with its root element when it was patched.
 * WebKit runs the document_start scripts again in the same document whenever
 * the parser makes a new root element (after `document.open`, or a write that
 * opens a closed document), and they install over the parent's patch. So on
 * Safari a document with a new root element is patched again; elsewhere the
 * document alone decides.
 */
const decided = new NativeWeakMap<object, Element | null>();
/** The key: the window's current document, or null (cross-origin, gone). */
export function realmKey(win: Window): object | null {
  try {
    const doc: unknown = win.document;
    return doc !== null && typeof doc === "object" ? doc : null;
  } catch {
    return null;
  }
}
function rootOf(doc: object): Element | null {
  try {
    return documentElementOf(doc);
  } catch {
    return null;
  }
}
/**
 * Whether the parent should patch `win` now: true the first time its
 * document is seen (on Safari, its document with this root element); false
 * for one seen before, or a cross-origin one.
 */
export function claimRealm(win: Window): boolean {
  const key = realmKey(win);
  if (key === null) return false;
  const root = __SAFARI__ ? rootOf(key) : null;
  if (weakMapHas(decided, key) && (!__SAFARI__ || weakMapGet(decided, key) === root)) return false;
  weakMapSet(decided, key, root);
  return true;
}
