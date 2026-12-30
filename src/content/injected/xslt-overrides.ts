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
 * So the stylesheet itself asks for the spoofed time. `importStylesheet` is
 * recorded; at each transform, when spoofing is on and the stylesheet calls
 * `date:date-time()`, a copy of it with each call replaced by the spoofed
 * instant (`xslt-date-rewrite.ts`) is compiled into a second native processor,
 * given the page's parameters, and that processor runs the transform. The copy
 * is taken from the stylesheet as it is at that moment, as the engine itself
 * recompiles a stylesheet whose tree changed. Anything that fails on that path
 * falls back to the page's own processor, so a transform never fails because of
 * GeoSpoof. Stylesheets without the call run on the page's processor untouched.
 *
 * EXSLT dates are Gecko-only in practice (Chromium has no `XSLTProcessor`, and
 * WebKit has no EXSLT dates), so elsewhere nothing is rewritten.
 */

import {
  ArrayIsArray,
  NativeAtob,
  NativeBlob,
  NativeDecodeURIComponent,
  NativeEncodeURIComponent,
  NativeMap,
  NativeTextDecoder,
  NativeURL,
  NativeUint8Array,
  NativeWeakMap,
  NativeXMLSerializer,
  argAt,
  arrayPush,
  attrLocalNameOf,
  attrNamespaceOf,
  attrSetValue,
  attrValueOf,
  attributesOf,
  bareObject,
  baseURIOf,
  elementLocalNameOf,
  elementNamespaceOf,
  mapClear,
  mapGet,
  mapHas,
  mapSet,
  namedNodeMapItem,
  namedNodeMapLength,
  nativeCreateObjectURL,
  nativeRevokeObjectURL,
  readBlobUrl,
  stringCharCodeAt,
  stringIndexOf,
  stringSlice,
  stringStartsWith,
  stringToLowerCase,
  textDecoderDecode,
  urlHref,
  xmlSerializerSerializeToString,
  NativeDOMParser,
  dateGetTime,
  documentElementOf,
  domParserParseFromString,
  firstChildOf,
  nativeConstruct,
  nextSiblingOf,
  nodeCloneNode,
  nodeTypeOf,
  parentNodeOf,
  previousSiblingOf,
  sequenceOf,
  textContentOf,
  weakMapGet,
  weakMapSet,
} from "@/shared/intrinsics";
import {
  EXSLT_DATES_NS,
  XSLT_NS,
  formatExsltDateTime,
  rewriteStylesheetTree,
  stylesheetCallsDateTime,
} from "@/shared/xslt-date-rewrite";
import { OriginalDate, spoofingEnabled, timezoneData } from "./state";
import { getIntlBasedOffset, resolvePartsForDate } from "./timezone-helpers";
import { callNative, installOverride } from "./function-masking";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/** Each processor's imported stylesheet node, until `reset()`. */
const stylesheets = new NativeWeakMap<object, Node | undefined>();
/** The parameter names each processor was given, as the native converted them. */
const parameterNames = new NativeWeakMap<object, string[][]>();
/** Whether the engine has `date:date-time()`, once asked. */
let dateTimeSupported: boolean | undefined;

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

// ── Stylesheets imported from blob: and data: URLs ───────────────────
//
// The engine loads an `xsl:import` / `xsl:include` itself. One at a `blob:` or
// `data:` URL never reaches the network, so it is read here, and in the copy
// its URL is replaced by one of the same scheme holding the rewritten
// stylesheet (its own such imports likewise). A URL's content never changes,
// so what each one holds is read once.

const MAX_IMPORT_DEPTH = 4;
const IMPORT_CACHE_LIMIT = 64;
/** The text at a blob: or data: URL, or null where it can't be read. */
const importTexts = new NativeMap<string, string | null>();
/** Whether the stylesheet at a blob: or data: URL, or one it imports, calls `date:date-time()`. */
const importCalls = new NativeMap<string, boolean>();
let importCacheCount = 0;

function decodeDataUrl(url: string): string | null {
  const comma = stringIndexOf(url, ",");
  if (comma === -1) return null;
  const meta = stringToLowerCase(stringSlice(url, 5, comma));
  const body = stringSlice(url, comma + 1);
  try {
    if (stringSlice(meta, -7) !== ";base64") return NativeDecodeURIComponent(body);
    const binary = NativeAtob(NativeDecodeURIComponent(body));
    const bytes = new NativeUint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = stringCharCodeAt(binary, i);
    return textDecoderDecode(new NativeTextDecoder(), bytes);
  } catch {
    return null;
  }
}

function importText(url: string): string | null {
  if (mapHas(importTexts, url)) return mapGet<string, string | null>(importTexts, url) ?? null;
  const text = stringStartsWith(url, "blob:")
    ? (readBlobUrl(url)?.text ?? null)
    : decodeDataUrl(url);
  if (++importCacheCount > IMPORT_CACHE_LIMIT) {
    mapClear(importTexts);
    mapClear(importCalls);
    importCacheCount = 1;
  }
  mapSet(importTexts, url, text);
  return text;
}

function parseStylesheet(text: string): Document | null {
  const doc = domParserParseFromString(new NativeDOMParser(), text, "text/xml");
  const root = documentElementOf(doc);
  return root === null || elementLocalNameOf(root) === "parsererror" ? null : doc;
}

interface ImportLink {
  attr: Attr;
  url: string;
}

