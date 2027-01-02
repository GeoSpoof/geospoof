/**
 * Safari: the content script's shadow-root watch (`content/shadow-frames.ts`)
 * hears the injected script's requests on the window, where they are sent
 * there (`content/injected/channel.ts`), and not on `performance`.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { installShadowFrameWatch, type RootLookup } from "@/content/shadow-frames";
import type { ChannelNames } from "@/shared/channel";

const names: ChannelNames = {
  settings: "gtsettings",
  announce: "gtannounce",
  seed: "gtseed",
  frame: "gtframe",
  watch: "gtwatch",
};
const lookup: RootLookup = () => null;
let stop: () => void = () => {};

afterEach(() => {
  stop();
  stop = () => {};
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Safari watch requests", () => {
  test("a document named on the window is observed; one named on performance is not", () => {
    const performance = Object.assign(new EventTarget(), { now: () => Date.now() });
    vi.spyOn(window, "performance", "get").mockReturnValue(performance as unknown as Performance);
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    stop = installShadowFrameWatch(names, lookup);
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const ask = (target: EventTarget): number => {
      const before = observe.mock.calls.length;
      target.dispatchEvent(
        new MessageEvent(names.watch, { data: "w", source: frame.contentWindow })
      );
      return observe.mock.calls.slice(before).filter(([node]) => node === doc).length;
    };
    expect(ask(performance)).toBe(0);
    expect(ask(window)).toBe(1);
  });
});
