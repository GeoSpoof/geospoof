/**
 * Date setter overrides.
 *
 * The component getters (`getHours`, `getMinutes`, `getDate`, ...) all
 * re-derive their result in the spoofed zone. Without matching setter
 * overrides, the pair is inconsistent: `setHours(H)` writes to the
 * underlying epoch as if `H` were in the real system zone, but
 * `getHours()` reads it back in the spoofed zone — the result of the
 * read disagrees with the value just written.
 *
 * This module overrides `setHours`, `setMinutes`, `setSeconds`,
 * `setDate`, `setMonth`, and `setFullYear` to interpret their
 * arguments in the spoofed zone, so set/get round-trips agree.
 *
 * Each override is the realm's own UTC twin (`setUTCHours` for `setHours`,
 * and so on) applied to a scratch Date that holds the spoofed wall clock as
 * if it were UTC, followed by the conversion of the result back to an
 * instant in the spoofed zone. The twin converts the page's arguments once,
 * in the native's order, with the native's errors and realm; it keeps the
 * components the caller omitted and converts a present `null` or
 * `undefined` as the native does; and it does the MakeTime/MakeDay
 * arithmetic, years 0-99 included, literally. The order is the native's:
 *   1. spoofing off: the realm's native setter;
 *   2. a receiver that isn't a Date: the realm's native setter, which throws
 *      before reading any argument;
 *   3. the arguments, converted once by the twin;
 *   4. an Invalid Date stays invalid (`setFullYear` starts from +0, as the
 *      spec's `t = +0` says).
 * Nothing is retried with the page's arguments after a failure.
 *
 * `setMilliseconds` is timezone-independent, so we don't override it.
 * `setTime` is an absolute UTC epoch write with no timezone interpretation;
 * it's also left native.
 *
 * Exposes two entry points:
 *   - `installDateSetterOverrides()` — installs on the top-level
 *     `Date.prototype` using the originals captured in `state.ts`.
 *   - `installDateSetterOverridesOn(proto, originals)` — installs on an
 *     arbitrary `Date.prototype` using a caller-supplied originals bag.
 *     Called by the iframe patcher against each same-origin iframe's
 *     Date.prototype so the iframe-realm setters match the top-level
 *     semantics.
 *
 * DST safety: the spoofed-offset estimate is refined against the final
 * UTC instant (`spoofedLocalToUtc` in `timezone-helpers.ts`).
 */
import { nativeApply, nativeCall } from "@/shared/intrinsics";
import {
  spoofingEnabled,
  timezoneData,
  OriginalDate,
  originalSetHours,
  originalSetMinutes,
  originalSetSeconds,
  originalSetDate,
  originalSetMonth,
  originalSetFullYear,
  originalSetTime,
  originalSetUTCHours,
  originalSetUTCMinutes,
  originalSetUTCSeconds,
  originalSetUTCDate,
  originalSetUTCMonth,
  originalSetUTCFullYear,
} from "./state";
import { installOverride } from "./function-masking";
import { getIntlBasedOffset, spoofedLocalToUtc } from "./timezone-helpers";
import { receiverTimeValue } from "./date-receiver";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

type Setter = (this: Date, ...args: unknown[]) => number;

/**
 * Bag of original `Date.prototype` setter references for a single realm.
 *
 * The local setters are what the override hands the page's call to when
 * spoofing is off or the receiver isn't a Date. The UTC twins convert the
 * page's arguments and do the arithmetic, so their errors are that realm's.
 * `setTime` commits the computed instant.
 */
export interface DateSetterOriginals {
  setHours: Setter;
  setMinutes: Setter;
  setSeconds: Setter;
  setDate: Setter;
  setMonth: Setter;
  setFullYear: Setter;
  setTime: (this: Date, epoch: number) => number;
  setUTCHours: Setter;
  setUTCMinutes: Setter;
  setUTCSeconds: Setter;
  setUTCDate: Setter;
  setUTCMonth: Setter;
  setUTCFullYear: Setter;
}

