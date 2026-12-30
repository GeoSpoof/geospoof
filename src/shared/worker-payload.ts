/**
 * Shared Worker timezone- and locale-spoofing payload.
 *
 * This module is consumed by both:
 *
 *   1. `src/content/injected/worker-patching.ts` — the content-script
 *      Worker constructor wrapper that handles classic, blob-URL, and
 *      data-URL workers by prepending the payload at construction time.
 *   2. `src/background/worker-request-filter.ts` — the Firefox-only
 *      `webRequest.filterResponseData` listener that prepends the
 *      payload to module-worker and service-worker script responses
 *      at the network layer.
 *
 * By sharing the exact same spoofing core between the two paths we
 * guarantee that a worker caught by either path sees identical
 * override behaviour — no drift between the content-script and
 * background versions.
 *
 * The core uses `var` and ES5-compatible syntax throughout so it
 * works in both classic workers (non-strict-by-default) and module
 * workers (strict-by-default) without transformation. The surrounding
 * IIFE handles the "use strict" difference by not relying on any
 * non-strict-mode behaviours.
 */

import { dateStringGrammar, makeDateStringIsLocal, zonedForm } from "@/shared/date-string-zone";
import { JSONStringify, bareJSON, functionToString, stringReplace } from "@/shared/intrinsics";
import { makeZoneNamer } from "@/shared/zone-name";
import type { SpoofedLocalePayload } from "@/shared/locale/resolver";

/**
 * The core timezone spoofing payload. Overrides `Date`, `Intl.DateTimeFormat`,
 * and the Date prototype methods inside whatever scope it runs in. Does NOT
 * include Worker-constructor interception or importScripts wrapping — those
 * are layered on top by callers that need them.
 *
 * Uses a `__SPOOF_TZ_ID__` placeholder that must be replaced with a
 * JSON-stringified IANA identifier before the payload is handed to a Worker.
 */
/**
 * The anti-fingerprint masking helpers shared by every worker payload section.
 *
 * Split out of {@link SPOOF_CORE} so a payload can carry LOCALE spoofing without
 * timezone spoofing (and vice versa) while still defining `__register` /
 * `__nativeMethod` exactly once. `SPOOF_CORE` still concatenates these first, so
 * its behavior is unchanged for existing callers.
 *
 * Nothing in here depends on `__tz_id`, which is why hoisting it above the
 * timezone body is safe.
 */
