/**
 * Make an XSLT stylesheet ask for the spoofed time.
 *
 * EXSLT's `date:date-time()` is evaluated inside the engine's XSLT processor,
 * in the system time zone, so no `Date` or `Intl` override reaches it. A
 * stylesheet can take its value apart (`substring`, `translate`), put it in an
 * attribute or a comment, or compare it, so rewriting the result afterwards
 * can't find every use. Instead each call is replaced, before the stylesheet is
 * compiled, by an expression that gives the current instant in the spoofed zone,
 * written the way the engine writes it: a reference to a parameter set at each
 * transform (`xslt-overrides.ts`), or a string literal holding it.
 *
 * XSLT 1.0 has expressions only in attributes: the expression attributes of
 * XSLT instructions (`select`, `test`, ...) and the attribute value templates of
 * literal result elements and of some instruction attributes. A call counts
 * only where its prefix is bound to the EXSLT dates namespace on that element.
 * String literals inside an expression, text, and top-level data elements are
 * left alone.
 */

import {
  MathAbs,
  NativeAtob,
  StringFromCharCode,
  NativeDOMParser,
  NativeMap,
  NativeTextDecoder,
  NativeURL,
  NativeUint8Array,
  NativeXMLSerializer,
  arrayPush,
  bareObject,
  baseURIOf,
  domParserParseFromString,
  mapGet,
  mapHas,
  mapSet,
  nodeCloneNode,
  stringStartsWith,
  stringToLowerCase,
  stringTrim,
  textDecoderDecode,
  urlHref,
  xmlSerializerSerializeToString,
  MathFloor,
  NativeString,
  attrLocalNameOf,
  attrNamespaceOf,
  attrSetValue,
  attrValueOf,
  attributesOf,
  elementLocalNameOf,
  elementNamespaceOf,
  firstChildOf,
  namedNodeMapItem,
  namedNodeMapLength,
  nextSiblingOf,
  parentNodeOf,
  nodeTypeOf,
  stringCharCodeAt,
  stringIncludes,
  stringIndexOf,
  stringPadStart,
  stringSlice,
  documentElementOf,
} from "./intrinsics";

export const EXSLT_DATES_NS = "http://exslt.org/dates-and-times";
export const XSLT_NS = "http://www.w3.org/1999/XSL/Transform";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const LOCAL = "date-time";

/** The wall-clock fields of an instant in some zone, and that zone's offset then. */
export interface ExsltDateTimeFields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Milliseconds of the instant, 0-999. */
  millisecond: number;
  /** Minutes east of UTC. */
  offsetMinutes: number;
}

function pad(n: number, width: number): string {
  return stringPadStart(NativeString(n), width, "0");
}

/**
 * `date:date-time()` as Firefox writes it: `YYYY-MM-DDThh:mm:ss.0cc±hh:mm`,
 * where the fraction is hundredths of a second printed in three digits, and
 * UTC is `+00:00`.
 */
export function formatExsltDateTime(f: ExsltDateTimeFields): string {
  const abs = MathAbs(f.offsetMinutes);
  return (
    `${pad(f.year, 4)}-${pad(f.month, 2)}-${pad(f.day, 2)}` +
    `T${pad(f.hour, 2)}:${pad(f.minute, 2)}:${pad(f.second, 2)}` +
    `.${pad(MathFloor(f.millisecond / 10), 3)}` +
    `${f.offsetMinutes < 0 ? "-" : "+"}${pad(MathFloor(abs / 60), 2)}:${pad(abs % 60, 2)}`
  );
}

// ── Expressions ───────────────────────────────────────────────────────

function isSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}
function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}
function isNameStart(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c >= 0x80;
}
function isNameChar(c: number): boolean {
  return isNameStart(c) || isDigit(c) || c === 0x2d || c === 0x2e;
}
function nameEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && isNameChar(stringCharCodeAt(text, i))) i++;
  return i;
}
function skipSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && isSpace(stringCharCodeAt(text, i))) i++;
  return i;
}

/** Maps a prefix to its namespace on the element the expression sits on. */
export type PrefixResolver = (prefix: string) => string | null;