/** The setters, each with its UTC twin and its native `length`. */
const TWINS: ReadonlyArray<
  readonly [
    "setHours" | "setMinutes" | "setSeconds" | "setDate" | "setMonth" | "setFullYear",
    keyof DateSetterOriginals,
    number,
  ]
> = [
  ["setHours", "setUTCHours", 4],
  ["setMinutes", "setUTCMinutes", 3],
  ["setSeconds", "setUTCSeconds", 2],
  ["setDate", "setUTCDate", 1],
  ["setMonth", "setUTCMonth", 2],
  ["setFullYear", "setUTCFullYear", 3],
];

/** The spoofed wall clock of `epoch`, as if it were UTC. */
function wallClock(epoch: number, timezoneId: string, fallbackOffset: number): number {
  return epoch + getIntlBasedOffset(new OriginalDate(epoch), timezoneId, fallbackOffset) * 60000;
}

function installSetter(
  proto: object,
  name: string,
  native: Setter,
  utcTwin: Setter,
  setTime: (this: Date, epoch: number) => number,
  length: number
): void {
  const fromZero = name === "setFullYear";
  installOverride(
    proto,
    name,
    function (this: Date): number {
      // eslint-disable-next-line prefer-rest-params
      const args = arguments as unknown as unknown[];
      const zone = timezoneData;
      if (!spoofingEnabled || !zone) return nativeApply(native, this, args);
      const epoch = receiverTimeValue(this);
      if (epoch === undefined) return nativeApply(native, this, args);
      if (epoch !== epoch && !fromZero) {
        // The native converts every argument, then answers NaN.
        nativeApply(utcTwin, new OriginalDate(NaN), args);
        return NaN;
      }
      const local = epoch !== epoch ? 0 : wallClock(epoch, zone.identifier, zone.offset);
      const rawLocal = nativeApply(utcTwin, new OriginalDate(local), args);
      const next = spoofedLocalToUtc(rawLocal, zone.identifier, zone.offset);
      logger.trace(name + ": spoofed write", { from: epoch, to: next });
      return nativeCall(setTime, this, next);
    },
    length
  );
}

/**
 * Install Date setter overrides on the supplied `Date.prototype`.
 *
 * Shared by `installDateSetterOverrides()` (top level) and the iframe
 * patcher (per iframe realm).
 */
export function installDateSetterOverridesOn(proto: object, originals: DateSetterOriginals): void {
  for (let i = 0; i < TWINS.length; i++) {
    const twin = TWINS[i];
    const name = twin[0];
    try {
      installSetter(
        proto,
        name,
        originals[name],
        originals[twin[1]] as Setter,
        originals.setTime,
        twin[2]
      );
    } catch (error) {
      logger.error("Failed to override Date." + name + ":", error);
    }
  }
}

/**
 * Install Date setter overrides on the top-level `Date.prototype`.
 *
 * Convenience wrapper for the top-level realm — uses the originals
 * captured at module load in `state.ts`.
 */
export function installDateSetterOverrides(): void {
  installDateSetterOverridesOn(Date.prototype, {
    setHours: originalSetHours as Setter,
    setMinutes: originalSetMinutes as Setter,
    setSeconds: originalSetSeconds as Setter,
    setDate: originalSetDate as Setter,
    setMonth: originalSetMonth as Setter,
    setFullYear: originalSetFullYear as Setter,
    setTime: originalSetTime,
    setUTCHours: originalSetUTCHours as Setter,
    setUTCMinutes: originalSetUTCMinutes as Setter,
    setUTCSeconds: originalSetUTCSeconds as Setter,
    setUTCDate: originalSetUTCDate as Setter,
    setUTCMonth: originalSetUTCMonth as Setter,
    setUTCFullYear: originalSetUTCFullYear as Setter,
  });
}
