/**
 * Every built-in the injected script calls, captured when it loads.
 *
 * The script runs before any page script, so these are the real ones. A page
 * can replace any built-in afterwards, and a replacement is handed whatever it
 * is called with: the native functions the overrides wrap, or a formatter in the
 * real time zone. So nothing in the injected script may look a built-in up at
 * run time: no `x.call(...)`, `Reflect.apply(...)`, `date.getTime()`,
 * `for...of` over an array, or spread. Use these instead. `npm run lint` and
 * `tests/e2e/intrinsics.spec.ts` enforce it.
 *
 * `shared/` files that the background and popup also import use these too, so a
 * global that context lacks is captured as `undefined`.
 */

/*
 * This file is the one place that handles built-ins as untyped values, and each
 * export gives them back a type.
 */
/* eslint-disable @typescript-eslint/unbound-method, @typescript-eslint/no-explicit-any,
   @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment,
   @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return,
   @typescript-eslint/no-unnecessary-type-assertion */

type AnyFn = (...args: any[]) => any;

const reflectApply = Reflect.apply;
const functionCall = Function.prototype.call;
const functionBind = Function.prototype.bind;
const bound = (target: AnyFn, thisArg: unknown): AnyFn =>
  reflectApply(functionBind as AnyFn, target, [thisArg]) as AnyFn;

/** A method as a function of its receiver: `uncurried(self, ...args)`. */
type Uncurried<F> = F extends (...args: infer A) => infer R ? (self: any, ...args: A) => R : never;

function uncurry<T, K extends keyof T>(proto: T | undefined, key: K): Uncurried<T[K]> {
  const method = proto?.[key];
  return (typeof method === "function" ? bound(functionCall, method) : undefined) as Uncurried<
    T[K]
  >;
}

/** `fn.call(self, ...args)` without looking `call` up on `fn`. */
export const nativeCall = bound(functionCall, functionCall) as <A extends unknown[], R>(
  fn: (this: any, ...args: A) => R,
  self: unknown,
  ...args: A
) => R;

/** `fn.bind(self)` without looking `bind` up on `fn`. */
export const nativeBind = bound(functionCall, functionBind) as {
  <F extends AnyFn>(fn: F, self: unknown): F;
  (fn: AnyFn, self: unknown, ...args: unknown[]): () => unknown;
};

export const nativeApply = Reflect.apply;
export const nativeConstruct = Reflect.construct;

export const ArrayIsArray = Array.isArray;
export const DateNow = Date.now;
export const DateUTC = Date.UTC;
export const JSONStringify = JSON.stringify;
export const IntlGetCanonicalLocales = (
  typeof Intl === "object" ? Intl.getCanonicalLocales : undefined
) as typeof Intl.getCanonicalLocales | undefined;
export const MathAbs = Math.abs;
export const MathFloor = Math.floor;
export const MathImul = Math.imul;
export const MathMax = Math.max;
export const MathMin = Math.min;
export const MathRound = Math.round;
export const MathTrunc = Math.trunc;
export const NativeAtob = (typeof atob === "undefined" ? undefined : atob) as typeof atob;
export const NativeBlob = (typeof Blob === "undefined" ? undefined : Blob) as typeof Blob;
export const NativeCustomEvent = (
  typeof CustomEvent === "undefined" ? undefined : CustomEvent
) as typeof CustomEvent;
export const NativeDecodeURIComponent = (
  typeof decodeURIComponent === "undefined" ? undefined : decodeURIComponent
) as typeof decodeURIComponent;
export const NativeEncodeURIComponent = (
  typeof encodeURIComponent === "undefined" ? undefined : encodeURIComponent
) as typeof encodeURIComponent;
export const NativeError = (typeof Error === "undefined" ? undefined : Error) as typeof Error;
/** Recognises a TypeError by prototype identity, not `instanceof` (no page `Symbol.hasInstance`). */
export const TypeErrorPrototype: object = TypeError.prototype;
/** `Symbol.toPrimitive`, read before the page could replace the global `Symbol`. */
export const SymbolToPrimitive: typeof Symbol.toPrimitive = Symbol.toPrimitive;
export const NativeIsNaN = (typeof isNaN === "undefined" ? undefined : isNaN) as typeof isNaN;
export const NativeMap = (typeof Map === "undefined" ? undefined : Map) as typeof Map;
export const NativeMessageEvent = (
  typeof MessageEvent === "undefined" ? undefined : MessageEvent
) as typeof MessageEvent;
export const NativeMutationObserver = (
  typeof MutationObserver === "undefined" ? undefined : MutationObserver
) as typeof MutationObserver;
export const NativeNumber = (typeof Number === "undefined" ? undefined : Number) as typeof Number;
export const NativeObject = (typeof Object === "undefined" ? undefined : Object) as typeof Object;
export const NativeParseInt = (
  typeof parseInt === "undefined" ? undefined : parseInt
) as typeof parseInt;
export const NativePromise = (
  typeof Promise === "undefined" ? undefined : Promise
) as typeof Promise;
export const NativeQueueMicrotask = queueMicrotask;
export const NativeSet = (typeof Set === "undefined" ? undefined : Set) as typeof Set;
export const NativeSetTimeout = setTimeout;
export const NativeString = (typeof String === "undefined" ? undefined : String) as typeof String;
export const NativeURL = (typeof URL === "undefined" ? undefined : URL) as typeof URL;
const NativeXHR = typeof XMLHttpRequest === "undefined" ? undefined : XMLHttpRequest;
const xhrOpen = uncurry(NativeXHR?.prototype, "open");
const xhrSend = uncurry(NativeXHR?.prototype, "send");
const xhrOverrideMimeType = uncurry(NativeXHR?.prototype, "overrideMimeType");
const xhrGetResponseHeader = uncurry(NativeXHR?.prototype, "getResponseHeader");
const xhrResponseText =
  NativeXHR &&
  (Object.getOwnPropertyDescriptor(NativeXHR.prototype, "responseText")?.get as
    ((this: XMLHttpRequest) => string) | undefined);
