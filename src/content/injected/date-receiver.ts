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
import { ObjectGetPrototypeOf, TypeErrorPrototype, dateGetTime } from "@/shared/intrinsics";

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
