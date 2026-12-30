/**
 * Make an XSLT stylesheet ask for the spoofed time.
 *
 * EXSLT's `date:date-time()` is evaluated inside the engine's XSLT processor,
 * in the system time zone, so no `Date` or `Intl` override reaches it. A
 * stylesheet can take its value apart (`substring`, `translate`), put it in an
 * attribute or a comment, or compare it, so rewriting the result afterwards
 * can't find every use. Instead each call is replaced, before the stylesheet is
 * compiled, by a string literal holding the current instant in the spoofed zone,
 * written the way the engine writes it.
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
  nodeLookupNamespaceURI,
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
 * `expr` with each call of the EXSLT `date-time()` replaced by `'literal'`, or
 * `expr` itself when there is none. Tokenizes as XPath 1.0 does: string
 * literals are skipped, a name directly after `$`, `@` or `::` is a variable or
 * node test, and whitespace may separate the name from its parentheses.
 */
export function rewriteExpression(expr: string, resolve: PrefixResolver, literal: string): string {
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
        out += `${stringSlice(expr, copied, start)}'${literal}'`;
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
export function rewriteAvt(value: string, resolve: PrefixResolver, literal: string): string {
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
    const next = rewriteExpression(expr, resolve, literal);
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

function rewriteElement(
  el: Element,
  inTemplate: boolean,
  literal: string,
  apply: boolean
): boolean {
  const isXslt = elementNamespaceOf(el) === XSLT_NS;
  // A top-level element outside the XSLT namespace is data, not a template.
  if (!isXslt && !inTemplate) return false;
  const local = elementLocalNameOf(el);
  const resolve: PrefixResolver = (prefix) => nodeLookupNamespaceURI(el, prefix);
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
      if (isExpressionAttribute(name)) next = rewriteExpression(value, resolve, literal);
      else if (isTemplateAttribute(local, name)) next = rewriteAvt(value, resolve, literal);
    } else {
      if (ns === XSLT_NS || ns === XMLNS_NS) continue;
      next = rewriteAvt(value, resolve, literal);
    }
    if (next === value) continue;
    if (!apply) return true;
    attrSetValue(attr, next);
    changed = true;
  }
  const childrenInTemplate = !(isXslt && (local === "stylesheet" || local === "transform"));
  for (let child = firstChildOf(el); child !== null; child = nextSiblingOf(child)) {
    if (nodeTypeOf(child) !== 1) continue;
    if (rewriteElement(child as Element, childrenInTemplate, literal, apply)) {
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
  return el !== null && rewriteElement(el, true, "", false);
}

/**
 * Replace each `date:date-time()` call in the stylesheet at `node` (a document
 * or an element) with `'literal'`, in place. Returns whether anything changed.
 */
export function rewriteStylesheetTree(node: Node, literal: string): boolean {
  const el = startElement(node);
  return el !== null && rewriteElement(el, true, literal, true);
}