/**
 * Whether XMLHttpRequest decodes a response of this type differently from a
 * worker script, which is always UTF-8: an XML MIME type (XHR follows the XML
 * declaration's encoding) or a `charset` parameter other than UTF-8.
 */
function decodesUnlikeScript(type: string): boolean {
  const lower = stringToLowerCase(type);
  const semi = stringIndexOf(lower, ";");
  const essence = stringTrim(semi === -1 ? lower : stringSlice(lower, 0, semi));
  if (
    essence === "text/xml" ||
    essence === "application/xml" ||
    stringSlice(essence, -4) === "+xml"
  ) {
    return true;
  }
  if (semi === -1) return false;
  const charset = regExpExec(/;\s*charset\s*=\s*"?([^";]*)/, stringSlice(lower, semi));
  return charset !== null && stringTrim(charset[1]) !== "utf-8";
}

/** One synchronous GET of a `blob:` URL, optionally decoded as UTF-8. */
function getBlobUrl(url: string, asUtf8: boolean): XMLHttpRequest {
  const request = new (NativeXHR as typeof XMLHttpRequest)();
  xhrOpen(request, "GET", url, false);
  if (asUtf8) xhrOverrideMimeType(request, "text/plain;charset=utf-8");
  xhrSend(request);
  return request;
}

/**
 * The text and type behind a `blob:` URL, read synchronously, or null when it
 * can't be read (revoked, another origin, or refused by `connect-src`).
 *
 * The type comes from a read without `overrideMimeType`: Firefox reports the
 * overridden type as the response's `content-type`. Scripts are decoded as
 * UTF-8 whatever the blob's type says, so only where XMLHttpRequest would
 * decode this type otherwise is the text read again, decoded as UTF-8.
 */
export function readBlobUrl(url: string): { text: string; type: string } | null {
  if (!NativeXHR || !xhrResponseText) return null;
  try {
    let request = getBlobUrl(url, false);
    const type = xhrGetResponseHeader(request, "content-type") ?? "";
    if (decodesUnlikeScript(type)) request = getBlobUrl(url, true);
    return { text: reflectApply(xhrResponseText as AnyFn, request, []) as string, type };
  } catch {
    return null;
  }
}
/**
 * The bytes behind a `blob:` URL, read synchronously, or null when it can't be
 * read (revoked, another origin, or refused by `connect-src`). Where the bytes
 * begin with a byte order mark, the request decodes them by it, as the engine
 * does, and the result is that text as UTF-8 behind a UTF-8 byte order mark.
 */
export function readBlobUrlBytes(url: string): number[] | null {
  if (!NativeXHR || !xhrResponseText) return null;
  try {
    const request = new (NativeXHR as typeof XMLHttpRequest)();
    xhrOpen(request, "GET", url, false);
    // Each byte as one character (0x80-0xff as U+F780-U+F7FF), unless a byte
    // order mark chose the decoding.
    xhrOverrideMimeType(request, "text/plain;charset=x-user-defined");
    xhrSend(request);
    const text = reflectApply(xhrResponseText as AnyFn, request, []) as string;
    const size = xhrGetResponseHeader(request, "content-length");
    let decoded = size !== null && NativeNumber(size) !== text.length;
    // Filled with arrayPush and measured with the captured length getter, so
    // no index setter or getter a page put on a prototype runs.
    const out: number[] = [];
    for (let i = 0; i < text.length && !decoded; i++) {
      const c = stringCharCodeAt(text, i);
      if (c >= 0x80 && (c < 0xf780 || c > 0xf7ff)) decoded = true;
      arrayPush(out, c & 0xff);
    }
    if (!decoded) return out;
    const utf8 = textEncoderEncode(new NativeTextEncoder(), text);
    const marked: number[] = [0xef, 0xbb, 0xbf];
    const length = typedArrayLengthOf(utf8);
    for (let i = 0; i < length; i++) arrayPush(marked, utf8[i]);
    return marked;
  } catch {
    return null;
  }
}
export const NativeUint8Array = (
  typeof Uint8Array === "undefined" ? undefined : Uint8Array
) as typeof Uint8Array;
export const NativeTextDecoder = (
  typeof TextDecoder === "undefined" ? undefined : TextDecoder
) as typeof TextDecoder;
export const textDecoderDecode = uncurry(NativeTextDecoder?.prototype, "decode");
const NativeTextEncoder = (
  typeof TextEncoder === "undefined" ? undefined : TextEncoder
) as typeof TextEncoder;
const textEncoderEncode = uncurry(NativeTextEncoder?.prototype, "encode");
export const StringFromCharCode = String.fromCharCode;
export const NativeUint32Array = (
  typeof Uint32Array === "undefined" ? undefined : Uint32Array
) as typeof Uint32Array;
export const NativeWeakMap = (
  typeof WeakMap === "undefined" ? undefined : WeakMap
) as typeof WeakMap;
export const NativeWeakRef = (
  typeof WeakRef === "undefined" ? undefined : WeakRef
) as typeof WeakRef;
export const NativeWeakSet = (
  typeof WeakSet === "undefined" ? undefined : WeakSet
) as typeof WeakSet;
export const NumberIsFinite = Number.isFinite;
export const NumberParseInt = Number.parseInt;
export const ObjectCreate = Object.create;
export const ObjectEntries = Object.entries;
export const ObjectFreeze = Object.freeze;
export const ObjectGetPrototypeOf = Object.getPrototypeOf;
export const ObjectKeys = Object.keys;
export const ObjectSetPrototypeOf = Object.setPrototypeOf;
export const PromiseResolve = bound(
  Promise.resolve as AnyFn,
  Promise
) as unknown as typeof Promise.resolve;
export const ReflectOwnKeys = Reflect.ownKeys;
export const arrayEvery = uncurry(Array.prototype, "every") as unknown as <T>(
  self: ReadonlyArray<T>,
  test: (value: T, index: number) => unknown
) => boolean;
export const arrayFind = uncurry(Array.prototype, "find") as unknown as <T>(
  self: ReadonlyArray<T>,
  match: (value: T, index: number) => unknown
) => T | undefined;
export const arrayJoin = uncurry(Array.prototype, "join") as unknown as (
  self: ReadonlyArray<unknown>,
  separator?: string
) => string;
export const dateGetTime = uncurry(Date.prototype, "getTime");
export const dateGetUTCDate = uncurry(Date.prototype, "getUTCDate");
export const dateGetUTCDay = uncurry(Date.prototype, "getUTCDay");
export const dateGetUTCFullYear = uncurry(Date.prototype, "getUTCFullYear");
export const dateGetUTCHours = uncurry(Date.prototype, "getUTCHours");
export const dateGetUTCMinutes = uncurry(Date.prototype, "getUTCMinutes");
export const dateGetUTCMonth = uncurry(Date.prototype, "getUTCMonth");
export const dateGetUTCSeconds = uncurry(Date.prototype, "getUTCSeconds");
export const dateSetUTCFullYear = uncurry(Date.prototype, "setUTCFullYear");
export const dateTimeFormatFormatToParts = uncurry(Intl.DateTimeFormat.prototype, "formatToParts");
export const eventPreventDefault = uncurry(
  typeof Event === "function" ? Event.prototype : undefined,
  "preventDefault"
);
export const eventStopImmediatePropagation = uncurry(
  typeof Event === "function" ? Event.prototype : undefined,
  "stopImmediatePropagation"
);
/**
 * The prototype `window` really inherits its event methods from. In a browser it
 * is `EventTarget.prototype`; test environments can differ.
 */