export const SPOOF_MASK_HELPERS = `
// --- Built-ins, captured before any page code ---
// This runs ahead of the worker's own code, which can replace any built-in and
// would then be handed whatever is called through it: native constructors, and
// formatters in the real time zone. Nothing below looks one up at run time.
var __uncurry = Function.prototype.bind.bind(Function.prototype.call);
var __i_globalMap = typeof Map === "undefined" ? undefined : Map;
var __i_call = __uncurry(Function.prototype.call);
var __i_mapSet = __uncurry(Map.prototype.set);
var __i_mapGet = __uncurry(Map.prototype.get);
var __i_apply = Reflect.apply;
var __i_objectToString = __uncurry(Object.prototype.toString);
var __i_globalNumber = typeof Number === "undefined" ? undefined : Number;
var __i_globalWeakMap = typeof WeakMap === "undefined" ? undefined : WeakMap;
var __i_weakMapSet = __uncurry(WeakMap.prototype.set);
var __i_weakMapGet = __uncurry(WeakMap.prototype.get);
var __i_globalWeakSet = typeof WeakSet === "undefined" ? undefined : WeakSet;
var __i_construct = Reflect.construct;
var __i_weakSetAdd = __uncurry(WeakSet.prototype.add);
var __i_objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
var __i_weakSetHas = __uncurry(WeakSet.prototype.has);
var __i_formatToParts = __uncurry(Intl.DateTimeFormat.prototype.formatToParts);
var __i_regExpExec = __uncurry(RegExp.prototype.exec);
var __i_globalParseInt = typeof parseInt === "undefined" ? undefined : parseInt;
var __i_mathTrunc = Math.trunc;
var __i_mathAbs = Math.abs;
var __i_globalString = typeof String === "undefined" ? undefined : String;
var __i_mathFloor = Math.floor;
var __i_stringPadStart = __uncurry(String.prototype.padStart);
var __i_globalIsNaN = typeof isNaN === "undefined" ? undefined : isNaN;
var __i_dateGetTime = __uncurry(Date.prototype.getTime);
var __i_stringCharCodeAt = __uncurry(String.prototype.charCodeAt);
var __i_mathRound = Math.round;
var __i_objectGetOwnPropertyNames = Object.getOwnPropertyNames;
var __i_objectSetPrototypeOf = Object.setPrototypeOf;
var __i_globalIsFinite = typeof isFinite === "undefined" ? undefined : isFinite;
var __i_dateSetUTCFullYear = __uncurry(Date.prototype.setUTCFullYear);
var __i_dateGetMilliseconds = __uncurry(Date.prototype.getMilliseconds);
var __i_objectGetPrototypeOf = Object.getPrototypeOf;
// The builtins that convert the page's Date arguments, once, with the
// native's errors: Date.UTC, the UTC twins of the local setters and
// Date.prototype[Symbol.toPrimitive]. Twin of state.ts.
var __i_dateUTC = Date.UTC;
var __i_setUTCHours = Date.prototype.setUTCHours;
var __i_setUTCMinutes = Date.prototype.setUTCMinutes;
var __i_setUTCSeconds = Date.prototype.setUTCSeconds;
var __i_setUTCDate = Date.prototype.setUTCDate;
var __i_setUTCMonth = Date.prototype.setUTCMonth;
var __i_setUTCFullYear = Date.prototype.setUTCFullYear;
var __i_symbolToPrimitive = Symbol.toPrimitive;
var __i_dateToPrimitive = Date.prototype[Symbol.toPrimitive];
var __i_typeErrorProto = TypeError.prototype;
var __i_objectFreeze = Object.freeze;
var __i_globalURL = typeof URL === "undefined" ? undefined : URL;
var __i_mapDelete = __uncurry(Map.prototype.delete);
var __i_jsonStringify = JSON.stringify;
// String.prototype.split, replace and RegExp.prototype.test look up the
// pattern's exec and Symbol methods when they run, which the worker's code can
// replace. These use only the exec captured above, indexOf and substring.
function __i_regExpTest(pattern, text) {
  pattern.lastIndex = 0;
  return __i_regExpExec(pattern, text) !== null;
}
// A string pattern's first occurrence.
function __i_stringReplace(text, pattern, replacer) {
  var at = __i_stringIndexOf(text, pattern);
  if (at === -1) return text;
  return __i_stringSubstring(text, 0, at) + replacer(pattern, at, text) + __i_stringSubstring(text, at + pattern.length);
}
function __i_stringSplit(text, separator) {
  var out = [], from = 0, at;
  while ((at = __i_stringIndexOf(text, separator, from)) !== -1) {
    __i_push(out, __i_stringSubstring(text, from, at));
    from = at + separator.length;
  }
  __i_push(out, __i_stringSubstring(text, from));
  return out;
}
// A sequence a native converts (new Blob(parts)) through its own iterator, not
// Array.prototype[Symbol.iterator] and the array iterator's next.
var __i_symbolIterator = Symbol.iterator;
function __i_sequence(parts) {
  var sequence = __i_create(null);
  sequence[__i_symbolIterator] = function() {
    var i = 0, iterator = __i_create(null);
    iterator.next = function() {
      return i < parts.length ? { done: false, value: parts[i++] } : { done: true, value: undefined };
    };
    return iterator;
  };
  return sequence;
}
var __i_stringIndexOf = __uncurry(String.prototype.indexOf);
var __i_globalBlob = typeof Blob === "undefined" ? undefined : Blob;
var __i_createObjectURL = typeof URL === "function" && URL.createObjectURL && URL.createObjectURL.bind(URL);
var __i_stringSubstring = __uncurry(String.prototype.substring);
var __i_globalAtob = typeof atob === "undefined" ? undefined : atob;
var __i_globalDecodeURIComponent = typeof decodeURIComponent === "undefined" ? undefined : decodeURIComponent;
// A page can give Object.prototype getters; copy the descriptor's own fields
// to an object without one, so none of them is handed the descriptor.
var __i_nativeDefine = Object.defineProperty;
var __i_hasOwn = __uncurry(Object.prototype.hasOwnProperty);
var __i_create = Object.create;
var __i_fields = ["value", "writable", "enumerable", "configurable", "get", "set"];
function __define(target, key, source) {
  var bare = __i_create(null);
  for (var i = 0; i < 6; i++) {
    if (__i_hasOwn(source, __i_fields[i])) bare[__i_fields[i]] = source[__i_fields[i]];
  }
  return __i_nativeDefine(target, key, bare);
}
// Arrays copied and grown by defining their own indexes: Array.prototype.slice
// looks up constructor and Symbol.species, push and an index write run a page
// setter for the index, and an index read past the end is a lookup on
// Array.prototype and Object.prototype, where the page can put getters.
var __i_slot = __i_create(null);
__i_slot.writable = true;
__i_slot.enumerable = true;
__i_slot.configurable = true;
function __i_push(list, value) {
  __i_slot.value = value;
  __i_nativeDefine(list, list.length, __i_slot);
  __i_slot.value = undefined;
  return list.length;
}
// Array.of applied to the list reads only its length and indexes.
var __i_arrayOf = Array.of;
function __i_slice(list) {
  return __i_apply(__i_arrayOf, undefined, list);
}
function __i_arg(list, i) {
  return i < list.length ? list[i] : undefined;
}
// A native reads the options an object lacks from Object.prototype, and a page
// getter there is handed the object, real time zone and all.
var __i_setProto = Object.setPrototypeOf;
function __bare(object) {
  __i_setProto(object, null);
  return object;
}
// The page's date-formatting options, read once. Twin of zonedOptions in
// content/injected/intl-arguments.ts: the timeZone is read once, and the native
// gets a copy that inherits every other option from the page's object (Object()
// of it, as the native's ToObject, so a string, number or function counts too)
// and carries the zone read, or \`zone\` when the page gave none (absent or
// undefined; null becomes "null", as natively, and the native throws for it).
// undefined options give a copy with no prototype; null options must not reach
// this, the native throws for them. A symbol zone is kept so the native throws
// its own TypeError. The native reads the other options with the copy as this,
// so the copy's timeZone is non-writable and non-configurable: a page getter
// for an option read earlier can't change it.
var __i_globalObject = Object;
function __zoned(opts, zone) {
  var target = opts === undefined ? null : __i_globalObject(opts);
  var value = target === null ? undefined : target.timeZone;
  var explicit = value !== undefined;
  if (explicit && typeof value !== "string" && typeof value !== "symbol") value = __i_globalString(value);
  var copy = __i_create(target);
  __define(copy, "timeZone", { value: explicit ? value : zone, writable: false, enumerable: true, configurable: false });
  return { options: copy, explicit: explicit };
}
var __i_weakRefDeref = typeof WeakRef === "function" ? WeakRef.prototype.deref : null;
var __i_reflectApply = Reflect.apply;
// Falls back to the plain object standing in where WeakRef doesn't exist.
function __deref(ref) {
  return __i_weakRefDeref ? __i_reflectApply(__i_weakRefDeref, ref, []) : ref.deref();
}

// --- Function.prototype.toString masking ---
// Without this, fingerprinters (notably CreepJS) detect our overrides
// because SpoofedDTF.toString() returns the JS source instead of
// "function DateTimeFormat() { [native code] }". We maintain a
// registry of patched functions and make toString lie about them.
// The wrapper itself also lies about its own toString so it can't
// be detected by introspecting Function.prototype.toString.
//
// __register additionally sets fn.name to the native name so that
// detectors comparing Function.prototype.toString.call(fn) against
// "function " + fn.name + "() { [native code] }" (CreepJS's
// getClientCode pattern) see a consistent mask across both surfaces.
//
// Engine-specific native format: Chrome/V8 returns
//   "function X() { [native code] }"           (single line)
// while Firefox/SpiderMonkey returns
//   "function X() {\\n    [native code]\\n}"    (multi-line, 4-space indent)
// We derive __nativeP1 / __nativeP2 at runtime by splitting a
// known-native constructor's source around its name, so our mask
// matches whatever shape the host engine produces.
var __nativeToString = Function.prototype.toString;
var __overrideRegistry = new __i_globalMap();
var __nativeSplit = __i_stringSplit(__i_call(__nativeToString, Number), "Number");
var __nativeP1 = __nativeSplit[0]; // e.g. "function " or "function "
var __nativeP2 = __nativeSplit[1] || "() { [native code] }";
function __register(fn, nativeName) {
  __i_mapSet(__overrideRegistry, fn, nativeName);
  try {
    __define(fn, "name", {
      value: nativeName,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch(e) {
    // Some engines have non-configurable name on function declarations;
    // in that case toString masking alone has to carry the stealth.
  }
}
// Concise-method form (the ES2015 { m(){} }.m syntax) so the installed
// toString has NO own "prototype" and NO [[Construct]] slot — exactly like a
// native method. A plain function expression would carry both and be a tell.
var __maskedToString = {
  toString() {
    var name = __i_mapGet(__overrideRegistry, this);
    if (name !== undefined) {
      return __nativeP1 + name + __nativeP2;
    }
    return __i_call(__nativeToString, this);
  }
}.toString;
__register(__maskedToString, "toString");
Function.prototype.toString = __maskedToString;

// --- Native-method fidelity wrapper ---
// A native prototype method / static is NOT a constructor: it has no own
// "prototype" property and no [[Construct]] internal slot, so
// "new Date.prototype.getHours()" and "Reflect.construct(Array, [], getHours)"
// throw "not a constructor". A plain "function foo(){}" override carries both a
// prototype and [[Construct]], which a fingerprinter running inside a worker
// can detect (hasOwnProperty("prototype"), Reflect.construct-with-new.target).
//
// __nativeMethod wraps a spoofing implementation in a concise method — the only
// callable form that is simultaneously non-constructable, prototype-less, AND
// binds 'this' dynamically (an arrow can't carry 'this'; a function expression
// carries [[Construct]]). It also stamps the native name + arity and registers
// the wrapper for toString masking, so length/name/toString probes pass too.
// Mirrors the main realm's stripConstruct + disguiseAsNative. Constructors
// (SpoofedDate / SpoofedDTF) are intentionally NOT routed through this — they
// must keep their prototype and [[Construct]].
function __nativeMethod(fn, name, length) {
  var wrapped = {
    m() {
      return __i_apply(fn, this, __i_slice(arguments));
    }
  }.m;
  try {
    __define(wrapped, "name", {
      value: name,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch (e) {
    // non-configurable name on some engines — toString masking still carries it.
  }
  try {
    __define(wrapped, "length", {
      value: length,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch (e) {
    // best effort — length rarely non-configurable.
  }
  __register(wrapped, name);
  return wrapped;
}

// The prototype of the error a brand method throws for an object with no
// prototype, read when the override is installed; only that error means "not
// this kind of object". Twin of brandErrorPrototype in date-receiver.ts.
function __brandErrorProto(brand) {
  try { __i_call(brand, __i_create(null)); }
  catch (e) { return e !== null && typeof e === "object" ? __i_objectGetPrototypeOf(e) : null; }
  return null;
}
function __isBrandError(e, proto) {
  return proto !== null && e !== null && typeof e === "object" && __i_objectGetPrototypeOf(e) === proto;
}
// --- Cross-body locale hook ---
// The timezone body and the locale body are emitted independently (either can
// appear without the other), but Intl.DateTimeFormat needs BOTH axes injected
// from its single wrapper. Declaring the hook here — in the section that is
// always emitted first — means the timezone body can consult the spoofed tag
// without caring whether the locale body was included or in what order.
// Stays null unless the locale body sets it.
var __spoofLocaleTag = null;
// The page's locale list, read once. Twin of snapshotLocales in
// content/injected/intl-arguments.ts, following ECMA-402 CanonicalizeLocaleList:
// undefined is the default request; a string, null (the native throws) or an
// Intl.Locale (by its internal slot, not Symbol.toStringTag) goes to the native
// as it is; anything else goes through Object(), its length is read once
// (ToLength), each present index once, objects converted to a string once, and
// the elements go into a fresh array, stopping where the native would throw.
// An empty list ([], {length:0}, a Set, a number) is the default request.
var __i_localeBaseName = (function() {
  try {
    var d = __i_objectGetOwnPropertyDescriptor(Intl.Locale.prototype, "baseName");
    return d && d.get;
  } catch (e) {
    return undefined;
  }
})();
var __i_getCanonicalLocales = typeof Intl === "object" ? Intl.getCanonicalLocales : undefined;
var __i_isArray = Array.isArray;
function __isIntlLocale(value) {
  if (!__i_localeBaseName) return false;
  // Inside the try: Array.isArray throws for a revoked Proxy, and the native's
  // own error for one comes from reading it, after this check.
  try {
    if (__i_isArray(value)) return false;
    __i_call(__i_localeBaseName, value);
    return true;
  } catch (e) {
    return false;
  }
}
function __wellFormedTag(tag) {
  if (!__i_getCanonicalLocales) return true;
  try {
    __i_getCanonicalLocales(tag);
    return true;
  } catch (e) {
    return false;
  }
}
function __snapshotLocales(locales) {
  if (locales === undefined) return { locales: locales, isDefault: true };
  if (typeof locales === "string" || locales === null ||
      (typeof locales === "object" && __isIntlLocale(locales))) {
    return { locales: locales, isDefault: false };
  }
  var list = __i_globalObject(locales);
  var length = +list.length;
  length = length > 0 ? (length > 9007199254740991 ? 9007199254740991 : __i_mathFloor(length)) : 0;
  var copy = [];
  for (var k = 0; k < length; k++) {
    if (!(k in list)) continue;
    var value = list[k];
    var isObject = (typeof value === "object" && value !== null) || typeof value === "function";
    var element = isObject && !__isIntlLocale(value) ? __i_globalString(value) : value;
    __define(copy, copy.length, { value: element, writable: true, enumerable: true, configurable: true });
    // The native throws at a value that is neither a string nor an object, or
    // at a tag it rejects, and reads no further element.
    if (!isObject && typeof value !== "string") break;
    if (k + 1 < length && typeof element === "string" && !__wellFormedTag(element)) break;
  }
  return { locales: copy, isDefault: copy.length === 0 };
}
// The locales to hand the native, and whether they are the spoofed tag. With
// locale spoofing off the page's value goes untouched and unread.
function __locales(locales) {
  if (!__spoofLocaleTag) return { locales: locales, injected: false };
  var snapshot = __snapshotLocales(locales);
  return snapshot.isDefault
    ? { locales: __spoofLocaleTag, injected: true }
    : { locales: snapshot.locales, injected: false };
}
function __localeOr(locales) {
  return __locales(locales).locales;
}
// --- Reported locale of default-constructed Intl instances ---
// Instances whose locale WE supplied, mapped to the tag supplied. Injecting a tag
// switches ECMA-402 ResolveLocale from "report DefaultLocale() verbatim" to
// "run BestAvailableLocale", and the latter truncates subtags per SERVICE:
// collation and plural-rules data are language-keyed, so ja-JP becomes ja for
// Collator/PluralRules while NumberFormat and DateTimeFormat keep ja-JP. No real
// browser produces that disagreement (arkenfox TZP dedupes the nine values and
// reports "locale: mixed"), so the tag is replayed from resolvedOptions().
// Mirrors injectedLocaleTags in content/injected/locale-overrides.ts, which
// carries the full rationale.
var __injectedLocaleTags = new __i_globalWeakMap();
function __noteLocale(instance, injected) {
  if (injected && __spoofLocaleTag) {
    try { __i_weakMapSet(__injectedLocaleTags, instance, __spoofLocaleTag) } catch (e) {}
  }
  return instance;
}
function __applyReportedLocale(instance, resolved) {
  try {
    var tag = __i_weakMapGet(__injectedLocaleTags, instance);
    if (tag !== undefined && resolved && typeof resolved.locale === "string") {
      resolved.locale = tag;
    }
  } catch (e) {}
  return resolved;
}

`;

