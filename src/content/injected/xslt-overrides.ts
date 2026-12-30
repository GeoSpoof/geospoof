/* eslint-disable prefer-rest-params -- overrides pass the page's own `arguments` to the native (`callNative`), so a missing argument fails as it does natively. */
/**
 * XSLT / EXSLT date-time override.
 *
 * EXSLT's `date:date-time()` (`http://exslt.org/dates-and-times`) returns the
 * current date-time carrying the system UTC offset, e.g.
 * `"2026-06-17T23:13:38.058-04:00"`. The engine's XSLT processor computes it in
 * C++, below every `Date` / `Intl` / `Temporal` override, and a stylesheet can
 * take the value apart, so the result of a transform can't be repaired
 * afterwards.
 *
 * So the stylesheet itself asks for the spoofed time. When spoofing is on and a
 * stylesheet calls `date:date-time()` (itself, or in a stylesheet it imports
 * from a `blob:` or `data:` URL), the page's processor compiles a copy of it
 * instead, in which each call reads a global parameter of GeoSpoof's, set to the
 * spoofed instant for each transform (`xslt-date-rewrite.ts`). The page's
 * processor runs every transform itself, so a transform gives what the browser
 * gives in the spoofed zone, errors included, and the stylesheet is compiled,
 * and its imports loaded, as often as natively. When the page's stylesheet
 * changes after it was imported, the copy is made again before the next
 * transform, as the engine recompiles a stylesheet whose document changed.
 *
 * EXSLT dates are Gecko-only in practice (Chromium has no `XSLTProcessor`, and
 * WebKit has no EXSLT dates), so elsewhere nothing is rewritten.
 */
import {
  MathFloor,
  NativeBlob,
  NativeEncodeURIComponent,
  NativeMutationObserver,
  NativeWeakMap,
  ArrayIsArray,
  argAt,
  arrayPush,
  attrLocalNameOf,
  attrNamespaceOf,
  attrValueOf,
  attributesOf,
  bareObject,
  dateGetTime,
  documentCreateElementNS,
  documentElementOf,
  domParserParseFromString,
  elementLocalNameOf,
  elementNamespaceOf,
  elementPrefixOf,
  elementSetAttribute,
  firstChildOf,
  mutationObserverObserve,
  mutationObserverTakeRecords,
  namedNodeMapItem,
  namedNodeMapLength,
  nativeConstruct,
  nativeCreateObjectURL,
  nativeRevokeObjectURL,
  nextSiblingOf,
  nodeAppendChild,
  nodeCloneNode,
  nodeInsertBefore,
  nodeReplaceChild,
  nodeTypeOf,
  numberToString,
  NativeDOMParser,
  ownerDocumentOf,
  parentNodeOf,
  previousSiblingOf,
  readBlobUrlBytes,
  sequenceOf,
  stringStartsWith,
  textContentOf,
  weakMapGet,
  weakMapSet,
} from "@/shared/intrinsics";
import {
  EXSLT_DATES_NS,
  XSLT_NS,
  blobOrDataImports,
  dataUrlBytes,
  formatExsltDateTime,
  graphCallsDateTime,
  newImportGraph,
  parseStylesheetReadings,
  rewriteStylesheetGraph,
  stylesheetCallsDateTime,
  type ImportGraph,
} from "@/shared/xslt-date-rewrite";
import { OriginalDate, spoofingEnabled, timezoneData } from "./state";
import { getIntlBasedOffset, resolvePartsForDate } from "./timezone-helpers";
import { callNative, installOverride } from "./function-masking";
import { randomUnit } from "./safe-random";
import { createLogger } from "@/shared/utils/debug-logger";
const logger = createLogger("INJ");