/**
 * `expr` with each call of the EXSLT `date-time()` replaced by `replacement`
 * (an XPath expression, inserted as it is), or `expr` itself when there is none. Tokenizes as XPath 1.0 does: string
 * literals are skipped, a name directly after `$`, `@` or `::` is a variable or
 * node test, and whitespace may separate the name from its parentheses.
 */
export function rewriteExpression(
  expr: string,
  resolve: PrefixResolver,
  replacement: string
): string {
  if (!stringIncludes(expr, LOCAL)) return expr;
  let out = "";
  let copied = 0;
  // What the previous token was: a name test only follows '@' or '::'.
  let afterNodeTestMarker = false;
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const c = stringCharCodeAt(expr, i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === 0x22 || c === 0x27) {
      const close = stringIndexOf(expr, c === 0x22 ? '"' : "'", i + 1);
      if (close === -1) return copied === 0 ? expr : out + stringSlice(expr, copied);
      i = close + 1;
      afterNodeTestMarker = false;
      continue;
    }
    if (c === 0x24 /* $ */) {
      // A variable reference: `$` then a QName, no space between.
      i = nameEnd(expr, i + 1);
      if (i + 1 < n && stringCharCodeAt(expr, i) === 0x3a) {
        if (isNameStart(stringCharCodeAt(expr, i + 1))) i = nameEnd(expr, i + 1);
      }
      afterNodeTestMarker = false;
      continue;
    }
    if (isDigit(c) || (c === 0x2e && i + 1 < n && isDigit(stringCharCodeAt(expr, i + 1)))) {
      while (i < n && (isDigit(stringCharCodeAt(expr, i)) || stringCharCodeAt(expr, i) === 0x2e)) {
        i++;
      }
      afterNodeTestMarker = false;
      continue;
    }
    if (isNameStart(c)) {
      const start = i;
      const prefixEnd = nameEnd(expr, i);
      i = prefixEnd;
      const nodeTest = afterNodeTestMarker;
      afterNodeTestMarker = false;
      if (
        prefixEnd < n &&
        stringCharCodeAt(expr, prefixEnd) === 0x3a &&
        prefixEnd + 1 < n &&
        isNameStart(stringCharCodeAt(expr, prefixEnd + 1))
      ) {
        const localEnd = nameEnd(expr, prefixEnd + 1);
        i = localEnd;
        if (nodeTest || stringSlice(expr, prefixEnd + 1, localEnd) !== LOCAL) continue;
        let j = skipSpace(expr, localEnd);
        if (j >= n || stringCharCodeAt(expr, j) !== 0x28 /* ( */) continue;
        j = skipSpace(expr, j + 1);
        if (j >= n || stringCharCodeAt(expr, j) !== 0x29 /* ) */) continue;
        if (resolve(stringSlice(expr, start, prefixEnd)) !== EXSLT_DATES_NS) continue;
        out += `${stringSlice(expr, copied, start)}${replacement}`;
        copied = j + 1;
        i = j + 1;
      }
      continue;
    }
    if (c === 0x40 /* @ */) {
      afterNodeTestMarker = true;
      i++;
      continue;
    }
    if (c === 0x3a && i + 1 < n && stringCharCodeAt(expr, i + 1) === 0x3a) {
      afterNodeTestMarker = true;
      i += 2;
      continue;
    }
    afterNodeTestMarker = false;
    i++;
  }
  return copied === 0 ? expr : out + stringSlice(expr, copied);
}

/**
 * An attribute value template with the expressions inside its braces
 * rewritten. `{{` and `}}` are literal braces; a value with an unclosed
 * expression is returned as it is (the engine refuses it).
 */
