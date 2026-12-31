/**
 * Two closures can patch one same-origin frame: the parent's and the frame's
 * own, when both content scripts look into the frame's document
 * (`content/shadow-frames.ts`, rule 8). In either order the realm's values are
 * spoofed once, and its functions print as native through the realm's own
 * `Function.prototype.toString`, which the last patch installed.
 *
 * The frame's closure is a second copy of the injected modules loaded as in a
 * frame, as a frame's own scripts are.
 */
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

type Realm = Window & typeof globalThis;
type Patcher = typeof import("@/content/injected/iframe-patching");
const TOKYO = { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 };

let parent: Patcher;
let frame: Patcher;
beforeAll(async () => {
  vi.resetModules();
  parent = await import("@/content/injected/iframe-patching");
  const parentState = await import("@/content/injected/state");
  parentState.setSpoofingEnabled(true);
  parentState.setTimezoneData(TOKYO);
  vi.resetModules();
  const top = Object.getOwnPropertyDescriptor(window, "top")!;
  Object.defineProperty(window, "top", { value: {}, configurable: true });
  try {
    frame = await import("@/content/injected/iframe-patching");
  } finally {
    Object.defineProperty(window, "top", top);
  }
  const frameState = await import("@/content/injected/state");
  frameState.setSpoofingEnabled(true);
  frameState.setTimezoneData(TOKYO);
});
afterEach(() => {
  document.body.replaceChildren();
});

/** The native contentWindow getter, so no GeoSpoof getter patches the frame first. */
// eslint-disable-next-line @typescript-eslint/unbound-method -- a native getter, called with .call
const nativeContentWindow = Object.getOwnPropertyDescriptor(
  HTMLIFrameElement.prototype,
  "contentWindow"
)!.get as (this: HTMLIFrameElement) => Realm;

for (const order of ["parent first", "frame first"]) {
  test(`${order}: spoofed once, and native through the realm's own toString`, () => {
    const holder = document.body.appendChild(document.createElement("iframe"));
    const win = nativeContentWindow.call(holder);
    const [first, second] = order === "parent first" ? [parent, frame] : [frame, parent];
    first.patchIframeWindow(win);
    second.patchIframeWindow(win);
    // Tokyo noon is 03:00 UTC; spoofed twice it would be a day off.
    expect(new win.Date(2024, 0, 15, 12).getTime()).toBe(Date.UTC(2024, 0, 15, 3));
    expect(new win.Date(Date.UTC(2024, 0, 15, 3)).getTimezoneOffset()).toBe(-540);
    expect(new win.Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Asia/Tokyo");
    /* eslint-disable @typescript-eslint/unbound-method -- detached on purpose, as a detection script does */
    const toString = win.Function.prototype.toString;
    for (const fn of [
      win.Date,
      win.Date.prototype.getTimezoneOffset,
      win.Intl.DateTimeFormat,
      win.Intl.DateTimeFormat.prototype.resolvedOptions,
    ]) {
      expect(toString.call(fn)).toContain("[native code]");
    }
    /* eslint-enable @typescript-eslint/unbound-method */
  });
}

describe("the parent's patch", () => {
  test("is the realm's layer after the frame's, and the frame's after the parent's", () => {
    const a = document.body.appendChild(document.createElement("iframe"));
    const b = document.body.appendChild(document.createElement("iframe"));
    const wa = nativeContentWindow.call(a);
    const wb = nativeContentWindow.call(b);
    parent.patchIframeWindow(wa);
    const parentDate = wa.Date;
    frame.patchIframeWindow(wa);
    expect(wa.Date).not.toBe(parentDate);
    frame.patchIframeWindow(wb);
    const frameDate = wb.Date;
    parent.patchIframeWindow(wb);
    expect(wb.Date).not.toBe(frameDate);
  });
});