function eventTargetProto(): EventTarget | undefined {
  let proto: object | null = typeof window === "object" ? (window as object) : null;
  while (proto && !reflectApply(Object.prototype.hasOwnProperty, proto, ["addEventListener"])) {
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  if (proto) return proto as EventTarget;
  return typeof EventTarget === "function" ? EventTarget.prototype : undefined;
}
const eventProto = eventTargetProto();

export const eventTargetAddEventListener = uncurry(eventProto, "addEventListener");
export const mapClear = uncurry(Map.prototype, "clear") as unknown as <K, V>(
  map: Map<K, V>
) => void;
export const mapDelete = uncurry(Map.prototype, "delete") as unknown as <K>(
  self: Map<K, unknown>,
  key: K
) => boolean;
export const mapGet = uncurry(Map.prototype, "get") as unknown as <K, V>(
  self: ReadonlyMap<K, V>,
  key: K
) => V | undefined;
export const mapHas = uncurry(Map.prototype, "has") as unknown as <K>(
  self: ReadonlyMap<K, unknown>,
  key: K
) => boolean;
export const mapSet = uncurry(Map.prototype, "set") as unknown as <K, V>(
  self: Map<K, V>,
  key: K,
  value: V
) => Map<K, V>;
export const mutationObserverObserve = uncurry(
  typeof MutationObserver === "function" ? MutationObserver.prototype : undefined,
  "observe"
);
export const numberToFixed = uncurry(Number.prototype, "toFixed");
export const numberToString = uncurry(Number.prototype, "toString");
export const regExpExec = uncurry(RegExp.prototype, "exec");
export const setHas = uncurry(Set.prototype, "has") as unknown as <K>(
  self: ReadonlySet<K>,
  value: K
) => boolean;
export const functionToString = uncurry(Function.prototype, "toString");
export const stringCharAt = uncurry(String.prototype, "charAt");
export const stringCharCodeAt = uncurry(String.prototype, "charCodeAt");
export const stringIncludes = uncurry(String.prototype, "includes");
export const stringIndexOf = uncurry(String.prototype, "indexOf");
export const stringPadStart = uncurry(String.prototype, "padStart");
export const stringSlice = uncurry(String.prototype, "slice");
export const stringStartsWith = uncurry(String.prototype, "startsWith");
export const stringSubstring = uncurry(String.prototype, "substring");
export const stringToLowerCase = uncurry(String.prototype, "toLowerCase");
export const stringTrim = uncurry(String.prototype, "trim");
export const weakMapGet = uncurry(WeakMap.prototype, "get") as unknown as <K extends object, V>(
  self: WeakMap<K, V>,
  key: K
) => V | undefined;
export const weakMapHas = uncurry(WeakMap.prototype, "has") as unknown as <K extends object>(
  map: WeakMap<K, unknown>,
  key: K
) => boolean;
export const weakMapSet = uncurry(WeakMap.prototype, "set") as unknown as <K extends object, V>(
  self: WeakMap<K, V>,
  key: K,
  value: V
) => WeakMap<K, V>;
export const weakSetAdd = uncurry(WeakSet.prototype, "add") as unknown as <K extends object>(
  self: WeakSet<K>,
  value: K
) => WeakSet<K>;
export const weakSetHas = uncurry(WeakSet.prototype, "has") as unknown as <K extends object>(
  self: WeakSet<K>,
  value: K
) => boolean;
export const weakSetDelete = uncurry(WeakSet.prototype, "delete") as unknown as <K extends object>(
  self: WeakSet<K>,
  value: K
) => boolean;

// ── Helpers that also keep page getters and setters out ──────────────
//
// A page can define accessors on `Object.prototype` and `Array.prototype`. A
// native that reads an absent field of a plain object, or writes an array slot,
// then hands that object or value to the page.

const nativeDefine = Object.defineProperty;
const nativeGetDescriptor = Object.getOwnPropertyDescriptor;
const nativeCreate = Object.create;
const nativeSetProto = Object.setPrototypeOf;
const nativeHasOwn = Object.prototype.hasOwnProperty;

/** `Object.getOwnPropertyDescriptor`, returning an object with no prototype. */
export function ObjectGetOwnPropertyDescriptor(
  target: unknown,
  key: PropertyKey
): PropertyDescriptor | undefined {
  const descriptor = nativeGetDescriptor(target as object, key);
  if (descriptor) nativeSetProto(descriptor, null);
  return descriptor;
}

/** A descriptor holding only `source`'s own fields, with no prototype. */
function bare(source: PropertyDescriptor): PropertyDescriptor {
  const out = nativeCreate(null) as Record<string, unknown>;
  const from = source as Record<string, unknown>;
  if (reflectApply(nativeHasOwn, from, ["value"])) out.value = from.value;
  if (reflectApply(nativeHasOwn, from, ["writable"])) out.writable = from.writable;
  if (reflectApply(nativeHasOwn, from, ["enumerable"])) out.enumerable = from.enumerable;
  if (reflectApply(nativeHasOwn, from, ["configurable"])) out.configurable = from.configurable;
  if (reflectApply(nativeHasOwn, from, ["get"])) out.get = from.get;
  if (reflectApply(nativeHasOwn, from, ["set"])) out.set = from.set;
  return out;
}

export function ObjectDefineProperty<T>(
  target: T,
  key: PropertyKey,
  descriptor: PropertyDescriptor & ThisType<unknown>
): T {
  return nativeDefine(target, key, bare(descriptor));
}

/**
 * `list[index]`, or `undefined` past its end without a lookup: an index
 * `arguments` or an array lacks is read from `Object.prototype` and
 * `Array.prototype`, where the page can put a getter.
 */
export function argAt(list: ArrayLike<unknown>, index: number): unknown {
  return index < list.length ? list[index] : undefined;
}

const ArrayOf = Array.of;

/**
 * `Array.prototype.slice` without its `constructor` and `Symbol.species`
 * lookups, which the page can turn into getters handed the array. The copy is
 * dense: a hole reads as `undefined`. A whole copy is `Array.of` applied to
 * the list, which reads only its length and indexes and defines the new
 * array's own.
 */
export function arraySlice<T>(self: ArrayLike<T>, start?: number, end?: number): T[] {
  if (start === undefined && end === undefined) {
    return reflectApply(ArrayOf, undefined, self as unknown as unknown[]) as T[];
  }
  const length = self.length;
  let from =
    start === undefined ? 0 : start < 0 ? MathMax(length + start, 0) : MathMin(start, length);
  const to = end === undefined ? length : end < 0 ? MathMax(length + end, 0) : MathMin(end, length);
  const out: T[] = [];
  for (; from < to; from++) arrayPush(out, self[from]);
  return out;
}

/** `Array.prototype.filter` without its `constructor` and `Symbol.species` lookups. */
export function arrayFilter<T>(
  self: ReadonlyArray<T>,
  keep: (value: T, index: number) => unknown
): T[] {
  const out: T[] = [];
  for (let i = 0; i < self.length; i++) if (keep(self[i], i)) arrayPush(out, self[i]);
  return out;
}

/**
 * JSON for plain data (objects, arrays, primitives) without `toJSON`
 * lookups: `JSON.stringify` looks `toJSON` up on every object and array it
 * serialises, and the page can put one on `Object.prototype`. This copies the
 * data into objects and arrays with no prototype first.
 */
export function bareJSON(value: unknown): string {
  return JSONStringify(bareCopy(value));
}
function bareCopy(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (ArrayIsArray(value)) {
    const list = value as unknown[];
    const out: unknown[] = [];
    for (let i = 0; i < list.length; i++) arrayPush(out, bareCopy(list[i]));
    nativeSetProto(out, null);
    return out;
  }
  const out = nativeCreate(null) as Record<string, unknown>;
  const keys = ObjectKeys(value);
  for (let i = 0; i < keys.length; i++) {
    out[keys[i]] = bareCopy((value as Record<string, unknown>)[keys[i]]);
  }
  return out;
}

/** `array.push(value)` that never runs an inherited index setter. */
export function arrayPush<T>(array: T[], value: T): number {
  const slot = nativeCreate(null) as PropertyDescriptor;
  slot.value = value;
  slot.writable = true;
  slot.enumerable = true;
  slot.configurable = true;
  nativeDefine(array, array.length, slot);
  return array.length;
}

/** `new Proxy(target, handler)` whose missing traps can't come from the page. */
export function createProxy<T extends object>(target: T, handler: ProxyHandler<T>): T {
  nativeSetProto(handler, null);
  return new SavedProxy(target, handler);
}
const SavedProxy = Proxy;

// ── Promises ─────────────────────────────────────────────────────────
//
// `then` reads `promise.constructor[Symbol.species]`, and a page getter there
// is handed the source promise (for `getStats`, the unfiltered report). So the
// source gets an own `constructor` that names its realm's saved `Promise`.

const nativeThen = Promise.prototype.then;
const nativeGetProto = Object.getPrototypeOf;

/** Weak, so remembering a removed frame's `Promise` doesn't keep the frame. */
const realms: Array<WeakRef<PromiseConstructor>> = [];
const topPromise = Promise;

/** Remember a same-origin frame's `Promise`, before the page can replace it. */
export function rememberPromiseRealm(ctor: PromiseConstructor | undefined): void {
  if (typeof ctor === "function" && NativeWeakRef) arrayPush(realms, new NativeWeakRef(ctor));
}

/** The saved `Promise` whose prototype `proto` is, if any. */
function promiseRealmOf(proto: object | null): PromiseConstructor | undefined {
  if (proto === topPromise.prototype) return topPromise;
  for (let i = 0; i < realms.length; i++) {
    const ctor = weakRefDeref(realms[i]);
    if (ctor && ctor.prototype === proto) return ctor;
  }
  return undefined;
}

/**
 * Whether `value` is a promise from a realm saved above. A page object that only
 * has a `then` (a node given one, then appended) is not.
 */
export function isNativePromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== "object" || value === null) return false;
  return promiseRealmOf(nativeGetProto(value) as object | null) !== undefined;
}

