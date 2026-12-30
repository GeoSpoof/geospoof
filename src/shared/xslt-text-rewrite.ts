/**
 * `date:date-time()` in a stylesheet's source text, for stylesheets the
 * browser fetches itself (an `xml-stylesheet` processing instruction, and
 * `xsl:import` / `xsl:include`). The same rules as the tree walk in
 * `xslt-date-rewrite.ts`, applied while scanning the XML: namespace
 * declarations in scope, which attributes hold expressions or value templates,
 * and top-level data elements left alone. Only the value of an attribute that
 * changes is rewritten; every other byte stays as it was.
 *
 * Works on bytes in any encoding that keeps ASCII as ASCII (UTF-8, the
 * ISO-8859 and Windows code pages) by treating each byte as one character, and
 * on UTF-16 with a byte order mark or a UTF-16 XML declaration. Anything it
 * can't read is left unchanged.
 */

import {
  XSLT_NS,
  isExpressionAttribute,
  isTemplateAttribute,
  rewriteAvt,
  rewriteExpression,
} from "@/shared/xslt-date-rewrite";

const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const PREDEFINED: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};
const MAX_ENTITY_DEPTH = 8;

interface Frame {
  /** Prefixes declared on this element ("" for the default namespace). */
  declared: Map<string, string> | null;
  parent: Frame | null;
  /** Whether this element's children are template content. */
  childrenInTemplate: boolean;
  /** Whether this element and everything inside it are data. */
  skip: boolean;
}

function lookup(frame: Frame | null, prefix: string): string | null {
  if (prefix === "xml") return XML_NS;
  for (let f = frame; f !== null; f = f.parent) {
    const uri = f.declared?.get(prefix);
    if (uri !== undefined) return uri === "" ? null : uri;
  }
  return null;
}

function isSpace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r";
}

/** The general entities an internal DTD subset declares, as written. */
function internalEntities(subset: string): Map<string, string> {
  const out = new Map<string, string>();
  const decl = /<!ENTITY\s+([^\s%]\S*)\s+(?:"([^"]*)"|'([^']*)')\s*>/g;
  for (let m = decl.exec(subset); m !== null; m = decl.exec(subset)) {
    if (!out.has(m[1])) out.set(m[1], m[2] ?? m[3]);
  }
  return out;
}

/**
 * An attribute value as the parser hands it over: references replaced and
 * literal whitespace normalized to spaces. Null when it uses an entity this
 * can't expand.
 */
function decodeAttribute(raw: string, entities: Map<string, string>, depth = 0): string | null {
  if (depth > MAX_ENTITY_DEPTH) return null;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "\r") {
      if (raw[i + 1] === "\n") i++;
      out += " ";
    } else if (c === "\t" || c === "\n") {
      out += " ";
    } else if (c === "&") {
      const end = raw.indexOf(";", i + 1);
      if (end === -1) return null;
      const name = raw.slice(i + 1, end);
      i = end;
      if (name[0] === "#") {
        const code = name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return null;
        out += String.fromCodePoint(code);
      } else if (name in PREDEFINED) {
        out += PREDEFINED[name];
      } else {
        const value = entities.get(name);
        if (value === undefined) return null;
        const expanded = decodeAttribute(value, entities, depth + 1);
        if (expanded === null) return null;
        out += expanded;
      }
    } else {
      out += c;
    }
  }
  return out;
}

/** `value` written back as an attribute value between `quote`s. */
function encodeAttribute(value: string, quote: string, latin1: boolean): string {
  let out = "";
  for (const c of value) {
    const code = c.codePointAt(0)!;
    if (c === "&") out += "&amp;";
    else if (c === "<") out += "&lt;";
    else if (c === quote) out += quote === '"' ? "&quot;" : "&apos;";
    else if (c === "\t" || c === "\n" || c === "\r" || (latin1 && code > 0xff)) {
      out += `&#${code};`;
    } else out += c;
  }
  return out;
}

interface RawAttribute {
  name: string;
  valueStart: number;
  valueEnd: number;
  quote: string;
}

