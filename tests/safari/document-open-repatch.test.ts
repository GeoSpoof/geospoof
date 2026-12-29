/**
 * Safari: WebKit runs the extension's document_start scripts again in a
 * frame's document when the parser gives it a new root element (after
 * `document.open`), and they install over the parent's patch. The parent
 * patches such a frame again, and the frames in it, so their functions stay
 * the parent's own (masked by the parent's `Function.prototype.toString`).
 * Elsewhere, a frame's `Date` the page replaced is the page's.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as state from "@/content/injected/state";
import { claimRealm } from "@/content/injected/realm-guard";
import { patchIframeWindow, scanAndPatchIframes } from "@/content/injected/iframe-patching";
import { installInsertionWrappers } from "@/content/injected/insertion-wrappers";

type Realm = Window & typeof globalThis;
const isOurs = (f: unknown): boolean => state.overrideRegistry.has(f as never);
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
/** What another GeoSpoof layer does to a realm: its own functions over ours. */
function layerOver(win: Window): void {
  (win as Realm).Date = new Proxy((win as Realm).Date, {});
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

describe("Safari: claimRealm", () => {
  test("claims a document again once it has a new root element", () => {
    const win = frameIn(document).contentWindow!;
    expect(claimRealm(win)).toBe(true);
    expect(claimRealm(win)).toBe(false);
    newRoot(win.document);
    expect(claimRealm(win)).toBe(true);
    expect(claimRealm(win)).toBe(false);
  });
});

describe("Safari: a frame whose document gets a new root element", () => {
  test("write and close patch it again", () => {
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
      const win = frameIn(document).contentWindow!;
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

  test("a frame in it that another layer patched over is patched again", () => {
    const holder = frameIn(document).contentWindow!;
    patchIframeWindow(holder);
    newRoot(holder.document);
    patchIframeWindow(holder);
    const frame = frameIn(holder.document);
    scanAndPatchIframes(frame);
    expect(isOurs((frame.contentWindow as Realm).Date)).toBe(true);
    layerOver(frame.contentWindow!);
    scanAndPatchIframes(holder.document);
    expect(isOurs((frame.contentWindow as Realm).Date)).toBe(true);
    // Reaching it through the getter does the same.
    layerOver(frame.contentWindow!);
    void frame.contentWindow;
    expect(isOurs((frame.contentWindow as Realm).Date)).toBe(true);
  });

  test("in a frame patched once, the page's own Date is kept", () => {
    const holder = frameIn(document).contentWindow!;
    patchIframeWindow(holder);
    const frame = frameIn(holder.document);
    scanAndPatchIframes(frame);
    const mine = new Proxy((frame.contentWindow as Realm).Date, {});
    (frame.contentWindow as Realm).Date = mine;
    scanAndPatchIframes(holder.document);
    expect((frame.contentWindow as Realm).Date).toBe(mine);
  });
});
