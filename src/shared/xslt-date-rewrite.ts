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
  textDecoderDecode,
  textDecoderEncodingOf,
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
  ownerDocumentOf,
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

/**
 * Reads the stylesheet at a blob: or data: URL (given without its fragment),
 * once per reading the engine could make of its bytes (`xmlReadings`). Empty
 * where it can't be read.
 */
export type StylesheetReader = (url: string) => Document[];

/** What was learned about each blob: or data: URL a stylesheet imports. */
export interface ImportGraph {
  /**
   * The stylesheet each URL holds, in each reading, as read once: the
   * document, or for a URL with a fragment the element the fragment names.
   * Empty where it couldn't be read.
   */
  docs: Map<string, Node[]>;
  /** Whether the stylesheet at each URL, or one it imports, calls `date:date-time()`, in any reading. */
  calls: Map<string, boolean>;
}

export function newImportGraph(): ImportGraph {
  return {
    docs: new NativeMap<string, Node[]>(),
    calls: new NativeMap<string, boolean>(),
  };
}

/** The fragment of a URL (what follows its first `#`), or "" where there is none. */
function fragmentOf(url: string): string {
  const hash = stringIndexOf(url, "#");
  return hash === -1 ? "" : stringSlice(url, hash + 1);
}
/**
 * The element an import's fragment names, as the engine's compiler finds it:
 * the first, in document order, whose `id` attribute (in no namespace) is the
 * fragment as written. Null where none is.
 */
function embeddedStylesheet(doc: Document, id: string): Element | null {
  const root = documentElementOf(doc);
  let node: Node | null = root;
  while (node !== null) {
    if (nodeTypeOf(node) === 1) {
      const attrs = attributesOf(node);
      for (let a = 0; a < namedNodeMapLength(attrs); a++) {
        const attr = namedNodeMapItem(attrs, a);
        if (
          attr !== null &&
          attrNamespaceOf(attr) === null &&
          attrLocalNameOf(attr) === "id" &&
          attrValueOf(attr) === id
        ) {
          return node as Element;
        }
      }
    }
    let next: Node | null = firstChildOf(node);
    if (next === null) {
      let at: Node | null = node;
      while (at !== null && at !== root && nextSiblingOf(at) === null) at = parentNodeOf(at);
      next = at === null || at === root ? null : nextSiblingOf(at);
    }
    node = next;
  }
  return null;
}
/** The stylesheet a document read from `url` holds for the engine: the document, or the element `url`'s fragment names. */
function stylesheetAt(doc: Document, url: string): Node | null {
  const id = fragmentOf(url);
  return id === "" ? doc : embeddedStylesheet(doc, id);
}

function docsAt(url: string, graph: ImportGraph, read: StylesheetReader): Node[] {
  const known = mapGet<string, Node[]>(graph.docs, url);
  if (known !== undefined) return known;
  const out: Node[] = [];
  let docs: Document[] = [];
  try {
    const hash = stringIndexOf(url, "#");
    docs = read(hash === -1 ? url : stringSlice(url, 0, hash));
  } catch {
    docs = [];
  }
  for (let i = 0; i < docs.length; i++) {
    const node = stylesheetAt(docs[i], url);
    if (node !== null) arrayPush(out, node);
  }
  mapSet(graph.docs, url, out);
  return out;
}