export function promiseThen<T, R = T>(
  promise: PromiseLike<T>,
  onFulfilled?: ((value: T) => R | PromiseLike<R>) | null,
  onRejected?: ((reason: any) => R | PromiseLike<R>) | null
): Promise<R> {
  const ctor = promiseRealmOf(nativeGetProto(promise) as object | null);
  let species: object | undefined;
  if (ctor) {
    species = nativeCreate(null) as Record<PropertyKey, unknown>;
    (species as Record<PropertyKey, unknown>)[Symbol.species] = ctor;
  }
  const pin = nativeCreate(null) as PropertyDescriptor;
  pin.value = species;
  pin.configurable = true;
  nativeDefine(promise as object, "constructor", pin);
  return reflectApply(nativeThen, promise, [onFulfilled, onRejected]) as Promise<R>;
}

export function promiseCatch<T, R = never>(
  promise: PromiseLike<T>,
  onRejected: (reason: any) => R | PromiseLike<R>
): Promise<T | R> {
  return promiseThen<T, T | R>(promise, undefined, onRejected);
}

const nativeDeref = typeof WeakRef === "function" ? WeakRef.prototype.deref : undefined;

export function weakRefDeref<T extends object>(ref: WeakRef<T>): T | undefined {
  return reflectApply(nativeDeref as (this: WeakRef<T>) => T | undefined, ref, []);
}