/** What GeoSpoof knows about a processor's imported stylesheet, until `reset()`. */
interface Imported {
  /** The page's stylesheet node. */
  style: Node;
  /** Whether the page's processor holds GeoSpoof's copy of it. */
  copy: boolean;
  /** Whether the processor's stylesheet has to be compiled again before the next transform. */
  stale: boolean;
  /** The watch on the page's stylesheet document while the processor holds the copy. */
  watched: Watched | null;
  /** The number of changes to that document the processor's copy was made after. */
  version: number;
  /** The blob: and data: stylesheets it imports, read once. */
  graph: ImportGraph;
}
const imported = new NativeWeakMap<object, Imported>();
/** One observer per stylesheet document a copy was made from, counting the document's changes. */
interface Watched {
  observer: MutationObserver;
  version: number;
}
const watchedDocuments = new NativeWeakMap<object, Watched>();
/** The parameter names each processor was given, as the native converted them. */
const parameterNames = new NativeWeakMap<object, string[][]>();
/** Whether the engine has `date:date-time()`, once asked. */
let dateTimeSupported: boolean | undefined;
/** The name of the global parameter the copies read the instant from: random, so no stylesheet uses it. */
const NOW_PARAM = `g${numberToString(MathFloor(randomUnit() * 2 ** 52), 36)}`;
const NOW_REFERENCE = `$${NOW_PARAM}`;

/** `date:date-time()` for the current instant in the spoofed zone, or null. */
function spoofedNow(): string | null {
  if (!timezoneData) return null;
  const now = new OriginalDate();
  const parts = resolvePartsForDate(now, timezoneData.identifier);
  if (!parts) return null;
  const epoch = dateGetTime(now);
  return formatExsltDateTime({
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    millisecond: ((epoch % 1000) + 1000) % 1000,
    offsetMinutes: getIntlBasedOffset(now, timezoneData.identifier, timezoneData.offset),
  });
}
/**
 * A deep copy of `node` that keeps its ancestors (their namespace declarations
 * and the document's base URI): the tree above it is copied too, down to the
 * document or to the element just below a fragment or shadow root.
 */
function copyInContext(node: Node): Node {
  let top = node;
  let parent = parentNodeOf(top);
  while (parent !== null && nodeTypeOf(parent) !== 11) {
    top = parent;
    parent = parentNodeOf(top);
  }
  const path: number[] = [];
  for (let at: Node = node; at !== top; at = parentNodeOf(at) as Node) {
    let index = 0;
    for (let s = previousSiblingOf(at); s !== null; s = previousSiblingOf(s)) index++;
    arrayPush(path, index);
  }
  let copy: Node = nodeCloneNode(top, true);
  for (let k = path.length - 1; k >= 0; k--) {
    let child = firstChildOf(copy) as Node;
    for (let i = path[k]; i > 0; i--) child = nextSiblingOf(child) as Node;
    copy = child;
  }
  return copy;
}
/** The stylesheet at a blob: or data: URL, in each reading the engine could make of its bytes. */
function readImport(url: string): Document[] {
  return parseStylesheetReadings(
    stringStartsWith(url, "blob:") ? readBlobUrlBytes(url) : dataUrlBytes(url)
  );
}
/** A qualified name in the XSLT namespace with the prefix `like` uses for it. */
function xsltName(like: Element, local: string): string {
  const prefix = elementNamespaceOf(like) === XSLT_NS ? elementPrefixOf(like) : null;
  return prefix === null ? local : `${prefix}:${local}`;
}
/**
 * Declare the parameter the rewritten calls read, at the top level of the
 * stylesheet at `node` (after its imports, which must come first). A simplified
 * stylesheet (a literal result element) has no top level, so it becomes the
 * equivalent `xsl:stylesheet` with one template matching `/`. Returns the node
 * to compile: `node`, or the new `xsl:stylesheet` where `node` was that element.
 */
