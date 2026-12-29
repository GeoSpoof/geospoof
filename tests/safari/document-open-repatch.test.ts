/**
 * Safari: WebKit runs the extension's document_start scripts again in a
 * frame's document when the parser gives it a new root element (after
 * `document.open`), and they install over the parent's patch. The parent
 * reaches such a frame again after the call that did it and patches it again
 * when another layer's `Date` is there, so its functions stay the parent's
 * own (masked by the parent's `Function.prototype.toString`). A document
 * whose root the page replaced, with no other layer in it, is left as it is,
 * and a `Date` the page put in a frame stays the page's.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as state from "@/content/injected/state";
import { patchIframeWindow, scanAndPatchIframes } from "@/content/injected/iframe-patching";
import { installInsertionWrappers } from "@/content/injected/insertion-wrappers";
type Realm = Window & typeof globalThis;
const isOurs = (f: unknown): boolean => state.overrideRegistry.has(f as never);
const dateOf = (w: Window): DateConstructor => (w as Realm).Date;
/** A frame's window without any GeoSpoof getter. */
// eslint-disable-next-line @typescript-eslint/unbound-method -- a native getter, called with .call
const nativeContentWindow = Object.getOwnPropertyDescriptor(
  HTMLIFrameElement.prototype,
  "contentWindow"
)!.get!;
const winOf = (f: HTMLIFrameElement): Window => nativeContentWindow.call(f) as Window;
/** The `installDateConstructorOn` of a second copy of the modules: another layer's. */
let otherInstall: (typeof import("@/content/injected/date-constructor"))["installDateConstructorOn"];
beforeAll(async () => {
  vi.resetModules();
  otherInstall = (await import("@/content/injected/date-constructor")).installDateConstructorOn;
});
/** Another GeoSpoof layer's `Date` over whatever `win` holds. */
function layerOver(win: Window): void {
  const D = dateOf(win);
  otherInstall({
    target: win,
    originalDate: D,
    functionProto: (win as Realm).Function.prototype,
    dateUTC: D.UTC as (...args: unknown[]) => number,
    dateToPrimitive: (
      D.prototype as unknown as Record<symbol, (this: object, h: string) => unknown>
    )[Symbol.toPrimitive],
  });
}
/** Give `doc` a new root element, as the parser does after `document.open`. */
function newRoot(doc: Document): void {
  doc.removeChild(doc.documentElement);
  doc.appendChild(doc.createElement("html")).appendChild(doc.createElement("body"));
}
function frameIn(doc: Document): HTMLIFrameElement {
  const f = doc.createElement("iframe");
  (doc.body ?? doc.documentElement).appendChild(f);
  return f;
}
beforeEach(() => {
  state.setSpoofingEnabled(true);
  state.setTimezoneData({ identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 });
});
afterEach(() => {
  document.body.replaceChildren();
  state.setSpoofingEnabled(false);
  state.setTimezoneData(null);
});
describe("Safari: a frame whose document gets a new root element", () => {
  test("write and close reach it again", () => {
    const patchWindow = vi.fn<(win: Window) => void>();
    // jsdom's `write` doesn't parse after load; a stand-in gives the document a new root.
    const proto = Document.prototype as unknown as Record<string, unknown>;
    const saved = { write: proto.write, close: proto.close };
    proto.write = function (this: Document) {
      newRoot(this);
    };
    proto.close = function (this: Document) {
      newRoot(this);
    };
    try {
      const realm = {
        Document,
        Node,
        Element,
        DocumentFragment,
        CharacterData,
        DocumentType,
        Range,
        ShadowRoot,
      } as unknown as Realm;
      installInsertionWrappers(
        realm,
        () => {},
        () => {},
        patchWindow
      );
      const win = winOf(frameIn(document));
      Document.prototype.write.call(win.document, "<p>x</p>");
      expect(patchWindow).toHaveBeenCalledWith(win);
      patchWindow.mockClear();
      Document.prototype.close.call(win.document);
      expect(patchWindow).toHaveBeenCalledWith(win);
    } finally {
      proto.write = saved.write;
      proto.close = saved.close;
    }
  });
  test("is patched again when another layer installed over the patch", () => {
    const win = winOf(frameIn(document));
    patchIframeWindow(win);
    newRoot(win.document);
    layerOver(win);
    patchIframeWindow(win);
    expect(isOurs(dateOf(win))).toBe(true);
  });
  test("is left as it is when the page gave it the new root", () => {
    const win = winOf(frameIn(document));
    patchIframeWindow(win);
    const first = dateOf(win);
    newRoot(win.document);
    patchIframeWindow(win);
    expect(dateOf(win)).toBe(first);
  });
  test("a frame in it that another layer patched over is patched again", () => {
    const holder = winOf(frameIn(document));
    patchIframeWindow(holder);
    newRoot(holder.document);
    patchIframeWindow(holder);
    const frame = frameIn(holder.document);
    scanAndPatchIframes(frame);
    expect(isOurs(dateOf(winOf(frame)))).toBe(true);
    layerOver(winOf(frame));
    scanAndPatchIframes(holder.document);
    expect(isOurs(dateOf(winOf(frame)))).toBe(true);
  });
});
describe("Safari: a Date the page put in a frame stays the page's", () => {
  const pageDates: Record<string, (w: Realm) => unknown> = {
    proxy: (w) => new w.Proxy(w.Date, {}),
    subclass: (w) =>
      (w as unknown as { eval: (s: string) => unknown }).eval("(class extends Date {})"),
  };
  for (const [name, make] of Object.entries(pageDates)) {
    for (const holderPatches of [1, 2]) {
      test(`${name}, in a holder patched ${holderPatches === 1 ? "once" : "for two documents"}`, () => {
        const holder = winOf(frameIn(document));
        patchIframeWindow(holder);
        if (holderPatches === 2) {
          newRoot(holder.document);
          patchIframeWindow(holder);
        }
        const frame = frameIn(holder.document);
        scanAndPatchIframes(frame);
        const win = winOf(frame) as Realm;
        const mine = make(win);
        (win as unknown as Record<string, unknown>).Date = mine;
        scanAndPatchIframes(holder.document);
        void frame.contentWindow;
        expect(dateOf(win)).toBe(mine);
      });
    }
  }
});