export const eventTargetRemoveEventListener = uncurry(eventProto, "removeEventListener");
export const eventTargetDispatchEvent = uncurry(eventProto, "dispatchEvent");
export const rtcStatsForEach = uncurry(
  typeof RTCStatsReport === "function" ? RTCStatsReport.prototype : undefined,
  "forEach"
) as unknown as (report: RTCStatsReport, callback: (value: any, key: string) => void) => void;
export const nativeCreateObjectURL = (typeof URL === "function" &&
typeof URL.createObjectURL === "function"
  ? nativeBind(URL.createObjectURL, URL)
  : undefined) as unknown as (object: Blob | MediaSource) => string;
export const nativeRevokeObjectURL = (typeof URL === "function" &&
typeof URL.revokeObjectURL === "function"
  ? nativeBind(URL.revokeObjectURL, URL)
  : undefined) as unknown as (url: string) => void;

export const objectHasOwnProperty = uncurry(Object.prototype, "hasOwnProperty");
export const objectToString = uncurry(Object.prototype, "toString");

// ── DOM and event readers ────────────────────────────────────────────
//
// A page that replaces one of these could keep a frame from being patched, or
// hand the settings listener settings of its own.

function getter<T>(proto: object | undefined, key: string): (self: unknown) => T {
  const get = proto && nativeGetDescriptor(proto, key)?.get;
  return (get ? bound(functionCall, get as AnyFn) : undefined) as (self: unknown) => T;
}
/** `%TypedArray%.prototype.length`'s getter, which a page can't shadow on `Uint8Array.prototype`. */
const typedArrayLengthOf = getter<number>(
  typeof Uint8Array === "function" ? nativeGetProto(Uint8Array.prototype) : undefined,
  "length"
);
/** `TextDecoder.prototype.encoding`'s getter. */
export const textDecoderEncodingOf = getter<string>(
  typeof TextDecoder === "function" ? TextDecoder.prototype : undefined,
  "encoding"
);

/**
 * `Intl.Locale.prototype.baseName`'s getter, or `undefined` without
 * `Intl.Locale`. It throws for anything without the internal slot, so it
 * brand-checks a value as an `Intl.Locale` the way ECMA-402 does, across
 * realms, where `Symbol.toStringTag` is only a property any object can carry.
 */
export const intlLocaleBaseName = getter<string>(
  typeof Intl === "object" && typeof Intl.Locale === "function" ? Intl.Locale.prototype : undefined,
  "baseName"
) as ((self: unknown) => string) | undefined;
export const customEventDetail = getter<any>(
  typeof CustomEvent === "function" ? CustomEvent.prototype : undefined,
  "detail"
);
export const messageEventSource = getter<unknown>(
  typeof MessageEvent === "function" ? MessageEvent.prototype : undefined,
  "source"
);
export const messageEventData = getter<unknown>(
  typeof MessageEvent === "function" ? MessageEvent.prototype : undefined,
  "data"
);
/**
 * An accessor of this realm's window, found from the window itself up its
 * prototype chain (own accessors of the window in Chromium, Firefox and
 * WebKit). Undefined where the first property found isn't an accessor, or in
 * a context with no window.
 */
