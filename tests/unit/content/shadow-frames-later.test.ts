/**
 * The content script's rules for a root the parser makes in a later step than
 * its host (`src/content/shadow-frames.ts`, rules 3 to 8). Here a root is
 * attached natively and the lookup learns of it ("revealed") only when the
 * test says: whatever looks the host up after that finds it.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { installShadowFrameWatch, type RootLookup } from "@/content/shadow-frames";
import type { ChannelNames } from "@/shared/channel";

const names: ChannelNames = {
  settings: "gtsettings",
  announce: "gtannounce",
  seed: "gtseed",
  frame: "gtframe",
  watch: "gtwatch",
};
// eslint-disable-next-line @typescript-eslint/unbound-method -- a native method, called with .call
const nativeAttach = Element.prototype.attachShadow;
/** The roots the lookup knows of. */
const revealed = new WeakMap<Element, ShadowRoot>();
let lookups: Element[] = [];
const lookup: RootLookup = (el) => {
  lookups.push(el);
  return revealed.get(el) ?? null;
};
let handed: Array<Window | null> = [];
const onFrame = (e: Event): void => {
  handed.push((e as MessageEvent).source as Window | null);
};
let stop: () => void = () => {};
/** The stand-in for `performance`, where the injected script's requests arrive. */
const requests = Object.assign(new EventTarget(), { now: () => Date.now() });
const performanceGetter = vi.spyOn(window, "performance", "get");

/** A closed root with a frame on `host`, attached natively, not yet revealed. */
function parserRoot(host: Element): HTMLIFrameElement {
  const root = nativeAttach.call(host, { mode: "closed" });
  const frame = document.createElement("iframe");
  root.append(frame);
  return frame;
}
const reveal = (host: Element, frame: HTMLIFrameElement): void => {
  revealed.set(host, frame.parentNode as ShadowRoot);
};
const microtasks = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await Promise.resolve();
};
const tasks = async (n = 3): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const setReadyState = (doc: Document, state: DocumentReadyState): void => {
  Object.defineProperty(doc, "readyState", { value: state, configurable: true });
};
const ask = (win: Window, data: string): void => {
  requests.dispatchEvent(new MessageEvent(names.watch, { data, source: win }));
};
const div = (): HTMLDivElement => document.createElement("div");
const windows = (...frames: HTMLIFrameElement[]): Array<Window | null> =>
  frames.map((f) => f.contentWindow);
const same = (a: Array<Window | null>, b: Array<Window | null>): boolean =>
  a.length === b.length && a.every((w, i) => w === b[i]);

beforeEach(() => {
  performanceGetter.mockReturnValue(requests as unknown as Performance);
  handed = [];
  lookups = [];
  window.addEventListener(names.frame, onFrame);
  document.body.replaceChildren();
  setReadyState(document, "loading");
});
afterEach(() => {
  stop();
  stop = () => {};
  window.removeEventListener(names.frame, onFrame);
  document.body.replaceChildren();
  document.head.replaceChildren();
  delete (document as unknown as { readyState?: string }).readyState;
});

describe("rule 3: what each record names", () => {
  test("the previous sibling's path, walked to its end", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const outer = div();
    let at: Element = outer;
    for (let i = 0; i < 600; i++) at = at.appendChild(div());
    document.body.append(outer);
    await microtasks();
    const frame = parserRoot(at);
    reveal(at, frame);
    lookups = [];
    document.body.append(document.createElement("p"));
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
    // Every element on the path was looked up.
    let path = 0;
    for (let el: Element | null = outer; el; el = el.lastElementChild) {
      if (lookups.includes(el)) path++;
    }
    expect(path).toBe(601);
  });
  test("a table on the path adds the path of the element before it", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const host = div();
    const table = document.createElement("table");
    document.body.append(host, table);
    await microtasks();
    const frame = parserRoot(host);
    reveal(host, frame);
    document.body.append(document.createElement("p"));
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
  });
  test("the path goes on into a host's root", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const outer = div();
    const outerRoot = nativeAttach.call(outer, { mode: "closed" });
    revealed.set(outer, outerRoot);
    const inner = outerRoot.appendChild(document.createElement("span"));
    document.body.append(outer);
    await microtasks();
    const frame = parserRoot(inner);
    reveal(inner, frame);
    document.body.append(document.createElement("p"));
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
  });
  test("a text node's parent, while the document loads", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    stop = installShadowFrameWatch(names, lookup);
    const host = div();
    const text = host.appendChild(document.createTextNode("a"));
    document.body.append(host);
    await microtasks();
    const frame = parserRoot(host);
    reveal(host, frame);
    text.appendData("b");
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
    expect(observe.mock.calls.some(([node, o]) => node === document && o?.characterData)).toBe(
      true
    );
    // Once the document has loaded, text changes aren't records any more.
    observe.mockClear();
    setReadyState(document, "complete");
    document.dispatchEvent(new Event("readystatechange"));
    expect(observe.mock.calls.some(([node, o]) => node === document && !o?.characterData)).toBe(
      true
    );
    observe.mockRestore();
  });
  test("each element is looked up once per callback", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const host = div();
    document.body.append(host);
    await microtasks();
    lookups = [];
    host.append(document.createElement("b"));
    host.append(document.createElement("i"));
    host.append(document.createTextNode("x"));
    await microtasks();
    expect(lookups.filter((el) => el === host)).toHaveLength(1);
  });
});

