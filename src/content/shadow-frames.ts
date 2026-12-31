/**
 * Frames in shadow roots the injected script can't open.
 *
 * The injected script finds frames in what insertions add and in the shadow
 * roots it can read. This content script, in its own world, opens shadow roots
 * with the extension's own lookup, watches the document for them and hands
 * each frame it finds in one to the injected script, which patches it as it
 * patches every other frame (`patchIframeWindow`).
 *
 * Nothing here is reachable from the page: the observers, the lookups and the
 * listeners belong to this world. The handover is a `MessageEvent` under this
 * document's private name (`shared/channel.ts`) whose `source` is the frame's
 * window; the injected script's requests come back the same way, on
 * `performance`, or on Safari on the window (`content/injected/channel.ts`).
 *
 * Not installed in cross-origin frame contexts, where iframe patching isn't
 * either (`shared/frame-context.ts`).
 */
import type { ChannelNames } from "@/shared/channel";
import { isCrossOriginFrameContext } from "@/shared/frame-context";

/** An element's shadow root, open or closed, or null. */
export type RootLookup = (el: Element) => ShadowRoot | null;

interface DomApi {
  openOrClosedShadowRoot?: (el: Element) => ShadowRoot | null;
}

/**
 * How to read an element's shadow root, open or closed: `chrome.dom`'s
 * `openOrClosedShadowRoot`, else `browser.dom`'s, else Firefox's
 * `Element.prototype.openOrClosedShadowRoot`, else `shadowRoot`.
 * Chosen once; each call gives null on error.
 */
export function pickRootLookup(scope: object = globalThis): RootLookup {
  const global = scope as Record<string, unknown>;
  for (const name of ["chrome", "browser"]) {
    let dom: DomApi | undefined;
    try {
      dom = (global[name] as { dom?: DomApi } | undefined)?.dom;
    } catch {
      dom = undefined;
    }
    const read = dom?.openOrClosedShadowRoot;
    if (dom && typeof read === "function") {
      const api = dom;
      return (el) => {
        try {
          return api.openOrClosedShadowRoot?.(el) ?? null;
        } catch {
          return null;
        }
      };
    }
  }
  const proto = (global.Element as { prototype?: object } | undefined)?.prototype;
  if (proto && "openOrClosedShadowRoot" in proto) {
    return (el) => {
      try {
        return (
          (el as Element & { openOrClosedShadowRoot?: ShadowRoot | null }).openOrClosedShadowRoot ??
          null
        );
      } catch {
        return null;
      }
    };
  }
  return (el) => {
    try {
      return el.shadowRoot;
    } catch {
      return null;
    }
  };
}

/** The elements that can host a shadow root (DOM `attachShadow`), besides custom elements. */
const HOST_NAMES = new Set([
  "article",
  "aside",
  "blockquote",
  "body",
  "div",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "main",
  "nav",
  "p",
  "section",
  "span",
]);

/** Whether an element can host a shadow root: only these are looked up. */
export function canHost(el: Element): boolean {
  const name = el.localName;
  return HOST_NAMES.has(name) || name.indexOf("-") > 0;
}

const OBSERVE: MutationObserverInit = { childList: true, subtree: true };
/** While a document loads: text the parser appends to a text node is a record too. */
const OBSERVE_TEXT: MutationObserverInit = { childList: true, subtree: true, characterData: true };

function isShadowRoot(node: Node | null): node is ShadowRoot {
  return !!node && node.nodeType === 11 && !!(node as ShadowRoot).host;
}

function loading(doc: Document): boolean {
  try {
    return doc.readyState === "loading";
  } catch {
    return false;
  }
}

/** A loading document's lookups (rules 3 to 7), dropped when it stops loading. */
interface LoadState {
  /** Elements to look up again in the window task. */
  win: Element[];
  /** The last write that named anything: its elements. */
  write: Element[];
  /** The elements named during the write in progress, or null outside one. */
  writeNew: Element[] | null;
  /** Nested write calls in progress. */
  inWrite: number;
  /** Looked through since it last started loading. */
  swept: boolean;
  /** A write was reported since it last started loading. */
  reported: boolean;
  /** Observed with `characterData` too. */
  text: boolean;
}