export function rewriteAvt(value: string, resolve: PrefixResolver, replacement: string): string {
  if (!stringIncludes(value, LOCAL)) return value;
  let out = "";
  let copied = 0;
  let i = 0;
  const n = value.length;
  while (i < n) {
    const c = stringCharCodeAt(value, i);
    if (c === 0x7d /* } */) {
      i += i + 1 < n && stringCharCodeAt(value, i + 1) === 0x7d ? 2 : 1;
      continue;
    }
    if (c !== 0x7b /* { */) {
      i++;
      continue;
    }
    if (i + 1 < n && stringCharCodeAt(value, i + 1) === 0x7b) {
      i += 2;
      continue;
    }
    let j = i + 1;
    for (;;) {
      if (j >= n) return copied === 0 ? value : out + stringSlice(value, copied);
      const d = stringCharCodeAt(value, j);
      if (d === 0x7d) break;
      if (d === 0x22 || d === 0x27) {
        const close = stringIndexOf(value, d === 0x22 ? '"' : "'", j + 1);
        if (close === -1) return copied === 0 ? value : out + stringSlice(value, copied);
        j = close + 1;
        continue;
      }
      j++;
    }
    const expr = stringSlice(value, i + 1, j);
    const next = rewriteExpression(expr, resolve, replacement);
    if (next !== expr) {
      out += `${stringSlice(value, copied, i + 1)}${next}`;
      copied = j;
    }
    i = j + 1;
  }
  return copied === 0 ? value : out + stringSlice(value, copied);
}

// ── Which attributes hold what ────────────────────────────────────────

/** XSLT 1.0 instruction attributes that hold an expression or a pattern. */
export function isExpressionAttribute(name: string): boolean {
  switch (name) {
    case "select":
    case "test":
    case "match":
    case "use":
    case "count":
    case "from":
    case "value":
      return true;
    default:
      return false;
  }
}

/** XSLT 1.0 instruction attributes that are attribute value templates. */
export function isTemplateAttribute(element: string, name: string): boolean {
  switch (element) {
    case "element":
    case "attribute":
      return name === "name" || name === "namespace";
    case "processing-instruction":
      return name === "name";
    case "sort":
      return name === "lang" || name === "data-type" || name === "order" || name === "case-order";
    case "number":
      return (
        name === "format" ||
        name === "lang" ||
        name === "letter-value" ||
        name === "grouping-separator" ||
        name === "grouping-size"
      );
    default:
      return false;
  }
}

// ── Stylesheet trees ──────────────────────────────────────────────────

const XML_NS = "http://www.w3.org/XML/1998/namespace";
/**
 * The namespace `prefix` is bound to on `el`, as the engine's compiler sees it:
 * from the namespace declarations on `el` and its ancestors up to the
 * stylesheet's root, `root` (an embedded stylesheet doesn't see the ones above).
 */
function lookupPrefix(el: Element, root: Element, prefix: string): string | null {
  if (prefix === "xml") return XML_NS;
  for (let n: Node | null = el; n !== null && nodeTypeOf(n) === 1; n = parentNodeOf(n)) {
    const attrs = attributesOf(n);
    for (let a = 0; a < namedNodeMapLength(attrs); a++) {
      const attr = namedNodeMapItem(attrs, a);
      if (attr !== null && attrNamespaceOf(attr) === XMLNS_NS && attrLocalNameOf(attr) === prefix) {
        const value = attrValueOf(attr);
        return value === "" ? null : value;
      }
    }
    if (n === root) break;
  }
  return null;
}
function rewriteElement(
  el: Element,
  root: Element,
  inTemplate: boolean,
  replacement: string,
  apply: boolean
): boolean {
  const isXslt = elementNamespaceOf(el) === XSLT_NS;
  // A top-level element outside the XSLT namespace is data, not a template.
  if (!isXslt && !inTemplate) return false;
  const local = elementLocalNameOf(el);
  const resolve: PrefixResolver = (prefix) => lookupPrefix(el, root, prefix);
  let changed = false;
  const attrs = attributesOf(el);
  const count = namedNodeMapLength(attrs);
  for (let a = 0; a < count; a++) {
    const attr = namedNodeMapItem(attrs, a);
    if (attr === null) continue;
    const ns = attrNamespaceOf(attr);
    const value = attrValueOf(attr);
    if (!stringIncludes(value, LOCAL)) continue;
    let next = value;
    if (isXslt) {
      if (ns !== null) continue;
      const name = attrLocalNameOf(attr);
      if (isExpressionAttribute(name)) next = rewriteExpression(value, resolve, replacement);
      else if (isTemplateAttribute(local, name)) next = rewriteAvt(value, resolve, replacement);
    } else {
      if (ns === XSLT_NS || ns === XMLNS_NS) continue;
      next = rewriteAvt(value, resolve, replacement);
    }
    if (next === value) continue;
    if (!apply) return true;
    attrSetValue(attr, next);
    changed = true;
  }
  const childrenInTemplate = !(isXslt && (local === "stylesheet" || local === "transform"));
  for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
    if (nodeTypeOf(child) !== 1) continue;
    if (rewriteElement(child as Element, root, childrenInTemplate, replacement, apply)) {
      if (!apply) return true;
      changed = true;
    }
  }
  return changed;
}

