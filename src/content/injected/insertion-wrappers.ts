/**
 * Wrap every DOM method that can put a frame into a document, in one realm.
 *
 * A frame's window can be read through `window[n]` in the statement after the
 * one that inserted it, which no `contentWindow` getter or MutationObserver
 * sees. So each insertion method scans what it inserted before it returns. A
 * method left out here is a frame with the real time zone and position.
 */
import {
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  arrayPush,
  childNodesOf,
  defaultViewOf,
  documentElementOf,
  NativeQueueMicrotask,
  nativeCall,
  nodeTypeOf,
  parentElementOf,
  parentNodeOf,
  queryAll,
  readyStateOf,
  shadowRootClonableOf,
  shadowRootOf,
  windowLengthOf,
  argAt,
  NativeWeakMap,
  NativeWeakSet,
  regExpTest,
  stringSlice,
  weakMapGet,
  weakMapSet,
  weakSetAdd,
  weakSetHas,
} from "@/shared/intrinsics";
import {
  accessorMaskName,
  callNative,
  disguiseAsNative,
  installOverride,
  registerOverride,
  stripConstruct,
} from "./function-masking";
import { request } from "./channel";

type Method = (...args: unknown[]) => unknown;

/** Run `run` for each name. Indexed: `for…of` runs the page's array iterator. */
function each<T>(names: readonly T[], run: (name: T) => void): void {
  for (let i = 0; i < names.length; i++) run(names[i]);
}

/**
 * The nodes an insertion of `args` puts in place. A DocumentFragment's
 * children move out of it, so they're read first. Never throws: a missing or
 * non-Node argument reaches the native, which throws its own error.
 */
function insertedNodes(args: ArrayLike<unknown>, count: number): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < count; i++) {
    const node = args[i];
    if (typeof node !== "object" || node === null) continue;
    try {
      if (nodeTypeOf(node) !== 11) {
        arrayPush(out, node as Node);
        continue;
      }
      const nodes = childNodesOf(node);
      for (let j = 0; j < nodes.length; j++) arrayPush(out, nodes[j]);
    } catch {
      // Not a Node; the native rejects it.
    }
  }
  return out;
}

/**
 * The parent to scan after `self` gained siblings: its parent element, or,
 * for a shadow root's child (whose `parentElement` is null), the shadow root.
 */
function insertionParent(self: unknown): Node {
  return parentElementOf(self) ?? parentNodeOf(self) ?? (self as Node);
}

/**
 * Scan the open shadow roots in `root`'s subtree, and theirs, recursively: the
 * declarative roots `setHTML`, `setHTMLUnsafe` and `parseHTMLUnsafe` create,
 * which `querySelectorAll` doesn't reach into. Closed roots can't be read.
 */
function scanOpenShadowRoots(root: Node, scan: (node: Node) => void): void {
  let hosts: ArrayLike<Element>;
  try {
    hosts = queryAll(root, "*");
  } catch {
    return;
  }
  for (let i = 0; i < hosts.length; i++) {
    let shadow: ShadowRoot | null = null;
    try {
      shadow = shadowRootOf(hosts[i]);
    } catch {
      shadow = null;
    }
    if (shadow) {
      noteShadowRoot(shadow);
      scan(shadow);
      scanOpenShadowRoots(shadow, scan);
    }
  }
}

/**
 * Whether a shadow root that is copied with its host has been seen, in any
 * realm this script patched: one `attachShadow` made, or one a wrapped parser
 * declared. Until then copies aren't walked: walking every copy's elements
 * made deep copies about twice as slow. A root the page's own HTML declares
 * isn't seen (docs/API.md Known Limitations #4, declarative shadow roots).
 */
let clonableRootSeen = false;
function noteShadowRoot(root: unknown): void {
  if (clonableRootSeen) return;
  try {
    clonableRootSeen = shadowRootClonableOf ? shadowRootClonableOf(root) === true : true;
  } catch {
    // Not a shadow root.
  }
}

