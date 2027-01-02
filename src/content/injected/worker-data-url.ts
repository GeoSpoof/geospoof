/**
 * Reading and composing the `data:` and `blob:` URLs of inline workers, and
 * reading a worker's or worklet's URL and options as the browser reads them
 * ({@link parseScriptUrl}, {@link copyOptions}).
 *
 * A page passes a string; the browser parses it as a URL and, for `data:`,
 * decodes it with the fetch `data:` URL processor. GeoSpoof must reach the
 * same answer from the same string, or the page chooses which of the two it
 * gets. So every decision here starts from the parsed URL, and a `data:` body
 * is decoded the way that processor decodes it: the fragment dropped, the body
 * percent-decoded to bytes (a `%` without two hex digits after it stays as it
 * is), `;base64` matched in any case after the MIME type's surrounding
 * whitespace is stripped, forgiving base64 (`atob`), then UTF-8 with
 * replacement, which is how worker and module scripts are decoded.
 *
 * Two implementations of the one algorithm: TypeScript for the page's realm
 * ({@link inlineHref}, {@link decodeDataUrl}), and ES5 source
 * ({@link COMPOSE_DATA_SOURCE}) for worker scope, where the relay
 * (`worker-relay.ts`) and the nested-worker wrapper (`WORKER_WRAPPER` in
 * `worker-patching.ts`) interpolate it. Both use only built-ins captured before
 * any page code runs: the source captures its own when it is evaluated, which
 * is before the page's code in every realm it runs in.
 *
 * Keeping a worker on `data:` matters because a page's CSP can allow `data:`
 * workers and refuse `blob:` ones; a `data:` replacement loads exactly when the
 * page's own URL would.
 */
import {
  NativeAtob,
  NativeTextDecoder,
  NativeUint8Array,
  NativeURL,
  ObjectCreate,
  ObjectGetOwnPropertyDescriptor,
  StringFromCharCode,
  createProxy,
  functionToString,
  nativeCall,
  stringCharCodeAt,
  stringIndexOf,
  stringSlice,
  stringStartsWith,
  textDecoderDecode,
  urlHref,
} from "@/shared/intrinsics";
import { usesStrict } from "@/shared/use-strict";

/**
 * Longest composed URL, measured after URL parsing, that the composer returns
 * on Chromium. Chrome refuses worker URLs longer than about 2 MiB once parsed
 * (a raw non-ASCII character becomes `%XX` per UTF-8 byte).
 */
export const MAX_DATA_URL = 2_000_000;
/**
 * The limit on this engine: {@link MAX_DATA_URL} on Chromium, none elsewhere.
 * Firefox 162 and WebKit started 40,000,000-character `data:` workers, so a
 * composed URL there loads whenever the page's own would.
 */
export const DATA_URL_LIMIT: number = __CHROMIUM__ ? MAX_DATA_URL : Infinity;

/**
 * A `data:` URL every engine refuses to load (its base64 body is invalid), so
 * a worker or module constructed from it fails to load as one from an
 * undecodable page URL does, and runs nothing. Used wherever GeoSpoof can't
 * compose a patched URL for an inline source the page chose.
 */
export const UNLOADABLE_DATA_URL = "data:text/javascript;base64,=";

/** `Node.prototype.baseURI`'s getter, taken before any page script can replace it. */
const baseURIGetter = ((): ((this: unknown) => unknown) | undefined => {
  try {
    const NodeCtor = (globalThis as { Node?: { prototype: object } }).Node;
    const descriptor = NodeCtor
      ? ObjectGetOwnPropertyDescriptor(NodeCtor.prototype, "baseURI")
      : undefined;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the document as `this`
    const get: unknown = descriptor ? descriptor.get : undefined;
    return typeof get === "function" ? (get as (this: unknown) => unknown) : undefined;
  } catch {
    return undefined;
  }
})();

/**
 * `doc`'s base URL, read with the getter captured at install, which a page's
 * replacement of `baseURI` doesn't reach; undefined where it can't be read. A
 * worker or worklet URL is parsed against it.
 */