/** Whether the stylesheet at `url`, or one it imports at any depth, calls the function, in any reading. */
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
    const docs = docsAt(at, graph, read);
    const links: ImportLink[] = [];
    for (let d = 0; d < docs.length; d++) {
      const own = blobOrDataImports(docs[d], at);
      for (let i = 0; i < own.length; i++) arrayPush(links, own[i]);
    }
    let pending = false;
    for (let i = 0; i < links.length; i++) {
      const next = links[i].url;
      if (!mapHas(graph.calls, next) && !mapHas(onPath, next)) {
        arrayPush(stack, next);
        pending = true;
      }
    }
    if (pending) continue;
    let calls = false;
    for (let d = 0; d < docs.length && !calls; d++) calls = stylesheetCallsDateTime(docs[d]);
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
 * Where an import can be read more than one way, the copy is made from the
 * likeliest reading that calls the function; an import's fragment is kept.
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
  /** The reading of `url` to copy: the first that calls the function itself or through an import. */
  const readingOf = (url: string): Node | null => {
    const docs = mapGet<string, Node[]>(graph.docs, url);
    if (docs === undefined) return null;
    for (let d = 0; d < docs.length; d++) {
      if (stylesheetCallsDateTime(docs[d])) return docs[d];
      const links = blobOrDataImports(docs[d], url);
      for (let i = 0; i < links.length; i++) if (calls(links[i].url)) return docs[d];
    }
    return null;
  };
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
      const reading = readingOf(at);
      if (reading === null) {
        stack.length--;
        continue;
      }
      const id = fragmentOf(at);
      const doc = nodeTypeOf(reading) === 9 ? (reading as Document) : ownerDocumentOf(reading);
      if (doc === null) {
        stack.length--;
        continue;
      }
      const copyDoc = nodeCloneNode(doc, true);
      const copy = id === "" ? copyDoc : embeddedStylesheet(copyDoc, id);
      if (copy === null) {
        stack.length--;
        continue;
      }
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
      const url = mint(at, serializeStylesheet(copyDoc));
      mapSet(minted, at, id === "" ? url : `${url}#${id}`);
      stack.length--;
    }
    const done = mapGet<string, string>(minted, top[t].url);
    if (done !== undefined) attrSetValue(top[t].attr, done);
  }
}

// ── Reading a stylesheet's bytes as the engine does ──────────────────
//
// The engine picks a stylesheet's encoding from the first block of bytes it
// receives: a byte order mark, else (for a stylesheet a document loads) the
// charset its response is labelled with, else the XML declaration's
// `encoding`, else UTF-8. How much arrives in that first block depends on the
// URL's scheme and on the network, so a declaration may or may not be seen.
// Whoever rewrites a stylesheet therefore considers every reading the engine
// could make of its bytes, and treats the stylesheet as calling the function
// where any of them does.

function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}
/** Tab, line feed, form feed, carriage return and space. */
function isAsciiWhitespace(c: number): boolean {
  return c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
}
/** Tab, line feed, carriage return and space. */
function isHttpWhitespace(c: number): boolean {
  return c === 0x09 || c === 0x0a || c === 0x0d || c === 0x20;
}
function base64Value(c: number): number {
  if (c >= 0x41 && c <= 0x5a) return c - 0x41;
  if (c >= 0x61 && c <= 0x7a) return c - 0x47;
  if (c >= 0x30 && c <= 0x39) return c + 4;
  if (c === 0x2b) return 62;
  if (c === 0x2f) return 63;
  return -1;
}
/** Base64 as the engine decodes a `data:` URL: whitespace removed, padding only on a whole quantum. */
function base64Bytes(input: number[]): number[] | null {
  const chars: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (!isAsciiWhitespace(input[i])) arrayPush(chars, input[i]);
  }
  let length = chars.length;
  if (length > 0 && length % 4 === 0 && chars[length - 1] === 0x3d) {
    length -= chars[length - 2] === 0x3d ? 2 : 1;
  }
  if (length % 4 === 1) return null;
  const out: number[] = [];
  let at = 0;
  while (at < length) {
    const n = length - at >= 4 ? 4 : length - at;
    let bits = 0;
    for (let k = 0; k < n; k++) {
      const v = base64Value(chars[at + k]);
      if (v === -1) return null;
      bits = bits * 64 + v;
    }
    for (let k = n; k < 4; k++) bits *= 64;
    arrayPush(out, MathFloor(bits / 65536) % 256);
    if (n > 2) arrayPush(out, MathFloor(bits / 256) % 256);
    if (n > 3) arrayPush(out, bits % 256);
    at += n;
  }
  return out;
}

/**
 * A `data:` URL's media type (before the first comma of the part before the
 * first `#`), and its data, as the engine parses them. Null where it has no comma.
 */