function startElement(node: Node): Element | null {
  const type = nodeTypeOf(node);
  if (type === 1) return node as Element;
  if (type === 9) return documentElementOf(node);
  return null;
}

/** Whether the stylesheet at `node` (a document or an element) calls `date:date-time()`. */
export function stylesheetCallsDateTime(node: Node): boolean {
  const el = startElement(node);
  return el !== null && rewriteElement(el, el, true, "", false);
}

/**
 * Replace each `date:date-time()` call in the stylesheet at `node` (a document
 * or an element) with `replacement`, in place. Returns whether anything changed.
 */
export function rewriteStylesheetTree(node: Node, replacement: string): boolean {
  const el = startElement(node);
  return el !== null && rewriteElement(el, el, true, replacement, true);
}

// ── Stylesheets a stylesheet imports from blob: and data: URLs ───────
//
// The engine loads an `xsl:import` / `xsl:include` itself. One at a `blob:` or
// `data:` URL never reaches the network, so whoever rewrites the stylesheet
// reads it too, and points the link at a rewritten copy of it. The content
// behind such a URL exists before the URL does, so these links can't form a
// cycle; the walks below still keep a set of the URLs on their path.

/** An import or include of the stylesheet at some node that loads a blob: or data: URL. */
export interface ImportLink {
  attr: Attr;
  url: string;
}

/**
 * The `xsl:import` / `xsl:include` elements of the stylesheet at `node` (a
 * document or an element) that load a blob: or data: URL. Hrefs are resolved
 * against `base`, or, when it is null, against each element's base URI.
 */