function declareNowParam(node: Node): Node {
  const root = nodeTypeOf(node) === 9 ? documentElementOf(node) : (node as Element);
  if (root === null) return node;
  const doc = ownerDocumentOf(root) as Document;
  const local = elementLocalNameOf(root);
  if (elementNamespaceOf(root) === XSLT_NS && (local === "stylesheet" || local === "transform")) {
    const param = documentCreateElementNS(doc, XSLT_NS, xsltName(root, "param"));
    elementSetAttribute(param, "name", NOW_PARAM);
    let after: Node | null = firstChildOf(root);
    for (let child = after; child !== null; child = nextSiblingOf(child)) {
      if (
        nodeTypeOf(child) === 1 &&
        elementNamespaceOf(child) === XSLT_NS &&
        elementLocalNameOf(child) === "import"
      ) {
        after = nextSiblingOf(child);
      }
    }
    nodeInsertBefore(root, param, after);
    return node;
  }
  let version = "1.0";
  const attrs = attributesOf(root);
  for (let a = 0; a < namedNodeMapLength(attrs); a++) {
    const attr = namedNodeMapItem(attrs, a);
    if (attr && attrNamespaceOf(attr) === XSLT_NS && attrLocalNameOf(attr) === "version") {
      version = attrValueOf(attr);
    }
  }
  const parent = parentNodeOf(root);
  if (parent === null) return node;
  const sheet = documentCreateElementNS(doc, XSLT_NS, "xsl:stylesheet");
  elementSetAttribute(sheet, "version", version);
  const param = documentCreateElementNS(doc, XSLT_NS, "xsl:param");
  elementSetAttribute(param, "name", NOW_PARAM);
  nodeAppendChild(sheet, param);
  const template = documentCreateElementNS(doc, XSLT_NS, "xsl:template");
  elementSetAttribute(template, "match", "/");
  nodeAppendChild(sheet, template);
  nodeReplaceChild(parent, sheet, root);
  nodeAppendChild(template, root);
  return node === root ? sheet : node;
}
/** A new blob: or data: URL, like `url`'s, holding `source`. Blob URLs go in `created`. */
function minter(created: string[]): (url: string, source: string) => string {
  return (url, source) => {
    if (!stringStartsWith(url, "blob:")) {
      return `data:text/xml,${NativeEncodeURIComponent(source)}`;
    }
    const next = nativeCreateObjectURL(
      new NativeBlob(sequenceOf([source]), bareObject({ type: "text/xml" }))
    );
    arrayPush(created, next);
    return next;
  };
}
/** Whether the stylesheet at `node` could ask for the time: it calls the function, or imports from blob: or data:. */
function mayCallDateTime(node: Node): boolean {
  return stylesheetCallsDateTime(node) || blobOrDataImports(node, null).length > 0;
}

/**
 * Install the XSLT/EXSLT date-time overrides on the current realm's
 * `XSLTProcessor.prototype`. No-op when XSLTProcessor is unavailable.
 */
export function installXsltOverrides(): void {
  if (typeof XSLTProcessor === "undefined" || !XSLTProcessor.prototype) {
    logger.debug("XSLTProcessor unavailable, skipping XSLT overrides");
    return;
  }
  installXsltOverridesOn(XSLTProcessor);
}
/**
 * Install the XSLT/EXSLT date-time overrides on a specific realm's
 * `XSLTProcessor` constructor. Exported so `iframe-patching.ts` can patch
 * each same-origin iframe realm's own `XSLTProcessor.prototype` (an iframe
 * has its own, and reading the EXSLT date through it would otherwise bypass
 * the top-level override).
 */