/**
 * Watch this document, and every document the injected script names, for
 * shadow roots, and hand the frames in them to the injected script.
 *
 * Rule 1. Every added element that can host a root is looked up. A root found
 * for the first time is observed and scanned: its frames handed, its elements
 * looked up (roots nested in it). A root seen before, met again because its
 * host was added again, has its frames handed again (a frame that is moved
 * gets a new window), and so do the roots found inside it.
 * Rule 2. An added element with children has its subtree walked the same way
 * (a host in a parsed fragment).
 *
 * While a document loads, each trigger also looks up again what its own
 * records and events name; page code can only add to what they name:
 * Rule 3. At every observer callback: the hosts among the ancestors (across
 * shadow roots) of each record's target and added elements, and the rightmost
 * element path from each record's previous sibling, walked to its end, where
 * the parser was when it inserted after it, into the roots of the hosts on it
 * (a table on the path adds the path of the element before it, where the
 * parser puts what it moves out of a table). What has no root yet goes on the window list. While loading, text
 * appended to a text node is a record too.
 * Rule 4. One task per window of callbacks looks the window list up again.
 * Rule 5. Two task hops after a script's `load` or `error`: the hosts around
 * where it was inserted, and the window list.
 * Rule 6. A `document.write` that may declare a root, or `close` (the injected
 * script's "b" and "a" requests): the elements its records name are its chain;
 * after it, that chain and the document's last chain are looked up again. The
 * first such write in each load of a document starts its chain with every
 * element there without a root, since the writes before it weren't reported.
 * Rule 7. At each `readystatechange` and `close` ("c"), the window list and the
 * write chain; when the document stops loading, once more everything in it
 * and in the roots in it.
 * Rule 8. A request about a document this world doesn't watch yet starts
 * watching it, whichever realm's wrapper sent it.
 *
 * A frame is handed once per window. Nothing here keeps a node or window
 * alive that the page has let go: what is remembered is keyed weakly by what
 * it is about, and a loading document's lists hold only what is still in it.
 * Nothing is installed in a cross-origin frame context. Returns a function that stops the watch.
 */