export function documentBaseUrl(doc: unknown): string | undefined {
  if (baseURIGetter === undefined) return undefined;
  try {
    const base = nativeCall(baseURIGetter, doc);
    return typeof base === "string" ? base : undefined;
  } catch {
    return undefined;
  }
}

function withoutFragment(href: string): string {
  const hash = stringIndexOf(href, "#");
  return hash === -1 ? href : stringSlice(href, 0, hash);
}

/** A worker or worklet URL as the browser parses it ({@link parseScriptUrl}). */
export interface ParsedScriptUrl {
  /** The parsed `blob:` or `data:` URL without its fragment, else null. */
  inline: string | null;
  /**
   * The parsed URL when it is the base URL itself, give or take a fragment
   * (`""`, `"#x"`), else null. Only such a URL can name another script once
   * the base changes, by naming a `blob:` base: no other relative URL parses
   * against a `blob:` URL, and an absolute one doesn't depend on the base.
   */
  sameAsBase: string | null;
}

/**
 * `url` parsed as the browser parses a worker or worklet URL: against `base`,
 * the document's base URL ({@link documentBaseUrl}), read when the native
 * reads it, after the options. A page's `<base href>` can be one of its own
 * `blob:` URLs, and a fragment-only URL then names that blob.
 */
export function parseScriptUrl(url: string, base: string | undefined): ParsedScriptUrl {
  let href: string;
  try {
    href = urlHref(base === undefined ? new NativeURL(url) : new NativeURL(url, base));
  } catch {
    return { inline: null, sameAsBase: null };
  }
  const bare = withoutFragment(href);
  const inline = stringStartsWith(bare, "blob:") || stringStartsWith(bare, "data:") ? bare : null;
  let sameAsBase: string | null = null;
  if (base !== undefined) {
    try {
      if (withoutFragment(urlHref(new NativeURL(base))) === bare) sameAsBase = href;
    } catch {
      // A base that doesn't parse names nothing.
    }
  }
  return { inline, sameAsBase };
}

/**
 * The parsed URL, without its fragment, when it is a `blob:` or `data:` URL,
 * else null (a relative or http(s) URL, or one that doesn't parse), parsed
 * against `base` when one is given ({@link parseScriptUrl}).
 */
export function inlineHref(url: string, base?: string): string | null {
  return parseScriptUrl(url, base).inline;
}

/**
 * A dictionary argument (a worker's or worklet's options) read once, as the
 * native reads it: each of `keys`, in order, converted to a string (a symbol
 * throws, `undefined` stays `undefined`), then held where no page code can
 * change it. The native reads those from the copy without running page code,
 * so GeoSpoof and the browser can't see two different answers. Any other
 * member the browser reads (Chromium's `SharedWorker` reads `extendedLifetime`
 * and `sameSiteCookies`) is read from the page's object by the browser, once,
 * after these, with the page's object as the getter's receiver, as natively.
 * Anything that isn't an object (`undefined`, `null`, a `SharedWorker` name)
 * is the native's to convert or refuse, and runs no page code.
 */
export function copyOptions(options: unknown, keys: readonly string[]): unknown {
  if ((typeof options !== "object" || options === null) && typeof options !== "function") {
    return options;
  }
  const page: object = options;
  const values = ObjectCreate(null) as Record<string, string | undefined>;
  for (let i = 0; i < keys.length; i++) {
    const value: unknown = (page as Record<string, unknown>)[keys[i]];
    values[keys[i]] = value === undefined ? undefined : `${value as string}`;
  }
  return createProxy(ObjectCreate(null) as object, {
    get(_target, key) {
      // A plain read, so the receiver is the page's object, and no built-in
      // adds a frame to the stack of an error its getter throws.
      return key in values ? values[key as string] : (page as Record<PropertyKey, unknown>)[key];
    },
  });
}

function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

/** URL percent-decode, to a string of byte values. */
function percentDecode(s: string): string {
  if (stringIndexOf(s, "%") === -1) return s;
  let out = "";
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    if (stringCharCodeAt(s, i) !== 0x25) continue;
    const hi = hexValue(stringCharCodeAt(s, i + 1));
    const lo = hexValue(stringCharCodeAt(s, i + 2));
    if (hi < 0 || lo < 0) continue;
    out += stringSlice(s, run, i) + StringFromCharCode(hi * 16 + lo);
    i += 2;
    run = i + 1;
  }
  return out + stringSlice(s, run);
}

