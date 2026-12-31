/**
 * Safari: WebKit runs a frame's content scripts again in a new world after
 * `document.open`, so the injected script's parser requests ("b", "a", "o",
 * "c") also go to its parent's world, or to the top's where the parent is
 * cross-origin (`content/injected/channel.ts`). The parent's `performance` is
 * read through this window's own getters, never the parent's property.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { presetChannel } from "../helpers/channel";
import { parentGetter, performanceGetter, resetGetters, standIn } from "../helpers/parser-requests";

vi.mock("@/shared/intrinsics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
  return {
    ...actual,
    eventTargetDispatchEvent: (self: EventTarget, event: Event) => self.dispatchEvent(event),
  };
});

const realTop = Object.getOwnPropertyDescriptor(window, "top")!;
afterEach(() => {
  resetGetters();
  Object.defineProperty(window, "top", realTop);
});

/**
 * Load the channel as a frame's script: `parent` is a stand-in window whose
 * performance the getter gives (or refuses, cross-origin), and whose own
 * `performance` property is an object of the page's.
 */
async function load(options: { parent: "same" | "cross" | "self"; top?: boolean }) {
  const own = standIn();
  const parent = standIn();
  const pageObject = standIn();
  const top = standIn();
  const fakeParent = { performance: pageObject.target };
  const fakeTop = { performance: pageObject.target };
  performanceGetter.mockImplementation(function (this: unknown) {
    if (this === fakeParent) {
      if (options.parent === "cross") throw new DOMException("x", "SecurityError");
      return parent.target as unknown as Performance;
    }
    if (this === fakeTop) return top.target as unknown as Performance;
    return own.target as unknown as Performance;
  });
  parentGetter.mockReturnValue(
    (options.parent === "self" ? window : fakeParent) as unknown as Window
  );
  Object.defineProperty(window, "top", {
    get: () => (options.parent === "self" ? window : options.top ? fakeTop : fakeParent),
    configurable: true,
  });
  vi.resetModules();
  presetChannel();
  const channel = await import("@/content/injected/channel");
  return { channel, own: own.got, parent: parent.got, pageObject: pageObject.got, top: top.got };
}
const datas = (got: Array<[string, unknown]>): string[] => got.map(([data]) => data);

describe("Safari parser reports", () => {
  test("go to the parent's real performance as well, and never to its property", async () => {
    const { channel, own, parent, pageObject } = await load({ parent: "same" });
    for (const data of ["b", "a", "o", "c"]) channel.request(window, data);
    expect(datas(own)).toEqual(["b", "a", "o", "c"]);
    expect(datas(parent)).toEqual(["b", "a", "o", "c"]);
    expect(pageObject).toEqual([]);
  });
  test("watch requests stay with this window's own world", async () => {
    const { channel, own, parent } = await load({ parent: "same" });
    channel.request(window, "w");
    expect(datas(own)).toEqual(["w"]);
    expect(parent).toEqual([]);
  });
  test("a cross-origin parent: the top's world instead", async () => {
    const { channel, parent, top, pageObject } = await load({ parent: "cross", top: true });
    channel.request(window, "b");
    expect(parent).toEqual([]);
    expect(datas(top)).toEqual(["b"]);
    expect(pageObject).toEqual([]);
  });
  test("the top window reports to no one else", async () => {
    const { channel, own, parent, top } = await load({ parent: "self" });
    channel.request(window, "b");
    expect(datas(own)).toEqual(["b"]);
    expect(parent).toEqual([]);
    expect(top).toEqual([]);
  });
});
