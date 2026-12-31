/**
 * The injected script tells its content script when the parser of a document
 * is fed (`content/shadow-frames.ts`, rules 6 to 8): "b" and "a" around
 * `write`, `writeln` and `close`, "o" after `document.open`, "c" after
 * `close`, each on this window's `performance` with the document's window as
 * `source`. Outside Safari nothing goes to a parent.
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

type Realm = Window & typeof globalThis;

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
    window as Realm,
    () => {},
    () => {},
    () => {}
  );
  installWindowOpenOn(window as Realm, () => {});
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
  test("write and writeln send 'b' before and 'a' after, also when they throw", async () => {
    const { own, doc, win } = await load();
    call("open", doc);
    own.length = 0;
    call("write", doc, "<p>a</p>");
    call("writeln", doc, "<p>b</p>");
    expect(datas(own)).toEqual(["b", "a", "b", "a"]);
    own.length = 0;
    const throwing = {
      toString(): string {
        throw new Error("page");
      },
    };
    expect(() => call("write", doc, throwing as unknown as string)).toThrow("page");
    expect(datas(own)).toEqual(["b", "a"]);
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
      call("open", doc, throwing as unknown as string);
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
    call("write", detached, "<p>x</p>");
    call("close", detached);
    expect(own).toEqual([]);
  });
  test("outside Safari, nothing goes to the parent", async () => {
    const { parent, doc } = await load();
    call("open", doc);
    call("write", doc, "<p>a</p>");
    call("close", doc);
    expect(parent).toEqual([]);
  });
});