function dataUrlParts(url: string): { type: string; base64: boolean; data: string } | null {
  if (!stringStartsWith(url, "data:")) return null;
  const hash = stringIndexOf(url, "#", 5);
  const path = stringSlice(url, 5, hash === -1 ? url.length : hash);
  const comma = stringIndexOf(path, ",");
  if (comma === -1) return null;
  let begin = 0;
  let end = comma;
  while (begin < end && isHttpWhitespace(stringCharCodeAt(path, begin))) begin++;
  while (end > begin && isHttpWhitespace(stringCharCodeAt(path, end - 1))) end--;
  // A trailing `;base64`, with whitespace allowed between the two.
  let base64 = false;
  if (end - begin >= 7 && stringToLowerCase(stringSlice(path, end - 6, end)) === "base64") {
    let at = end - 7;
    while (at > begin && isHttpWhitespace(stringCharCodeAt(path, at))) at--;
    if (stringCharCodeAt(path, at) === 0x3b /* ; */) {
      base64 = true;
      end = at;
    }
  }
  return { type: stringSlice(path, begin, end), base64, data: stringSlice(path, comma + 1) };
}

/** The bytes a `data:` URL holds (percent-decoded, then base64-decoded where it says so), or null. */
export function dataUrlBytes(url: string): number[] | null {
  const parts = dataUrlParts(url);
  if (parts === null) return null;
  const body = parts.data;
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
  return parts.base64 ? base64Bytes(bytes) : bytes;
}

/**
 * The names of an encoding a media type (a `data:` URL's, or a response's
 * `Content-Type`) holds, quotes removed: every `charset` value it contains,
 * each as written, with a quoted string's escapes removed, and cut at the
 * first space. More than any one parser takes, on purpose: each is a reading
 * the engine might make.
 */
export function charsetLabels(type: string): string[] {
  const out: string[] = [];
  const seen = new NativeMap<string, true>();
  const add = (value: string): void => {
    if (value.length === 0 || mapHas(seen, value)) return;
    mapSet(seen, value, true);
    arrayPush(out, value);
  };
  const lower = stringToLowerCase(type);
  let from = 0;
  for (;;) {
    const at = stringIndexOf(lower, "charset", from);
    if (at === -1) return out;
    from = at + 7;
    let i = from;
    while (i < type.length && isHttpWhitespace(stringCharCodeAt(type, i))) i++;
    if (i >= type.length || stringCharCodeAt(type, i) !== 0x3d /* = */) continue;
    i++;
    while (i < type.length && isHttpWhitespace(stringCharCodeAt(type, i))) i++;
    if (i < type.length && stringCharCodeAt(type, i) === 0x22 /* " */) {
      const close = stringIndexOf(type, '"', i + 1);
      add(stringSlice(type, i + 1, close === -1 ? type.length : close));
      let unescaped = "";
      for (let k = i + 1; k < type.length; k++) {
        const c = stringCharCodeAt(type, k);
        if (c === 0x22) break;
        if (c === 0x5c /* \ */ && k + 1 < type.length) k++;
        unescaped += StringFromCharCode(stringCharCodeAt(type, k));
      }
      add(unescaped);
    } else {
      let end = i;
      while (end < type.length) {
        const c = stringCharCodeAt(type, end);
        if (c === 0x3b || c === 0x2c) break;
        end++;
      }
      add(stringSlice(type, i, end));
      let word = i;
      while (word < end && !isHttpWhitespace(stringCharCodeAt(type, word))) word++;
      add(stringSlice(type, i, word));
    }
  }
}

/**
 * The charsets a stylesheet's response or `data:` URL could be read by:
 * `engine`, the one the engine takes from its media type (null where it takes
 * none), and `all`, every name the media type holds (`charsetLabels`), the
 * engine's own and its fallbacks included.
 */
export interface MediaCharsets {
  readonly engine: string | null;
  readonly all: readonly string[];
}
export const NO_CHARSETS: MediaCharsets = bareObject({ engine: null, all: [] });