/**
 * Scan the open shadow roots a copy holds, its own included: `cloneNode`,
 * `importNode` and `Range.cloneContents` copy a host's clonable shadow root,
 * frames and all, and no insertion sees into it later. The frames found there
 * have no window yet, so they're kept and patched once an insertion gives them
 * one.
 */
function scanCopiedShadowRoots(copy: unknown, scan: (node: Node) => void): void {
  if (!clonableRootSeen || typeof copy !== "object" || copy === null) return;
  let own: ShadowRoot | null = null;
  try {
    own = nodeTypeOf(copy) === 1 ? shadowRootOf(copy) : null;
  } catch {
    return;
  }
  if (own) {
    scan(own);
    scanOpenShadowRoots(own, scan);
  }
  scanOpenShadowRoots(copy as Node, scan);
}

/** A document's window, its number of frames and its last frame, before a call. */
interface Frames {
  win: Window;
  count: number;
  last: Window | undefined;
}
/**
 * Read with captured natives, or null when they can't be read (no window, not
 * a document): the caller then scans the whole document.
 */
function framesOf(doc: unknown): Frames | null {
  if (!windowLengthOf) return null;
  try {
    const win = defaultViewOf(doc);
    if (!win) return null;
    const count = windowLengthOf(win);
    return { win, count, last: lastFrame(win, count) };
  } catch {
    return null;
  }
}
function lastFrame(win: Window, count: number): Window | undefined {
  return count > 0 ? (win as unknown as Record<number, Window>)[count - 1] : undefined;
}
/**
 * Whether a call may have given the document a frame. A window lists its
 * frames in the order they were made, in Chromium, Firefox and WebKit alike,
 * whatever their place in the document, so a frame made by the call, one the
 * parser moved included, is the last one. Same count and same last window:
 * no frame the call made is still there.
 */
function framesChanged(before: Frames | null): boolean {
  if (!before || !windowLengthOf) return true;
  try {
    const count = windowLengthOf(before.win);
    return count !== before.count || lastFrame(before.win, count) !== before.last;
  } catch {
    return true;
  }
}
/**
 * Whether a write may give the document a declarative shadow root: its input,
 * with the end of the document's earlier input (an attribute name can be split
 * across writes), names `shadowrootmode`, the one attribute that makes one. A
 * document whose input has named it, or been given anything but strings
 * (converting those here would run the page's code), stays reported from then
 * on. Only such writes are reported as writes to the content script, which
 * looks up then everything the document's earlier writes made
 * (`content/shadow-frames.ts`).
 */
const ROOT_ATTRIBUTE = /shadowrootmode/i;
/** Enough of the earlier input to complete the attribute's name. */
const TAIL_LENGTH = 13;
const declaring = new NativeWeakSet<object>();
const inputTails = new NativeWeakMap<object, string>();
function mayDeclareRoot(doc: object, args: unknown[]): boolean {
  if (weakSetHas(declaring, doc)) return true;
  let tail = weakMapGet(inputTails, doc) ?? "";
  for (let i = 0; i < args.length; i++) {
    const part = args[i];
    if (
      typeof part !== "string" ||
      regExpTest(ROOT_ATTRIBUTE, part) ||
      (tail !== "" && regExpTest(ROOT_ATTRIBUTE, tail + stringSlice(part, 0, TAIL_LENGTH)))
    ) {
      weakSetAdd(declaring, doc);
      return true;
    }
    tail = stringSlice(part.length >= TAIL_LENGTH ? part : tail + part, -TAIL_LENGTH);
  }
  weakMapSet(inputTails, doc, tail);
  return false;
}
/** A document's window, or null when it has none or `doc` isn't a document. */
function windowOf(doc: unknown): Window | null {
  try {
    return defaultViewOf(doc);
  } catch {
    return null;
  }
}
/** Whether `doc` is a document that is loading. */
function isLoading(doc: unknown): boolean {
  try {
    return readyStateOf(doc) === "loading";
  } catch {
    return false;
  }
}
/** A document's root element, or null when there is none or `doc` isn't a document. */
function rootOf(doc: unknown): Element | null {
  try {
    return documentElementOf(doc);
  } catch {
    return null;
  }
}
/**
 * `scan` patches the frames in a node's subtree. `checkPending` looks again at
 * the frames in shadow trees that had no window yet when they were seen: they
 * aren't in the window's frame list, so a call that leaves the list as it was
 * can still have connected one. `patchWindow` patches a frame's realm
 * where it needs it (`patchIframeWindow`).
 */