/**
 * The timezone-spoofing body. Requires `__SPOOF_TZ_ID__` (JSON IANA id),
 * `__NATIVE_FRACTIONAL_OFFSET__` and `__ENGINE_ZONE_MAY_CHANGE__` (`true` /
 * `false`) to be substituted, and assumes the masking helpers are already in
 * scope.
 */
/** Source text of the date-string classifier, embedded in the timezone body. */
const DATE_STRING_IS_LOCAL_SOURCE = functionToString(makeDateStringIsLocal);
const DATE_STRING_GRAMMAR_SOURCE = functionToString(dateStringGrammar);
const ZONED_FORM_SOURCE = functionToString(zonedForm);
/** Source text of the zone namer, embedded in the timezone body. */
const ZONE_NAMER_SOURCE = functionToString(makeZoneNamer);

const SPOOF_TZ_BODY = `
var __tz_id = __SPOOF_TZ_ID__;
// Whether this engine's native getTimezoneOffset keeps the seconds of a
// pre-standard-time offset (SpiderMonkey, V8 from Chrome 156) or truncates them
// (V8 before 156, JavaScriptCore). Decided once by the page realm's probe (or
// the Firefox background's, for workers patched at the network layer) and baked
// in, so the worker can't disagree with the page. See native-offset-precision.ts.
var __fractionalOffset = __NATIVE_FRACTIONAL_OFFSET__;

// --- Intl.DateTimeFormat override ---
var OrigDTF = Intl.DateTimeFormat;
// One formatter per use: building one costs tens of times more than using it,
// and date-heavy code asks thousands of times.
var __formatters = new __i_globalMap();
function __formatter(key, options) {
  var f = __i_mapGet(__formatters, key);
  if (!f) {
    f = new OrigDTF("en-US", __bare(options));
    __i_mapSet(__formatters, key, f);
  }
  return f;
}
var origResolvedOptions = OrigDTF.prototype.resolvedOptions;
var explicitTzInstances = new __i_globalWeakSet();

function SpoofedDTF() {
  var args = __i_slice(arguments);
  // Honor new.target so subclassing / Reflect.construct preserve the subclass
  // prototype. Called without new, the native is called as a function with the
  // page's this, so its own legacy chaining runs (it returns this when this
  // inherits from the prototype, a new instance otherwise).
  var nt = new.target;
  var self = this;
  function make(l, o) {
    return nt ? __i_construct(OrigDTF, [l, o], nt) : __i_apply(OrigDTF, self, [l, o]);
  }
  var opts = __i_arg(args, 1);
  // Inject the spoofed locale in this same wrapper so resolvedOptions() reports
  // a coherent {locale, timeZone} pair and everything ICU derives from the
  // locale matches the tag we claim. No-op when locale spoofing is off, and an
  // explicit caller locale always wins.
  // The native throws for null options; merging them would hide that.
  if (opts === null) return make(__i_arg(args, 0), opts);
  // Locales first, then options: the order the native reads them in.
  var loc = __locales(__i_arg(args, 0));
  var zoned = __zoned(opts, __tz_id);
  var instance = make(loc.locales, zoned.options);
  if (zoned.explicit) __i_weakSetAdd(explicitTzInstances, instance);
  return __noteLocale(instance, loc.injected);
}
// Native prototype and supportedLocalesOf descriptors (a plain assignment made
// the static enumerable), and prototype.constructor === Intl.DateTimeFormat.
__define(SpoofedDTF, "prototype", {
  value: OrigDTF.prototype,
  writable: false,
  enumerable: false,
  configurable: false,
});
var __dtfSlo = __i_objectGetOwnPropertyDescriptor(OrigDTF, "supportedLocalesOf");
if (__dtfSlo) __define(SpoofedDTF, "supportedLocalesOf", __dtfSlo);
__define(OrigDTF.prototype, "constructor", {
  value: SpoofedDTF,
  configurable: true,
  enumerable: false,
  writable: true,
});
__register(SpoofedDTF, "DateTimeFormat");
__define(Intl, "DateTimeFormat", {
  value: SpoofedDTF,
  writable: true,
  configurable: true,
  enumerable: false
});

var origRO = origResolvedOptions;
var spoofedRO = __nativeMethod(function resolvedOptions() {
  var result = __i_call(origRO, this);
  if (!__i_weakSetHas(explicitTzInstances, this)) {
    result.timeZone = __tz_id;
  }
  // The locale axis needs replaying even when the timezone axis doesn't — see
  // __injectedLocaleTags.
  return __applyReportedLocale(this, result);
}, "resolvedOptions", 0);
OrigDTF.prototype.resolvedOptions = spoofedRO;

// --- Date.prototype.getTimezoneOffset override ---
var origGTZO = Date.prototype.getTimezoneOffset;
var spoofedGTZO = __nativeMethod(function getTimezoneOffset() {
  // A receiver that isn't a Date and an Invalid Date go to the native, whose
  // answer has no zone in it; nothing after that is caught.
  var t = __receiverTime(this);
  if (t === undefined || t !== t) return __i_call(origGTZO, this);
  {
    var fmt = __formatter("offset", { timeZone: __tz_id, timeZoneName: "shortOffset" });
    var parts = __i_formatToParts(fmt, this);
    var tzPart = "";
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type === "timeZoneName") { tzPart = parts[i].value; break; }
    }
    // Match the optional :SS group too. Modern V8 emits seconds for pre-1906
    // sub-minute LMT offsets (e.g. "GMT+9:18:59"); without this the regex fails
    // and we fall through to the native offset — leaking the REAL system zone.
    var m = __i_regExpExec(/^GMT(?:([+-])(\\d{1,2})(?::?(\\d{2}))?(?::(\\d{2}))?)?$/, tzPart);
    if (!m) return __i_call(origGTZO, this);
    if (!m[1]) return 0;
    var h = __i_globalParseInt(m[2], 10);
    var min = m[3] ? __i_globalParseInt(m[3], 10) : 0;
    var sec = m[4] ? __i_globalParseInt(m[4], 10) : 0;
    var east = (m[1] === "-" ? -1 : 1) * (h * 60 + min + sec / 60);
    var west = -east;
    // Keep or truncate the seconds of a pre-standard-time offset exactly as the
    // host engine's native method does (see __fractionalOffset above).
    var result = __fractionalOffset ? west : __i_mathTrunc(west);
    // Native returns +0 for a zero offset. ICU 78 (Chrome 156, Firefox 159)
    // formats one as "GMT+0" rather than "GMT", which lands here, and negating
    // it gives -0, which Object.is tells apart from the page realm's +0.
    // Mirrors zeroAsPositive in content/injected/timezone-overrides.ts.
    return result === 0 ? 0 : result;
  }
}, "getTimezoneOffset", 0);
Date.prototype.getTimezoneOffset = spoofedGTZO;

// --- Date.prototype.toLocaleString family ---
var origTLS = Date.prototype.toLocaleString;
var origTLDS = Date.prototype.toLocaleDateString;
var origTLTS = Date.prototype.toLocaleTimeString;
// The native checks its receiver first and returns "Invalid Date" for a NaN
// time without reading locales or options; for those the page's arguments go
// to the native untouched, so none of the page's getters runs.
function __dateReadsNoArguments(d) {
  // Only getTime's TypeError means "not a Date"; anything else propagates.
  var t = __receiverTime(d);
  return t === undefined || t !== t;
}
var spoofedTLS = __nativeMethod(function toLocaleString() {
  var args = __i_slice(arguments);
  // The native throws for null options.
  if (__i_arg(args, 1) === null) return __i_call(origTLS, this, __i_arg(args, 0), null);
  if (__dateReadsNoArguments(this)) return __i_call(origTLS, this, __i_arg(args, 0), __i_arg(args, 1));
  // No locale asked for means the Reported Language, as on the page. Locales
  // first, then options (read once): the order the native reads them in.
  var loc = __localeOr(__i_arg(args, 0));
  return __i_call(origTLS, this, loc, __zoned(__i_arg(args, 1), __tz_id).options);
}, "toLocaleString", 0);
var spoofedTLDS = __nativeMethod(function toLocaleDateString() {
  var args = __i_slice(arguments);
  // The native throws for null options.
  if (__i_arg(args, 1) === null) return __i_call(origTLDS, this, __i_arg(args, 0), null);
  if (__dateReadsNoArguments(this)) return __i_call(origTLDS, this, __i_arg(args, 0), __i_arg(args, 1));
  // No locale asked for means the Reported Language, as on the page. Locales
  // first, then options (read once): the order the native reads them in.
  var loc = __localeOr(__i_arg(args, 0));
  return __i_call(origTLDS, this, loc, __zoned(__i_arg(args, 1), __tz_id).options);
}, "toLocaleDateString", 0);
var spoofedTLTS = __nativeMethod(function toLocaleTimeString() {
  var args = __i_slice(arguments);
  // The native throws for null options.
  if (__i_arg(args, 1) === null) return __i_call(origTLTS, this, __i_arg(args, 0), null);
  if (__dateReadsNoArguments(this)) return __i_call(origTLTS, this, __i_arg(args, 0), __i_arg(args, 1));
  // No locale asked for means the Reported Language, as on the page. Locales
  // first, then options (read once): the order the native reads them in.
  var loc = __localeOr(__i_arg(args, 0));
  return __i_call(origTLTS, this, loc, __zoned(__i_arg(args, 1), __tz_id).options);
}, "toLocaleTimeString", 0);
Date.prototype.toLocaleString = spoofedTLS;
Date.prototype.toLocaleDateString = spoofedTLDS;
Date.prototype.toLocaleTimeString = spoofedTLTS;

// --- Date.prototype getter overrides (getHours, getMinutes, etc.) ---
// The year of formatToParts output that carries an era: astronomical
// numbering, as Date's getters count (1 BC is year 0), or null.
function __yearOfParts(parts) {
  var y = null, bc = false;
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].type === "year") y = __i_globalParseInt(parts[i].value, 10);
    else if (parts[i].type === "era") bc = parts[i].value === "BC";
  }
  return y === null ? null : bc ? 1 - y : y;
}
// A year as Date.prototype.toString prints it: a sign if negative, then at
// least four digits. Twin of formatDateYear.
function __formatDateYear(y) {
  var d = __i_stringPadStart(__i_globalString(y < 0 ? -y : y), 4, "0");
  return y < 0 ? "-" + d : d;
}
var getterNames = ["getHours","getMinutes","getSeconds","getDate","getDay","getMonth","getFullYear"];
var origGetters = {};
for (var gi = 0; gi < getterNames.length; gi++) {
  origGetters[getterNames[gi]] = Date.prototype[getterNames[gi]];
}
function spoofedGetter(name) {
  return function() {
    // A receiver that isn't a Date and an Invalid Date go to the native;
    // nothing after that is caught.
    var t = __receiverTime(this);
    if (t === undefined || t !== t) return __i_call(origGetters[name], this);
    {
      var opts = __bare({ timeZone: __tz_id, hour12: false });
      switch(name) {
        case "getHours": opts.hour = "numeric"; break;
        case "getMinutes": opts.minute = "numeric"; break;
        case "getSeconds": opts.second = "numeric"; break;
        case "getDate": opts.day = "numeric"; break;
        case "getDay": opts.weekday = "short"; break;
        case "getMonth": opts.month = "numeric"; break;
        case "getFullYear": opts.year = "numeric"; opts.era = "short"; break;
      }
      var fmt = __formatter(name, opts);
      var parts = __i_formatToParts(fmt, this);
      if (name === "getDay") {
        var dayMap = {Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6};
        for (var di = 0; di < parts.length; di++) {
          if (parts[di].type === "weekday") return dayMap[parts[di].value] || 0;
        }
        return __i_call(origGetters[name], this);
      }
      if (name === "getMonth") {
        for (var mi = 0; mi < parts.length; mi++) {
          if (parts[mi].type === "month") return __i_globalParseInt(parts[mi].value, 10) - 1;
        }
        return __i_call(origGetters[name], this);
      }
      if (name === "getFullYear") {
        var yv = __yearOfParts(parts);
        return yv === null ? __i_call(origGetters[name], this) : yv;
      }
      var typeMap = {getHours:"hour",getMinutes:"minute",getSeconds:"second",getDate:"day"};
      var partType = typeMap[name];
      for (var pi = 0; pi < parts.length; pi++) {
        if (parts[pi].type === partType) {
          var val = __i_globalParseInt(parts[pi].value, 10);
          if (name === "getHours" && val === 24) return 0;
          return val;
        }
      }
      return __i_call(origGetters[name], this);
    }
  };
}
for (var si = 0; si < getterNames.length; si++) {
  var gName = getterNames[si];
  // All local Date getters have native arity 0.
  Date.prototype[gName] = __nativeMethod(spoofedGetter(gName), gName, 0);
}

// getMilliseconds is timezone-independent (whole-minute offsets don't affect
// the ms component), so this is a passthrough — installed only so its toString
// is masked consistently with the other getters, matching the main realm which
// also registers a passthrough here.
var __origGetMs = Date.prototype.getMilliseconds;
var __spoofedGetMs = __nativeMethod(function getMilliseconds() {
  return __i_call(__origGetMs, this);
}, "getMilliseconds", 0);
Date.prototype.getMilliseconds = __spoofedGetMs;
// Annex B getYear: the spoofed full year minus 1900.
var __origGetYear = Date.prototype.getYear;
if (typeof __origGetYear === "function") {
  var __spoofedGetFullYear = Date.prototype.getFullYear;
  Date.prototype.getYear = __nativeMethod(function getYear() {
    var t = __receiverTime(this);
    if (t === undefined || t !== t) return __i_call(__origGetYear, this);
    return __i_call(__spoofedGetFullYear, this) - 1900;
  }, "getYear", 0);
}

// --- Date.prototype.toString / toTimeString / toDateString ---
// The zone name the engine itself would print in the spoofed zone: the page
// realm's namer (src/shared/zone-name.ts), embedded by source text. Built at
// first use, when the rest of the payload has run.
var __zoneNamer;
function __timeZoneNamePart(f, t) {
  var p = __i_formatToParts(f, new OrigDate(t));
  for (var i = 0; i < p.length; i++) {
    if (p[i].type === "timeZoneName") return p[i].value;
  }
  return "";
}
function getLongTzName(d) {
  if (__zoneNamer === undefined) {
    var long = __formatter("long", { timeZone: __tz_id, timeZoneName: "long" });
    var longOffset = __formatter("longOffset", { timeZone: __tz_id, timeZoneName: "longOffset" });
    __zoneNamer = (${ZONE_NAMER_SOURCE})(
      function (t) { return __timeZoneNamePart(long, t); },
      function (t) { return __offsetAt(t, 0); },
      function (t) { return __timeZoneNamePart(longOffset, t); },
      __dateGrammar === 1, // V8
      __i_dateGetTime(new OrigDate())
    );
  }
  return __zoneNamer(__i_dateGetTime(d));
}

// Every engine prints this offset as whole minutes truncated toward zero, even
// when getTimezoneOffset keeps the seconds (V8 date.cc, SpiderMonkey jsdate.cpp,
// JavaScriptCore DateConversion.cpp): 1879 Tokyo, +9:18:59, prints "GMT+0918".
function getGmtOffset(d) {
  var whole = __i_mathTrunc(-__i_call(spoofedGTZO, d));
  var sign = whole < 0 ? "-" : "+";
  var abs = __i_mathAbs(whole);
  var h = __i_stringPadStart(__i_globalString(__i_mathFloor(abs / 60)), 2, "0");
  var m = __i_stringPadStart(__i_globalString(abs % 60), 2, "0");
  return "GMT" + sign + h + m;
}

var __orig_toString = Date.prototype.toString;
Date.prototype.toString = __nativeMethod(function toString() {
  // A receiver that isn't a Date goes to the native, whose error is its own.
  var t = __receiverTime(this);
  if (t === undefined) return __i_call(__orig_toString, this);
  if (t !== t) return "Invalid Date";
  var f = __formatter("toString", {
    timeZone: __tz_id, weekday: "short", month: "short", era: "short",
    day: "2-digit", year: "numeric", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hour12: false
  });
  var p = __i_formatToParts(f, this);
  var get = function(t) { for (var i=0;i<p.length;i++) if(p[i].type===t) return p[i].value; return ""; };
  var hr = get("hour"); if (hr === "24") hr = "00";
  var offset = getGmtOffset(this);
  var tzName = getLongTzName(this);
  return get("weekday") + " " + get("month") + " " + get("day") + " " + __formatDateYear(__yearOfParts(p)) + " " +
    hr + ":" + get("minute") + ":" + get("second") + " " + offset + " (" + tzName + ")";
}, "toString", 0);

var __orig_toTimeString = Date.prototype.toTimeString;
Date.prototype.toTimeString = __nativeMethod(function toTimeString() {
  // A receiver that isn't a Date goes to the native, whose error is its own.
  var t = __receiverTime(this);
  if (t === undefined) return __i_call(__orig_toTimeString, this);
  if (t !== t) return "Invalid Date";
  var f = __formatter("toTimeString", {
    timeZone: __tz_id, hour: "2-digit", minute: "2-digit",
    second: "2-digit", hour12: false
  });
  var p = __i_formatToParts(f, this);
  var get = function(t) { for (var i=0;i<p.length;i++) if(p[i].type===t) return p[i].value; return ""; };
  var hr = get("hour"); if (hr === "24") hr = "00";
  var offset = getGmtOffset(this);
  var tzName = getLongTzName(this);
  return hr + ":" + get("minute") + ":" + get("second") + " " + offset + " (" + tzName + ")";
}, "toTimeString", 0);

var __orig_toDateString = Date.prototype.toDateString;
Date.prototype.toDateString = __nativeMethod(function toDateString() {
  // A receiver that isn't a Date goes to the native, whose error is its own.
  var t = __receiverTime(this);
  if (t === undefined) return __i_call(__orig_toDateString, this);
  if (t !== t) return "Invalid Date";
  var f = __formatter("toDateString", {
    timeZone: __tz_id, weekday: "short", month: "short", era: "short",
    day: "2-digit", year: "numeric"
  });
  var p = __i_formatToParts(f, this);
  var get = function(t) { for (var i=0;i<p.length;i++) if(p[i].type===t) return p[i].value; return ""; };
  return get("weekday") + " " + get("month") + " " + get("day") + " " + __formatDateYear(__yearOfParts(p));
}, "toDateString", 0);

// --- Date constructor + Date.parse override ---
// The prototype overrides above spoof how an existing Date is READ. But
// constructing a Date from an ambiguous local-time string ("2020-06-01T12:00:00")
// or from multi-argument components interprets those in the worker's REAL system
// zone, producing an epoch a page can diff against the main thread to recover the
// real offset. Mirror the main-realm date-constructor.ts: detect ambiguous inputs
// and shift the epoch by (realOffset - spoofedOffset) so construction behaves as
// if the worker were in the spoofed zone. origGTZO (captured above) is the native
// getTimezoneOffset — i.e. the REAL system offset — which is exactly what the
// adjustment needs.
var OrigDate = Date;
var OrigDateParse = Date.parse;

// Parse "GMT±HH:MM:SS" / "GMT±HH:MM" / "GMT±HHMM" / "GMT" into minutes east of
// UTC (fractional for sub-minute LMT offsets), or null. The :SS group keeps
// full precision so worker offsets match the main realm and native engine.
function __parseOffsetEast(tzPart) {
  var m = __i_regExpExec(/^GMT(?:([+-])(\\d{1,2})(?::?(\\d{2}))?(?::(\\d{2}))?)?$/, tzPart);
  if (!m) return null;
  if (!m[1]) return 0;
  var h = __i_globalParseInt(m[2], 10);
  var mn = m[3] ? __i_globalParseInt(m[3], 10) : 0;
  var sc = m[4] ? __i_globalParseInt(m[4], 10) : 0;
  return (m[1] === "+" ? 1 : -1) * (h * 60 + mn + sc / 60);
}

// Spoofed-zone offset (minutes east of UTC) at a given instant.
// No catch: callers pass valid, in-range dates and the zone is one the
// engine has, so a failure left is the engine's and propagates.
function __spoofedOffsetEast(date, fallback) {
  var f = __formatter("offset", {
    timeZone: __tz_id,
    timeZoneName: "shortOffset",
  });
  var parts = __i_formatToParts(f, date);
  var tzPart = "GMT";
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].type === "timeZoneName") { tzPart = parts[i].value; break; }
  }
  var off = __parseOffsetEast(tzPart);
  return off === null ? fallback : off;
}

// The spoofed offset at the instant ms, taken at the nearer end of the time
// range when ms lies past it. Twin of offsetAt.
var __MAX_TIME = 8.64e15;
var __FOUR_HUNDRED_YEARS = 146097 * 86400000;
function __offsetAt(ms, fallback) {
  var c = ms > __MAX_TIME ? __MAX_TIME : ms < -__MAX_TIME ? -__MAX_TIME : ms;
  return __spoofedOffsetEast(new OrigDate(c), fallback);
}
// A wall clock (as if UTC) as an in-range Date and the ms to add back to a
// result computed on it: past either end of the range it is held 400 years
// (146,097 days, whole weeks) nearer zero. Twin of wallClockAt.
function __wallClockAt(wall) {
  if (wall > __MAX_TIME) return { local: new OrigDate(wall - __FOUR_HUNDRED_YEARS), back: __FOUR_HUNDRED_YEARS };
  if (wall < -__MAX_TIME) return { local: new OrigDate(wall + __FOUR_HUNDRED_YEARS), back: -__FOUR_HUNDRED_YEARS };
  return { local: new OrigDate(wall), back: 0 };
}
// Whether this engine reads a date string as local time, by its own parser's
// rules: the page realm's classifier (src/shared/date-string-zone.ts), embedded
// by source text so page and worker can't disagree.
var __dateStringIsLocal = (${DATE_STRING_IS_LOCAL_SOURCE})();
var __dateGrammar = (${DATE_STRING_GRAMMAR_SOURCE})(OrigDateParse);
var __zonedForm = ${ZONED_FORM_SOURCE};
function __isAmbiguousDateString(str) {
  return __dateStringIsLocal(__dateGrammar, str, __i_stringCharCodeAt);
}

// Real system IANA zone id, resolved via the NATIVE (pre-spoof) resolvedOptions
// so it isn't masked by our own DateTimeFormat override. Read when the payload
// runs, before any worker code ("UTC" if that read fails); a re-check that
// clears it reads it again without a catch, so a failure caches nothing.
var __realTzId = (function () {
  try {
    return __i_call(origResolvedOptions, new OrigDTF()).timeZone;
  } catch (e) {
    return "UTC";
  }
})();
function __getRealTzId() {
  if (__realTzId !== undefined) return __realTzId;
  var id = __i_call(origResolvedOptions, new OrigDTF()).timeZone;
  __realTzId = id;
  return id;
}

// True in Chromium's Engine-level Spoofing, where the engine's zone can change
// under this worker after it cached it (an override that lands later). Baked in
// by the page realm; false on every other path.
var __engineZoneMayChange = __ENGINE_ZONE_MAY_CHANGE__;

function __realOffsetEastFor(date, id) {
  // The engine's own zone, so no failure here is the page's to cause.
  var f = new OrigDTF("en-US", __bare({ timeZone: id, timeZoneName: "shortOffset" }));
  var parts = __i_formatToParts(f, date);
  var tzPart = "GMT";
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].type === "timeZoneName") { tzPart = parts[i].value; break; }
  }
  var off = __parseOffsetEast(tzPart);
  return off === null ? -__i_call(origGTZO, date) : off;
}

// Real system offset (minutes east of UTC) at an instant, at FULL sub-minute
// precision. Must NOT use getTimezoneOffset(): V8 truncates it while the native
// Date constructor keeps the fraction, and mixing the two leaks the dropped
// seconds into the adjustment (the "186.9333 vs 186.4667" Sao_Paulo drift).
// Native getTimezoneOffset is still the check that the cached zone is current:
// it differs by under a minute only through truncation.
function __realOffsetEast(date) {
  var off = __realOffsetEastFor(date, __getRealTzId());
  if (__engineZoneMayChange && __i_mathAbs(off + __i_call(origGTZO, date)) >= 1) {
    __realTzId = undefined;
    off = __realOffsetEastFor(date, __getRealTzId());
  }
  return off;
}

// ms to add to an epoch so a real-zone interpretation becomes a spoofed-zone
// one. Twin of computeEpochAdjustment: the wall clock the string named, from
// the parsed instant at the real offset it was read with (full precision), then
// resolved in the spoofed zone as the constructor's components are.
function __computeEpochAdjustment(parsedDate, source) {
  var east = __realOffsetEast(parsedDate); // minutes, positive = east, full precision
  var parsed = __i_dateGetTime(parsedDate);
  var wall = parsed + east * 60000;
  if (source !== undefined) wall = __wallInRealGap(parsed, wall, east, source);
  return __i_mathRound(__spoofedLocalToUtc(wall) - parsed);
}
// The real zone's offset (minutes east, full precision) at the instant ms,
// taken at the nearer end of the time range past it.
function __realOffsetEastAt(ms) {
  var c = ms > __MAX_TIME ? __MAX_TIME : ms < -__MAX_TIME ? -__MAX_TIME : ms;
  return __realOffsetEastFor(new OrigDate(c), __getRealTzId());
}
// The wall clock a local string named where the real zone skipped it: the
// instant after the gap maps back to a wall clock as much later as the gap is
// wide, and the string after the gap names the same instant. The string's own
// fields read as UTC (__zonedForm) say which of the two it named. Twin of
// wallInRealGap: every local string does the same work, wherever the real
// zone's transitions fall, and only then is the gap decided.
function __wallInRealGap(parsed, wall, east, source) {
  var dayBefore = parsed - 86400000;
  var nativeDayBefore = dayBefore >= -__MAX_TIME ? -__i_call(origGTZO, new OrigDate(dayBefore)) : NaN;
  var nativeNow = -__i_call(origGTZO, new OrigDate(parsed));
  var skipped = east - __realOffsetEastAt(dayBefore);
  var before = __realOffsetEastAt(parsed - (skipped > 0 ? skipped : 0) * 60000);
  var inGap = nativeDayBefore !== nativeNow && skipped > 0 && before < east;
  var other = inGap ? parsed + before * 60000 : wall;
  for (var k = 0; ; k++) {
    var zoned = __zonedForm(source, k, __i_stringCharCodeAt, __i_stringSubstring);
    if (zoned === undefined) return wall;
    if (zoned === "" || __isAmbiguousDateString(zoned)) continue;
    var time = __i_dateGetTime(new OrigDate(zoned));
    if (__i_mathAbs(time - other) < 1) return other;
    if (__i_mathAbs(time - wall) < 1) return wall;
  }
}
// The receiver rule, twin of date-receiver.ts: the captured getTime decides
// whether a value is a Date; only its TypeError (by prototype identity) means
// "not a Date", anything else propagates.
function __receiverTime(self) {
  try {
    return __i_dateGetTime(self);
  } catch (e) {
    if (e !== null && typeof e === "object" && __i_objectGetPrototypeOf(e) === __i_typeErrorProto) {
      return undefined;
    }
    throw e;
  }
}
function __isObject(v) {
  return v !== null && (typeof v === "object" || typeof v === "function");
}
// Twins of date-constructor.ts: a failure GeoSpoof detects itself is raised
// by the native (fail) on a stand-in with the object's prototype.
function __raiseOnStandIn(o, value, fail) {
  var stand = __i_isArray(o) ? [] : __i_create(null);
  __i_objectSetPrototypeOf(stand, __i_objectGetPrototypeOf(o));
  __define(stand, __i_symbolToPrimitive, { value: value, writable: true, enumerable: false, configurable: true });
  fail(stand);
  throw new TypeError("Cannot convert object to primitive value");
}
function __returnsObject() {
  return __i_create(null);
}
// ToPrimitive(o, hint), once: one read of Symbol.toPrimitive, then the page's
// method or the native Date.prototype[Symbol.toPrimitive] (OrdinaryToPrimitive).
function __toPrimitiveOnce(o, hint, fail) {
  var exotic = o[__i_symbolToPrimitive];
  if (exotic !== undefined && exotic !== null) {
    if (typeof exotic !== "function") __raiseOnStandIn(o, exotic, fail);
    var prim = __i_call(exotic, o, hint);
    if (__isObject(prim)) __raiseOnStandIn(o, __returnsObject, fail);
    return prim;
  }
  return __i_call(__i_dateToPrimitive, o, hint === "string" ? "string" : "number");
}
function __failParse(stand) {
  return OrigDateParse(stand);
}
function __failConstruct(stand) {
  return new OrigDate(stand);
}
// ToString(v), once, for Date.parse.
function __parseString(v) {
  if (typeof v === "string") return v;
  var prim = __isObject(v) ? __toPrimitiveOnce(v, "string", __failParse) : v;
  if (typeof prim === "symbol") OrigDateParse(prim);
  return "" + prim;
}
function __spoofedDateParse(input) {
  var str = __parseString(input);
  var epoch = OrigDateParse(str);
  if (__i_globalIsNaN(epoch)) return NaN;
  if (__isAmbiguousDateString(str)) {
    return epoch + __computeEpochAdjustment(new OrigDate(epoch), str);
  }
  return epoch;
}
// The instant whose spoofed wall clock is rawLocal (that wall clock as if it
// were UTC), as ECMA-262's UTC(t) gives it: a wall clock a transition repeats
// means the earlier instant; one it skips is read at the offset before the
// transition. Twin of spoofedLocalToUtc.
function __spoofedLocalToUtc(rawLocal) {
  if (rawLocal !== rawLocal) return NaN;
  var before = __offsetAt(rawLocal - 86400000, 0);
  var after = __offsetAt(rawLocal + 86400000, 0);
  if (before === after) return rawLocal - before * 60000;
  var early = rawLocal - before * 60000;
  var late = rawLocal - after * 60000;
  var earlyHolds = __offsetAt(early, before) === before;
  var lateHolds = __offsetAt(late, after) === after;
  if (lateHolds && !(earlyHolds && early < late)) return late;
  return early;
}

function SpoofedDate() {
  var args = __i_slice(arguments);
  var nt = new.target;
  // Called without new → current time as a string. Native returns a
  // system-zone string; route through the spoofed toString so it matches
  // "new Date().toString()" (CreepJS valid.date consistency).
  if (nt === undefined) {
    return new OrigDate().toString();
  }
  // Construct through new.target so subclassing / Reflect.construct preserve
  // the caller's prototype (native fidelity). For the ordinary new Date() case
  // nt is SpoofedDate, whose prototype IS OrigDate.prototype.
  var construct = function (ctorArgs) {
    return __i_construct(OrigDate, ctorArgs, nt);
  };
  if (args.length === 0) return construct([]);
  if (args.length === 1) {
    var a = args[0];
    if (typeof a === "number") return construct([a]);
    // An object is converted once, as natively: a Date gives its time value,
    // anything else becomes a primitive.
    if (__isObject(a)) {
      var tv = __receiverTime(a);
      if (tv !== undefined) return construct([tv]);
      a = __toPrimitiveOnce(a, "default", __failConstruct);
    }
    if (typeof a === "string") {
      var parsed = new OrigDate(a);
      if (__i_globalIsNaN(__i_dateGetTime(parsed))) return construct([a]);
      if (__isAmbiguousDateString(a)) {
        return construct([__i_dateGetTime(parsed) + __computeEpochAdjustment(parsed, a)]);
      }
      return construct([a]);
    }
    return construct([a]);
  }
  // Multi-argument: the native Date.UTC converts the page's arguments once,
  // in order, and gives the wall clock as if it were UTC; the spoofed zone's
  // offset turns it into the instant.
  return construct([__spoofedLocalToUtc(__i_apply(__i_dateUTC, undefined, args))]);
}

// Native prototype descriptor: non-writable, non-enumerable, non-configurable.
__define(SpoofedDate, "prototype", {
  value: OrigDate.prototype,
  writable: false,
  enumerable: false,
  configurable: false,
});
__define(SpoofedDate, "name", {
  value: "Date",
  configurable: true,
  enumerable: false,
  writable: false,
});
__define(SpoofedDate, "length", {
  value: 7,
  configurable: true,
  enumerable: false,
  writable: false,
});
// Copy the statics in the native own-key order, with the native descriptors,
// putting the parse override at parse's native position: appending it after
// the copied ones put "parse" after "UTC", which no native Date has.
var __dateSkip = { prototype: 1, name: 1, length: 1 };
var __dateParse = __nativeMethod(__spoofedDateParse, "parse", 1);
var __dateStatics = __i_objectGetOwnPropertyNames(OrigDate);
for (var __dsi = 0; __dsi < __dateStatics.length; __dsi++) {
  var __sp = __dateStatics[__dsi];
  if (__dateSkip[__sp]) continue;
  var __spd = __i_objectGetOwnPropertyDescriptor(OrigDate, __sp);
  if (!__spd) continue;
  if (__sp === "parse") __spd.value = __dateParse;
  __define(SpoofedDate, __sp, __spd);
}
try {
  __i_objectSetPrototypeOf(SpoofedDate, Function.prototype);
} catch (e) {
  /* best effort */
}
__register(SpoofedDate, "Date");
__define(OrigDate.prototype, "constructor", {
  value: SpoofedDate,
  configurable: true,
  enumerable: false,
  writable: true,
});
try {
  __define(self, "Date", {
    value: SpoofedDate,
    writable: true,
    configurable: true,
    enumerable: false,
  });
} catch (e) {
  self.Date = SpoofedDate;
}

// --- Date setter overrides (local wall-clock setters) ---
// The getters above read in the spoofed zone; without matching setters,
// "d.setHours(9); d.getHours()" doesn't round-trip (set writes in the real
// zone, get reads in the spoofed zone). Mirror date-setters.ts: each setter is
// the native UTC twin applied to a scratch Date holding the spoofed wall clock
// as if it were UTC (the twin converts the page's arguments once, in order,
// keeps omitted components and does the arithmetic), then the result is
// turned back into an instant in the spoofed zone and committed with the
// native setTime. A receiver that isn't a Date goes to the native, which
// throws before reading an argument; an Invalid Date stays invalid after the
// arguments are converted (setFullYear starts from +0, as the spec says).
// setMilliseconds / setTime / setUTC* are timezone-independent and left native.
var __origSetHours = OrigDate.prototype.setHours;
var __origSetMinutes = OrigDate.prototype.setMinutes;
var __origSetSeconds = OrigDate.prototype.setSeconds;
var __origSetDate = OrigDate.prototype.setDate;
var __origSetMonth = OrigDate.prototype.setMonth;
var __origSetFullYear = OrigDate.prototype.setFullYear;
var __origSetTime = OrigDate.prototype.setTime;
function __makeSetter(native, twin, fromZero) {
  return function () {
    var args = arguments;
    var epoch = __receiverTime(this);
    if (epoch === undefined) return __i_apply(native, this, args);
    if (epoch !== epoch && !fromZero) {
      __i_apply(twin, new OrigDate(NaN), args);
      return NaN;
    }
    var wall = epoch !== epoch ? { local: new OrigDate(0), back: 0 }
      : __wallClockAt(epoch + __spoofedOffsetEast(new OrigDate(epoch), 0) * 60000);
    // setFullYear sets the year absolutely: its result needs no shift back.
    var rawLocal = __i_apply(twin, wall.local, args) + (fromZero ? 0 : wall.back);
    return __i_call(__origSetTime, this, __spoofedLocalToUtc(rawLocal));
  };
}
// Annex B setYear: ToNumber(year) once, by the native setUTCFullYear on a
// mid-year scratch; NaN gives an Invalid Date; 0-99 mean 1900-1999; then the
// year is set absolutely on the spoofed wall clock (+0 for an Invalid Date).
var __origSetYear = OrigDate.prototype.setYear;
var __i_getUTCFullYear = __uncurry(Date.prototype.getUTCFullYear);
function __spoofedSetYear(year) {
  var epoch = __receiverTime(this);
  if (epoch === undefined) return __i_apply(__origSetYear, this, arguments);
  var probe = new OrigDate(962409600000);
  __i_call(__i_setUTCFullYear, probe, year);
  var y = __i_getUTCFullYear(probe);
  if (y !== y) return __i_call(__origSetTime, this, NaN);
  var full = y >= 0 && y <= 99 ? 1900 + y : y;
  var wall = epoch !== epoch ? { local: new OrigDate(0) }
    : __wallClockAt(epoch + __spoofedOffsetEast(new OrigDate(epoch), 0) * 60000);
  var rawLocal = __i_call(__i_setUTCFullYear, wall.local, full);
  return __i_call(__origSetTime, this, __spoofedLocalToUtc(rawLocal));
}
function __installSetter(name, fn, length) {
  OrigDate.prototype[name] = __nativeMethod(fn, name, length);
}
// Native arities: setHours(4) setMinutes(3) setSeconds(2) setDate(1)
// setMonth(2) setFullYear(3).
__installSetter("setHours", __makeSetter(__origSetHours, __i_setUTCHours, false), 4);
__installSetter("setMinutes", __makeSetter(__origSetMinutes, __i_setUTCMinutes, false), 3);
__installSetter("setSeconds", __makeSetter(__origSetSeconds, __i_setUTCSeconds, false), 2);
__installSetter("setDate", __makeSetter(__origSetDate, __i_setUTCDate, false), 1);
__installSetter("setMonth", __makeSetter(__origSetMonth, __i_setUTCMonth, false), 2);
__installSetter("setFullYear", __makeSetter(__origSetFullYear, __i_setUTCFullYear, true), 3);
if (typeof __origSetYear === "function") __installSetter("setYear", __spoofedSetYear, 1);

// --- Temporal.Now override ---
// Temporal.Now.timeZoneId() returns the system zone, and the plain*ISO /
// zonedDateTimeISO methods read the system zone when called with no explicit
// timezone argument — both leak the real timezone inside a worker even when
// Date/Intl are spoofed. Mirror the main-realm temporal.ts overrides: return
// the spoofed identifier for timeZoneId, and substitute it whenever the caller
// passed no explicit zone. The ZonedDateTime offset getters are intentionally
// left untouched — once the zone is spoofed they already derive the correct
// (spoofed) offset. Feature-detected: a no-op on engines without Temporal.
if (typeof Temporal !== "undefined" && Temporal && Temporal.Now) {
  try {
    var __TNow = Temporal.Now;
    var __origTZId = __TNow.timeZoneId.bind(__TNow);
    var __origPDTISO = __TNow.plainDateTimeISO.bind(__TNow);
    var __origPDISO = __TNow.plainDateISO.bind(__TNow);
    var __origPTISO = __TNow.plainTimeISO.bind(__TNow);
    var __origZDTISO = __TNow.zonedDateTimeISO.bind(__TNow);

    var __installNow = function(name, fn) {
      // All Temporal.Now.* methods have native arity 0.
      var wrapped = __nativeMethod(fn, name, 0);
      var d = __i_objectGetOwnPropertyDescriptor(__TNow, name);
      __define(__TNow, name, {
        value: wrapped,
        writable: d ? d.writable : true,
        configurable: d ? d.configurable : true,
        enumerable: d ? d.enumerable : false
      });
    };

    // Keep __origTZId referenced so a future change can delegate to it; the
    // spoofed timeZoneId returns the baked identifier directly.
    void __origTZId;

    __installNow("timeZoneId", function timeZoneId() { return __tz_id; });
    __installNow("plainDateTimeISO", function plainDateTimeISO(tz) {
      return __origPDTISO(tz === undefined ? __tz_id : tz);
    });
    __installNow("plainDateISO", function plainDateISO(tz) {
      return __origPDISO(tz === undefined ? __tz_id : tz);
    });
    __installNow("plainTimeISO", function plainTimeISO(tz) {
      return __origPTISO(tz === undefined ? __tz_id : tz);
    });
    __installNow("zonedDateTimeISO", function zonedDateTimeISO(tz) {
      return __origZDTISO(tz === undefined ? __tz_id : tz);
    });

    // toLocaleString formats in the default zone (Instant) and locale.
    var __patchTemporalFormat = function(name) {
      var proto = Temporal[name] && Temporal[name].prototype;
      var d = proto && __i_objectGetOwnPropertyDescriptor(proto, "toLocaleString");
      if (!d || typeof d.value !== "function") return;
      var native = d.value;
      // The native checks its receiver before it reads locales or options;
      // toJSON makes the same check and reads nothing of the page's.
      var brandDescriptor = __i_objectGetOwnPropertyDescriptor(proto, "toJSON");
      var brand = brandDescriptor && typeof brandDescriptor.value === "function" ? brandDescriptor.value : null;
      var brandError = brand ? __brandErrorProto(brand) : null;
      __define(proto, "toLocaleString", {
        value: __nativeMethod(function toLocaleString() {
          var args = __i_slice(arguments);
          if (brand) {
            try { __i_call(brand, this); }
            catch (e) {
              if (!__isBrandError(e, brandError)) throw e;
              return __i_call(native, this, __i_arg(args, 0), __i_arg(args, 1));
            }
          }
          var options = __i_arg(args, 1);
          if (options === null) return __i_call(native, this, __i_arg(args, 0), null);
          // Locales first, then options (read once): the native's order.
          var loc = __localeOr(__i_arg(args, 0));
          if (name === "Instant") options = __zoned(options, __tz_id).options;
          return __i_call(native, this, loc, options);
        }, "toLocaleString", 0),
        writable: d.writable,
        configurable: d.configurable,
        enumerable: d.enumerable
      });
    };
    var __formatted = ["Instant", "ZonedDateTime", "PlainDateTime", "PlainDate", "PlainTime", "PlainYearMonth", "PlainMonthDay", "Duration"];
    for (var __ti = 0; __ti < __formatted.length; __ti++) __patchTemporalFormat(__formatted[__ti]);
  } catch(e) {
    // Temporal override failed — leave originals in place.
  }
}
`;