function windowGetter<T>(key: string): ((self: unknown) => T) | undefined {
  if (typeof window !== "object" || window === null) return undefined;
  for (let o: object | null = window; o !== null; o = nativeGetProto(o) as object | null) {
    const desc = nativeGetDescriptor(o, key);
    if (desc)
      return desc.get
        ? (bound(functionCall, desc.get as AnyFn) as (self: unknown) => T)
        : undefined;
  }
  return undefined;
}
/** The `performance` getter of this realm's window. */
export const windowPerformanceOf = windowGetter<Performance>("performance");
export const nodeTypeOf = getter<number>(
  typeof Node === "function" ? Node.prototype : undefined,
  "nodeType"
);
export const parentElementOf = getter<Element | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "parentElement"
);
/** A node's parent, a ShadowRoot included (`parentElement` is null for a shadow root's child). */
export const parentNodeOf = getter<Node | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "parentNode"
);
/** An element's open shadow root, or null. */
export const shadowRootOf = getter<ShadowRoot | null>(
  typeof Element === "function" ? Element.prototype : undefined,
  "shadowRoot"
);
/**
 * Whether a shadow root is copied with its host (`clonable`), or `undefined`
 * where the engine has no such flag.
 */
export const shadowRootClonableOf = getter<boolean>(
  typeof ShadowRoot === "function" ? ShadowRoot.prototype : undefined,
  "clonable"
) as ((root: unknown) => boolean) | undefined;
/** A node's root: its document, a shadow root, or the top of a detached tree. */
export const rootNodeOf = uncurry(
  typeof Node === "function" ? Node.prototype : undefined,
  "getRootNode"
) as unknown as (node: Node) => Node;
/** A shadow root's host; throws for anything that isn't a shadow root. */
export const shadowHostOf = getter<Element>(
  typeof ShadowRoot === "function" ? ShadowRoot.prototype : undefined,
  "host"
);
export const childNodesOf = getter<NodeList>(
  typeof Node === "function" ? Node.prototype : undefined,
  "childNodes"
);
export const tagNameOf = getter<string>(
  typeof Element === "function" ? Element.prototype : undefined,
  "tagName"
);
/**
 * `ErrorEvent.prototype`'s readers. Each throws for any other event, so it also
 * tells an error report from a plain `Event` named "error" without reading a
 * field the event lacks (which would reach `Object.prototype`).
 */
const errorEventProto = typeof ErrorEvent === "function" ? ErrorEvent.prototype : undefined;
export const errorEventFilename = getter<string>(errorEventProto, "filename");
export const errorEventMessage = getter<string>(errorEventProto, "message");
export const errorEventError = getter<unknown>(errorEventProto, "error");
/** `PromiseRejectionEvent.prototype.reason`'s getter, or `undefined` where there is none. */
export const promiseRejectionReason = getter<unknown>(
  typeof PromiseRejectionEvent === "function" ? PromiseRejectionEvent.prototype : undefined,
  "reason"
) as ((event: unknown) => unknown) | undefined;
const eventProtoForFlags = typeof Event === "function" ? Event.prototype : undefined;
export const eventBubbles = getter<boolean>(eventProtoForFlags, "bubbles");
export const eventCancelable = getter<boolean>(eventProtoForFlags, "cancelable");
export const eventComposed = getter<boolean>(eventProtoForFlags, "composed");
/**
 * The engine's own `stack` getter (V8 gives every error an own `stack`
 * accessor, one getter per realm), with its source text and name, or
 * `undefined` where `stack` is a data property (JavaScriptCore) or inherited
 * (SpiderMonkey).
 */
const nativeStackGetter = (() => {
  try {
    const get = ObjectGetOwnPropertyDescriptor(new NativeError(), "stack")?.get;
    if (typeof get !== "function") return undefined;
    const source = functionToString(get);
    const name: unknown = ObjectGetOwnPropertyDescriptor(get, "name")?.value;
    return { get, source, name };
  } catch {
    return undefined;
  }
})();
/**
 * An error's own `stack`, never an inherited one, and never through a getter
 * that isn't the engine's: a thrown value without its own `stack` would
 * otherwise be read through `Object.prototype`, where the page can put a
 * getter. An error from another realm (a frame's) carries that realm's copy of
 * the engine's getter, the same native source with the same name.
 */
export function ownStackOf(value: object): unknown {
  // Descriptors with no prototype: a field the descriptor lacks reads as
  // absent, never through `Object.prototype`.
  const desc = ObjectGetOwnPropertyDescriptor(value, "stack");
  if (!desc) return undefined;
  if ("value" in desc) return desc.value;
  const get = desc.get;
  const native = nativeStackGetter;
  if (typeof get !== "function" || !native) return undefined;
  if (get !== native.get) {
    if (functionToString(get) !== native.source) return undefined;
    if (ObjectGetOwnPropertyDescriptor(get, "name")?.value !== native.name) return undefined;
  }
  return reflectApply(get, value, []);
}
export const eventTargetOf = getter<EventTarget | null>(
  typeof Event === "function" ? Event.prototype : undefined,
  "target"
);
export const addedNodesOf = getter<NodeList>(
  typeof MutationRecord === "function" ? MutationRecord.prototype : undefined,
  "addedNodes"
);
/** A document's window, or null for one with no browsing context. */
export const defaultViewOf = getter<Window | null>(
  typeof Document === "function" ? Document.prototype : undefined,
  "defaultView"
);
/** A document's root element, or null. */
export const documentElementOf = getter<Element | null>(
  typeof Document === "function" ? Document.prototype : undefined,
  "documentElement"
);
/** A document's `readyState`. */
export const readyStateOf = getter<string>(
  typeof Document === "function" ? Document.prototype : undefined,
  "readyState"
);
/**
 * A window's number of child frames, from the native getter: a page can
 * replace `window.length` with a value of its own. Works on any same-origin
 * window. Undefined where the global has no such getter (test environments).
 */