function isHttpTokenPoint(c: number): boolean {
  if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
    return true;
  }
  return c < 0x80 && stringIndexOf("!#$%&'*+-.^_`|~", StringFromCharCode(c)) !== -1;
}
function isHttpQuotedStringPoint(c: number): boolean {
  return c === 0x09 || (c >= 0x20 && c <= 0x7e) || (c >= 0x80 && c <= 0xff);
}
/** Space and tab. */
function isLws(c: number): boolean {
  return c === 0x20 || c === 0x09;
}

/**
 * A MIME type's essence and `charset` parameter (null where it has none), or
 * null where it isn't one: the WHATWG MIME Sniffing parser, as Gecko's
 * `CMimeType::Parse` implements it.
 */
function parseMimeType(input: string): { essence: string; charset: string | null } | null {
  let pos = 0;
  let end = input.length;
  const at = (k: number): number => stringCharCodeAt(input, k);
  while (pos < end && isHttpWhitespace(at(pos))) pos++;
  if (pos === end) return null;
  while (end > pos && isHttpWhitespace(at(end - 1))) end--;
  const typeStart = pos;
  while (pos < end && at(pos) !== 0x2f /* / */) {
    if (!isHttpTokenPoint(at(pos))) return null;
    pos++;
  }
  const typeEnd = pos;
  if (typeStart === typeEnd || pos === end) return null;
  pos++;
  const subtypeStart = pos;
  let subtypeEnd = -1;
  while (pos < end && at(pos) !== 0x3b /* ; */) {
    if (!isHttpTokenPoint(at(pos))) {
      // Only whitespace may follow the subtype before a parameter.
      if (!isHttpWhitespace(at(pos))) return null;
      subtypeEnd = pos;
      pos++;
      while (pos < end && at(pos) !== 0x3b) {
        if (!isHttpWhitespace(at(pos))) return null;
        pos++;
      }
      break;
    }
    pos++;
  }
  if (subtypeEnd === -1) subtypeEnd = pos;
  if (subtypeStart === subtypeEnd) return null;
  const essence =
    stringToLowerCase(stringSlice(input, typeStart, typeEnd)) +
    "/" +
    stringToLowerCase(stringSlice(input, subtypeStart, subtypeEnd));
  let charset: string | null = null;
  while (pos < end) {
    pos++;
    while (pos < end && isHttpWhitespace(at(pos))) pos++;
    const nameStart = pos;
    let valid = true;
    while (pos < end && at(pos) !== 0x3b && at(pos) !== 0x3d /* = */) {
      if (!isHttpTokenPoint(at(pos))) valid = false;
      pos++;
    }
    const name = stringToLowerCase(stringSlice(input, nameStart, pos));
    if (pos < end) {
      if (at(pos) === 0x3b) continue;
      pos++;
    }
    if (pos === end) break;
    let value = "";
    if (at(pos) === 0x22 /* " */) {
      pos++;
      for (;;) {
        while (pos < end && at(pos) !== 0x22 && at(pos) !== 0x5c /* \ */) {
          if (!isHttpQuotedStringPoint(at(pos))) valid = false;
          value += StringFromCharCode(at(pos));
          pos++;
        }
        if (pos < end && at(pos) === 0x5c) {
          pos++;
          if (pos < end) {
            if (!isHttpQuotedStringPoint(at(pos))) valid = false;
            value += StringFromCharCode(at(pos));
            pos++;
            continue;
          }
          value += "\\";
        }
        break;
      }
      while (pos < end && at(pos) !== 0x3b) pos++;
    } else {
      const valueStart = pos;
      while (pos < end && at(pos) !== 0x3b) pos++;
      let last = pos - 1;
      while (last >= valueStart && isHttpWhitespace(at(last))) last--;
      if (valueStart > last) continue;
      for (let k = valueStart; k <= last; k++) if (!isHttpQuotedStringPoint(at(k))) valid = false;
      value = stringSlice(input, valueStart, last + 1);
    }
    // The first valid charset parameter is the one kept.
    if (valid && charset === null && name === "charset") charset = value;
  }
  return { essence, charset };
}

