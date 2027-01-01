/**
 * The injected script tells its content script when the parser of a document
 * is fed (`content/shadow-frames.ts`, rules 6 to 8): "b" and "a" around a
 * `write` or `writeln` that may declare a shadow root and around `close`, "o"
 * after `document.open`, "c" after `close`, each on this window's
 * `performance` with the document's window as `source`. Nothing goes to a
 * parent.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { presetChannel } from "../../helpers/channel";
import {
  parentGetter,
  performanceGetter,
  resetGetters,
  standIn,
} from "../../helpers/parser-requests";

vi.mock("@/shared/intrinsics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/intrinsics")>();
  return {
    ...actual,
    eventTargetDispatchEvent: (self: EventTarget, event: Event) => self.dispatchEvent(event),
  };
});

afterEach(() => {
  resetGetters();
  document.body.replaceChildren();
});

/** Load the wrappers on this window with its own `performance` replaced, and a frame to write into. */
async function load() {
  const own = standIn();
  const parent = standIn();
  const fakeParent = { performance: parent.target };
  performanceGetter.mockImplementation(function (this: unknown) {
    if (this === fakeParent) return parent.target as unknown as Performance;
    return own.target as unknown as Performance;
  });
  parentGetter.mockReturnValue(fakeParent as unknown as Window);
  vi.resetModules();
  presetChannel();
  const { installInsertionWrappers } = await import("@/content/injected/insertion-wrappers");
  const { installWindowOpenOn } = await import("@/content/injected/window-open");
  installInsertionWrappers(
    window,
    () => {},
    () => {},
    () => {}
  );
  installWindowOpenOn(window, () => {});
  const frame = document.body.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument!;
  const win = frame.contentWindow!;
  return { own: own.got, parent: parent.got, doc, win };
}
/** This realm's method, called on the frame's document, as a parent page does. */
const call = (name: string, self: unknown, ...args: unknown[]): unknown =>
  Reflect.apply(
    (Document.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[name],
    self,
    args
  );
const datas = (got: Array<[string, unknown]>): string[] => got.map(([data]) => data);
const fromWindow = (got: Array<[string, unknown]>, win: Window): boolean =>
  got.every(([, source]) => source === win);

describe("parser requests", () => {
  test("a write that may declare a shadow root sends 'b' before and 'a' after, also when it throws", async () => {
    const { own, doc, win } = await load();
    call("open", doc);
    // The first write into the opened document, which has no root element yet,
    // is reported as an open.
    call("write", doc, "<p>a</p>");
    own.length = 0;
    // Input that can't declare a root isn't reported.
    call("write", doc, "<p>a</p>");
    call("writeln", doc, "<div>");
    expect(own).toEqual([]);
    // The attribute, split across two calls, any case.
    call("write", doc, "<template shadowRoot");
    expect(own).toEqual([]);
    call("writeln", doc, "Mode=closed></template>");
    expect(datas(own)).toEqual(["b", "a"]);
    // From then on, every write to that document.
    call("write", doc, "<p>b</p>");
    expect(datas(own)).toEqual(["b", "a", "b", "a"]);
    expect(fromWindow(own, win)).toBe(true);
  });
  test("a write of anything but strings is reported, and its throw too", async () => {
    const { own, doc } = await load();
    call("open", doc);
    own.length = 0;
    const throwing = {
      toString(): string {
        throw new Error("page");
      },
    };
    expect(() => call("write", doc, throwing)).toThrow("page");
    // The document has no root element, so the write is reported as an open too.
    expect(datas(own)).toEqual(["b", "a", "o"]);
    call("write", doc, "<p>a</p>");
    own.length = 0;
    expect(() => call("write", doc, throwing)).toThrow("page");
    expect(datas(own)).toEqual(["b", "a"]);
  });
  test("a write into a loading document with no root element sends 'o' after it", async () => {
    const { own, doc, win } = await load();
    call("open", doc);
    call("write", doc, "<p>a</p>");
    expect(doc.readyState).toBe("loading");
    doc.replaceChildren();
    own.length = 0;
    call("write", doc, "");
    expect(datas(own)).toEqual(["o"]);
    own.length = 0;
    // On the reported path too, after 'a'.
    call("write", doc, { toString: () => "" });
    expect(datas(own)).toEqual(["b", "a", "o"]);
    expect(fromWindow(own, win)).toBe(true);
  });
  test("open sends 'o' after it, also when it throws; with three arguments nothing", async () => {
    const { own, doc, win } = await load();
    own.length = 0;
    call("open", doc);
    expect(datas(own)).toEqual(["o"]);
    own.length = 0;
    const throwing = {
      toString(): string {
        throw new Error("page");
      },
    };
    try {
      call("open", doc, throwing);
    } catch {
      // jsdom may ignore the argument.
    }
    expect(datas(own)).toEqual(["o"]);
    own.length = 0;
    try {
      call("open", doc, "about:blank", "n", "");
    } catch {
      // jsdom has no window.open.
    }
    expect(own).toEqual([]);
    expect(fromWindow(own, win)).toBe(true);
  });
  test("a write that opens the document sends 'o' after the write", async () => {
    const { own, doc, win } = await load();
    own.length = 0;
    // What the document holds when each request arrives.
    const parsedAt: boolean[] = [];
    const length = own.length;
    const push = own.push.bind(own);
    own.push = (...items) => {
      parsedAt.push(doc.getElementById("w") !== null);
      return push(...items);
    };
    // `doc` has finished loading, so the write opens it.
    call("write", doc, '<p id="w">w</p>');
    expect(datas(own.slice(length))).toEqual(["o"]);
    expect(parsedAt).toEqual([true]);
    expect(doc.getElementById("w")).not.toBeNull();
    // Once it's loading, a write opens nothing.
    own.length = 0;
    call("write", doc, "<p>x</p>");
    expect(datas(own)).toEqual([]);
    expect(fromWindow(own, win)).toBe(true);
  });
  test("close sends 'b', then 'a' and 'c'", async () => {
    const { own, doc, win } = await load();
    call("open", doc);
    own.length = 0;
    call("close", doc);
    expect(datas(own)).toEqual(["b", "a", "c"]);
    expect(fromWindow(own, win)).toBe(true);
  });
  test("a document without a window sends nothing", async () => {
    const { own } = await load();
    const detached = document.implementation.createHTMLDocument("x");
    own.length = 0;
    call("open", detached);
    call("write", detached, '<div><template shadowrootmode="closed"></template></div>');
    call("close", detached);
    expect(own).toEqual([]);
  });
  test("outside Safari, nothing goes to the parent", async () => {
    const { parent, doc } = await load();
    call("open", doc);
    call("write", doc, '<div><template shadowrootmode="closed"></template></div>');
    call("close", doc);
    expect(parent).toEqual([]);
  });
});