export function installShadowFrameWatch(
  names: ChannelNames,
  rootOf: RootLookup = pickRootLookup()
): () => void {
  if (isCrossOriginFrameContext(window)) return () => {};
  const seenRoots = new WeakSet<ShadowRoot>();
  /** Each host's root, once found: read to hand a root's inner roots again with it. */
  const rootOfHost = new WeakMap<Element, ShadowRoot>();
  /** The windows already handed. */
  const handed = new WeakSet<Window>();
  const observed = new WeakSet<Document>();
  const states = new WeakMap<Document, LoadState>();
  /** Where each script of a loading document was inserted (rule 5). */
  const scriptParent = new WeakMap<Element, WeakRef<Node>>();
  let stopped = false;

  const stateOf = (doc: Document): LoadState => {
    let state = states.get(doc);
    if (!state) {
      state = {
        win: [],
        write: [],
        writeNew: null,
        inWrite: 0,
        swept: false,
        reported: false,
        text: false,
      };
      states.set(doc, state);
    }
    return state;
  };

  const hand = (frame: Element): void => {
    let win: Window | null = null;
    try {
      win = (frame as HTMLIFrameElement).contentWindow;
    } catch {
      win = null;
    }
    if (!win || handed.has(win)) return;
    handed.add(win);
    const source = win;
    // After the observer callbacks of this notification, so after the
    // injected script listens again following a `document.open`.
    queueMicrotask(() => {
      try {
        window.dispatchEvent(new MessageEvent(names.frame, { source }));
      } catch {
        // The window is gone.
      }
    });
  };

  /** A root's frames, and those of the roots found in it, handed again. */
  const handAgain = (root: ShadowRoot): void => {
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.localName === "iframe") {
        hand(el);
      } else {
        const inner = rootOfHost.get(el);
        if (inner) handAgain(inner);
      }
    }
  };

  const newRoot = (root: ShadowRoot): void => {
    seenRoots.add(root);
    let host: Element | null = null;
    try {
      host = root.host;
      rootOfHost.set(host, root);
    } catch {
      // Not a root after all.
    }
    rootObserver.observe(root, OBSERVE);
    const doc = host?.ownerDocument;
    const state = doc && loading(doc) ? stateOf(doc) : null;
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.localName === "iframe") hand(el);
      else if (canHost(el) && !lookup(el) && state) state.win.push(el);
    }
  };

  /** Look an element up; a root seen for the first time is observed and scanned. */
  const lookup = (el: Element): ShadowRoot | null => {
    const root = rootOf(el);
    if (root && !seenRoots.has(root)) newRoot(root);
    return root;
  };

  /** As `lookup`, for an element just added: a root seen before has its frames handed again. */
  const lookupAdded = (el: Element): ShadowRoot | null => {
    const root = rootOf(el);
    if (root) {
      if (seenRoots.has(root)) handAgain(root);
      else newRoot(root);
    }
    return root;
  };

  /** The node above `node`, crossing from a shadow root to its host. */
  const up = (node: Node): Node | null => {
    const parent = node.parentNode;
    return isShadowRoot(parent) ? parent.host : parent;
  };

  /** Rule 3: the hosts among `node` and its ancestors, each looked up once per callback. */
  const chainLook = (node: Node | null, seen: WeakSet<Element>, out: Element[]): void => {
    let at: Node | null = isShadowRoot(node) ? node.host : node;
    for (; at && at.nodeType === 1; at = up(at)) {
      const el = at as Element;
      if (seen.has(el)) break;
      seen.add(el);
      if (canHost(el) && !lookup(el)) out.push(el);
    }
  };

  /**
   * Rule 3: the rightmost element path from `node`, to its end, into the
   * shadow root of each host on it as well. A table on it also contributes the
   * path of the element before it, at most four tables deep: a parser-made
   * structure needs one level, because what the parser moves out of a table
   * can't hold a table.
   */
  const pathLook = (
    node: Node,
    seen: WeakSet<Element>,
    walked: WeakSet<Element>,
    out: Element[],
    depth = 0
  ): void => {
    let el: Element | null =
      node.nodeType === 1
        ? (node as Element)
        : ((node as CharacterData).previousElementSibling ?? null);
    for (; el; el = el.lastElementChild) {
      // Each element's steps run once per callback (`walked`), and its lookup
      // once, here or elsewhere (`seen`).
      if (walked.has(el)) continue;
      walked.add(el);
      const host = canHost(el);
      let root: ShadowRoot | null;
      if (seen.has(el)) {
        root = host ? (rootOfHost.get(el) ?? null) : null;
      } else {
        seen.add(el);
        root = host ? lookup(el) : null;
        if (host && !root) out.push(el);
      }
      // The parser fills a declared root as it fills an element: its path too.
      if (root?.lastElementChild) pathLook(root.lastElementChild, seen, walked, out, depth);
      if (depth < 4 && el.localName === "table" && el.previousElementSibling) {
        pathLook(el.previousElementSibling, seen, walked, out, depth + 1);
      }
    }
  };

  /** Look up again the connected elements still without a root; those it keeps. */
  const recheck = (list: Element[]): Element[] => {
    const keep: Element[] = [];
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.isConnected && !lookup(el)) keep.push(el);
    }
    return keep;
  };

  // Rule 4: one task per window of callbacks.
  let taskQueued = false;
  const taskDocs = new Set<Document>();
  const tasks = new MessageChannel();
  tasks.port1.onmessage = () => {
    taskQueued = false;
    if (stopped) return;
    for (const doc of taskDocs) {
      const state = stateOf(doc);
      recheck(state.win);
      state.win = [];
    }
    taskDocs.clear();
  };
  const queueTask = (doc: Document): void => {
    taskDocs.add(doc);
    if (taskQueued) return;
    taskQueued = true;
    tasks.port2.postMessage(0);
  };

  /**
   * A document that started loading, or loads again after `document.open`
   * (`again`, or once it was looked through at its last end of loading).
   */
  const startLoading = (doc: Document, again = false): LoadState => {
    const state = stateOf(doc);
    if (again || state.swept) state.reported = false;
    state.swept = false;
    if (!state.text) {
      state.text = true;
      documentObserver.observe(doc, OBSERVE_TEXT);
    }
    return state;
  };

  const handle = (records: MutationRecord[], inRoot: boolean): void => {
    const walked = new WeakSet<Element>();
    const seen = new WeakSet<Element>();
    const paths = new WeakSet<Element>();
    let doc: Document | null = null;
    let state: LoadState | null = null;
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const target = record.target;
      if (target.nodeType === 9) {
        addListeners(target as Document);
        if (loading(target as Document)) startLoading(target as Document);
      }
      const recordDoc = target.nodeType === 9 ? (target as Document) : target.ownerDocument;
      if (recordDoc !== doc) {
        doc = recordDoc;
        state = doc && loading(doc) ? stateOf(doc) : null;
        if (state && doc) queueTask(doc);
      }
      // Rule 3: what this record names.
      const out: Element[] = [];
      if (state) {
        const named = target.nodeType === 3 || target.nodeType === 8 ? target.parentNode : target;
        chainLook(named, seen, out);
        if (record.previousSibling) pathLook(record.previousSibling, seen, paths, out);
      }
      const added = record.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        // Where the parser put it: a later move of the script doesn't count.
        if (state && el.localName === "script" && !scriptParent.has(el)) {
          scriptParent.set(el, new WeakRef(target));
        }
        if (walked.has(el)) continue;
        if (el.localName === "iframe") {
          if (inRoot) hand(el);
        } else if (canHost(el) && !seen.has(el)) {
          seen.add(el);
          if (!lookupAdded(el) && state) out.push(el);
        }
        if (!el.firstElementChild) continue;
        const all = el.getElementsByTagName("*");
        for (let k = 0; k < all.length; k++) {
          const inner = all[k];
          if (walked.has(inner)) continue;
          walked.add(inner);
          seen.add(inner);
          if (inner.localName === "iframe") {
            if (inRoot) hand(inner);
          } else if (canHost(inner) && !lookupAdded(inner) && state) {
            out.push(inner);
          }
        }
      }
      if (state) {
        for (let k = 0; k < out.length; k++) {
          state.win.push(out[k]);
          if (state.writeNew) state.writeNew.push(out[k]);
        }
      }
    }
  };

  const run = (records: MutationRecord[], inRoot: boolean): void => {
    if (stopped) return;
    try {
      handle(records, inRoot);
    } catch {
      // A node that went away mid-callback.
    }
  };
  const documentObserver = new MutationObserver((records) => run(records, false));
  const rootObserver = new MutationObserver((records) => run(records, true));
  /** The records not yet delivered, handled now. */
  const flush = (): void => {
    const pending = documentObserver.takeRecords();
    if (pending.length) run(pending, false);
    const inRoots = rootObserver.takeRecords();
    if (inRoots.length) run(inRoots, true);
  };

  /** Every element that can host a root in `node`, and in the roots under it, looked up. */
  const sweepIn = (node: Document | ShadowRoot): void => {
    const all = node.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      if (!canHost(all[i])) continue;
      const root = lookup(all[i]);
      if (root) sweepIn(root);
    }
  };
  /** Rule 7: the document stopped loading. */
  const ended = (doc: Document): void => {
    const state = stateOf(doc);
    if (!state.swept) {
      state.swept = true;
      sweepIn(doc);
    }
    state.win = [];
    state.write = [];
    if (state.text) {
      state.text = false;
      documentObserver.observe(doc, OBSERVE);
    }
  };
  const recheckAll = (doc: Document): void => {
    const state = stateOf(doc);
    state.win = recheck(state.win);
    state.write = recheck(state.write);
  };

  const onReadyStateChange = (event: Event): void => {
    if (stopped) return;
    const doc = event.target as Node | null;
    if (!doc || doc.nodeType !== 9) return;
    flush();
    recheckAll(doc as Document);
    if (!loading(doc as Document)) ended(doc as Document);
  };
  // Rule 5: two hops, because the parser resumes in a task after the event.
  const onScriptDone = (event: Event): void => {
    if (stopped) return;
    const script = event.target as Element | null;
    if (!script || script.localName !== "script") return;
    const doc = script.ownerDocument;
    if (!loading(doc)) return;
    const parent = scriptParent.get(script)?.deref() ?? script.parentNode;
    let hops = 0;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      hops++;
      flush();
      if (parent) chainLook(parent, new WeakSet(), []);
      recheck(stateOf(doc).win);
      if (hops < 2 && loading(doc)) channel.port2.postMessage(0);
      else channel.port1.close();
    };
    channel.port2.postMessage(0);
  };

  /**
   * Listeners first on their targets, before any page listener: added at
   * document_start, and again after `document.open` (which erases them in
   * Chromium and Firefox), from the "o" request and from the record of the
   * document's own children. `readystatechange` and an element's `error` pass
   * the window before the document, so they're on the window; `load` never
   * reaches the window, so it's on the document. Capture phase.
   */
  const addListeners = (doc: Document): void => {
    let win: EventTarget | null = null;
    try {
      win = doc.defaultView;
    } catch {
      win = null;
    }
    const target = win ?? doc;
    target.addEventListener("readystatechange", onReadyStateChange, true);
    target.addEventListener("error", onScriptDone, true);
    doc.addEventListener("load", onScriptDone, true);
  };

  const observe = (doc: Document): void => {
    if (observed.has(doc)) return;
    observed.add(doc);
    documentObserver.observe(doc, OBSERVE);
    addListeners(doc);
    const state = loading(doc) ? startLoading(doc) : null;
    // Everything already there is looked up. In a document that is loading
    // (watched on request, or one WebKit runs this script in again after
    // `document.open`), the parser may be inside any of them: those without a
    // root start as its write chain and its window list.
    const all = doc.getElementsByTagName("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (canHost(el) && !lookup(el) && state) {
        state.write.push(el);
        state.win.push(el);
      }
    }
    if (state && state.win.length) queueTask(doc);
  };

  const fillWriteChain = (doc: Document, state: LoadState): void => {
    const all = doc.getElementsByTagName("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (canHost(el) && !lookup(el)) state.write.push(el);
    }
  };

  observe(document);

  /**
   * The injected script's requests (`content/injected/channel.ts`), about the
   * document of the event's `source`: "w" a realm it patched that runs no
   * content script of its own; "b" and "a" around a `write` or `close`; "o"
   * after `document.open`, or a write that opened the document; "c" after
   * `close`.
   */
  const onRequest = (event: Event): void => {
    if (stopped) return;
    try {
      const source = (event as MessageEvent).source as Window | null;
      const doc = source ? source.document : null;
      if (!doc) return;
      observe(doc);
      const data: unknown = (event as MessageEvent).data;
      if (data === "w") return;
      const state = stateOf(doc);
      flush();
      if (data === "o") {
        addListeners(doc);
        if (loading(doc)) startLoading(doc, true);
      } else if (data === "b") {
        // The first write reported in this load of the document (one that may
        // declare a root): earlier writes went unreported, so what they made
        // starts as its write chain.
        if (!state.reported) {
          state.reported = true;
          if (loading(doc)) fillWriteChain(doc, state);
        }
        state.inWrite++;
        if (state.inWrite === 1) state.writeNew = [];
      } else if (data === "a") {
        if (state.inWrite) state.inWrite--;
        if (state.inWrite === 0 && state.writeNew) {
          const named = state.writeNew.length > 0;
          const chain = recheck(state.writeNew);
          state.write = recheck(state.write);
          if (named) state.write = chain;
          state.writeNew = null;
        }
      } else if (data === "c") {
        recheckAll(doc);
        if (!loading(doc)) ended(doc);
      }
    } catch {
      // A window that is gone.
    }
  };
  const requests: EventTarget | undefined = __SAFARI__ ? window : window.performance;
  if (typeof requests?.addEventListener === "function") {
    requests.addEventListener(names.watch, onRequest, true);
  }
  return () => {
    stopped = true;
    documentObserver.disconnect();
    rootObserver.disconnect();
    tasks.port1.close();
    requests?.removeEventListener?.(names.watch, onRequest, true);
  };
}