/** The media types in a header value, split at commas outside quoted strings (Gecko's `SplitMimetype`). */
function splitMimeTypes(value: string): string[] {
  const out: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = stringCharCodeAt(value, i);
    if (quoted && c === 0x5c) i++;
    else if (c === 0x22) quoted = !quoted;
    else if (c === 0x2c && !quoted) {
      arrayPush(out, stringSlice(value, start, i));
      start = i + 1;
    }
  }
  if (start < value.length) arrayPush(out, stringSlice(value, start));
  return out;
}

/**
 * The charset Fetch's "extract a MIME type" takes from a `Content-Type`
 * value, as Gecko's `CMimeType::Parse` does, or null where no media type in
 * it parses.
 */
function extractedCharset(value: string): string | null {
  const parts = splitMimeTypes(value);
  let essence = "";
  let charset = "";
  let previousType = "";
  let previousCharset = "";
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === "error") continue;
    const parsed = parseMimeType(parts[i]);
    if (parsed === null) continue;
    essence = parsed.essence;
    if (essence === "*/*") {
      essence = previousType;
      continue;
    }
    const same = previousType !== "" && essence === previousType;
    if (!same) previousType = essence;
    const has = parsed.charset !== null;
    charset = has ? (parsed.charset as string) : same ? previousCharset : "";
    if ((!same && previousCharset !== "") || has) previousCharset = charset;
  }
  return essence === "" ? null : charset;
}

/** Where the quoted string starting at `start` ends (Necko's `net_FindStringEnd`). */
function quotedStringEnd(value: string, start: number): number {
  let from = start;
  for (;;) {
    let i = from + 1;
    while (i < value.length) {
      const c = stringCharCodeAt(value, i);
      if (c === 0x22 || c === 0x5c) break;
      i++;
    }
    if (i >= value.length) return value.length;
    if (stringCharCodeAt(value, i) !== 0x5c) return i;
    from = i + 1;
    if (from === value.length) return from;
  }
}
/** The next `delimiter` at or after `from` outside quoted strings (Necko's `net_FindMediaDelimiter`). */
function mediaDelimiter(value: string, from: number, delimiter: number): number {
  let search = from;
  for (;;) {
    let i = search;
    while (i < value.length) {
      const c = stringCharCodeAt(value, i);
      if (c === delimiter || c === 0x22) break;
      i++;
    }
    if (i >= value.length) return value.length;
    if (stringCharCodeAt(value, i) === delimiter) return i;
    search = quotedStringEnd(value, i);
    if (search === value.length) return search;
    search++;
  }
}
/**
 * The charset Necko's older `net_ParseContentType` takes from a
 * `Content-Type` value, which Gecko falls back to where no media type in it
 * parses.
 */