export function installInsertionWrappers(
  realm: Window & typeof globalThis,
  scan: (node: Node) => void,
  checkPending: () => void,
  patchWindow: (win: Window) => void
): void {
  const scanEach = (nodes: Node[]): void => {
    for (let i = 0; i < nodes.length; i++) scan(nodes[i]);
  };
  const prototypeOf = (name: string): object | undefined =>
    (realm as unknown as Record<string, { prototype?: object } | undefined>)[name]?.prototype;

  /** Wrap `proto[name]`, if it's there, with the native and a scan around it. */
  const wrap = (
    proto: object | undefined,
    name: string,
    run: (native: Method, self: unknown, args: unknown[]) => unknown
  ): void => {
    const native = proto && (proto as Record<string, unknown>)[name];
    if (!proto || typeof native !== "function") return;
    installOverride(proto, name, function (this: unknown, ...args: unknown[]): unknown {
      return run(native as Method, this, args);
    });
  };

  /** A method whose Node arguments are what it inserts. */
  const inserting = (
    proto: object | undefined,
    name: string,
    count: (args: unknown[]) => number = (args) => args.length
  ): void => {
    wrap(proto, name, (native, self, args) => {
      const nodes = insertedNodes(args, count(args));
      const result = callNative<unknown>(native, self, args);
      scanEach(nodes);
      return result;
    });
  };

  const node = prototypeOf("Node");
  // The second argument of these is the node to insert before, or the one removed.
  inserting(node, "appendChild", () => 1);
  inserting(node, "insertBefore", () => 1);
  inserting(node, "replaceChild", () => 1);
  each(["Element", "Document", "DocumentFragment"], (name) => {
    const proto = prototypeOf(name);
    inserting(proto, "append");
    inserting(proto, "prepend");
    inserting(proto, "replaceChildren");
    inserting(proto, "moveBefore", () => 1);
  });
  each(["Element", "CharacterData", "DocumentType"], (name) => {
    const proto = prototypeOf(name);
    inserting(proto, "before");
    inserting(proto, "after");
    inserting(proto, "replaceWith");
  });

  const range = prototypeOf("Range");
  inserting(range, "insertNode", () => 1);
  inserting(range, "surroundContents", () => 1);

  // Copies, which can hold copied shadow roots (`scanCopiedShadowRoots`).
  const copying = (proto: object | undefined, name: string): void => {
    wrap(proto, name, (native, self, args) => {
      const copy = callNative<unknown>(native, self, args);
      scanCopiedShadowRoots(copy, scan);
      return copy;
    });
  };
  // The shadow roots copies can carry: noted as they're made.
  wrap(prototypeOf("Element"), "attachShadow", (native, self, args) => {
    const root = callNative<unknown>(native, self, args);
    noteShadowRoot(root);
    return root;
  });
  copying(node, "cloneNode");
  copying(prototypeOf("Document"), "importNode");
  copying(range, "cloneContents");

  const element = prototypeOf("Element");
  wrap(element, "insertAdjacentElement", (native, self, args) => {
    const result = callNative<unknown>(native, self, args);
    scan(argAt(args, 1) as Node);
    return result;
  });
  wrap(element, "insertAdjacentHTML", (native, self, args) => {
    callNative<void>(native, self, args);
    scan(insertionParent(self));
  });
  // Methods that parse HTML into `this`, open declarative shadow roots included.
  each(["Element", "ShadowRoot"], (name) => {
    each(["setHTML", "setHTMLUnsafe"], (method) => {
      wrap(prototypeOf(name), method, (native, self, args) => {
        const result = callNative<unknown>(native, self, args);
        scan(self as Node);
        scanOpenShadowRoots(self as Node, scan);
        return result;
      });
    });
  });
  // The HTML insertion methods that parse into `this` (feature-detected).
  each(["Element", "ShadowRoot"], (name) => {
    each(["appendHTML", "appendHTMLUnsafe", "prependHTML", "prependHTMLUnsafe"], (method) => {
      wrap(prototypeOf(name), method, (native, self, args) => {
        const result = callNative<unknown>(native, self, args);
        scan(self as Node);
        scanOpenShadowRoots(self as Node, scan);
        return result;
      });
    });
  });
  // And those that parse next to `this`, into its parent. The parent is read
  // first: `replaceWithHTML` removes `this`.
  each(["Element", "CharacterData"], (name) => {
    each(
      [
        "afterHTML",
        "afterHTMLUnsafe",
        "beforeHTML",
        "beforeHTMLUnsafe",
        "replaceWithHTML",
        "replaceWithHTMLUnsafe",
      ],
      (method) => {
        wrap(prototypeOf(name), method, (native, self, args) => {
          const parent = insertionParent(self);
          const result = callNative<unknown>(native, self, args);
          scan(parent);
          scanOpenShadowRoots(parent, scan);
          return result;
        });
      }
    );
  });
  // `Document.parseHTMLUnsafe` and `Document.parseHTML` return a document whose
  // open declarative roots can hold frames; scanning them now keeps those
  // frames on the pending list, so a later insertion that gives them a window
  // patches them.
  const documentCtor = (realm as unknown as Record<string, unknown>).Document as
    Record<string, unknown> | undefined;
  each(["parseHTMLUnsafe", "parseHTML"], (method) => {
    wrap(documentCtor, method, (native, self, args) => {
      const parsed = callNative<Document>(native, self, args);
      scanOpenShadowRoots(parsed, scan);
      return parsed;
    });
  });

  // The parser, which writes anywhere in the document, and editing commands.
  // Scanning a whole document after each call made many calls quadratic, so
  // the document is scanned only when its frames changed (`framesOf`).
  // `execCommand` is judged by its effect, not by its command name. The
  // waiting shadow-tree frames are looked at after every call (the scan does
  // that too): the parser can put back an element that holds one.
  //
  // Safari: WebKit runs the extension's document_start scripts again in the
  // same document when the parser makes it a new root element (a write after
  // `document.open`, or one that opens a closed document, and `close` on an
  // opened document nothing was written into), and they install over the
  // parent's patch. So after a call that gave a frame's document a new root
  // element the parent reaches that frame again, and a microtask later, after
  // the new layer's own observers have run, the frames in it; each is patched
  // again if another layer patched over it (`patchIframeWindow`).
  const document = prototypeOf("Document");
  const repatchIfNewRoot = (self: unknown, root: Element | null): void => {
    if (rootOf(self) === root) return;
    try {
      const win = defaultViewOf(self);
      if (!win || win === window) return;
      patchWindow(win);
      NativeQueueMicrotask(() => {
        scan(self as Node);
      });
    } catch {
      // Not a document.
    }
  };
  //
  // `write`, `writeln` and `close` are parser input: the content script is
  // told when each that may declare a shadow root (`mayDeclareRoot`) starts
  // and ends ("b", "a"), and when `close` ran ("c"), so it looks up what the
  // parser made (`content/shadow-frames.ts`).
  // A write that opens the document, as `open` does, is reported as `open` is
  // ("o", `window-open.ts`). In Chromium and Firefox, where opening a document
  // removes its listeners, each write is preceded by one with no input, which
  // opens the document where the write would and does nothing where it
  // wouldn't (and asks no Trusted Types policy), and an open is reported
  // before any of the input is parsed. Once that leaves the document loading,
  // the writes that follow in the same script go on at the parser's insertion
  // point until `close`, so they skip it (`writingInto`). On Safari, where
  // WebKit runs the extension's scripts again in the document a write opened
  // (above), a write after which the document has a new root element, or is
  // loading when it wasn't, is reported once it returns.
  const nativeWrite = document && (document as Record<string, unknown>).write;
  let writingInto: unknown = null;
  const forget = (): void => {
    writingInto = null;
  };
  const reportOpened = (self: unknown): void => {
    const win = windowOf(self);
    if (win) request(win, "o");
  };
  /** Whether the write into `self` can't open it: it's loading after the one with no input. */
  const openFirst = (self: unknown): boolean => {
    if (__SAFARI__ || typeof nativeWrite !== "function") return false;
    if (self === writingInto && isLoading(self)) return true;
    const wasLoading = isLoading(self);
    const root = rootOf(self);
    try {
      callNative<void>(nativeWrite as Method, self, []);
    } catch {
      // The write itself fails the same way, or reports what it opened.
      return false;
    }
    if (rootOf(self) !== root || (!wasLoading && isLoading(self))) reportOpened(self);
    if (!isLoading(self)) return false;
    if (writingInto === null) NativeQueueMicrotask(forget);
    writingInto = self;
    return true;
  };
  each(["write", "writeln", "execCommand"], (name) => {
    const parses = name !== "execCommand";
    wrap(document, name, (native, self, args) => {
      const input = parses && typeof self === "object" && self !== null;
      const opensReported = input && openFirst(self);
      const win = input && mayDeclareRoot(self, args) ? windowOf(self) : null;
      if (win) request(win, "b");
      const check = input && !win && !opensReported;
      const root = check || __SAFARI__ ? rootOf(self) : null;
      const wasLoading = check && isLoading(self);
      try {
        const before = framesOf(self);
        const result = callNative<unknown>(native, self, args);
        if (__SAFARI__) repatchIfNewRoot(self, root);
        if (framesChanged(before)) scan(self as Node);
        else checkPending();
        return result;
      } finally {
        if (win) {
          request(win, "a");
        } else if (check && (rootOf(self) !== root || (!wasLoading && isLoading(self)))) {
          reportOpened(self);
        }
      }
    });
  });
  wrap(document, "close", (native, self, args) => {
    if (self === writingInto) writingInto = null;
    const win = windowOf(self);
    if (win) request(win, "b");
    try {
      const root = __SAFARI__ ? rootOf(self) : null;
      const result = callNative<unknown>(native, self, args);
      if (__SAFARI__) repatchIfNewRoot(self, root);
      return result;
    } finally {
      if (win) {
        request(win, "a");
        request(win, "c");
      }
    }
  });

  /**
   * Wrap an HTML-parsing setter. `target` picks what to scan, read before the
   * native runs: setting `outerHTML` removes the element from its parent.
   */
  const wrapSetter = (
    proto: object | undefined,
    name: "innerHTML" | "outerHTML" | "body",
    target: (self: Element, value: unknown) => Node
  ): void => {
    const desc = proto && ObjectGetOwnPropertyDescriptor(proto, name);
    if (!proto || !desc?.set) return;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-bound via nativeCall inside the wrapper
    const nativeSet = desc.set;
    const setter = stripConstruct(function (this: Element, value: string) {
      let scanned: Node | null = null;
      try {
        scanned = target(this, value);
      } catch {
        // A foreign receiver: the native setter throws for it.
      }
      nativeCall(nativeSet, this, value);
      if (scanned) scan(scanned);
    });
    // Native accessor shape: `name` "set innerHTML", and the engine's own
    // accessor toString (see accessorMaskName), as for the iframe getters.
    registerOverride(setter, accessorMaskName("set", name, nativeSet));
    disguiseAsNative(setter, `set ${name}`, 1);
    ObjectDefineProperty(proto, name, {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: passing the original getter to defineProperty
      get: desc.get,
      set: setter,
      configurable: desc.configurable,
      enumerable: desc.enumerable,
    });
  };
  wrapSetter(element, "innerHTML", (self) => self);
  wrapSetter(element, "outerHTML", (self) => insertionParent(self));
  wrapSetter(prototypeOf("ShadowRoot"), "innerHTML", (self) => self);
  // `document.body = element` inserts the element (a body or a frameset).
  wrapSetter(document, "body", (_self, value) => value as Node);
}
