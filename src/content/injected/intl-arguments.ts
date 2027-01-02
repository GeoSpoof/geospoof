/**
 * The page's arguments to an Intl formatter, read once.
 *
 * A wrapper that decides from the page's `options` or `locales` and then hands
 * the same object to the native gets two reads of each value it inspected: its
 * own and the browser's. A getter, a Proxy or a prototype the page controls can
 * answer differently each time, so the decision and the native's behaviour
 * could disagree. {@link zonedOptions} reads the `timeZone` option once and
 * {@link snapshotLocales} reads the locale list once; each gives the native a
 * copy holding what was read, so the browser works with exactly what the
 * wrapper decided on.
 *
 * The worker payload has twins, `__zoned` and `__snapshotLocales` in
 * `src/shared/worker-payload.ts`. Keep them in step.
 */
import { receiverTimeValue } from "./date-receiver";
import {
  ArrayIsArray,
  IntlGetCanonicalLocales,
  MathFloor,
  MathMin,
  NativeObject,
  ObjectCreate,
  ObjectDefineProperty,
  arrayPush,
  intlLocaleBaseName,
} from "@/shared/intrinsics";

/** The options to hand the native, and the zone the page asked for, if any. */
export interface ZonedOptions {
  /** A copy of the page's options whose own `timeZone` is the value read. */
  options: Intl.DateTimeFormatOptions;
  /**
   * The page's `timeZone` converted to a string once, as the native would, or
   * `undefined` when the page gave none (absent or `undefined`). `null` becomes
   * `"null"`, as natively, so the native throws its own RangeError for it. A
   * symbol is kept as it is, so the native throws its own TypeError for it.
   */
  explicit: string | symbol | undefined;
}

/**
 * A new object inheriting from `prototype` whose own `timeZone` is `value`.
 * The descriptor goes through the captured `ObjectDefineProperty`, which reads
 * only its own fields, so nothing the page puts on `Object.prototype` (a `get`,
 * say) is read as part of it.
 *
 * The native reads the inherited options with the copy as `this`, so a page
 * getter for an option read before `timeZone` receives the copy. `timeZone`
 * is therefore non-writable and non-configurable: nothing the page runs during
 * the conversion can assign or redefine it.
 */
