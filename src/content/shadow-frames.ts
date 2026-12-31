/**
 * Frames in shadow roots the injected script can't open.
 *
 * A frame whose first address is `javascript:` runs it in a realm where no
 * browser runs content scripts, so only its parent's injected script can patch
 * it. That script finds frames by scanning what insertions add and the open
 * shadow roots it can read, so it can't reach a frame in a closed root, in a
 * root the parser declared, or in a copy of a clonable root. This content
 * script, in its own world, can open every shadow root with the extension's
 * own API, so it watches the document for them and hands each frame it finds
 * to the injected script, which patches it as it patches every other frame
 * (`patchIframeWindow`).
 *
 * Nothing here is reachable from the page: the observers, the lookups and the
 * listeners belong to this world. The handover is a `MessageEvent` under this
 * document's private name (`shared/channel.ts`) whose `source` is the frame's
 * window; the injected script's requests come back the same way, on
 * `performance` (`content/injected/channel.ts`).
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
 * `openOrClosedShadowRoot` (Chromium, Safari 26), else `browser.dom`'s, else
 * Firefox's `Element.prototype.openOrClosedShadowRoot`, else `shadowRoot`
 * (Safari before 26: open roots only). Chosen once; each call gives null on
 * error.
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

/**
 * Watch this document, and every document the injected script names, for
 * shadow roots, and hand the frames in them to the injected script.
 *
 * - Every added element that can host a root is looked up. A root found for
 *   the first time is observed and scanned: its frames handed, its elements
 *   looked up (roots nested in it). A root seen before, met again because its
 *   host was added again, has its frames handed again (a frame that is moved
 *   gets a new window), and so do the roots found inside it.
 * - An added element with children has its subtree walked the same way (a
 *   host in a parsed fragment).
 * - When a document stops loading, the elements of the document and of the
 *   roots found while it loaded are looked up once more.
 * - A frame is handed once per window.
 *
 * Nothing is installed in a cross-origin frame context. Returns a function
 * that stops the watch.
 */
