/**
 * The page's arguments to a date formatter, read once.
 *
 * A wrapper that decides from the page's `options` object and then hands the
 * same object to the native gets two reads of each value it inspected: its own
 * and the browser's. A getter, a Proxy or a prototype the page controls can
 * answer differently each time, so the decision and the native's behaviour
 * could disagree. {@link zonedOptions} reads the `timeZone` option once and
 * gives the native a copy that carries the value read, so the browser formats
 * with exactly what the wrapper decided on.
 *
 * The worker payload has a twin, `__zoned` in `src/shared/worker-payload.ts`.
 * Keep the two in step.
 */

import { NativeObject, ObjectCreate, ObjectDefineProperty, dateGetTime } from "@/shared/intrinsics";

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

/**
 * Whether `Date.prototype.toLocale*` reads none of its arguments for this
 * receiver. The native checks its receiver first (a TypeError for anything
 * but a Date) and returns "Invalid Date" for a NaN time without reading
 * locales or options, so the wrappers hand those calls the page's arguments
 * untouched and none of the page's getters runs.
 */
export function dateReadsNoArguments(receiver: unknown): boolean {
  let time: number;
  try {
    time = dateGetTime(receiver);
  } catch {
    return true;
  }
  return time !== time;
}