/**
 * The locale ("Reported Language") spoofing body for worker scopes.
 *
 * Workers get their own `WorkerNavigator`, their own `Intl` constructors, and
 * their own primitive prototypes, so without this a page can read its real
 * language from inside a Worker even though the main realm reports the spoofed
 * one — and a main-realm/worker mismatch is precisely the kind of internal
 * inconsistency this feature exists to avoid.
 *
 * Independent of the timezone body: either can be emitted without the other.
 * Assumes the masking helpers are in scope and that `__SPOOF_LOCALE__` has been
 * substituted with a `{ tag, languages }` object.
 *
 * Mirrors `content/injected/locale-overrides.ts`: inject the tag into the
 * engine's native implementation and return the engine's own result, so every
 * value ICU derives from the locale stays consistent with the reported tag.
 * `Intl.DateTimeFormat` is handled by the timezone body, which injects the
 * locale alongside the zone in one wrapper.
 */
export const SPOOF_LOCALE_CORE = `
var __locale = __SPOOF_LOCALE__;

if (__locale && __locale.tag) {
  // Publish the tag on the shared hook declared in the masking helpers, so the
  // timezone body's Intl.DateTimeFormat wrapper injects the locale too —
  // regardless of which body was emitted first.
  __spoofLocaleTag = __locale.tag;

  // --- WorkerNavigator.language / .languages ---
  try {
    var __navProto = null;
    if (typeof WorkerNavigator !== "undefined" && WorkerNavigator.prototype) {
      __navProto = WorkerNavigator.prototype;
    } else if (typeof navigator !== "undefined" && navigator) {
      __navProto = __i_objectGetPrototypeOf(navigator);
    }
    if (__navProto) {
      var __installLangGetter = function(name, produce) {
        var d = __i_objectGetOwnPropertyDescriptor(__navProto, name);
        if (!d || typeof d.get !== "function") return;
        var nativeGet = d.get;
        // Concise-method form so the getter has no own "prototype" and no
        // [[Construct]] slot, matching a native accessor.
        var g = {
          get() {
            // The native first, for its receiver check (twin of the page's
            // getters); then the Reported Language, with no fallback to the
            // browser's own after a failure.
            __i_apply(nativeGet, this, []);
            return produce();
          }
        }.get;
        __register(g, "get " + name);
        // toString prints the form the native getter prints: SpiderMonkey and
        // JavaScriptCore print a WebIDL getter without the "get " prefix.
        try {
          var nativeSrc = __i_call(__nativeToString, nativeGet);
          if (__i_stringIndexOf(nativeSrc, "[native code]") !== -1 &&
              __i_stringIndexOf(nativeSrc, "get " + name + "(") === -1) {
            __i_mapSet(__overrideRegistry, g, name);
          }
        } catch (e) {
          // Keep the prefixed form.
        }
        __define(__navProto, name, {
          get: g,
          set: d.set,
          configurable: d.configurable,
          enumerable: d.enumerable
        });
      };
      __installLangGetter("language", function() { return __locale.tag; });
      __installLangGetter("languages", function() {
        // Fresh frozen copy per read so a page can't mutate our state or notice
        // the same array object being handed out twice.
        return __i_objectFreeze(__i_slice(__locale.languages));
      });
    }
  } catch (e) {
    // No WorkerNavigator prototype reachable — leave the natives in place.
  }

  // --- Default locale for the Intl constructors ---
  // DateTimeFormat is deliberately absent: the timezone body's SpoofedDTF
  // injects the locale together with the zone.
  try {
    var __intlLocaleCtors = [
      "NumberFormat",
      "Collator",
      "RelativeTimeFormat",
      "ListFormat",
      "PluralRules",
      "DisplayNames",
      "Segmenter",
      "DurationFormat"
    ];
    for (var __li = 0; __li < __intlLocaleCtors.length; __li++) {
      (function(name) {
        try {
          var Native = Intl[name];
          if (typeof Native !== "function") return; // not on this engine
          var nativeProto = Native.prototype;
          // ECMA-402 lets a page call only these (and DateTimeFormat) without new.
          var callableWithoutNew = name === "NumberFormat" || name === "Collator";
          function SpoofedIntlCtor() {
            // The others throw without new: let the native do it.
            if (!new.target && !callableWithoutNew) return __i_apply(Native, this, []);
            var nt = new.target;
            // Inject only when the caller requested no locale (an empty list,
            // read once; see __snapshotLocales); an explicit request goes to the
            // native as the copy that was read. Nothing is retried: an error
            // from the page's arguments reaches the page as natively.
            var loc = __locales(__i_arg(arguments, 0));
            // Note the injected tag so resolvedOptions() reports it verbatim
            // instead of the engine's per-service truncation.
            // Without new, call the native with the page's this, so
            // NumberFormat's own legacy chaining runs as natively.
            var made = nt
              ? __i_construct(Native, [loc.locales, __i_arg(arguments, 1)], nt)
              : __i_apply(Native, this, [loc.locales, __i_arg(arguments, 1)]);
            return __noteLocale(made, loc.injected);
          }
          __register(SpoofedIntlCtor, name);
          try {
            __define(SpoofedIntlCtor, "length", {
              value: Native.length,
              configurable: true,
              enumerable: false,
              writable: false
            });
          } catch (e) {
            // best effort
          }
          // Keep prototype identity so instanceof and brand checks still pass.
          // Native descriptors for prototype and supportedLocalesOf (a plain
          // assignment made the static enumerable), and
          // prototype.constructor pointing at the override, as natively.
          __define(SpoofedIntlCtor, "prototype", {
            value: nativeProto,
            writable: false,
            enumerable: false,
            configurable: false
          });
          var sloDesc = __i_objectGetOwnPropertyDescriptor(Native, "supportedLocalesOf");
          if (sloDesc) __define(SpoofedIntlCtor, "supportedLocalesOf", sloDesc);
          try {
            var ctorDesc = __i_objectGetOwnPropertyDescriptor(nativeProto, "constructor");
            if (ctorDesc && ctorDesc.value === Native) {
              ctorDesc.value = SpoofedIntlCtor;
              __define(nativeProto, "constructor", ctorDesc);
            }
          } catch (e) {
            // best effort
          }
          Intl[name] = SpoofedIntlCtor;
          // Report the injected tag rather than the engine's per-service
          // truncation of it, so all the Intl constructors agree.
          try {
            var roDesc = __i_objectGetOwnPropertyDescriptor(nativeProto, "resolvedOptions");
            if (roDesc && typeof roDesc.value === "function") {
              var nativeRO = roDesc.value;
              var wrappedRO = __nativeMethod(function resolvedOptions() {
                // Native first and unguarded: on a foreign \`this\` its brand
                // check must throw the genuine error.
                return __applyReportedLocale(this, __i_call(nativeRO, this));
              }, "resolvedOptions", nativeRO.length);
              __define(nativeProto, "resolvedOptions", {
                value: wrappedRO,
                writable: roDesc.writable,
                configurable: roDesc.configurable,
                enumerable: roDesc.enumerable
              });
            }
          } catch (e) {
            // Leave resolvedOptions native for this constructor.
          }
        } catch (e) {
          // Leave this constructor native; the others still install.
        }
      })(__intlLocaleCtors[__li]);
    }
  } catch (e) {
    // Intl unavailable — nothing to do.
  }

  // --- toLocale* / localeCompare on the primitive prototypes ---
  try {
    var __patchWorkerLocaleMethod = function(ctor, name, localesIndex, kind) {
      try {
        if (!ctor || !ctor.prototype) return;
        var d = __i_objectGetOwnPropertyDescriptor(ctor.prototype, name);
        if (!d || typeof d.value !== "function") return;
        var native = d.value;
        // Number and BigInt's toLocaleString check their receiver before they
        // read locales; valueOf makes the same check and reads nothing else.
        var brandDescriptor = kind === "number" ? __i_objectGetOwnPropertyDescriptor(ctor.prototype, "valueOf") : null;
        var brand = brandDescriptor && typeof brandDescriptor.value === "function" ? brandDescriptor.value : null;
        var brandError = brand ? __brandErrorProto(brand) : null;
        var wrapped = __nativeMethod(function() {
          if (brand) {
            try { __i_call(brand, this); }
            catch (e) {
              if (!__isBrandError(e, brandError)) throw e;
              return __i_apply(native, this, __i_slice(arguments));
            }
          }
          var args = __i_slice(arguments);
          var locales = __i_arg(args, localesIndex);
          // Array.prototype.toLocaleString hands a given list to each element's
          // own toLocaleString, which reads it itself.
          if (kind === "array" && locales !== undefined) return __i_apply(native, this, args);
          while (args.length <= localesIndex) __i_push(args, undefined);
          var receiver = this;
          if (kind === "string") {
            // The native converts this (and localeCompare its first argument)
            // to a string before it reads locales, and throws here first.
            if (this === undefined || this === null || typeof this === "symbol") {
              return __i_apply(native, this, __i_slice(arguments));
            }
            receiver = __i_globalString(this);
            if (localesIndex === 1) {
              if (typeof args[0] === "symbol") return __i_apply(native, receiver, __i_slice(arguments));
              args[0] = __i_globalString(args[0]);
            }
          }
          // Read once; an empty list is the Reported Language. Nothing is
          // retried: an error from the page's arguments reaches the page.
          args[localesIndex] = __localeOr(locales);
          return __i_apply(native, receiver, args);
        }, name, native.length);
        __define(ctor.prototype, name, {
          value: wrapped,
          writable: d.writable,
          configurable: d.configurable,
          enumerable: d.enumerable
        });
      } catch (e) {
        // Leave this method native.
      }
    };
    // \`locales\` is argument 0 everywhere except localeCompare, which takes the
    // string to compare against first.
    if (typeof Number !== "undefined") __patchWorkerLocaleMethod(Number, "toLocaleString", 0, "number");
    if (typeof BigInt !== "undefined") __patchWorkerLocaleMethod(BigInt, "toLocaleString", 0, "number");
    if (typeof Array !== "undefined") __patchWorkerLocaleMethod(Array, "toLocaleString", 0, "array");
    if (typeof String !== "undefined") {
      __patchWorkerLocaleMethod(String, "localeCompare", 1, "string");
      // Locale-sensitive case mapping genuinely differs by locale (Turkish
      // dotless i), so leaving these native would contradict the reported tag.
      __patchWorkerLocaleMethod(String, "toLocaleUpperCase", 0, "string");
      __patchWorkerLocaleMethod(String, "toLocaleLowerCase", 0, "string");
    }
  } catch (e) {
    // Leave the primitives native.
  }
}
`;