export function installShadowFrameWatch(
  names: ChannelNames,
  rootOf: RootLookup = pickRootLookup()
): () => void {
  if (isCrossOriginFrameContext(window)) return () => {};
  const seenRoots = new WeakSet<ShadowRoot>();
  /** The roots found inside each root, handed again with it. */
  const nested = new WeakMap<ShadowRoot, ShadowRoot[]>();
  /** Each handed frame's window when it was handed. */
  const handedWindow = new WeakMap<Element, Window>();
  const observed = new WeakSet<Document>();
  /** The roots found in each loading document, looked into again when it stops loading. */
  const loadingRoots = new WeakMap<Document, ShadowRoot[]>();
  /** Documents looked through since they last started loading. */
  const swept = new WeakSet<Document>();

  const hand = (frame: Element): void => {
    let win: Window | null = null;
    try {
      win = (frame as HTMLIFrameElement).contentWindow;
    } catch {
      win = null;
    }
    if (!win || handedWindow.get(frame) === win) return;
    handedWindow.set(frame, win);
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

  const handAgain = (root: ShadowRoot): void => {
    const frames = root.querySelectorAll("iframe");
    for (let i = 0; i < frames.length; i++) hand(frames[i]);
    const inner = nested.get(root);
    if (inner) for (let i = 0; i < inner.length; i++) handAgain(inner[i]);
  };

  const newRoot = (root: ShadowRoot): void => {
    seenRoots.add(root);
    let host: Element | null = null;
    try {
      host = root.host;
      const outer = host.getRootNode();
      if (isShadowRoot(outer)) {
        let list = nested.get(outer);
        if (!list) nested.set(outer, (list = []));
        list.push(root);
      }
    } catch {
      // Not a root after all.
    }
    rootObserver.observe(root, OBSERVE);
    const doc = host?.ownerDocument;
    if (doc && loading(doc)) {
      let list = loadingRoots.get(doc);
      if (!list) loadingRoots.set(doc, (list = []));
      list.push(root);
    }
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (el.localName === "iframe") hand(el);
      else if (canHost(el)) lookup(el);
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

  const handle = (records: MutationRecord[], inRoot: boolean): void => {
    const walked = new WeakSet<Element>();
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const target = record.target;
      if (target.nodeType === 9) watchLoading(target as Document);
      const added = record.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (node.nodeType !== 1) continue;
        const el = node as Element;
        if (walked.has(el)) continue;
        if (el.localName === "iframe") {
          if (inRoot) hand(el);
        } else if (canHost(el)) {
          lookupAdded(el);
        }
        if (!el.firstElementChild) continue;
        const all = el.getElementsByTagName("*");
        for (let k = 0; k < all.length; k++) {
          const inner = all[k];
          if (walked.has(inner)) continue;
          walked.add(inner);
          if (inner.localName === "iframe") {
            if (inRoot) hand(inner);
          } else if (canHost(inner)) {
            lookupAdded(inner);
          }
        }
      }
    }
  };

  const run = (records: MutationRecord[], inRoot: boolean): void => {
    try {
      handle(records, inRoot);
    } catch {
      // A node that went away mid-callback.
    }
  };
  const documentObserver = new MutationObserver((records) => run(records, false));
  const rootObserver = new MutationObserver((records) => run(records, true));

  const sweep = (doc: Document): void => {
    if (swept.has(doc)) return;
    swept.add(doc);
    const all = doc.getElementsByTagName("*");
    for (let i = 0; i < all.length; i++) if (canHost(all[i])) lookup(all[i]);
    const roots = loadingRoots.get(doc);
    loadingRoots.delete(doc);
    if (!roots) return;
    for (let i = 0; i < roots.length; i++) {
      const inner = roots[i].querySelectorAll("*");
      for (let k = 0; k < inner.length; k++) if (canHost(inner[k])) lookup(inner[k]);
    }
  };

  let stopped = false;
  const onReadyStateChange = (event: Event): void => {
    if (stopped) return;
    const doc = event.target as Node | null;
    if (!doc || doc.nodeType !== 9) return;
    if (!loading(doc as Document)) sweep(doc as Document);
  };

  /**
   * Listen for the document's end of loading, on its window in the capture
   * phase (`readystatechange` passes the window first). Again after
   * `document.open`, which erases listeners and starts it loading again: the
   * observer reports that as a change to the document's own children.
   */
  const watchLoading = (doc: Document): void => {
    let target: EventTarget = doc;
    try {
      target = doc.defaultView ?? doc;
    } catch {
      target = doc;
    }
    target.addEventListener("readystatechange", onReadyStateChange, true);
    if (loading(doc)) swept.delete(doc);
  };

  const observe = (doc: Document): void => {
    if (observed.has(doc)) return;
    observed.add(doc);
    documentObserver.observe(doc, OBSERVE);
    watchLoading(doc);
    const all = doc.getElementsByTagName("*");
    for (let i = 0; i < all.length; i++) if (canHost(all[i])) lookup(all[i]);
  };

  observe(document);

  // A document whose realm the injected script patched and that runs no
  // content script of its own (a frame whose first address is `javascript:`).
  const onRequest = (event: Event): void => {
    let doc: Document | null = null;
    try {
      const source = (event as MessageEvent).source as Window | null;
      doc = source ? source.document : null;
    } catch {
      doc = null;
    }
    if (doc) observe(doc);
  };
  const requests: EventTarget | undefined = window.performance;
  if (typeof requests?.addEventListener === "function") {
    requests.addEventListener(names.watch, onRequest, true);
  }
  return () => {
    stopped = true;
    documentObserver.disconnect();
    rootObserver.disconnect();
    requests?.removeEventListener?.(names.watch, onRequest, true);
  };
}
