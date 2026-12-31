/**
 * Safari: the injected script's requests to its content script
 * (`content/injected/channel.ts`) go to the window itself, which a page can't
 * replace: WebKit runs a frame's scripts again after `document.open`, after the
 * page's own code may have replaced the frame's `performance`, and keeps the
 * window's listeners through `document.open`.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { WATCH_EVENT, presetChannel } from "../helpers/channel";
import { performanceGetter, resetGetters, standIn } from "../helpers/parser-requests";

vi.mock("@/shared/intrinsics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
  return {
    ...actual,
    eventTargetDispatchEvent: (self: EventTarget, event: Event) => self.dispatchEvent(event),
  };
});

const listeners: Array<() => void> = [];
afterEach(() => {
  resetGetters();
  for (const remove of listeners.splice(0)) remove();
});

/** What the window receives under the request name. */
function onWindow(): Array<[string, unknown]> {
  const got: Array<[string, unknown]> = [];
  const listener = (e: Event): void => {
    got.push([(e as MessageEvent).data as string, (e as MessageEvent).source]);
  };
  window.addEventListener(WATCH_EVENT, listener);
  listeners.push(() => window.removeEventListener(WATCH_EVENT, listener));
  return got;
}

describe("Safari requests", () => {
  test("go to the window, whatever its performance is", async () => {
    const performance = standIn();
    performanceGetter.mockReturnValue(performance.target as unknown as Performance);
    vi.resetModules();
    presetChannel();
    const channel = await import("@/content/injected/channel");
    const got = onWindow();
    for (const data of ["w", "b", "a", "o", "c"]) channel.request(window, data);
    expect(got).toEqual(["w", "b", "a", "o", "c"].map((data) => [data, window]));
    expect(performance.got).toEqual([]);
  });

  test("still go to the window when the frame's performance was replaced before this script ran", async () => {
    performanceGetter.mockImplementation(() => {
      throw new TypeError("no getter");
    });
    vi.resetModules();
    presetChannel();
    const channel = await import("@/content/injected/channel");
    const got = onWindow();
    channel.request(window, "b");
    channel.request(window, "a");
    expect(got.map(([data]) => data)).toEqual(["b", "a"]);
  });
});
