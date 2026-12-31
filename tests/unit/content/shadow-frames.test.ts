/**
 * The content script's watch for frames in shadow roots the injected script
 * can't open (`src/content/shadow-frames.ts`): which API it reads roots with,
 * which elements it looks up, and when it hands a frame over. jsdom has no
 * API that opens closed roots, so the lookup here is the test's own record of
 * the roots `attachShadow` made.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  canHost,
  installShadowFrameWatch,
  pickRootLookup,
  type RootLookup,
} from "@/content/shadow-frames";
import { isCrossOriginFrameContext } from "@/shared/frame-context";
import type { ChannelNames } from "@/shared/channel";

const names: ChannelNames = {
  settings: "gtsettings",
  announce: "gtannounce",
  seed: "gtseed",
  frame: "gtframe",
  watch: "gtwatch",
};

/** Every root `attachShadow` makes, open or closed, by host. */
const roots = new WeakMap<Element, ShadowRoot>();
// eslint-disable-next-line @typescript-eslint/unbound-method -- a native method, called with .call
const nativeAttach = Element.prototype.attachShadow;
const lookups: Element[] = [];
const lookup: RootLookup = (el) => {
  lookups.push(el);
  return roots.get(el) ?? null;
};

let handed: Array<Window | null> = [];
let stop: () => void = () => {};
const onFrame = (e: Event): void => {
  handed.push((e as MessageEvent).source as Window | null);
};

