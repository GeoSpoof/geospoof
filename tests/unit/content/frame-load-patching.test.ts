/**
 * Firefox: a frame whose document the engine replaced with one of its own,
 * where no content script runs (a failed XSLT transform), is patched from the
 * parent when the frame loads.
 *
 * jsdom stands in for the replaced document with a frame nothing has patched
 * yet: made, and loaded, before the listener is installed, and read with the
 * native getter, which patches nothing.
 */
import { describe, test, expect, beforeAll, vi } from "vitest";

type State = typeof import("@/content/injected/state");
let state: State;

// eslint-disable-next-line @typescript-eslint/unbound-method -- a native getter, called with .call
const nativeContentWindow = Object.getOwnPropertyDescriptor(
  HTMLIFrameElement.prototype,
  "contentWindow"
)!.get!;
const isOurs = (f: unknown): boolean => state.overrideRegistry.has(f as never);
const dateOf = (frame: HTMLIFrameElement): unknown =>
  (nativeContentWindow.call(frame) as Window & typeof globalThis).Date;

const frames: HTMLIFrameElement[] = [];
function frame(): HTMLIFrameElement {
  return frames.shift()!;
}

beforeAll(async () => {
  // Vitest's `window` has an `addEventListener` of its own, which the
  // intrinsics would capture; give them jsdom's, as a browser's window has.
  const own = Object.getOwnPropertyDescriptor(window, "addEventListener")!;
  Object.defineProperty(window, "addEventListener", {
    configurable: true,
    // eslint-disable-next-line @typescript-eslint/unbound-method -- captured, then applied to a node
    value: EventTarget.prototype.addEventListener,
  });
  for (let i = 0; i < 3; i++)
    frames.push(document.body.appendChild(document.createElement("iframe")));
  try {
    vi.resetModules();
    state = await import("@/content/injected/state");
    const patching = await import("@/content/injected/iframe-patching");
    state.setSpoofingEnabled(true);
    state.setTimezoneData({ identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 });
    patching.installFrameLoadPatching(window);
  } finally {
    Object.defineProperty(window, "addEventListener", own);
  }
});

describe("a frame's load", () => {
  test("patches the frame's window", () => {
    const f = frame();
    expect(isOurs(dateOf(f))).toBe(false);
    f.dispatchEvent(new Event("load"));
    expect(isOurs(dateOf(f))).toBe(true);
  });

  test("an image's load patches nothing", () => {
    const f = frame();
    const img = document.createElement("img");
    document.body.appendChild(img);
    img.dispatchEvent(new Event("load"));
    expect(isOurs(dateOf(f))).toBe(false);
    f.dispatchEvent(new Event("load"));
    expect(isOurs(dateOf(f))).toBe(true);
  });

  test("a page listener that stops the event doesn't keep the frame unpatched", () => {
    const f = frame();
    f.addEventListener("load", (e) => e.stopImmediatePropagation(), { capture: true });
    document.addEventListener("load", (e) => e.stopImmediatePropagation(), { capture: true });
    f.dispatchEvent(new Event("load"));
    expect(isOurs(dateOf(f))).toBe(true);
  });
});