/**
 * The core timezone spoofing payload (masking helpers + timezone body), with
 * the `__SPOOF_TZ_ID__`, `__NATIVE_FRACTIONAL_OFFSET__` and
 * `__ENGINE_ZONE_MAY_CHANGE__` placeholders still in place. Callers build
 * through {@link buildWorkerSpoofCore}, which substitutes them.
 */
export const SPOOF_CORE = `${SPOOF_MASK_HELPERS}\n${SPOOF_TZ_BODY}`;

/**
 * Build a minimal standalone payload suitable for prepending to a worker
 * script response. Wraps the spoofing core in an IIFE so it doesn't leak
 * its `var` declarations into the worker's global scope.
 *
 * Returns an empty string when neither `identifier` nor `locale` is set —
 * callers should treat that as "don't modify the response."
 *
 * `fractionalOffset` is the page engine's `getTimezoneOffset` precision, and
 * `engineZoneMayChange` whether its zone can change under the worker (see
 * {@link buildWorkerSpoofCore}).
 */
export function buildStandaloneWorkerPayload(
  identifier: string | null | undefined,
  locale: SpoofedLocalePayload | null | undefined,
  fractionalOffset: boolean,
  engineZoneMayChange: boolean
): string {
  const core = buildWorkerSpoofCore(identifier, locale, fractionalOffset, engineZoneMayChange);
  if (!core) return "";
  return `(function(){\n"use strict";\n${core}\n})();\n`;
}