/** Let the observers' callbacks and the handover microtasks run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

const host = (mode: ShadowRootMode, html: string, tag = "div"): Element => {
  const el = document.createElement(tag);
  el.attachShadow({ mode }).innerHTML = html;
  return el;
};

beforeEach(() => {
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const root = nativeAttach.call(this, init);
    roots.set(this, root);
    return root;
  };
  handed = [];
  lookups.length = 0;
  window.addEventListener(names.frame, onFrame);
  document.body.replaceChildren();
});
afterEach(() => {
  stop();
  stop = () => {};
  Element.prototype.attachShadow = nativeAttach;
  window.removeEventListener(names.frame, onFrame);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("the root lookup", () => {
  const el = document.createElement("div");
  const closed = { closed: true } as unknown as ShadowRoot;
  test("chrome.dom first, then browser.dom", () => {
    const chromeDom = vi.fn(() => closed);
    const browserDom = vi.fn(() => null);
    const scope = {
      chrome: { dom: { openOrClosedShadowRoot: chromeDom } },
      browser: { dom: { openOrClosedShadowRoot: browserDom } },
      Element,
    };
    expect(pickRootLookup(scope)(el)).toBe(closed);
    expect(browserDom).not.toHaveBeenCalled();
    const only = pickRootLookup({ browser: { dom: { openOrClosedShadowRoot: () => closed } } });
    expect(only(el)).toBe(closed);
  });
  test("then Firefox's Element getter, then shadowRoot", () => {
    const WithGetter = { prototype: { openOrClosedShadowRoot: null } };
    const firefox = pickRootLookup({ Element: WithGetter });
    expect(firefox({ openOrClosedShadowRoot: closed } as unknown as Element)).toBe(closed);
    const fallback = pickRootLookup({ Element });
    const open = document.createElement("div");
    const root = nativeAttach.call(open, { mode: "open" });
    expect(fallback(open)).toBe(root);
    expect(fallback(host("closed", ""))).toBeNull();
  });
  test("an API that throws reads as no root", () => {
    const throwing = pickRootLookup({
      chrome: {
        dom: {
          openOrClosedShadowRoot: () => {
            throw new Error("x");
          },
        },
      },
    });
    expect(throwing(el)).toBeNull();
  });
});

describe("the elements looked up", () => {
  test("only those that can host a root", () => {
    for (const name of ["div", "span", "section", "p", "h3", "body", "x-host", "my-el"]) {
      expect(canHost(document.createElement(name))).toBe(true);
    }
    for (const name of ["iframe", "table", "img", "li", "a", "template", "input"]) {
      expect(canHost(document.createElement(name))).toBe(false);
    }
  });
  test("an added table isn't looked up; an added host is", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const table = document.createElement("table");
    const div = document.createElement("div");
    document.body.append(table, div);
    await settle();
    expect(lookups).toContain(div);
    expect(lookups).not.toContain(table);
  });
});

describe("handing frames over", () => {
  test("a frame in a closed root is handed once per window", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const h = host("closed", "<iframe></iframe>");
    document.body.append(h);
    await settle();
    const frame = roots.get(h)!.querySelector("iframe")!;
    expect(handed).toEqual([frame.contentWindow]);
    // Another record that names it again hands nothing new.
    document.body.append(document.createElement("span"));
    await settle();
    expect(handed).toHaveLength(1);
  });
  test("frames in roots nested in a closed root, and in an added subtree", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const outer = host("closed", "");
    const inner = host("closed", "<iframe></iframe>", "x-inner");
    roots.get(outer)!.append(inner);
    const wrapper = document.createElement("section");
    wrapper.append(document.createElement("p"), outer);
    document.body.append(wrapper);
    await settle();
    expect(handed).toEqual([roots.get(inner)!.querySelector("iframe")!.contentWindow]);
  });
  test("a frame in the light DOM isn't handed", async () => {
    stop = installShadowFrameWatch(names, lookup);
    document.body.append(document.createElement("iframe"));
    await settle();
    expect(handed).toEqual([]);
  });
  test("a known root's frames, and its nested roots', are handed again when its host is added again", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const outer = host("closed", "<iframe></iframe>");
    const inner = host("closed", "<iframe></iframe>");
    roots.get(outer)!.append(inner);
    document.body.append(outer);
    await settle();
    expect(handed).toHaveLength(2);
    const box = document.body.appendChild(document.createElement("div"));
    box.append(outer);
    await settle();
    const frames = [
      roots.get(outer)!.querySelector("iframe")!,
      roots.get(inner)!.querySelector("iframe")!,
    ];
    // A moved frame has a new window, handed again.
    expect(handed.slice(2)).toEqual(frames.map((f) => f.contentWindow));
  });
  test("a frame added later into a root found earlier", async () => {
    stop = installShadowFrameWatch(names, lookup);
    const h = host("closed", "");
    document.body.append(h);
    await settle();
    const frame = document.createElement("iframe");
    roots.get(h)!.append(frame);
    await settle();
    expect(handed).toEqual([frame.contentWindow]);
  });
});

describe("the end of loading", () => {
  afterEach(() => {
    delete (document as unknown as { readyState?: string }).readyState;
  });
  test("a root that no record names is found when the document stops loading, once", async () => {
    Object.defineProperty(document, "readyState", { value: "loading", configurable: true });
    stop = installShadowFrameWatch(names, lookup);
    const h = document.body.appendChild(document.createElement("div"));
    await settle();
    // A root the parser attaches, and fills, makes no record the watch sees.
    const root = nativeAttach.call(h, { mode: "closed" });
    root.innerHTML = "<iframe></iframe>";
    roots.set(h, root);
    await settle();
    expect(handed).toEqual([]);
    Object.defineProperty(document, "readyState", { value: "complete", configurable: true });
    document.dispatchEvent(new Event("readystatechange"));
    await settle();
    expect(handed).toEqual([root.querySelector("iframe")!.contentWindow]);
    const count = lookups.length;
    document.dispatchEvent(new Event("readystatechange"));
    await settle();
    expect(lookups.length).toBe(count);
  });
});

describe("watched documents", () => {
  test("a document the injected script names is observed, once", async () => {
    const target = Object.assign(new EventTarget(), { now: () => Date.now() });
    vi.spyOn(window, "performance", "get").mockReturnValue(target as unknown as Performance);
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    stop = installShadowFrameWatch(names, lookup);
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const observedBefore = observe.mock.calls.length;
    const ask = (): void => {
      target.dispatchEvent(
        new MessageEvent(names.watch, { data: "w", source: frame.contentWindow })
      );
    };
    ask();
    ask();
    expect(observe.mock.calls.slice(observedBefore).filter(([node]) => node === doc)).toHaveLength(
      1
    );
    const h = host("closed", "<iframe></iframe>");
    doc.body.append(h);
    await settle();
    expect(handed).toEqual([roots.get(h)!.querySelector("iframe")!.contentWindow]);
  });
});

describe("cross-origin frame contexts", () => {
  const xo = {
    top: {
      get location(): never {
        throw new DOMException("x", "SecurityError");
      },
    },
  };
  test("the test: top, a same-origin frame, a frame whose top can't be read", () => {
    expect(isCrossOriginFrameContext(window)).toBe(false);
    const frame = document.body.appendChild(document.createElement("iframe"));
    expect(isCrossOriginFrameContext(frame.contentWindow!)).toBe(false);
    expect(isCrossOriginFrameContext(xo as unknown as Window)).toBe(true);
  });
  test("nothing is watched there", () => {
    vi.spyOn(window, "top", "get").mockReturnValue(xo.top as unknown as Window);
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    stop = installShadowFrameWatch(names, lookup);
    expect(observe).not.toHaveBeenCalled();
  });
});