function neckoParsedCharset(value: string): string {
  let type = "";
  let charset = "";
  let had = false;
  let typeStart = 0;
  do {
    const typeEnd = mediaDelimiter(value, typeStart, 0x2c /* , */);
    const s = stringSlice(value, typeStart, typeEnd);
    typeStart = typeEnd + 1;
    let begin = 0;
    while (begin < s.length && isLws(stringCharCodeAt(s, begin))) begin++;
    let end = begin;
    while (
      end < s.length &&
      !isLws(stringCharCodeAt(s, end)) &&
      stringCharCodeAt(s, end) !== 0x3b
    ) {
      end++;
    }
    let valueStart = 0;
    let valueEnd = 0;
    let has = false;
    const params = stringIndexOf(s, ";", end);
    if (params !== -1) {
      let at = params + 1;
      do {
        const paramEnd = mediaDelimiter(s, at, 0x3b);
        let name = at;
        while (name < paramEnd && isLws(stringCharCodeAt(s, name))) name++;
        if (stringToLowerCase(stringSlice(s, name, name + 8)) === "charset=") {
          valueStart = name + 8;
          valueEnd = paramEnd;
          has = true;
        }
        at = paramEnd + 1;
      } while (at < s.length);
    }
    let quoted = false;
    if (has) {
      while (valueStart < valueEnd && isLws(stringCharCodeAt(s, valueStart))) valueStart++;
      if (valueStart < s.length && stringCharCodeAt(s, valueStart) === 0x22) {
        quoted = true;
        valueEnd = quotedStringEnd(s, valueStart);
        valueStart++;
      } else {
        let k = valueStart;
        while (k < valueEnd && !isLws(stringCharCodeAt(s, k)) && stringCharCodeAt(s, k) !== 0x3b) {
          k++;
        }
        valueEnd = k;
      }
    }
    const written = stringSlice(s, begin, end);
    if (
      end > begin &&
      stringIndexOf(written, "/") !== -1 &&
      !(written.length <= 3 && stringStartsWith("*/*", written))
    ) {
      const lowered = stringToLowerCase(written);
      const same = type !== "" && type === lowered;
      if (!same) type = lowered;
      if ((!same && had) || has) {
        had = true;
        if (!has) {
          charset = "";
        } else if (quoted) {
          charset = "";
          for (let k = valueStart; k < valueEnd; k++) {
            if (stringCharCodeAt(s, k) === 0x5c && k + 1 !== valueEnd) k++;
            charset += StringFromCharCode(stringCharCodeAt(s, k));
          }
        } else {
          charset = stringSlice(s, valueStart, valueEnd);
        }
      }
    }
  } while (typeStart < value.length);
  return charset;
}

/** `labels` with each label once, in order, empty ones left out. */
function uniqueLabels(labels: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new NativeMap<string, true>();
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (label.length === 0 || mapHas(seen, label)) continue;
    mapSet(seen, label, true);
    arrayPush(out, label);
  }
  return out;
}

/**
 * The charsets of a response with these `Content-Type` values: the engine's
 * own as Gecko takes it (the values joined, read by Fetch's MIME type
 * extraction, else by Necko's older parser), and every name they hold.
 */
export function responseCharsets(values: readonly string[]): MediaCharsets {
  let joined = "";
  const all: string[] = [];
  for (let i = 0; i < values.length; i++) {
    joined += i === 0 ? values[i] : `,${values[i]}`;
    const labels = charsetLabels(values[i]);
    for (let k = 0; k < labels.length; k++) arrayPush(all, labels[k]);
  }
  let engine = extractedCharset(joined);
  if (engine === null)
    engine = values.length > 0 ? neckoParsedCharset(values[values.length - 1]) : "";
  arrayPush(all, engine);
  return bareObject({ engine: engine === "" ? null : engine, all: uniqueLabels(all) });
}

/**
 * The charsets of a `data:` URL with this media type (`dataUrlParts`): the
 * engine's own (its `charset` parameter; US-ASCII, which is windows-1252,
 * where the type doesn't parse), and every name it holds, windows-1252 always.
 */
export function dataUrlCharsets(type: string): MediaCharsets {
  const parsed = parseMimeType(
    type.length > 0 && stringCharCodeAt(type, 0) === 0x3b ? `text/plain${type}` : type
  );
  const engine = parsed === null ? "windows-1252" : parsed.charset;
  const all = charsetLabels(type);
  if (engine !== null) arrayPush(all, engine);
  arrayPush(all, "windows-1252");
  return bareObject({ engine: engine === "" ? null : engine, all: uniqueLabels(all) });
}

function bytesMatch(bytes: number[], at: number, text: string): boolean {
  for (let k = 0; k < text.length; k++) {
    if (bytes[at + k] !== stringCharCodeAt(text, k)) return false;
  }
  return true;
}
/** Whether `count` bytes at `start` are a case-insensitive prefix of "UTF-16", which the engine ignores. */
function namesUtf16(bytes: number[], start: number, count: number): boolean {
  const name = "utf-16";
  for (let k = 0; k < count; k++) {
    const a = k < name.length ? stringCharCodeAt(name, k) : 0;
    let b = bytes[start + k];
    if (b >= 0x41 && b <= 0x5a) b += 0x20;
    if (a !== b) return false;
    if (a === 0) return true;
  }
  return true;
}

