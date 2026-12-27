/**
 * Run a callback after `document.open` replaces this document's content.
 *
 * `document.open` (and `document.write` on a document with no parser, which
 * opens it implicitly) erases every event listener on the document and its
 * window (HTML ▸ document open steps). The private channel listens on `window`,
 * so a frame written that way stopped receiving settings: on Firefox an
 * `about:blank` frame that a `data:` frame writes into kept the real zone in
 * its reads, workers and worklets (issue #295 verification). The open also
 * removes the document's children, which a mutation observer on the document
 * still reports (observers aren't erased), so the callback re-adds what was
 * lost in the microtask after the writing script returns, before the settings
 * dispatch, which waits on the background.
 *
 * The callback also runs on the document's ordinary child changes (the parser
 * adding `<html>`), so it must be idempotent: adding the same listener again is
 * a no-op. Call at document_start, before any page script. Uses captured
 * natives, because in the page's world it runs while page scripts exist.
 */
import { NativeMutationObserver, mutationObserverObserve } from "./intrinsics";

export function afterDocumentOpen(callback: () => void): void {
  const Observer: typeof MutationObserver | undefined = NativeMutationObserver;
  if (!Observer) return;
  const observer = new Observer(() => {
    callback();
  });
  mutationObserverObserve(observer, document, { childList: true });
}