export const windowLengthOf = getter<number>(
  typeof window === "object" && window !== null ? window : undefined,
  "length"
) as ((self: unknown) => number) | undefined;
/** A Blob's `type`, read with the native getter (`worklet-patching.ts` checks a module's MIME type). */
export const blobTypeOf = getter<string>(
  typeof Blob === "function" ? Blob.prototype : undefined,
  "type"
);
/**
 * `URL.prototype.href`'s getter. Looked up the prototype chain: a test
 * environment's `URL` can be a subclass of the one that defines it.
 */
export const urlHref = ((): ((self: unknown) => string) => {
  let proto: object | null = typeof URL === "function" ? (URL.prototype as object) : null;
  while (proto !== null && !nativeGetDescriptor(proto, "href")) proto = nativeGetProto(proto);
  return getter<string>(proto ?? undefined, "href");
})();

// Stylesheet trees (`xslt-date-rewrite.ts`), read and changed with the natives.
export const firstChildOf = getter<ChildNode | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "firstChild"
);
export const nextSiblingOf = getter<ChildNode | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "nextSibling"
);
export const previousSiblingOf = getter<ChildNode | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "previousSibling"
);
export const elementNamespaceOf = getter<string | null>(
  typeof Element === "function" ? Element.prototype : undefined,
  "namespaceURI"
);
export const elementLocalNameOf = getter<string>(
  typeof Element === "function" ? Element.prototype : undefined,
  "localName"
);
export const attributesOf = getter<NamedNodeMap>(
  typeof Element === "function" ? Element.prototype : undefined,
  "attributes"
);
export const namedNodeMapLength = getter<number>(
  typeof NamedNodeMap === "function" ? NamedNodeMap.prototype : undefined,
  "length"
);
export const namedNodeMapItem = uncurry(
  typeof NamedNodeMap === "function" ? NamedNodeMap.prototype : undefined,
  "item"
) as unknown as (map: NamedNodeMap, index: number) => Attr | null;
export const attrNamespaceOf = getter<string | null>(
  typeof Attr === "function" ? Attr.prototype : undefined,
  "namespaceURI"
);
export const attrLocalNameOf = getter<string>(
  typeof Attr === "function" ? Attr.prototype : undefined,
  "localName"
);
export const attrValueOf = getter<string>(
  typeof Attr === "function" ? Attr.prototype : undefined,
  "value"
);
const attrValueSetter =
  typeof Attr === "function" ? nativeGetDescriptor(Attr.prototype, "value")?.set : undefined;
export function attrSetValue(attr: Attr, value: string): void {
  reflectApply(attrValueSetter as AnyFn, attr, [value]);
}
export const textContentOf = getter<string | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "textContent"
);
export const baseURIOf = getter<string>(
  typeof Node === "function" ? Node.prototype : undefined,
  "baseURI"
);
export const NativeXMLSerializer = (
  typeof XMLSerializer === "undefined" ? undefined : XMLSerializer
) as typeof XMLSerializer;
export const xmlSerializerSerializeToString = uncurry(
  typeof XMLSerializer === "function" ? XMLSerializer.prototype : undefined,
  "serializeToString"
) as unknown as (serializer: XMLSerializer, node: Node) => string;
export const NativeDOMParser = (
  typeof DOMParser === "undefined" ? undefined : DOMParser
) as typeof DOMParser;
export const domParserParseFromString = uncurry(
  typeof DOMParser === "function" ? DOMParser.prototype : undefined,
  "parseFromString"
) as unknown as (parser: DOMParser, text: string, type: DOMParserSupportedType) => Document;
export const nodeCloneNode = uncurry(
  typeof Node === "function" ? Node.prototype : undefined,
  "cloneNode"
) as unknown as <T extends Node>(node: T, deep: boolean) => T;

export const ownerDocumentOf = getter<Document | null>(
  typeof Node === "function" ? Node.prototype : undefined,
  "ownerDocument"
);
export const elementPrefixOf = getter<string | null>(
  typeof Element === "function" ? Element.prototype : undefined,
  "prefix"
);
export const documentCreateElementNS = uncurry(
  typeof Document === "function" ? Document.prototype : undefined,
  "createElementNS"
) as unknown as (doc: Document, namespace: string | null, qualifiedName: string) => Element;
export const elementSetAttribute = uncurry(
  typeof Element === "function" ? Element.prototype : undefined,
  "setAttribute"
) as unknown as (el: Element, name: string, value: string) => void;
export const nodeInsertBefore = uncurry(
  typeof Node === "function" ? Node.prototype : undefined,
  "insertBefore"
) as unknown as (parent: Node, node: Node, child: Node | null) => Node;
export const nodeAppendChild = uncurry(
  typeof Node === "function" ? Node.prototype : undefined,
  "appendChild"
) as unknown as (parent: Node, node: Node) => Node;
export const nodeReplaceChild = uncurry(
  typeof Node === "function" ? Node.prototype : undefined,
  "replaceChild"
) as unknown as (parent: Node, node: Node, child: Node) => Node;
export const mutationObserverTakeRecords = uncurry(
  typeof MutationObserver === "function" ? MutationObserver.prototype : undefined,
  "takeRecords"
) as unknown as (observer: MutationObserver) => MutationRecord[];