function withTimeZone(prototype: object | null, value: unknown): Intl.DateTimeFormatOptions {
  const copy = ObjectCreate(prototype) as Intl.DateTimeFormatOptions;
  ObjectDefineProperty(copy, "timeZone", {
    value,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  return copy;
}

/**
 * Read the `timeZone` of the page's `options` once and build the options the
 * native gets: the spoofed `zone` when the page gave none, otherwise the
 * page's zone as read.
 *
 * - `undefined` options become a null-prototype `{ timeZone: zone }`, as the
 *   native starts from an empty object for them.
 * - Anything else but `null` goes through `Object()`, as the native's
 *   ToObject does, so strings, numbers and functions are options objects too.
 *   The copy inherits from that object, so every other option, inherited ones
 *   included, is read by the native once, from the page's object.
 * - `null` must not reach this function: the native throws for it, and the
 *   callers pass it through untouched.
 *
 * Conversion of an object zone runs the page's `toString` once here instead
 * of in the native; an error it throws leaves through the caller's wrapper,
 * which scrubs our frames as for any native error.
 */
export function zonedOptions(options: unknown, zone: string): ZonedOptions {
  if (options === undefined) {
    return {
      options: withTimeZone(null, zone),
      explicit: undefined,
    };
  }
  const target = NativeObject(options) as { timeZone?: unknown };
  const value = target.timeZone;
  // Only `undefined` is absent, as natively: `null` (and `document.all`) are
  // converted below and the native judges the string.
  if (value === undefined) {
    return {
      options: withTimeZone(target, zone),
      explicit: undefined,
    };
  }
  // A template literal is ToString with no built-in function's frame in an
  // error's stack, which `String(value)` would add.
  const explicit =
    typeof value === "string" || typeof value === "symbol" ? value : `${value as string}`;
  return {
    options: withTimeZone(target, explicit),
    explicit,
  };
}

/** What a locale-taking call asked for, read once. */
export interface LocalesSnapshot {
  /**
   * The value to hand the native in place of the page's: the page's own value
   * when reading it runs no page code (`undefined`, a string, `null`, an
   * `Intl.Locale`), otherwise a fresh array of the elements read.
   */
  locales: unknown;
  /** Whether the list is empty, which natively selects the default locale. */
  isDefault: boolean;
}

/**
 * Whether `value` is an `Intl.Locale`, by its internal slot rather than its
 * `Symbol.toStringTag`, which any object can claim. The captured getter throws
 * for anything else, Proxies included, as the native's check fails for them.
 */
export function isIntlLocale(value: object): boolean {
  if (intlLocaleBaseName === undefined) return false;
  // Inside the try: Array.isArray throws for a revoked Proxy, and the native's
  // own error for one comes from reading it, after this check.
  try {
    if (ArrayIsArray(value)) return false;
    intlLocaleBaseName(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the page's `locales` argument once, as ECMA-402 CanonicalizeLocaleList
 * reads it, and return what to hand the native instead.
 *
 * - `undefined` is the default request.
 * - A string, `null` (the native throws for it) or an `Intl.Locale` is one
 *   value the native reads without running page code, so it goes as it is.
 * - Anything else goes through `Object()`, as the native's ToObject: `length`
 *   is read once and converted as ToLength does, then each index is tested
 *   with `in` and, when present, read once. Strings and `Intl.Locale`s are
 *   kept; other objects are converted to a string once (their `toString`
 *   runs here instead of in the native); any other value is kept, so the
 *   native throws its own TypeError for it. Reading stops after that value or
 *   after a tag the native rejects, as the native's does. The elements go
 *   into a fresh array, so the native reads nothing the page can change. An
 *   empty list is the default request: a number or a boolean has no
 *   `length`, and natively asks for the default locale too.
 *
 * An error from a page getter or conversion propagates, as it would from the
 * native's read; the caller's wrapper scrubs our frames.
 */
export function snapshotLocales(locales: unknown): LocalesSnapshot {
  if (locales === undefined) return { locales, isDefault: true };
  if (
    typeof locales === "string" ||
    locales === null ||
    (typeof locales === "object" && isIntlLocale(locales))
  ) {
    return { locales, isDefault: false };
  }
  const list = NativeObject(locales) as Record<number | "length", unknown>;
  const length = toLength(list.length);
  const copy: unknown[] = [];
  for (let k = 0; k < length; k++) {
    if (!(k in list)) continue;
    const value = list[k];
    const isObject = (typeof value === "object" && value !== null) || typeof value === "function";
    if (!isObject && typeof value !== "string") {
      // The native throws its TypeError here and reads no further element.
      arrayPush(copy, value);
      break;
    }
    const element = isObject && !isIntlLocale(value) ? `${value as unknown as string}` : value;
    arrayPush(copy, element);
    // Nor does it read past a tag it rejects, so neither do we.
    if (k + 1 < length && typeof element === "string" && !isWellFormedTag(element)) break;
  }
  return { locales: copy, isDefault: copy.length === 0 };
}

/** Whether the native accepts `tag` as a language tag (it throws RangeError if not). */
function isWellFormedTag(tag: string): boolean {
  if (IntlGetCanonicalLocales === undefined) return true;
  try {
    IntlGetCanonicalLocales(tag);
    return true;
  } catch {
    return false;
  }
}

/** ECMA-262 ToLength: ToNumber (which throws for a BigInt or a symbol), then clamp. */
function toLength(value: unknown): number {
  const number = +(value as number);
  if (!(number > 0)) return 0;
  return MathMin(MathFloor(number), 9007199254740991);
}

/**
 * Whether `Date.prototype.toLocale*` reads none of its arguments for this
 * receiver. The native checks its receiver first (a TypeError for anything
 * but a Date) and returns "Invalid Date" for a NaN time without reading
 * locales or options, so the wrappers hand those calls the page's arguments
 * untouched and none of the page's getters runs.
 */
export function dateReadsNoArguments(receiver: unknown): boolean {
  // Only the captured getTime's TypeError means "not a Date"; anything else
  // (the stack, for one) propagates.
  const time = receiverTimeValue(receiver);
  return time === undefined || time !== time;
}