export function blobOrDataImports(node: Node, base: string | null): ImportLink[] {
  const out: ImportLink[] = [];
  const root = startElement(node);
  if (root === null || elementNamespaceOf(root) !== XSLT_NS) return out;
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
        url = urlHref(new NativeURL(attrValueOf(attr), base ?? baseURIOf(child)));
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

/** Reads the stylesheet at a blob: or data: URL, or gives null where it can't. */
export type StylesheetReader = (url: string) => Document | null;

/** What was learned about each blob: or data: URL a stylesheet imports. */
export interface ImportGraph {
  /** The stylesheet each URL holds, as read once; null where it couldn't be read. */
  docs: Map<string, Document | null>;
  /** Whether the stylesheet at each URL, or one it imports, calls `date:date-time()`. */
  calls: Map<string, boolean>;
}

export function newImportGraph(): ImportGraph {
  return {
    docs: new NativeMap<string, Document | null>(),
    calls: new NativeMap<string, boolean>(),
  };
}

function docAt(url: string, graph: ImportGraph, read: StylesheetReader): Document | null {
  if (mapHas(graph.docs, url)) return mapGet<string, Document | null>(graph.docs, url) ?? null;
  let doc: Document | null = null;
  try {
    doc = read(url);
  } catch {
    doc = null;
  }
  mapSet(graph.docs, url, doc);
  return doc;
}

/** Whether the stylesheet at `url`, or one it imports at any depth, calls the function. */
function urlCalls(url: string, graph: ImportGraph, read: StylesheetReader): boolean {
  const stack: string[] = [url];
  const onPath = new NativeMap<string, boolean>();
  while (stack.length > 0) {
    const at = stack[stack.length - 1];
    if (mapHas(graph.calls, at)) {
      stack.length--;
      continue;
    }
    mapSet(onPath, at, true);
    const doc = docAt(at, graph, read);
    if (doc === null) {
      mapSet(graph.calls, at, false);
      stack.length--;
      continue;
    }
    const links = blobOrDataImports(doc, at);
    let pending = false;
    for (let i = 0; i < links.length; i++) {
      const next = links[i].url;
      if (!mapHas(graph.calls, next) && !mapHas(onPath, next)) {
        arrayPush(stack, next);
        pending = true;
      }
    }
    if (pending) continue;
    let calls = stylesheetCallsDateTime(doc);
    for (let i = 0; i < links.length && !calls; i++) {
      calls = mapGet<string, boolean>(graph.calls, links[i].url) === true;
    }
    mapSet(graph.calls, at, calls);
    stack.length--;
  }
  return mapGet<string, boolean>(graph.calls, url) === true;
}

/**
 * Whether the stylesheet at `node`, or a stylesheet it imports from a blob: or
 * data: URL at any depth, calls `date:date-time()`. Each URL is read once into
 * `graph`.
 */
export function graphCallsDateTime(
  node: Node,
  graph: ImportGraph,
  read: StylesheetReader
): boolean {
  let calls = stylesheetCallsDateTime(node);
  const links = blobOrDataImports(node, null);
  for (let i = 0; i < links.length; i++) {
    if (urlCalls(links[i].url, graph, read)) calls = true;
  }
  return calls;
}

/** A stylesheet document as text, without an XML declaration (the text is no longer in its encoding). */
export function serializeStylesheet(doc: Node): string {
  const text = xmlSerializerSerializeToString(new NativeXMLSerializer(), doc);
  if (!stringStartsWith(text, "<?xml")) return text;
  const end = stringIndexOf(text, "?>");
  if (end === -1) return text;
  let from = end + 2;
  while (from < text.length && isSpace(stringCharCodeAt(text, from))) from++;
  return stringSlice(text, from);
}

/** Gives a URL of `url`'s scheme that holds `source`. */
export type StylesheetMinter = (url: string, source: string) => string;

/**
 * Rewrite the stylesheet at `node` in place with `replacement`, and point each
 * of its blob: and data: imports that calls the function (`graph`, filled by
 * `graphCallsDateTime`) at a rewritten copy minted with `mint`, theirs likewise.
 */
export function rewriteStylesheetGraph(
  node: Node,
  replacement: string,
  graph: ImportGraph,
  mint: StylesheetMinter
): void {
  rewriteStylesheetTree(node, replacement);
  const minted = new NativeMap<string, string>();
  const calls = (url: string): boolean => mapGet<string, boolean>(graph.calls, url) === true;
  const top = blobOrDataImports(node, null);
  for (let t = 0; t < top.length; t++) {
    if (!calls(top[t].url)) continue;
    const stack: string[] = [top[t].url];
    const onPath = new NativeMap<string, boolean>();
    while (stack.length > 0) {
      const at = stack[stack.length - 1];
      if (mapHas(minted, at)) {
        stack.length--;
        continue;
      }
      mapSet(onPath, at, true);
      const doc = mapGet<string, Document | null>(graph.docs, at);
      if (doc === null || doc === undefined) {
        stack.length--;
        continue;
      }
      const copy = nodeCloneNode(doc, true);
      const links = blobOrDataImports(copy, at);
      let pending = false;
      for (let i = 0; i < links.length; i++) {
        const next = links[i].url;
        if (calls(next) && !mapHas(minted, next) && !mapHas(onPath, next)) {
          arrayPush(stack, next);
          pending = true;
        }
      }
      if (pending) continue;
      rewriteStylesheetTree(copy, replacement);
      for (let i = 0; i < links.length; i++) {
        const done = mapGet<string, string>(minted, links[i].url);
        if (done !== undefined) attrSetValue(links[i].attr, done);
      }
      mapSet(minted, at, mint(at, serializeStylesheet(copy)));
      stack.length--;
    }
    const done = mapGet<string, string>(minted, top[t].url);
    if (done !== undefined) attrSetValue(top[t].attr, done);
  }
}

// ── Reading a stylesheet's bytes as the engine does ──────────────────

function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

/** The bytes a `data:` URL holds (percent-decoded, then base64-decoded where it says so), or null. */
export function dataUrlBytes(url: string): number[] | null {
  const comma = stringIndexOf(url, ",");
  if (comma === -1 || !stringStartsWith(url, "data:")) return null;
  const meta = stringToLowerCase(stringTrim(stringSlice(url, 5, comma)));
  const hash = stringIndexOf(url, "#", comma);
  const body = stringSlice(url, comma + 1, hash === -1 ? url.length : hash);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = stringCharCodeAt(body, i);
    if (c === 0x25 && i + 2 < body.length) {
      const hi = hexValue(stringCharCodeAt(body, i + 1));
      const lo = hexValue(stringCharCodeAt(body, i + 2));
      if (hi !== -1 && lo !== -1) {
        arrayPush(bytes, hi * 16 + lo);
        i += 2;
        continue;
      }
    }
    if (c > 0xff) return null;
    arrayPush(bytes, c);
  }
  if (meta.length < 7 || stringSlice(meta, -7) !== ";base64") return bytes;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += StringFromCharCode(bytes[i]);
  let decoded: string;
  try {
    decoded = NativeAtob(binary);
  } catch {
    return null;
  }
  const out: number[] = [];
  for (let i = 0; i < decoded.length; i++) arrayPush(out, stringCharCodeAt(decoded, i));
  return out;
}