/**
 * Assemble the spoofing core for a worker scope: masking helpers, plus whichever
 * of the timezone and locale bodies apply, with their placeholders substituted.
 *
 * Returns an empty string when neither axis is active — callers treat that as
 * "don't modify the worker."
 *
 * Both worker paths (the injected constructor wrapper and the Firefox response
 * filter) go through here so a worker caught by either sees an identical core.
 * Either axis alone is sufficient: a user can spoof a locale with no location
 * (hence no timezone), or a timezone with no locale.
 *
 * `fractionalOffset` is baked into the timezone body as a literal: true when the
 * engine's native `getTimezoneOffset` keeps the seconds of a pre-standard-time
 * offset, false when it truncates them. It is required, not defaulted, so a
 * caller can't silently pick an answer that disagrees with the page realm.
 *
 * `engineZoneMayChange` is baked in the same way: true when the page realm is in
 * Chromium's Engine-level Spoofing, where the engine's own zone can change under
 * the worker after it cached it, so the worker re-checks its cached real zone.
 * Required for the same reason; false on the Firefox network path.
 */
export function buildWorkerSpoofCore(
  identifier: string | null | undefined,
  locale: SpoofedLocalePayload | null | undefined,
  fractionalOffset: boolean,
  engineZoneMayChange: boolean
): string {
  if (!identifier && !locale) return "";

  // Masking helpers first — both bodies depend on them, and the helpers declare
  // the `__localeOr` hook the timezone body's DateTimeFormat wrapper consults.
  //
  // Built by string concatenation, not an array: the injected script's worker
  // relay calls this at its settings flush, after page scripts may have
  // replaced `Array.prototype.push` / `join`, and such a hook would receive
  // the payload being built. String `+` calls no page-patchable method. The
  // output is the same string the `[...].join("\n")` form produced.
  let out = SPOOF_MASK_HELPERS;

  // Callback form throughout so any `$`-backreference patterns in the
  // substituted JSON (unlikely for real IANA IDs / BCP47 tags but possible for
  // user input) are passed through literally.
  if (identifier) {
    const idJson = JSONStringify(identifier);
    // The fixed literal goes in first, so nothing inside the identifier can be
    // mistaken for its placeholder.
    const fractionalLiteral = fractionalOffset === true ? "true" : "false";
    const engineLiteral = engineZoneMayChange === true ? "true" : "false";
    out +=
      "\n" +
      stringReplace(
        stringReplace(
          stringReplace(SPOOF_TZ_BODY, "__NATIVE_FRACTIONAL_OFFSET__", () => fractionalLiteral),
          "__ENGINE_ZONE_MAY_CHANGE__",
          () => engineLiteral
        ),
        "__SPOOF_TZ_ID__",
        () => idJson
      );
  }
  if (locale) {
    const localeJson = bareJSON(locale);
    out += "\n" + stringReplace(SPOOF_LOCALE_CORE, "__SPOOF_LOCALE__", () => localeJson);
  }

  return out;
}