/**
 * The encoding an XML declaration at the very start of `bytes` names, read as
 * the engine reads it: `version` first, then `encoding`, each value between the
 * next pair of matching quotes; a name that is "UTF-16" or a prefix of it
 * counts as none. `end` is where the name's closing quote is. Null where there
 * is none.
 */
export function xmlDeclarationLabel(bytes: number[]): { label: string; end: number } | null {
  const length = bytes.length;
  if (length < 5 || !bytesMatch(bytes, 0, "<?xml")) return null;
  let versionFound = false;
  for (let i = 6; i < length; ++i) {
    if (bytes[i] === 0x3f && i + 1 < length && bytes[i + 1] === 0x3e) break;
    if (!versionFound) {
      if (bytes[i] === 0x6e /* n */ && i >= 12 && bytesMatch(bytes, i - 6, "versio")) {
        let quote = 0;
        for (++i; i < length; ++i) {
          const c = bytes[i];
          if (c === 0x27 || c === 0x22) {
            if (quote !== 0 && quote === c) {
              versionFound = true;
              break;
            }
            quote = c;
          }
        }
      }
    } else if (bytes[i] === 0x67 /* g */ && i >= 25 && bytesMatch(bytes, i - 7, "encodin")) {
      let start = 0;
      let quote = 0;
      for (++i; i < length; ++i) {
        const c = bytes[i];
        if (c === 0x27 || c === 0x22) {
          if (quote !== 0 && quote === c) {
            const count = i - start;
            if (count === 0 || namesUtf16(bytes, start, count)) return null;
            let label = "";
            for (let k = start; k < i; k++) label += StringFromCharCode(bytes[k]);
            return { label, end: i };
          }
          start = i + 1;
          quote = c;
        }
      }
      return null;
    }
  }
  return null;
}

/**
 * How far into a stylesheet's bytes the engine is sure to read its XML
 * declaration. Measured in Firefox ESR 153: at least 4,000 bytes of a `blob:`,
 * 200,000 of a `data:` URL and 70,000 of a response in one piece; but a response
 * that arrives in pieces is looked at only in its first one.
 */
const DECLARATION_REACH = 1024;
/** The labels of the replacement encoding, in which nothing decodes (WHATWG Encoding). */
const REPLACEMENT_LABELS = [
  "csiso2022kr",
  "hz-gb-2312",
  "iso-2022-cn",
  "iso-2022-cn-ext",
  "iso-2022-kr",
  "replacement",
];
/** Whether `label` names an encoding: "known", the replacement encoding, or nothing ("unknown"). */
function labelKind(label: string): "known" | "replacement" | "unknown" {
  try {
    new NativeTextDecoder(label);
    return "known";
  } catch {
    // Not an encoding the decoder has.
  }
  let begin = 0;
  let end = label.length;
  while (begin < end && isAsciiWhitespace(stringCharCodeAt(label, begin))) begin++;
  while (end > begin && isAsciiWhitespace(stringCharCodeAt(label, end - 1))) end--;
  const name = stringToLowerCase(stringSlice(label, begin, end));
  for (let i = 0; i < REPLACEMENT_LABELS.length; i++) {
    if (REPLACEMENT_LABELS[i] === name) return "replacement";
  }
  return "unknown";
}
/** A decoder for `label` that fails on bytes it can't decode, or null where it isn't a label. */
function fatalDecoder(label: string): TextDecoder | null {
  try {
    return new NativeTextDecoder(label, bareObject({ fatal: true }));
  } catch {
    return null;
  }
}
/** `bytes` decoded by `decoder` (its own byte order mark removed), or null where they don't decode. */
function decodeWith(bytes: number[], decoder: TextDecoder): string | null {
  const view = new NativeUint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) view[i] = bytes[i];
  try {
    return textDecoderDecode(decoder, view);
  } catch {
    return null;
  }
}

