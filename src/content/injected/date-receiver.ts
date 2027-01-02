/**
 * The receiver rule every Date override applies first.
 *
 * The captured `getTime` decides whether `this` is a Date. Only the
 * `TypeError` it throws for a receiver that isn't one means "not a Date"; the
 * caller then hands the realm's native method the page's arguments, and the
 * native throws its own `TypeError` before it reads any of them. Any other
 * error (a stack overflow, for one) propagates.
 *
 * The `TypeError` is recognised by prototype identity, captured at load: an
 * `instanceof` would run a `Symbol.hasInstance` the page can define on
 * `TypeError`, and a `TypeError` the page constructs elsewhere never reaches
 * this `catch`.
 */
import {
  ObjectCreate,
  ObjectGetPrototypeOf,
  TypeErrorPrototype,
  dateGetTime,
  nativeCall,
} from "@/shared/intrinsics";

/** `this`'s time value (`NaN` for an Invalid Date), or `undefined` when it isn't a Date. */
export function receiverTimeValue(self: unknown): number | undefined {
  try {
    return dateGetTime(self);
  } catch (e) {
    if (e !== null && typeof e === "object" && ObjectGetPrototypeOf(e) === TypeErrorPrototype) {
      return undefined;
    }
    throw e;
  }
}

/**
 * Whether `self` isn't a Date: every `Date.prototype` method GeoSpoof
 * replaces then throws before it reads an argument (installOverride's
 * `rejects`).
 */
export function notADate(self: unknown): boolean {
  return receiverTimeValue(self) === undefined;
}
/**
 * The prototype of the error `brand` throws for a receiver that can't be its
 * own (an object with no prototype), read once when an override is
 * installed. A brand method is the realm's own, so in a frame this is the
 * frame's `TypeError.prototype`. Null when `brand` doesn't throw for it.
 */
export function brandErrorPrototype(brand: (this: unknown) => unknown): object | null {
  try {
    nativeCall(brand, ObjectCreate(null));
  } catch (e) {
    return e !== null && typeof e === "object" ? (ObjectGetPrototypeOf(e) as object | null) : null;
  }
  return null;
}

/** Whether `e` is the brand check's error (see {@link brandErrorPrototype}). */
export function isBrandError(e: unknown, proto: object | null): boolean {
  return proto !== null && e !== null && typeof e === "object" && ObjectGetPrototypeOf(e) === proto;
}