/**
 * The stylesheet `text` with each `date:date-time()` call replaced by
 * `'literal'`, or `text` itself when there is none or the text can't be read.
 * `latin1` says each character stands for one byte.
 */
export function rewriteStylesheetText(text: string, literal: string, latin1 = false): string {
  if (!text.includes("date-time")) return text;
  let entities = new Map<string, string>();
  const edits: { start: number; end: number; value: string }[] = [];
  let frame = null as Frame | null;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt === -1) break;
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end === -1) return text;
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end === -1) return text;
      i = end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end === -1) return text;
      i = end + 2;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      // DOCTYPE, with an internal subset in brackets.
      let j = lt + 2;
      let subsetStart = -1;
      let subsetEnd = -1;
      while (j < n && text[j] !== ">") {
        const c = text[j];
        if (c === '"' || c === "'") {
          const close = text.indexOf(c, j + 1);
          if (close === -1) return text;
          j = close + 1;
          continue;
        }
        if (c === "[") {
          subsetStart = j + 1;
          let k = subsetStart;
          while (k < n && text[k] !== "]") {
            const d = text[k];
            if (d === '"' || d === "'") {
              const close = text.indexOf(d, k + 1);
              if (close === -1) return text;
              k = close + 1;
              continue;
            }
            if (text.startsWith("<!--", k)) {
              const close = text.indexOf("-->", k + 4);
              if (close === -1) return text;
              k = close + 3;
              continue;
            }
            k++;
          }
          if (k >= n) return text;
          subsetEnd = k;
          j = k + 1;
          continue;
        }
        j++;
      }
      if (j >= n) return text;
      if (subsetStart !== -1) entities = internalEntities(text.slice(subsetStart, subsetEnd));
      i = j + 1;
      continue;
    }
    if (text[lt + 1] === "/") {
      const end = text.indexOf(">", lt + 2);
      if (end === -1) return text;
      frame = frame?.parent ?? null;
      i = end + 1;
      continue;
    }
    // A start tag: its name, then its attributes.
    let j = lt + 1;
    while (j < n && !isSpace(text[j]) && text[j] !== ">" && text[j] !== "/") j++;
    const name = text.slice(lt + 1, j);
    const attrs: RawAttribute[] = [];
    let selfClosing = false;
    for (;;) {
      while (j < n && isSpace(text[j])) j++;
      if (j >= n) return text;
      if (text[j] === ">") {
        j++;
        break;
      }
      if (text[j] === "/") {
        if (text[j + 1] !== ">") return text;
        selfClosing = true;
        j += 2;
        break;
      }
      const nameStart = j;
      while (j < n && !isSpace(text[j]) && text[j] !== "=" && text[j] !== ">") j++;
      const attrName = text.slice(nameStart, j);
      while (j < n && isSpace(text[j])) j++;
      if (text[j] !== "=") return text;
      j++;
      while (j < n && isSpace(text[j])) j++;
      const quote = text[j];
      if (quote !== '"' && quote !== "'") return text;
      const close = text.indexOf(quote, j + 1);
      if (close === -1) return text;
      attrs.push({ name: attrName, valueStart: j + 1, valueEnd: close, quote });
      j = close + 1;
    }
    i = j;

    let declared: Map<string, string> | null = null;
    for (const a of attrs) {
      if (a.name !== "xmlns" && !a.name.startsWith("xmlns:")) continue;
      const uri = decodeAttribute(text.slice(a.valueStart, a.valueEnd), entities);
      if (uri === null) return text;
      declared ??= new Map();
      declared.set(a.name === "xmlns" ? "" : a.name.slice(6), uri);
    }
    const parent: Frame | null = frame;
    const current: Frame = {
      declared,
      parent,
      childrenInTemplate: true,
      skip: parent?.skip ?? false,
    };
    const colon = name.indexOf(":");
    const elementNs = lookup(current, colon === -1 ? "" : name.slice(0, colon));
    const local = colon === -1 ? name : name.slice(colon + 1);
    const isXslt = elementNs === XSLT_NS;
    const inTemplate = parent === null ? true : parent.childrenInTemplate;
    if (!isXslt && !inTemplate) current.skip = true;
    current.childrenInTemplate = !(isXslt && (local === "stylesheet" || local === "transform"));

    if (!current.skip) {
      const resolve = (prefix: string): string | null => lookup(current, prefix);
      for (const a of attrs) {
        const raw = text.slice(a.valueStart, a.valueEnd);
        if (!raw.includes("date-time") && !raw.includes("&")) continue;
        const attrColon = a.name.indexOf(":");
        const attrPrefix = attrColon === -1 ? null : a.name.slice(0, attrColon);
        if (a.name === "xmlns" || attrPrefix === "xmlns") continue;
        const attrNs = attrPrefix === null ? null : lookup(current, attrPrefix);
        const attrLocal = attrColon === -1 ? a.name : a.name.slice(attrColon + 1);
        let kind: "expression" | "template" | null = null;
        if (isXslt) {
          if (attrNs === null) {
            if (isExpressionAttribute(attrLocal)) kind = "expression";
            else if (isTemplateAttribute(local, attrLocal)) kind = "template";
          }
        } else if (attrNs !== XSLT_NS && attrNs !== XMLNS_NS) {
          kind = "template";
        }
        if (kind === null) continue;
        const value = decodeAttribute(raw, entities);
        if (value === null) continue;
        const next =
          kind === "expression"
            ? rewriteExpression(value, resolve, literal)
            : rewriteAvt(value, resolve, literal);
        if (next === value) continue;
        edits.push({
          start: a.valueStart,
          end: a.valueEnd,
          value: encodeAttribute(next, a.quote, latin1),
        });
      }
    }
    if (!selfClosing) frame = current;
  }
  if (edits.length === 0) return text;
  let out = "";
  let copied = 0;
  for (const e of edits) {
    out += text.slice(copied, e.start) + e.value;
    copied = e.end;
  }
  return out + text.slice(copied);
}