/** The frame's window, read with the native getter captured before the override. */
export const contentWindowOf = getter<Window | null>(
  typeof HTMLIFrameElement === "function" ? HTMLIFrameElement.prototype : undefined,
  "contentWindow"
);

const elementQueryAll =
  typeof Element === "function" ? Element.prototype.querySelectorAll : undefined;
const documentQueryAll =
  typeof Document === "function" ? Document.prototype.querySelectorAll : undefined;
const fragmentQueryAll =
  typeof DocumentFragment === "function" ? DocumentFragment.prototype.querySelectorAll : undefined;

/** `node.querySelectorAll(selector)` for an element, document or fragment. */
export function queryAll(node: Node, selector: string): ArrayLike<Element> {
  const type = nodeTypeOf(node);
  const query =
    type === 1
      ? elementQueryAll
      : type === 9
        ? documentQueryAll
        : type === 11
          ? fragmentQueryAll
          : undefined;
  return query ? (reflectApply(query as AnyFn, node, [selector]) as ArrayLike<Element>) : [];
}

/**
 * Cut an object literal off `Object.prototype` before a native reads it: the
 * native looks up the fields it lacks, and a page getter there is handed the
 * object, real time zone and all.
 */
export function bareObject(object: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions;
export function bareObject<T extends object>(object: T): T;
export function bareObject(object: object): object {
  nativeSetProto(object, null);
  return object;
}

// ── Strings and patterns, on the builtin exec only ───────────────────
//
// `RegExp.prototype.test`, `String.prototype.match`, `replace` and `split` look
// methods up when they run: `exec`, the pattern's `Symbol.match`, `replace` or
// `split` (a string pattern's too), and the flag getters. These use only the
// `exec` captured above, which reads the pattern's own `lastIndex` and its
// internal flags, and `indexOf` and `slice` for string patterns.

const regExpGlobalOf = getter<boolean>(RegExp.prototype, "global");

/** Whether `pattern` matches `text`, searching from the start. */
export function regExpTest(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0;
  return regExpExec(pattern, text) !== null;
}

/** `pattern`'s first match in `text`, searching from the start, as `exec` gives it. */
export function stringMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  pattern.lastIndex = 0;
  return regExpExec(pattern, text);
}

type Replacer = (match: string, ...rest: any[]) => string;

/**
 * `text.replace(pattern, replacer)`: a string pattern's first occurrence, a
 * pattern's first match, or every match of a pattern with the `g` flag. The
 * replacer gets what the native passes it: the match, the groups, the index
 * and `text`.
 */
export function stringReplace(text: string, pattern: string | RegExp, replacer: Replacer): string {
  if (typeof pattern === "string") {
    const at = stringIndexOf(text, pattern);
    if (at === -1) return text;
    return (
      stringSlice(text, 0, at) +
      NativeString(replacer(pattern, at, text)) +
      stringSlice(text, at + pattern.length)
    );
  }
  const all = regExpGlobalOf(pattern);
  let out = "";
  let from = 0;
  pattern.lastIndex = 0;
  for (;;) {
    const match = regExpExec(pattern, text);
    if (match === null) break;
    const found = match[0];
    const at = match.index;
    const args: unknown[] = [];
    for (let i = 0; i < match.length; i++) arrayPush(args, match[i]);
    arrayPush(args, at);
    arrayPush(args, text);
    out +=
      stringSlice(text, from, at) + NativeString(reflectApply(replacer as AnyFn, undefined, args));
    from = at + found.length;
    if (!all) break;
    if (found === "") pattern.lastIndex = from + 1;
  }
  return out + stringSlice(text, from);
}

/** `text.split(separator, limit)` for a string separator. */
export function stringSplit(text: string, separator: string, limit?: number): string[] {
  const out: string[] = [];
  const max = limit === undefined ? 4294967295 : limit >>> 0;
  if (max === 0) return out;
  if (separator === "") {
    for (let i = 0; i < text.length && out.length < max; i++) arrayPush(out, stringCharAt(text, i));
    return out;
  }
  let from = 0;
  for (;;) {
    const at = stringIndexOf(text, separator, from);
    if (at === -1) break;
    arrayPush(out, stringSlice(text, from, at));
    if (out.length === max) return out;
    from = at + separator.length;
  }
  arrayPush(out, stringSlice(text, from));
  return out;
}

const SymbolIterator: typeof Symbol.iterator = Symbol.iterator;

/**
 * `parts` as an iterable of its own, for a native that takes a sequence
 * (`new Blob(parts)`). WebIDL converts an array through `Symbol.iterator` and
 * the array iterator's `next`, which the page can replace. This object has no
 * prototype and its own iterator, so the conversion runs only these.
 */
export function sequenceOf<T>(parts: T[]): T[] {
  const sequence = nativeCreate(null) as Record<PropertyKey, unknown>;
  sequence[SymbolIterator] = () => {
    let i = 0;
    const iterator = nativeCreate(null) as Record<string, unknown>;
    iterator.next = () =>
      i < parts.length ? { done: false, value: parts[i++] } : { done: true, value: undefined };
    return iterator;
  };
  return sequence as unknown as T[];
}
