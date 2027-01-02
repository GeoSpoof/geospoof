/**
 * The injected script's end of the shadow-root watch (`content/shadow-frames.ts`):
 * frames the content script hands over arrive after the dispatch, and the
 * script asks the content script to watch a realm it patched that runs no
 * content script of its own, on its own window's `performance`.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { FRAME_EVENT, WATCH_EVENT, presetChannel } from "../../helpers/channel";

type Realm = Window & typeof globalThis;

// jsdom's captured EventTarget methods work on its window only; the stand-in
// `performance` below is another EventTarget.
vi.mock("@/shared/intrinsics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
  return {
    ...actual,
    eventTargetDispatchEvent: (self: EventTarget, event: Event) => self.dispatchEvent(event),
  };
});

/**
 * An EventTarget standing in for `performance` (jsdom's isn't one). The getter
 * is replaced before the mocked intrinsics first load, which captures it once.
 */
const realPerformance = window.performance;
const performanceGetter = vi.spyOn(window, "performance", "get");
performanceGetter.mockReturnValue(realPerformance);
function eventTargetPerformance(): EventTarget {
  const target = Object.assign(new EventTarget(), { now: () => Date.now() });
  performanceGetter.mockReturnValue(target as unknown as Performance);
  return target;
}

afterEach(() => {
  performanceGetter.mockReturnValue(realPerformance);
  document.body.replaceChildren();
});

describe("the frame channel", () => {
  test("delivers the event's source after the dispatch", async () => {
    vi.resetModules();
    presetChannel();
    const channel = await import("@/content/injected/channel");
    const got: Window[] = [];
    channel.openFrameChannel((win) => got.push(win));
    const frame = document.body.appendChild(document.createElement("iframe"));
    let during = -1;
    window.addEventListener(FRAME_EVENT, () => (during = got.length));
    window.dispatchEvent(new MessageEvent(FRAME_EVENT, { source: frame.contentWindow }));
    expect(during).toBe(0);
    expect(got).toEqual([]);
    await Promise.resolve();
    expect(got).toHaveLength(1);
    expect(got[0] === frame.contentWindow).toBe(true);
  });
  test("isn't opened in a cross-origin frame context", async () => {
    vi.resetModules();
    presetChannel();
    const channel = await import("@/content/injected/channel");
    const top = vi.spyOn(window, "top", "get").mockReturnValue({
      get location(): never {
        throw new DOMException("x", "SecurityError");
      },
    } as unknown as Window);
    const got: Window[] = [];
    try {
      channel.openFrameChannel((win) => got.push(win));
    } finally {
      top.mockRestore();
    }
    window.dispatchEvent(new MessageEvent(FRAME_EVENT, { source: window }));
    await Promise.resolve();
    expect(got).toEqual([]);
  });
});

describe("watch requests", () => {
  test("go to this window's performance, with the window as source", async () => {
    const target = eventTargetPerformance();
    vi.resetModules();
    presetChannel();
    const channel = await import("@/content/injected/channel");
    const seen: Array<[unknown, unknown]> = [];
    target.addEventListener(WATCH_EVENT, (e) => {
      seen.push([(e as MessageEvent).data, (e as MessageEvent).source]);
    });
    channel.request(window, "w");
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toBe("w");
    expect(seen[0][1] === window).toBe(true);
  });
  test("a patched realm without its own layer is asked for once; one with a layer isn't", async () => {
    const target = eventTargetPerformance();
    vi.resetModules();
    presetChannel();
    // A frame's own layer: a second copy of the modules, as a frame's own scripts are.
    const top = Object.getOwnPropertyDescriptor(window, "top")!;
    Object.defineProperty(window, "top", { value: {}, configurable: true });
    let other: typeof import("@/content/injected/iframe-patching");
    try {
      other = await import("@/content/injected/iframe-patching");
    } finally {
      Object.defineProperty(window, "top", top);
    }
    const otherState = await import("@/content/injected/state");
    otherState.setSpoofingEnabled(true);
    otherState.setTimezoneData({ identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 });
    vi.resetModules();
    presetChannel();
    const mine = await import("@/content/injected/iframe-patching");
    const asked: unknown[] = [];
    target.addEventListener(WATCH_EVENT, (e) => asked.push((e as MessageEvent).source));
    const bare = document.body.appendChild(document.createElement("iframe"));
    const layered = document.body.appendChild(document.createElement("iframe"));
    other.patchIframeWindow(layered.contentWindow!);
    asked.length = 0;
    mine.patchIframeWindow(bare.contentWindow!);
    mine.patchIframeWindow(bare.contentWindow!);
    mine.patchIframeWindow(layered.contentWindow!);
    expect(asked).toHaveLength(1);
    expect(asked[0] === bare.contentWindow).toBe(true);
    expect((bare.contentWindow as Realm).Date).not.toBe(Date);
  });
});