type Utf16 = "le" | "be";

function utf16Of(bytes: Uint8Array): { order: Utf16; skip: number } | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { order: "le", skip: 2 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { order: "be", skip: 2 };
  // "<?" without a byte order mark.
  if (bytes[0] === 0x3c && bytes[1] === 0x00 && bytes[2] === 0x3f && bytes[3] === 0x00) {
    return { order: "le", skip: 0 };
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x3c && bytes[2] === 0x00 && bytes[3] === 0x3f) {
    return { order: "be", skip: 0 };
  }
  return null;
}

/**
 * The stylesheet `bytes` with each `date:date-time()` call replaced by
 * `'literal'`, or null when nothing changed or the bytes can't be read.
 */
export function rewriteStylesheetBytes(bytes: Uint8Array, literal: string): Uint8Array | null {
  const utf16 = utf16Of(bytes);
  if (utf16 !== null) {
    if ((bytes.length - utf16.skip) % 2 !== 0) return null;
    let text = "";
    const hi = utf16.order === "be" ? 0 : 1;
    for (let i = utf16.skip; i < bytes.length; i += 2) {
      text += String.fromCharCode((bytes[i + hi] << 8) | bytes[i + 1 - hi]);
    }
    const next = rewriteStylesheetText(text, literal);
    if (next === text) return null;
    const out = new Uint8Array(utf16.skip + next.length * 2);
    out.set(bytes.subarray(0, utf16.skip));
    for (let k = 0; k < next.length; k++) {
      const code = next.charCodeAt(k);
      out[utf16.skip + 2 * k + hi] = code >> 8;
      out[utf16.skip + 2 * k + 1 - hi] = code & 0xff;
    }
    return out;
  }
  let text = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const next = rewriteStylesheetText(text, literal, true);
  if (next === text) return null;
  const out = new Uint8Array(next.length);
  for (let k = 0; k < next.length; k++) out[k] = next.charCodeAt(k);
  return out;
}