/** The `encoding` of an XML declaration at the start of `bytes`, read as ASCII. */
function declaredEncoding(bytes: number[]): string | null {
  let head = "";
  for (let i = 0; i < bytes.length && head.length < 256; i++) {
    head += StringFromCharCode(bytes[i]);
    if (stringIncludes(head, "?>")) break;
  }
  if (!stringStartsWith(head, "<?xml")) return null;
  const end = stringIndexOf(head, "?>");
  const decl = end === -1 ? head : stringSlice(head, 0, end);
  const at = stringIndexOf(decl, "encoding");
  if (at === -1) return null;
  let i = skipSpace(decl, at + 8);
  if (i >= decl.length || stringCharCodeAt(decl, i) !== 0x3d /* = */) return null;
  i = skipSpace(decl, i + 1);
  const quote = stringCharCodeAt(decl, i);
  if (quote !== 0x22 && quote !== 0x27) return null;
  const close = stringIndexOf(decl, quote === 0x22 ? '"' : "'", i + 1);
  return close === -1 ? null : stringSlice(decl, i + 1, close);
}

function decode(bytes: number[], label: string, from: number): string | null {
  const view = new NativeUint8Array(bytes.length - from);
  for (let i = from; i < bytes.length; i++) view[i - from] = bytes[i];
  try {
    const decoder = new NativeTextDecoder(label, bareObject({ fatal: true, ignoreBOM: true }));
    return textDecoderDecode(decoder, view);
  } catch {
    return null;
  }
}

/**
 * A stylesheet's bytes as text, decoded the way the engine decodes a stylesheet
 * it loads: by its byte order mark, else by its XML declaration, else as UTF-8.
 * The engine ignores the charset a response or a blob is labelled with, so this
 * does too. Null where the bytes don't decode.
 */
export function decodeXmlBytes(bytes: number[]): string | null {
  const b0 = bytes.length > 0 ? bytes[0] : -1;
  const b1 = bytes.length > 1 ? bytes[1] : -1;
  if (b0 === 0xef && b1 === 0xbb && bytes.length > 2 && bytes[2] === 0xbf) {
    return decode(bytes, "utf-8", 3);
  }
  if (b0 === 0xff && b1 === 0xfe) return decode(bytes, "utf-16le", 2);
  if (b0 === 0xfe && b1 === 0xff) return decode(bytes, "utf-16be", 2);
  if (b0 === 0x3c && b1 === 0x00) return decode(bytes, "utf-16le", 0);
  if (b0 === 0x00 && b1 === 0x3c) return decode(bytes, "utf-16be", 0);
  const declared = declaredEncoding(bytes);
  if (declared !== null) {
    const lower = stringToLowerCase(declared);
    // A single-byte document can't be UTF-16, whatever it says.
    if (lower !== "utf-16" && lower !== "utf-16le" && lower !== "utf-16be") {
      return decode(bytes, declared, 0);
    }
  }
  return decode(bytes, "utf-8", 0);
}

/** A stylesheet parsed from text, or null where it isn't well-formed. */
export function parseStylesheet(text: string): Document | null {
  const doc = domParserParseFromString(new NativeDOMParser(), text, "text/xml");
  const root = documentElementOf(doc);
  return root === null || elementLocalNameOf(root) === "parsererror" ? null : doc;
}

/** A stylesheet parsed from its bytes, decoded as the engine does, or null. */
export function parseStylesheetBytes(bytes: number[] | null): Document | null {
  if (bytes === null) return null;
  const text = decodeXmlBytes(bytes);
  return text === null ? null : parseStylesheet(text);
}
