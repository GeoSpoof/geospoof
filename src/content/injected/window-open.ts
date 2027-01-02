/**
 * Patch windows a page opens before it can use them.
 *
 * `window.open()` returns synchronously, on an `about:blank` document that
 * shares the opener's origin, before any content script of its own has run. The
 * opener could read the real time zone there, or save a native constructor from
 * it. So the window gets the same overrides a same-origin iframe does, from
 * here, as soon as the native call returns.
 *
 * `document.open(url, name, features)` is the same operation by another name.
 */
import { defaultViewOf, nativeApply } from "@/shared/intrinsics";
import { installOverride } from "./function-masking";
import { request } from "./channel";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * Patch `opened` if it is a window nothing else covers yet.
 *
 * Only a window still on `about:blank`, with or without a fragment or query,
 * qualifies. One that has moved on (a named window the call reused) runs its
 * own copy of this script. `_self`,
 * `_parent` and `_top` return a window this realm is already running under, and
 * a cross-origin window throws on `location`.
 */
function patchOpened(opened: Window, patch: (win: Window) => void): void {
  try {
    if (opened === window || opened === window.parent || opened === window.top) return;
    const { protocol, pathname } = opened.location;
    if (protocol !== "about:" || pathname !== "blank") return;
    patch(opened);
  } catch (error) {
    logger.debug("[window-open] opened window left alone:", error);
  }
}

/** Tell the content script `doc` was opened again ("o"). */
function reopened(doc: unknown): void {
  let win: Window | null = null;
  try {
    win = defaultViewOf(doc);
  } catch {
    win = null;
  }
  if (win) request(win, "o");
}
/**
 * Wrap `open` on one realm's window and `Document.prototype`, so windows opened
 * from that realm are patched with `patch`.
 */
export function installWindowOpenOn(
  realm: Window & typeof globalThis,
  patch: (win: Window) => void
): void {
  try {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with the caller's `this`
    const nativeOpen = realm.open;
    if (typeof nativeOpen === "function") {
      installOverride(realm, "open", function (this: unknown, ...args: unknown[]): unknown {
        const opened = nativeApply(nativeOpen, this as Window, args as []) as Window | null;
        if (opened) patchOpened(opened, patch);
        return opened;
      });
    }
  } catch (error) {
    logger.debug("[window-open] window.open not wrapped:", error);
  }

  try {
    const proto = realm.Document?.prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with the caller's `this`
    const nativeDocumentOpen = proto?.open;
    if (typeof nativeDocumentOpen === "function") {
      installOverride(proto, "open", function (this: unknown, ...args: unknown[]): unknown {
        let result: unknown;
        try {
          result = nativeApply(nativeDocumentOpen, this as Document, args as []) as unknown;
        } finally {
          // With fewer than three arguments it reopens the document (or the
          // browser ignores it): the content script listens again on it, and
          // looks up what its parser makes (`content/shadow-frames.ts`).
          if (args.length < 3) reopened(this);
        }
        // With three or more arguments it opens a window; otherwise it reopens
        // the document and returns it.
        if (args.length >= 3 && result) patchOpened(result as Window, patch);
        return result;
      });
    }
  } catch (error) {
    logger.debug("[window-open] document.open not wrapped:", error);
  }
}
