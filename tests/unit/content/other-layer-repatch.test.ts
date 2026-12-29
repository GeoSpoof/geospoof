/**
 * Another GeoSpoof layer can install over the parent's patch of a frame (a
 * frame's first same-origin document after its initial `about:blank` keeps
 * its window), and it patches the frames in it after the parent did. The top
 * window's script patches such a realm again when it reaches it, so the
 * realm's functions are its own, which its `Function.prototype.toString`
 * masks. A `Date` the page put in a frame stays the page's.
 *
 * The other layer is a second copy of the injected modules loaded as in a
 * frame, as a frame's own scripts are: the same code, none of this copy's
 * state, and never patching over another layer itself.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as state from "@/content/injected/state";
import { patchIframeWindow, scanAndPatchIframes } from "@/content/injected/iframe-patching";
type Realm = Window & typeof globalThis;
type Patcher = typeof import("@/content/injected/iframe-patching");
const isOurs = (f: unknown): boolean => state.overrideRegistry.has(f as never);
const dateOf = (w: Window): DateConstructor => (w as Realm).Date;
/**
 * A frame's window without any GeoSpoof getter: reading `contentWindow`
 * through the holder's own getters is a way this script reaches the frame.
 */
// eslint-disable-next-line @typescript-eslint/unbound-method -- a native getter, called with .call
const nativeContentWindow = Object.getOwnPropertyDescriptor(
  HTMLIFrameElement.prototype,
  "contentWindow"
)!.get!;
const winOf = (f: HTMLIFrameElement): Window => nativeContentWindow.call(f) as Window;
let other: Patcher;
let otherDate: typeof import("@/content/injected/date-constructor");
beforeAll(async () => {
  vi.resetModules();
  // A frame's layer: its window isn't the top one.
  const top = Object.getOwnPropertyDescriptor(window, "top")!;
  Object.defineProperty(window, "top", { value: {}, configurable: true });
  try {
    other = await import("@/content/injected/iframe-patching");
    otherDate = await import("@/content/injected/date-constructor");
  } finally {
    Object.defineProperty(window, "top", top);
  }
  const otherState = await import("@/content/injected/state");
  otherState.setSpoofingEnabled(true);
  otherState.setTimezoneData({ identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 });
});
function frameIn(doc: Document): HTMLIFrameElement {
  const f = doc.createElement("iframe");
  (doc.body ?? doc.documentElement).appendChild(f);
  return f;
}
/** The other layer's `Date` over whatever `win` holds, as when it patches `win` again. */
function otherDateOver(win: Window): void {
  const D = dateOf(win);
  otherDate.installDateConstructorOn({
    target: win,
    originalDate: D,
    functionProto: (win as Realm).Function.prototype,
    dateUTC: D.UTC as (...args: unknown[]) => number,
    dateToPrimitive: (
      D.prototype as unknown as Record<symbol, (this: object, h: string) => unknown>
    )[Symbol.toPrimitive],
  });
}
/** Give `doc` a new root element. */
function newRoot(doc: Document): void {
  doc.removeChild(doc.documentElement);
  doc.appendChild(doc.createElement("html")).appendChild(doc.createElement("body"));
}
/**
 * A holder frame the parent patched, then another layer patched over (as in a
 * navigated frame), and a frame inserted in it with the holder's
 * `appendChild`: the other layer's wrapper, which runs the parent's inside it,
 * so the parent patches the frame first and the other layer after.
 */
function layered(): { holder: HTMLIFrameElement; frame: HTMLIFrameElement } {
  const holder = frameIn(document);
  patchIframeWindow(holder.contentWindow!);
  other.patchIframeWindow(holder.contentWindow!);
  const frame = frameIn(holder.contentDocument!);
  return { holder, frame };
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
describe("a frame another layer patched over", () => {
  test("is patched again when a scan reaches it", () => {
    const { holder, frame } = layered();
    expect(isOurs(dateOf(winOf(frame)))).toBe(false);
    scanAndPatchIframes(holder.contentDocument!);
    expect(isOurs(dateOf(winOf(frame)))).toBe(true);
    expect(new (dateOf(winOf(frame)))(2024, 0, 15, 12).getTime()).toBe(Date.UTC(2024, 0, 15, 3));
  });
  test("is patched again when its contentWindow is read", () => {
    const { frame } = layered();
    void frame.contentWindow;
    expect(isOurs(dateOf(winOf(frame)))).toBe(true);
  });
  test("is patched again at most once per document and root element", () => {
    const { frame } = layered();
    const win = winOf(frame);
    patchIframeWindow(win);
    expect(isOurs(dateOf(win))).toBe(true);
    // The other layer again, in the same document: left as it is.
    otherDateOver(win);
    const theirs = dateOf(win);
    expect(isOurs(theirs)).toBe(false);
    patchIframeWindow(win);
    expect(dateOf(win)).toBe(theirs);
    // A new root element, and the other layer again: patched again.
    newRoot(win.document);
    otherDateOver(win);
    patchIframeWindow(win);
    expect(isOurs(dateOf(win))).toBe(true);
  });
});
describe("a Date the page put in a frame stays the page's", () => {
  const pageDates: Record<string, (w: Realm) => unknown> = {
    proxy: (w) => new w.Proxy(w.Date, {}),
    subclass: (w) =>
      (w as unknown as { eval: (s: string) => unknown }).eval("(class extends Date {})"),
    plain: () =>
      function Date(): void {
        // the page's
      },
    // A Date this script installed in another frame.
    "this script's own, from another frame": () => {
      const f = frameIn(document);
      patchIframeWindow(f.contentWindow!);
      return dateOf(f.contentWindow!);
    },
  };
  for (const [name, make] of Object.entries(pageDates)) {
    test(`${name}, in a frame inside a frame another layer patched`, () => {
      const { holder, frame } = layered();
      const win = winOf(frame) as Realm;
      const mine = make(win);
      (win as unknown as Record<string, unknown>).Date = mine;
      scanAndPatchIframes(holder.contentDocument!);
      void frame.contentWindow;
      patchIframeWindow(win);
      expect(dateOf(win)).toBe(mine);
    });
  }
});