/**
 * The texts the engine could read a stylesheet's `bytes` as, the likeliest
 * first, each once. A byte order mark decides alone. Otherwise: the charset
 * the engine takes from the response or `data:` URL (`charsets.engine`),
 * which it applies to a stylesheet a document loads (`applied`) and not to
 * one `XSLTProcessor` loads; the XML declaration, with an encoding the engine
 * doesn't know read as UTF-8 and the replacement encoding read as nothing;
 * UTF-8 where there is no declaration, or where the engine may not have seen
 * it: first where it doesn't end in the first piece of a response
 * (`firstPiece` bytes long), after it where it is long; then
 * every other charset the media type names (`charsets.all`). Every reading
 * the engine could make is included; leaving one out would leave a call
 * alone. Each encoding is read once. Empty where no reading decodes.
 */
export function xmlReadings(
  bytes: number[],
  charsets: MediaCharsets = NO_CHARSETS,
  applied = false,
  firstPiece = Infinity
): string[] {
  const out: string[] = [];
  // Labels and encodings already read: a media type can name many of each.
  const labels = new NativeMap<string, true>();
  const encodings = new NativeMap<string, true>();
  const add = (label: string): void => {
    if (mapHas(labels, label)) return;
    mapSet(labels, label, true);
    const decoder = fatalDecoder(label);
    if (decoder === null) return;
    const encoding = textDecoderEncodingOf(decoder);
    if (mapHas(encodings, encoding)) return;
    mapSet(encodings, encoding, true);
    const text = decodeWith(bytes, decoder);
    if (text === null) return;
    for (let i = 0; i < out.length; i++) if (out[i] === text) return;
    arrayPush(out, text);
  };
  const b0 = bytes.length > 0 ? bytes[0] : -1;
  const b1 = bytes.length > 1 ? bytes[1] : -1;
  if (b0 === 0xef && b1 === 0xbb && bytes.length > 2 && bytes[2] === 0xbf) {
    add("utf-8");
    return out;
  }
  if (b0 === 0xff && b1 === 0xfe) {
    add("utf-16le");
    return out;
  }
  if (b0 === 0xfe && b1 === 0xff) {
    add("utf-16be");
    return out;
  }
  if (applied && charsets.engine !== null) add(charsets.engine);
  const declared = xmlDeclarationLabel(bytes);
  if (declared === null) {
    add("utf-8");
  } else {
    const kind = labelKind(declared.label);
    // A declaration that doesn't end in the first piece is unseen: UTF-8.
    if (kind === "unknown" || declared.end >= firstPiece) add("utf-8");
    if (kind === "known") add(declared.label);
    // A long one may be unseen too.
    if (declared.end >= DECLARATION_REACH) add("utf-8");
  }
  for (let i = 0; i < charsets.all.length; i++) add(charsets.all[i]);
  return out;
}

/**
 * A stylesheet parsed from text. Where it isn't well-formed this is the
 * parser's error document, which calls nothing and imports nothing; a
 * well-formed stylesheet is used whatever its root is named.
 */
export function parseStylesheet(text: string): Document | null {
  try {
    return domParserParseFromString(new NativeDOMParser(), text, "text/xml");
  } catch {
    return null;
  }
}

/** Each reading of a stylesheet's bytes (`xmlReadings`), parsed. */
export function parseStylesheetReadings(
  bytes: number[] | null,
  charsets: MediaCharsets = NO_CHARSETS,
  applied = false,
  firstPiece = Infinity
): Document[] {
  const out: Document[] = [];
  if (bytes === null) return out;
  const texts = xmlReadings(bytes, charsets, applied, firstPiece);
  for (let i = 0; i < texts.length; i++) {
    const doc = parseStylesheet(texts[i]);
    if (doc !== null) arrayPush(out, doc);
  }
  return out;
}

/** The readings of the stylesheet at a `data:` URL, with the charsets its media type names. */
export function readDataUrlStylesheet(url: string, applied = false): Document[] {
  const parts = dataUrlParts(url);
  return parseStylesheetReadings(
    dataUrlBytes(url),
    parts === null ? NO_CHARSETS : dataUrlCharsets(parts.type),
    applied
  );
}