export function installXsltOverridesOn(ProcessorCtor: typeof XSLTProcessor): void {
  try {
    const proto = ProcessorCtor?.prototype;
    if (!proto) return;
    /* eslint-disable @typescript-eslint/unbound-method -- detached, re-bound via callNative */
    const originalImportStylesheet = proto.importStylesheet;
    const originalReset = proto.reset;
    const originalSetParameter = proto.setParameter;
    const originalGetParameter = proto.getParameter;
    const originalRemoveParameter = proto.removeParameter;
    const originalTransformToFragment = proto.transformToFragment;
    const originalTransformToDocument = proto.transformToDocument;
    /* eslint-enable @typescript-eslint/unbound-method */
    /**
     * Whether this engine has `date:date-time()` (Firefox does, WebKit
     * doesn't): asked once, before any stylesheet is read. Where it doesn't,
     * the stylesheet stays as written, so it fails as it does natively.
     */
    const engineHasDateTime = (): boolean => {
      if (dateTimeSupported === undefined) {
        dateTimeSupported = false;
        try {
          const probe = domParserParseFromString(
            new NativeDOMParser(),
            `<xsl:stylesheet version="1.0" xmlns:xsl="${XSLT_NS}" xmlns:date="${EXSLT_DATES_NS}">` +
              `<xsl:template match="/"><r><xsl:value-of select="date:date-time()"/></r></xsl:template>` +
              `</xsl:stylesheet>`,
            "text/xml"
          );
          const processor = nativeConstruct(ProcessorCtor, []);
          callNative(originalImportStylesheet, processor, [probe]);
          const result = callNative<Document | null>(originalTransformToDocument, processor, [
            probe,
          ]);
          const root = result ? documentElementOf(result) : null;
          const text = root ? textContentOf(root) : null;
          dateTimeSupported = text !== null && text.length > 0;
        } catch {
          // No processor, or no such function.
        }
      }
      return dateTimeSupported;
    };
    /** Whether the stylesheet at `style` should be compiled as GeoSpoof's copy now. */
    const wantsCopy = (style: Node, graph: ImportGraph): boolean =>
      spoofingEnabled &&
      timezoneData !== null &&
      mayCallDateTime(style) &&
      engineHasDateTime() &&
      graphCallsDateTime(style, graph, readImport);
    /** Compile GeoSpoof's copy of `style` into the page's processor. */
    const importCopy = (page: unknown, style: Node, graph: ImportGraph): void => {
      const copy = copyInContext(style);
      const created: string[] = [];
      try {
        rewriteStylesheetGraph(copy, NOW_REFERENCE, graph, minter(created));
        // The engine loads imports while it compiles, so they can go after.
        callNative(originalImportStylesheet, page, [declareNowParam(copy)]);
      } finally {
        for (let i = 0; i < created.length; i++) nativeRevokeObjectURL(created[i]);
      }
    };
    /**
     * Start or stop watching the page's stylesheet document for changes. Every
     * processor watching one document shares one observer, which lives as long
     * as the document does and counts its changes.
     */
    const watch = (state: Imported, on: boolean): void => {
      state.watched = null;
      if (!on || !NativeMutationObserver) return;
      const target = nodeTypeOf(state.style) === 9 ? state.style : ownerDocumentOf(state.style);
      if (target === null) return;
      let watched = weakMapGet(watchedDocuments, target);
      if (watched === undefined) {
        const created: Watched = { observer: null as unknown as MutationObserver, version: 0 };
        created.observer = new NativeMutationObserver(() => {
          created.version++;
        });
        mutationObserverObserve(
          created.observer,
          target,
          bareObject({ subtree: true, childList: true, attributes: true, characterData: true })
        );
        weakMapSet(watchedDocuments, target, created);
        watched = created;
      } else if (mutationObserverTakeRecords(watched.observer).length > 0) {
        watched.version++;
      }
      state.watched = watched;
      state.version = watched.version;
    };
    /**
     * Compile the processor's stylesheet again, as the copy or as the page
     * wrote it, keeping the page's parameters. A failure is the page's, as a
     * recompile's would be natively, and leaves it to be tried again.
     */
    const recompile = (page: unknown, state: Imported, asCopy: boolean): void => {
      const saved: unknown[][] = [];
      const names = weakMapGet(parameterNames, page as object);
      if (names !== undefined) {
        for (let i = 0; i < names.length; i++) {
          const value: unknown = callNative(originalGetParameter, page, [names[i][0], names[i][1]]);
          if (value !== null && value !== undefined) {
            arrayPush(saved, [
              names[i][0],
              names[i][1],
              ArrayIsArray(value) ? sequenceOf(value) : value,
            ]);
          }
        }
      }
      callNative(originalReset, page, []);
      state.stale = true;
      try {
        watch(state, false);
        if (asCopy) importCopy(page, state.style, state.graph);
        else callNative(originalImportStylesheet, page, [state.style]);
        state.copy = asCopy;
        state.stale = false;
        watch(state, asCopy);
      } finally {
        for (let i = 0; i < saved.length; i++) {
          callNative(originalSetParameter, page, saved[i]);
        }
      }
    };
    /** The transform `original` on the page's processor, with the spoofed instant where its copy asks for it. */
    const transform = <R>(
      original: (...args: never[]) => unknown,
      page: unknown,
      args: IArguments
    ): R => {
      const state = weakMapGet(imported, page as object);
      if (state === undefined) return callNative<R>(original, page, args);
      const now = spoofingEnabled ? spoofedNow() : null;
      const watched = state.watched;
      if (watched !== null) {
        if (mutationObserverTakeRecords(watched.observer).length > 0) watched.version++;
        if (watched.version !== state.version) state.stale = true;
      }
      // Natively the engine recompiles the page's own stylesheet itself, so
      // that one is compiled again here only to switch to the copy or after a
      // failed recompile.
      let asCopy = false;
      if (now !== null) {
        asCopy = state.copy && !state.stale ? true : wantsCopy(state.style, state.graph);
      }
      if (asCopy !== state.copy || state.stale) recompile(page, state, asCopy);
      if (!state.copy || now === null) return callNative<R>(original, page, args);
      callNative(originalSetParameter, page, ["", NOW_PARAM, now]);
      try {
        return callNative<R>(original, page, args);
      } finally {
        callNative(originalRemoveParameter, page, ["", NOW_PARAM]);
      }
    };
    installOverride(proto, "importStylesheet", function (this: XSLTProcessor, _style: Node): void {
      const style = argAt(arguments, 0) as Node;
      let type = 0;
      try {
        // Throws for anything that isn't a processor, or isn't a node.
        callNative(originalGetParameter, this, ["", ""]);
        type = weakMapGet(imported, this) === undefined ? nodeTypeOf(style) : 0;
      } catch {
        type = 0;
      }
      const graph = newImportGraph();
      if ((type === 1 || type === 9) && wantsCopy(style, graph)) {
        importCopy(this, style, graph);
        const state: Imported = {
          style,
          copy: true,
          stale: false,
          watched: null,
          version: 0,
          graph,
        };
        weakMapSet(imported, this, state);
        watch(state, true);
        return;
      }
      callNative<void>(originalImportStylesheet, this, arguments);
      weakMapSet(imported, this, {
        style,
        copy: false,
        stale: false,
        watched: null,
        version: 0,
        graph,
      });
    });
    installOverride(proto, "reset", function (this: XSLTProcessor): void {
      callNative<void>(originalReset, this, arguments);
      const state = weakMapGet(imported, this);
      if (state !== undefined) watch(state, false);
      weakMapSet(imported, this, undefined as unknown as Imported);
      weakMapSet(parameterNames, this, undefined as unknown as string[][]);
    });
    installOverride(
      proto,
      "setParameter",
      function (this: XSLTProcessor, _namespaceURI: string, _localName: string, _value: unknown) {
        if (arguments.length < 3) return callNative<void>(originalSetParameter, this, arguments);
        // The receiver is checked before the arguments are converted, as the
        // native does: this throws only for something that isn't a processor.
        try {
          callNative(originalGetParameter, this, ["", ""]);
        } catch {
          return callNative<void>(originalSetParameter, this, arguments);
        }
        // Converted once, here, as WebIDL would (null namespace is ""), so the
        // parameters can be set again after a recompile without converting the
        // page's values again.
        const ns = argAt(arguments, 0);
        const namespaceURI = ns === null ? "" : `${ns as string}`;
        const localName = `${argAt(arguments, 1) as string}`;
        callNative<void>(originalSetParameter, this, [
          namespaceURI,
          localName,
          argAt(arguments, 2),
        ]);
        let names = weakMapGet(parameterNames, this);
        if (names === undefined) {
          names = [];
          weakMapSet(parameterNames, this, names);
        }
        for (let i = 0; i < names.length; i++) {
          if (names[i][0] === namespaceURI && names[i][1] === localName) return;
        }
        arrayPush(names, [namespaceURI, localName]);
      }
    );
    installOverride(
      proto,
      "transformToFragment",
      function (this: XSLTProcessor, _source: Node, _output: Document): DocumentFragment {
        return transform<DocumentFragment>(originalTransformToFragment, this, arguments);
      }
    );
    installOverride(
      proto,
      "transformToDocument",
      function (this: XSLTProcessor, _source: Node): Document {
        return transform<Document>(originalTransformToDocument, this, arguments);
      }
    );
    logger.debug("XSLT/EXSLT date-time overrides installed");
  } catch (error) {
    logger.error("Failed to install XSLT overrides:", error);
  }
}