/** The `xsl:import` / `xsl:include` elements of the stylesheet at `node` that load a blob: or data: URL. */
function blobOrDataImports(node: Node): ImportLink[] {
  const out: ImportLink[] = [];
  const root = nodeTypeOf(node) === 9 ? documentElementOf(node) : (node as Element);
  if (root === null || nodeTypeOf(root) !== 1) return out;
  for (let child = firstChildOf(root); child !== null; child = nextSiblingOf(child)) {
    if (nodeTypeOf(child) !== 1 || elementNamespaceOf(child) !== XSLT_NS) continue;
    const local = elementLocalNameOf(child);
    if (local !== "import" && local !== "include") continue;
    const attrs = attributesOf(child);
    for (let a = 0; a < namedNodeMapLength(attrs); a++) {
      const attr = namedNodeMapItem(attrs, a);
      if (attr === null || attrNamespaceOf(attr) !== null || attrLocalNameOf(attr) !== "href") {
        continue;
      }
      let url: string;
      try {
        url = urlHref(new NativeURL(attrValueOf(attr), baseURIOf(child)));
      } catch {
        continue;
      }
      if (stringStartsWith(url, "blob:") || stringStartsWith(url, "data:")) {
        arrayPush(out, { attr, url });
      }
    }
  }
  return out;
}

/** Whether the stylesheet at `node`, or one it imports from a blob: or data: URL, calls `date:date-time()`. */
function callsDateTime(node: Node, depth: number): boolean {
  if (stylesheetCallsDateTime(node)) return true;
  if (depth >= MAX_IMPORT_DEPTH) return false;
  const links = blobOrDataImports(node);
  for (let i = 0; i < links.length; i++) {
    const url = links[i].url;
    if (!mapHas(importCalls, url)) {
      const text = importText(url);
      const doc = text === null ? null : parseStylesheet(text);
      mapSet(importCalls, url, doc !== null && callsDateTime(doc, depth + 1));
    }
    if (mapGet<string, boolean>(importCalls, url) === true) return true;
  }
  return false;
}

/**
 * Point each blob: or data: import of the stylesheet at `node` that calls
 * `date:date-time()` at a rewritten copy. Blob URLs made here go in `created`.
 */
function rewriteImports(node: Node, now: string, depth: number, created: string[]): void {
  if (depth >= MAX_IMPORT_DEPTH) return;
  const links = blobOrDataImports(node);
  for (let i = 0; i < links.length; i++) {
    const { attr, url } = links[i];
    if (mapGet<string, boolean>(importCalls, url) !== true) continue;
    const text = importText(url);
    const doc = text === null ? null : parseStylesheet(text);
    if (doc === null) continue;
    rewriteStylesheetTree(doc, now);
    rewriteImports(doc, now, depth + 1, created);
    const source = xmlSerializerSerializeToString(new NativeXMLSerializer(), doc);
    let next: string;
    if (stringStartsWith(url, "blob:")) {
      next = nativeCreateObjectURL(
        new NativeBlob(sequenceOf([source]), bareObject({ type: "text/xml" }))
      );
      arrayPush(created, next);
    } else {
      next = `data:text/xml;charset=utf-8,${NativeEncodeURIComponent(source)}`;
    }
    attrSetValue(attr, next);
  }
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
    const originalTransformToFragment = proto.transformToFragment;
    const originalTransformToDocument = proto.transformToDocument;
    /* eslint-enable @typescript-eslint/unbound-method */

    /**
     * Whether this engine has `date:date-time()` (Firefox does, WebKit
     * doesn't): asked once, the first time a stylesheet calls it. Where it
     * doesn't, the stylesheet stays as written, so it fails as it does natively.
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

    /**
     * A processor that runs `page`'s transform with the spoofed time, or null
     * when the page's own processor can run it as it is.
     */
    const spoofingProcessor = (page: unknown): XSLTProcessor | null => {
      if (!spoofingEnabled || !timezoneData) return null;
      const style = weakMapGet(stylesheets, page as object);
      if (style === undefined || !callsDateTime(style, 0)) return null;
      if (!engineHasDateTime()) return null;
      const now = spoofedNow();
      if (now === null) return null;
      const copy = copyInContext(style);
      rewriteStylesheetTree(copy, now);
      const created: string[] = [];
      const processor = nativeConstruct(ProcessorCtor, []);
      try {
        rewriteImports(copy, now, 0, created);
        // The engine loads imports while it compiles, so they can go after.
        callNative(originalImportStylesheet, processor, [copy]);
      } finally {
        for (let i = 0; i < created.length; i++) nativeRevokeObjectURL(created[i]);
      }
      const names = weakMapGet(parameterNames, page as object);
      if (names !== undefined) {
        for (let i = 0; i < names.length; i++) {
          const value: unknown = callNative(originalGetParameter, page, [names[i][0], names[i][1]]);
          if (value === null || value === undefined) continue;
          callNative(originalSetParameter, processor, [
            names[i][0],
            names[i][1],
            ArrayIsArray(value) ? sequenceOf(value) : value,
          ]);
        }
      }
      return processor;
    };

    /** The transform `original` on the spoofing processor, else on the page's. */
    const transform = <R>(
      original: (...args: never[]) => unknown,
      page: unknown,
      args: IArguments
    ): R => {
      let processor: XSLTProcessor | null = null;
      try {
        processor = spoofingProcessor(page);
      } catch (err) {
        logger.debug("XSLT stylesheet rewrite failed:", err);
      }
      if (processor !== null) {
        try {
          return callNative<R>(original, processor, args);
        } catch {
          // The page's processor below gives the page its own result or error.
        }
      }
      return callNative<R>(original, page, args);
    };

    installOverride(proto, "importStylesheet", function (this: XSLTProcessor, _style: Node): void {
      callNative<void>(originalImportStylesheet, this, arguments);
      weakMapSet(stylesheets, this, argAt(arguments, 0) as Node);
    });

    installOverride(proto, "reset", function (this: XSLTProcessor): void {
      callNative<void>(originalReset, this, arguments);
      weakMapSet(stylesheets, this, undefined);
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
        // names can be given to the spoofing processor without converting the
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