describe("rule 4: the window list", () => {
  test("looked up again in a task, then emptied", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const host = div();
    document.body.append(host);
    await microtasks();
    // A root that came after the callback, in the same parser step.
    const frame = parserRoot(host);
    reveal(host, frame);
    expect(handed).toHaveLength(0);
    await tasks();
    expect(same(handed, windows(frame))).toBe(true);
    const other = div();
    document.body.append(other);
    await tasks();
    const later = parserRoot(other);
    reveal(other, later);
    await tasks();
    expect(handed).toHaveLength(1);
  });
});

describe("rule 5: script hops", () => {
  for (const type of ["load", "error"]) {
    test(`after a script's ${type}, where it was inserted is looked up again`, async () => {
      stop = installShadowFrameWatch(names, lookup);
      const host = div();
      document.body.append(host);
      const script = document.createElement("script");
      script.type = "text/x-none";
      host.append(script);
      await tasks();
      // The script is then moved: the place it was inserted counts.
      document.head.append(script);
      await tasks();
      const frame = parserRoot(host);
      reveal(host, frame);
      await tasks();
      expect(handed).toHaveLength(0);
      script.dispatchEvent(new Event(type));
      await tasks();
      expect(same(handed, windows(frame))).toBe(true);
    });
  }
});

describe("rule 6: writes", () => {
  test("the elements a write names are looked up after it", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const host = div();
    ask(window, "b");
    document.body.append(host);
    await microtasks();
    const frame = parserRoot(host);
    reveal(host, frame);
    ask(window, "a");
    expect(same(handed, [])).toBe(true);
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
  });
  test("records made before the write aren't its chain; a write that names nothing keeps the last chain", async () => {
    stop = installShadowFrameWatch(names, lookup);
    // Elsewhere, so no record of the write's names it.
    const before = div();
    document.head.append(before);
    const named = div();
    ask(window, "b");
    ask(window, "b");
    document.body.append(named);
    ask(window, "a");
    ask(window, "a");
    await tasks();
    const frameBefore = parserRoot(before);
    reveal(before, frameBefore);
    const frameNamed = parserRoot(named);
    reveal(named, frameNamed);
    // A write that names nothing looks the last chain up again.
    ask(window, "b");
    ask(window, "a");
    await microtasks();
    expect(same(handed, windows(frameNamed))).toBe(true);
  });

  test("each load of a document starts its chain again at its first reported write", async () => {
    stop = installShadowFrameWatch(names, lookup);
    // A first load with a reported write, to its end.
    ask(window, "b");
    ask(window, "a");
    setReadyState(document, "complete");
    ask(window, "c");
    await tasks();
    // Opened again: a host from a write that wasn't reported, then one that was.
    setReadyState(document, "loading");
    ask(window, "o");
    const host = div();
    document.body.append(host);
    await tasks();
    const frame = parserRoot(host);
    reveal(host, frame);
    ask(window, "b");
    ask(window, "a");
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
  });
});

describe("rule 7: the end of loading", () => {
  test("close ('c') on a loaded document looks everything up once", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const host = div();
    document.body.append(host);
    await tasks();
    const frame = parserRoot(host);
    reveal(host, frame);
    setReadyState(document, "complete");
    ask(window, "c");
    await microtasks();
    expect(same(handed, windows(frame))).toBe(true);
  });
});

describe("rule 8: requests act where they land", () => {
  test("a loading document named by a request is watched, its present elements on its lists", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const holder = document.body.appendChild(document.createElement("iframe"));
    const doc = holder.contentDocument!;
    setReadyState(doc, "loading");
    const host = doc.body.appendChild(doc.createElement("div"));
    ask(holder.contentWindow!, "b");
    const frame = doc.createElement("iframe");
    nativeAttach.call(host, { mode: "closed" }).append(frame);
    revealed.set(host, frame.parentNode as ShadowRoot);
    ask(holder.contentWindow!, "a");
    await microtasks();
    expect(handed).toHaveLength(1);
    expect(handed[0] === frame.contentWindow).toBe(true);
  });
});

describe("listeners", () => {
  test("readystatechange and error on the window, load on the document, capture; again on 'o' and a record of the document's children", async () => {
    const onWindow = vi.spyOn(window, "addEventListener");
    const onDocument = vi.spyOn(document, "addEventListener");
    const types = (): string[] => [
      ...onWindow.mock.calls.filter((c) => c[2] === true).map((c) => `w:${c[0]}`),
      ...onDocument.mock.calls.filter((c) => c[2] === true).map((c) => `d:${c[0]}`),
    ];
    stop = installShadowFrameWatch(names, lookup);
    expect(types()).toEqual(expect.arrayContaining(["w:readystatechange", "w:error", "d:load"]));
    onWindow.mockClear();
    onDocument.mockClear();
    ask(window, "o");
    expect(types()).toEqual(expect.arrayContaining(["w:readystatechange", "w:error", "d:load"]));
    onWindow.mockClear();
    onDocument.mockClear();
    const root = document.documentElement;
    document.removeChild(root);
    document.appendChild(root);
    await microtasks();
    expect(types()).toEqual(expect.arrayContaining(["w:readystatechange", "w:error", "d:load"]));
    onWindow.mockRestore();
    onDocument.mockRestore();
  });
});