function isAsciiWhitespace(c: number): boolean {
  return c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
}

/** The fetch `data:` URL processor's test: `;`, spaces, then `base64` in any case. */
function isBase64Meta(meta: string): boolean {
  let end = meta.length;
  while (end > 0 && isAsciiWhitespace(stringCharCodeAt(meta, end - 1))) end--;
  if (end < 7) return false;
  const word = "base64";
  for (let k = 0; k < 6; k++) {
    let c = stringCharCodeAt(meta, end - 6 + k);
    if (c >= 0x41 && c <= 0x5a) c += 0x20;
    if (c !== stringCharCodeAt(word, k)) return false;
  }
  let i = end - 7;
  while (i >= 0 && stringCharCodeAt(meta, i) === 0x20) i--;
  return i >= 0 && stringCharCodeAt(meta, i) === 0x3b;
}

/** Bytes (a string of byte values) decoded as UTF-8 with replacement, or null. */
function utf8Decode(bytes: string): string | null {
  let ascii = true;
  for (let i = 0; i < bytes.length; i++) {
    if (stringCharCodeAt(bytes, i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) return bytes;
  if (!NativeTextDecoder || !NativeUint8Array) return null;
  const array = new NativeUint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) array[i] = stringCharCodeAt(bytes, i);
  return textDecoderDecode(new NativeTextDecoder(), array);
}

/**
 * A `data:` URL's script text, decoded as the browser decodes it, or null when
 * the browser can't load it either (it doesn't parse, has no comma, or its
 * base64 is invalid). A caller never starts the page's own URL on null: it
 * uses {@link UNLOADABLE_DATA_URL}.
 */
export function decodeDataUrl(url: string): string | null {
  const href = inlineHref(url);
  if (href === null || !stringStartsWith(href, "data:")) return null;
  const comma = stringIndexOf(href, ",");
  if (comma === -1) return null;
  let bytes = percentDecode(stringSlice(href, comma + 1));
  if (isBase64Meta(stringSlice(href, 5, comma))) {
    try {
      bytes = NativeAtob(bytes);
    } catch {
      return null;
    }
  }
  return utf8Decode(bytes);
}

/**
 * `source` with a leading hashbang's `#!` written as `//`: the same comment,
 * which stays valid behind the payload GeoSpoof puts first, where a hashbang
 * (valid only at the very start of a script or module) would fail to parse.
 */
export function withoutHashbang(source: string): string {
  return source.length >= 2 &&
    stringCharCodeAt(source, 0) === 0x23 &&
    stringCharCodeAt(source, 1) === 0x21
    ? "//" + stringSlice(source, 2)
    : source;
}
/**
 * ES5 source for worker scope. It captures the built-ins it uses when it is
 * evaluated, and defines:
 *
 * - `__gsInlineHref(url)`: as {@link inlineHref}.
 * - `__gsResolveUrl(url, base)`: the parsed URL of `url` against `base`, or
 *   null when it doesn't parse.
 * - `__gsDecodeData(url)`: as {@link decodeDataUrl}.
 * - `__gsComposeData(url, payload)`: a `data:` URL that runs `payload`, a
 *   newline, and then the page's source, or `null` when the page's URL can't
 *   load either (as for `__gsDecodeData`). The payload is percent-encoded under
 *   `application/javascript`: worker and module scripts are decoded as UTF-8
 *   whatever the MIME type says. A non-base64 body is appended as the parsed
 *   URL has it, so the browser percent-decodes it exactly as it would have
 *   decoded the page's URL. A base64 body is decoded to bytes, which are
 *   re-emitted as themselves, except bytes below 0x21, `#`, `%` and bytes from
 *   0x7F up, which become `%XX`.
 * - `__gsDataUrlFits(url)`: whether the parsed URL is at most
 *   {@link DATA_URL_LIMIT} characters long.
 * - `__gsUnloadableData`: {@link UNLOADABLE_DATA_URL}.
 * - `__gsStrictPrologue(source)`: `"use strict";` and a newline when `source`
 *   (the page's classic worker code, a string or a Blob) starts with a Use
 *   Strict Directive ({@link usesStrict}), else "". A composed classic worker
 *   starts with it, so the page's code keeps its mode behind the payload.
 * - `__gsWithoutHashbang(source)`: `source` (a string or a Blob) with a
 *   leading hashbang's `#!` written as `//`, the same comment, which stays
 *   valid behind the payload: a hashbang is valid only at the very start of a
 *   script or module ({@link withoutHashbang}). `__gsComposeData` does the
 *   same to a `data:` URL's source.
 *
 * Text is built in chunks joined once, so the cost stays linear in every
 * engine. No name here is one of the `WORKER_WRAPPER` placeholders, because it
 * is interpolated into that wrapper ahead of their code positions.
 */
export const COMPOSE_DATA_SOURCE = `
var __gsInlineHref, __gsResolveUrl, __gsDecodeData, __gsComposeData, __gsDataUrlFits;
var __gsUnloadableData = "data:text/javascript;base64,=";
var __gsStrictPrologue = (function () {
  var usesStrict = (${functionToString(usesStrict)});
  var apply = Reflect.apply, construct = Reflect.construct;
  var charCodeAt = String.prototype.charCodeAt;
  function code(s, i) { return apply(charCodeAt, s, [i]); }
  var Reader = typeof FileReaderSync === "function" ? FileReaderSync : null;
  var readText = Reader ? Reader.prototype.readAsText : null;
  var BlobProto = typeof Blob === "function" ? Blob.prototype : null;
  var slice = BlobProto ? BlobProto.slice : null;
  var sizeDescriptor = BlobProto ? Object.getOwnPropertyDescriptor(BlobProto, "size") : undefined;
  var sizeOf = sizeDescriptor ? sizeDescriptor.get : null;
  var DIRECTIVE = '"use strict";\\n';
  return function (source) {
    try {
      if (source === null || source === undefined) return "";
      if (typeof source === "string") return usesStrict(source, code, true) ? DIRECTIVE : "";
      if (!readText || !slice || !sizeOf) return "";
      var size = apply(sizeOf, source, []);
      // A prefix is usually enough; read more only when it isn't.
      for (var length = 4096; ; length *= 16) {
        var complete = length >= size;
        var part = complete ? source : apply(slice, source, [0, length]);
        var strict = usesStrict(apply(readText, construct(Reader, []), [part]), code, complete);
        if (strict !== undefined) return strict ? DIRECTIVE : "";
        if (complete) return "";
      }
    } catch (x) {
      return "";
    }
  };
})();
var __gsWithoutHashbang = (function () {
  var apply = Reflect.apply, construct = Reflect.construct, create = Object.create;
  var charCodeAt = String.prototype.charCodeAt, substring = String.prototype.substring;
  var iterator = typeof Symbol === "function" ? Symbol.iterator : null;
  var Reader = typeof FileReaderSync === "function" ? FileReaderSync : null;
  var readBuffer = Reader ? Reader.prototype.readAsArrayBuffer : null;
  var BlobCtor = typeof Blob === "function" ? Blob : null;
  var slice = BlobCtor ? BlobCtor.prototype.slice : null;
  var Bytes = typeof Uint8Array === "function" ? Uint8Array : null;
  // Two Blob parts, iterated without Array.prototype, which page code may have replaced.
  function parts(a, b) {
    var list = create(null);
    list[iterator] = function () {
      var i = 0, it = create(null);
      it.next = function () {
        var r = create(null);
        r.done = i >= 2;
        r.value = i === 0 ? a : i === 1 ? b : undefined;
        i++;
        return r;
      };
      return it;
    };
    return list;
  }
  return function (source) {
    try {
      if (typeof source === "string") {
        return source.length >= 2 && apply(charCodeAt, source, [0]) === 0x23 &&
          apply(charCodeAt, source, [1]) === 0x21 ? "//" + apply(substring, source, [2]) : source;
      }
      if (!source || !iterator || !readBuffer || !slice || !Bytes || !BlobCtor) return source;
      // A byte order mark, if any, then "#!": the text starts with the hashbang.
      var b = construct(Bytes, [apply(readBuffer, construct(Reader, []), [apply(slice, source, [0, 5])])]);
      var i = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
      if (!(b.length >= i + 2 && b[i] === 0x23 && b[i + 1] === 0x21)) return source;
      return construct(BlobCtor, [parts("//", apply(slice, source, [i + 2]))]);
    } catch (x) {
      return source;
    }
  };
})();
(function () {
  var apply = Reflect.apply, construct = Reflect.construct;
  var defineProperty = Object.defineProperty, create = Object.create;
  var URLCtor = typeof URL === "function" ? URL : null;
  var hrefOwner = URLCtor ? URLCtor.prototype : null;
  while (hrefOwner && !Object.getOwnPropertyDescriptor(hrefOwner, "href")) hrefOwner = Object.getPrototypeOf(hrefOwner);
  var hrefGet = hrefOwner ? Object.getOwnPropertyDescriptor(hrefOwner, "href").get : null;
  var indexOf = String.prototype.indexOf;
  var substring = String.prototype.substring;
  var charCodeAt = String.prototype.charCodeAt;
  var fromCharCode = String.fromCharCode;
  var join = Array.prototype.join;
  var encode = typeof encodeURIComponent === "function" ? encodeURIComponent : null;
  var base64Decode = typeof atob === "function" ? atob : null;
  var Decoder = typeof TextDecoder === "function" ? TextDecoder : null;
  var decoderDecode = Decoder ? Decoder.prototype.decode : null;
  var Bytes = typeof Uint8Array === "function" ? Uint8Array : null;
  var HEX = "0123456789ABCDEF";
  var ESCAPED = [];
  for (var e = 0; e < 256; e++) ESCAPED[e] = "%" + HEX.charAt(e >> 4) + HEX.charAt(e & 15);
  function code(s, i) { return apply(charCodeAt, s, [i]); }
  function cut(s, a, b) { return apply(substring, s, b === undefined ? [a] : [a, b]); }
  function find(s, t) { return apply(indexOf, s, [t]); }
  function parse(url) {
    if (!URLCtor || !hrefGet) return null;
    try { return apply(hrefGet, construct(URLCtor, [url]), []); } catch (x) { return null; }
  }
  function hexValue(c) {
    if (c >= 0x30 && c <= 0x39) return c - 0x30;
    if (c >= 0x41 && c <= 0x46) return c - 0x37;
    if (c >= 0x61 && c <= 0x66) return c - 0x57;
    return -1;
  }
  // Text built as a list of chunks, joined once at the end. Object and array
  // literals and own data properties only: a page setter on a prototype never runs.
  function text() { return { parts: [], n: 0, chunk: "" }; }
  // A descriptor without a prototype, so defining reads no page getter.
  function put(list, i, value) {
    var d = create(null);
    d.value = value; d.writable = true; d.enumerable = true; d.configurable = true;
    defineProperty(list, i, d);
  }
  function add(t, s) {
    t.chunk += s;
    if (t.chunk.length >= 8192) {
      put(t.parts, t.n++, t.chunk);
      t.chunk = "";
    }
  }
  function done(t) {
    put(t.parts, t.n++, t.chunk);
    return apply(join, t.parts, [""]);
  }
  function percentDecode(s) {
    if (find(s, "%") === -1) return s;
    var out = text(), run = 0;
    for (var i = 0; i < s.length; i++) {
      if (code(s, i) !== 0x25) continue;
      var hi = hexValue(code(s, i + 1)), lo = hexValue(code(s, i + 2));
      if (hi < 0 || lo < 0) continue;
      add(out, cut(s, run, i) + apply(fromCharCode, undefined, [hi * 16 + lo]));
      i += 2;
      run = i + 1;
    }
    add(out, cut(s, run));
    return done(out);
  }
  function isSpace(c) { return c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20; }
  function isBase64Meta(meta) {
    var end = meta.length;
    while (end > 0 && isSpace(code(meta, end - 1))) end--;
    if (end < 7) return false;
    var word = "base64";
    for (var k = 0; k < 6; k++) {
      var c = code(meta, end - 6 + k);
      if (c >= 0x41 && c <= 0x5a) c += 0x20;
      if (c !== code(word, k)) return false;
    }
    var i = end - 7;
    while (i >= 0 && code(meta, i) === 0x20) i--;
    return i >= 0 && code(meta, i) === 0x3b;
  }
  // The parsed data: URL split at its first comma, or null.
  function split(url) {
    var href = __gsInlineHref(url);
    if (href === null || cut(href, 0, 5) !== "data:") return null;
    var comma = find(href, ",");
    if (comma === -1) return null;
    return { base64: isBase64Meta(cut(href, 5, comma)), body: cut(href, comma + 1) };
  }
  function base64Bytes(body) {
    if (!base64Decode) return null;
    try { return apply(base64Decode, undefined, [percentDecode(body)]); } catch (x) { return null; }
  }
  __gsInlineHref = function (url) {
    var href = parse(url);
    if (href === null) return null;
    var hash = find(href, "#");
    if (hash !== -1) href = cut(href, 0, hash);
    var head = cut(href, 0, 5);
    return head === "blob:" || head === "data:" ? href : null;
  };
  __gsResolveUrl = function (url, base) {
    if (!URLCtor || !hrefGet) return null;
    try { return apply(hrefGet, construct(URLCtor, [url, base]), []); } catch (x) { return null; }
  };
  __gsDecodeData = function (url) {
    var parts = split(url);
    if (parts === null) return null;
    var bytes = parts.base64 ? base64Bytes(parts.body) : percentDecode(parts.body);
    if (bytes === null) return null;
    var ascii = true;
    for (var i = 0; i < bytes.length; i++) {
      if (code(bytes, i) >= 0x80) { ascii = false; break; }
    }
    if (ascii) return bytes;
    if (!Decoder || !decoderDecode || !Bytes) return null;
    var array = construct(Bytes, [bytes.length]);
    for (var j = 0; j < bytes.length; j++) array[j] = code(bytes, j);
    return apply(decoderDecode, construct(Decoder, []), [array]);
  };
  // How many bytes of a leading hashbang ("#!", after a byte order mark if
  // any) start these bytes: 0, 2 or 5.
  function hashbangBytes(b) {
    var i = b.length >= 3 && code(b, 0) === 0xef && code(b, 1) === 0xbb && code(b, 2) === 0xbf ? 3 : 0;
    return b.length >= i + 2 && code(b, i) === 0x23 && code(b, i + 1) === 0x21 ? i + 2 : 0;
  }
  // The index in a percent-encoded body after its first n bytes.
  function afterBytes(body, n) {
    var i = 0;
    while (n-- > 0 && i < body.length) {
      i += code(body, i) === 0x25 && hexValue(code(body, i + 1)) >= 0 && hexValue(code(body, i + 2)) >= 0 ? 3 : 1;
    }
    return i;
  }
  __gsComposeData = function (url, payload) {
    var parts = split(url);
    if (parts === null || !encode) return null;
    // A hashbang is valid only at the very start: behind the payload, its
    // "#!" is written as "//", the same comment.
    if (!parts.base64) {
      var lead = hashbangBytes(percentDecode(cut(parts.body, 0, 15)));
      var rest = lead ? cut(parts.body, afterBytes(parts.body, lead)) : parts.body;
      return "data:application/javascript," + apply(encode, undefined, [payload + "\\n" + (lead ? "//" : "")]) + rest;
    }
    var bytes = base64Bytes(parts.body);
    if (bytes === null) return null;
    var skip = hashbangBytes(cut(bytes, 0, 5));
    var prefix = "data:application/javascript," + apply(encode, undefined, [payload + "\\n" + (skip ? "//" : "")]);
    var out = text(), run = skip;
    add(out, prefix);
    for (var i = skip; i < bytes.length; i++) {
      var c = code(bytes, i);
      if (c < 0x21 || c === 0x23 || c === 0x25 || c >= 0x7f) {
        add(out, cut(bytes, run, i) + ESCAPED[c]);
        run = i + 1;
      }
    }
    add(out, cut(bytes, run));
    return done(out);
  };
  __gsDataUrlFits = function (url) {
    var href = parse(url);
    return href !== null && href.length <= ${DATA_URL_LIMIT};
  };
})();
`;
