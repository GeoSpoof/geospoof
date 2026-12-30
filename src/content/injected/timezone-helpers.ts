/**
 * Pure/near-pure timezone utility functions.
 * No side effects on global objects — uses OriginalDateTimeFormat from state
 * to avoid self-interference with the spoofed DateTimeFormat constructor.
 */

import {
  DateUTC,
  MathAbs,
  MathFloor,
  MathRound,
  MathTrunc,
  NativeIsNaN,
  NativeParseInt,
  NativeString,
  NumberIsFinite,
  arrayFind,
  bareObject,
  dateGetTime,
  dateSetUTCFullYear,
  dateTimeFormatFormatToParts,
  nativeCall,
  stringCharCodeAt,
  stringMatch,
  stringPadStart,
  stringSubstring,
  NativeMap,
  mapGet,
  mapSet,
} from "@/shared/intrinsics";
import { dateStringGrammar, makeDateStringIsLocal, zonedForm } from "@/shared/date-string-zone";
import { makeZoneNamer, type ZoneNamer } from "@/shared/zone-name";
import type { TimezoneData } from "./types";
import {
  OriginalDate,
  OriginalDateParse,
  OriginalDateTimeFormat,
  originalGetTimezoneOffset,
  originalResolvedOptions,
} from "./state";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * Resolve the REAL system IANA timezone id via the native (pre-override)
 * Intl.DateTimeFormat, cached for the lifetime of the realm. Used to compute the
 * real system offset at full sub-minute precision (see computeEpochAdjustment),
 * independent of the spoofed timezone.
 *
 * Read when the module loads, before any page code, with "UTC" if that read
 * fails; so no page call decides it. "Real" means the zone the engine itself
 * uses for local time, which can change under the realm (see
 * `computeEpochAdjustment`); the re-check there clears it and it is read
 * again, inside the page's call and without a catch, so a failure propagates
 * and leaves nothing cached.
 */
let _realTimeZoneId: string | undefined = ((): string => {
  try {
    return nativeCall(originalResolvedOptions, new OriginalDateTimeFormat()).timeZone;
  } catch {
    return "UTC";
  }
})();
function getRealTimeZoneId(): string {
  if (_realTimeZoneId !== undefined) return _realTimeZoneId;
  const id = nativeCall(originalResolvedOptions, new OriginalDateTimeFormat()).timeZone;
  _realTimeZoneId = id;
  return id;
}

/**
 * Whether this realm's engine already reports `id` as its own zone: the native
 * default `DateTimeFormat` resolves to the same zone as one built for `id`.
 * Both sides go through the engine's own canonicalization, so an alias
 * (`Asia/Calcutta` / `Asia/Kolkata`) compares equal. In Engine-level Spoofing a
 * realm where this holds keeps native Date/Intl; one where it doesn't (a
 * cross-site iframe in its own process, an override that hasn't landed)
 * installs the injected overrides. False on any error.
 */
export function engineReportsZone(id: string): boolean {
  try {
    const own = nativeCall(originalResolvedOptions, new OriginalDateTimeFormat()).timeZone;
    const wanted = nativeCall(
      originalResolvedOptions,
      new OriginalDateTimeFormat("en-US", bareObject({ timeZone: id }))
    ).timeZone;
    return own === wanted;
  } catch {
    return false;
  }
}

/**
 * `tz` when this engine can format in its zone, otherwise the `Etc/GMT` zone
 * nearest its offset (whole hours by `MathRound`, so -210 is `Etc/GMT+3`,
 * clamped to -12…+14, no DST). Decided when settings are applied, never
 * inside a page's call, so every override has a zone it can use. The
 * background makes the same decision for everything it sends
 * (`src/background/engine-zone.ts`); this covers settings that reach the page
 * another way.
 */
export function zoneThisEngineHas(tz: TimezoneData): TimezoneData {
  try {
    void new OriginalDateTimeFormat("en-US", bareObject({ timeZone: tz.identifier }));
    return tz;
  } catch {
    let hours = MathRound(tz.offset / 60);
    if (!(hours <= 14)) hours = 14;
    if (hours < -12) hours = -12;
    const identifier =
      hours === 0 ? "Etc/GMT" : hours > 0 ? `Etc/GMT-${hours}` : `Etc/GMT+${-hours}`;
    logger.error("Time zone not available in this browser; using", identifier);
    return { identifier, offset: hours * 60, dstOffset: 0 };
  }
}

/** Validate that an unknown value conforms to the TimezoneData interface. */
export function validateTimezoneData(tz: unknown): tz is TimezoneData {
  if (!tz || typeof tz !== "object") {
    return false;
  }

  const t = tz as Partial<TimezoneData>;

  if (typeof t.identifier !== "string" || t.identifier.length === 0) {
    logger.error("Invalid timezone identifier:", t.identifier);
    return false;
  }

  if (typeof t.offset !== "number" || !NumberIsFinite(t.offset)) {
    logger.error("Invalid timezone offset:", t.offset);
    return false;
  }

  if (typeof t.dstOffset !== "number" || !NumberIsFinite(t.dstOffset)) {
    logger.error("Invalid timezone dstOffset:", t.dstOffset);
    return false;
  }

  return true;
}

/** Resolved date/time components from native `formatToParts` for a spoofed timezone. */
export interface ResolvedDateParts {
  year: number; // Full year (e.g., 1879, 2025)
  month: number; // 1-indexed (1=January)
  day: number; // Day of month (1-31)
  weekday: string; // Short weekday name ("Sun", "Mon", ...)
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

/** Map short weekday names from formatToParts to numeric 0-6 (0=Sunday). */
export const WEEKDAY_TO_NUMBER: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

// ── Formatters ───────────────────────────────────────────────────────
// Building an Intl.DateTimeFormat costs tens of times more than using one, and
// code like a calendar asks for thousands of offsets, so one is kept per zone.
const partsFormatters = new NativeMap<string, Intl.DateTimeFormat>();
const offsetFormatters = new NativeMap<string, Intl.DateTimeFormat>();
const longNameFormatters = new NativeMap<string, Intl.DateTimeFormat>();

function formatterFor(
  cache: Map<string, Intl.DateTimeFormat>,
  timezoneId: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  let formatter = mapGet(cache, timezoneId);
  if (!formatter) {
    // Off Object.prototype before the write: an assignment to an object that
    // inherits from it runs a page setter for `timeZone`.
    const bare = bareObject(options);
    bare.timeZone = timezoneId;
    // Throws for a zone the engine doesn't have, so nothing bad is kept.
    formatter = new OriginalDateTimeFormat("en-US", bare);
    mapSet(cache, timezoneId, formatter);
  }
  return formatter;
}

// ── Single-entry cache for resolvePartsForDate ───────────────────────
let _partsCacheEpoch = NaN;
let _partsCacheTz = "";
let _partsCacheValue: ResolvedDateParts | undefined;

/**
 * Resolve date/time components via native `formatToParts` for the given
 * date and IANA timezone. Returns `undefined` for invalid dates (NaN epoch)
 * so callers can fall back to original methods.
 *
 * Uses a single-entry cache keyed by (epoch-ms, timezone-id) — optimal for
 * the dominant pattern of multiple getters called on the same Date instance.
 */
export function resolvePartsForDate(date: Date, timezoneId: string): ResolvedDateParts | undefined {
  const epoch = dateGetTime(date);
  if (NativeIsNaN(epoch)) return undefined;

  if (epoch === _partsCacheEpoch && timezoneId === _partsCacheTz) {
    logger.trace("resolvePartsForDate: cache hit", timezoneId);
    return _partsCacheValue;
  }

  const fmt = formatterFor(partsFormatters, timezoneId, {
    era: "short",
    weekday: "short",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hour12: false,
  });

  const parts = dateTimeFormatFormatToParts(fmt, date);

  let year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0,
    second = 0;
  let weekday = "";
  // en-US Gregorian eras are "AD" and "BC"; the year before 1 AD is 1 BC.
  let beforeCommonEra = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    switch (p.type) {
      case "year":
        year = NativeParseInt(p.value, 10);
        break;
      case "month":
        month = NativeParseInt(p.value, 10);
        break;
      case "day":
        day = NativeParseInt(p.value, 10);
        break;
      case "weekday":
        weekday = p.value;
        break;
      case "era":
        beforeCommonEra = p.value === "BC";
        break;
      case "hour":
        hour = NativeParseInt(p.value, 10);
        break;
      case "minute":
        minute = NativeParseInt(p.value, 10);
        break;
      case "second":
        second = NativeParseInt(p.value, 10);
        break;
    }
  }

  // hour12:false with en-US can produce "24" for midnight — normalize to 0
  if (hour === 24) hour = 0;
  // Astronomical numbering, as Date's own getters count: 1 BC is year 0.
  if (beforeCommonEra) year = 1 - year;
  const result: ResolvedDateParts = { year, month, day, weekday, hour, minute, second };

  logger.trace("resolvePartsForDate:", epoch, timezoneId, year, month, day, hour, minute, second);

  _partsCacheEpoch = epoch;
  _partsCacheTz = timezoneId;
  _partsCacheValue = result;

  return result;
}
/**
 * Derive the UTC offset (in minutes, positive = east of UTC) for a given date
 * and IANA timezone using the same `formatToParts` path that the component
 * getters use. This ensures `getTimezoneOffset` and `getHours`/`getDate`/etc.
 * are always derived from the exact same native resolution, producing
 * consistent fingerprints on both Chrome and Firefox.
 *
 * Algorithm (same as TZP's "components" offset):
 *   1. Get local wall-clock components via `formatToParts` in the spoofed tz
 *   2. Construct a UTC date from those components
 *   3. offset = (localAsUTC - originalEpoch) / 60000
 *
 * Returns `undefined` for invalid dates (NaN epoch).
 */
export function deriveOffsetFromParts(date: Date, timezoneId: string): number | undefined {
  const epoch = dateGetTime(date);
  if (NativeIsNaN(epoch)) return undefined;

  const parts = resolvePartsForDate(date, timezoneId);
  if (!parts) return undefined;

  // Construct a UTC date from the local wall-clock components.
  const localAsUTC = wallClockAsUtc(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );

  // Strip sub-second precision from the epoch since formatToParts only
  // resolves to whole seconds. Without this, milliseconds in the original
  // epoch would produce fractional-minute offsets for modern timezones
  // that should have clean whole-minute offsets.
  const epochSeconds = MathFloor(epoch / 1000) * 1000;

  // The difference between the local-as-UTC epoch and the real UTC epoch
  // gives us the offset in milliseconds. Convert to minutes.
  const offsetMinutes = (localAsUTC - epochSeconds) / 60000;
  logger.trace(
    "deriveOffsetFromParts:",
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    localAsUTC,
    epochSeconds,
    offsetMinutes
  );
  return offsetMinutes;
}

/**
 * The time value of a wall clock read as if it were UTC, with the year taken
 * literally (`Date.UTC` maps 0-99 to 1900-1999) and valid at both ends of the
 * range, where the wall clock of an instant can lie past ±8.64e15: the date
 * is built 400 years nearer zero (a whole number of weeks, so month, day and
 * weekday are the same) and shifted back. Numbers that large stay exact.
 */
function wallClockAsUtc(
  year: number,
  month0: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number {
  const toward = year > 0 ? -400 : 400;
  const tmp = new OriginalDate(DateUTC(2000, 0, 1, hour, minute, second));
  dateSetUTCFullYear(tmp, year + toward, month0, day);
  return dateGetTime(tmp) - (toward / 400) * FOUR_HUNDRED_YEARS_MS;
}

/** The last valid time value, and 400 Gregorian years (146,097 days) in ms. */
export const MAX_TIME_VALUE = 8.64e15;
export const FOUR_HUNDRED_YEARS_MS = 146097 * 86400000;

/**
 * The spoofed wall clock of `date` as a Date whose UTC getters read it, and
 * how many years to add to its `getUTCFullYear()`. Where the wall clock lies
 * past either end of the time range it is read 400 years nearer zero, which
 * keeps the month, day, weekday and time, and `years` corrects the year.
 */
export function spoofedWallClock(
  date: Date,
  timezoneId: string,
  fallbackOffset: number
): { local: Date; years: number } {
  const offsetMinutes = getIntlBasedOffset(date, timezoneId, fallbackOffset);
  return wallClockAt(dateGetTime(date) + offsetMinutes * 60000);
}

/** `wall` (a wall clock as if UTC) as an in-range Date, and the years to add back. */
export function wallClockAt(wall: number): { local: Date; years: number } {
  if (wall > MAX_TIME_VALUE) {
    return { local: new OriginalDate(wall - FOUR_HUNDRED_YEARS_MS), years: 400 };
  }
  if (wall < -MAX_TIME_VALUE) {
    return { local: new OriginalDate(wall + FOUR_HUNDRED_YEARS_MS), years: -400 };
  }
  return { local: new OriginalDate(wall), years: 0 };
}

/** A year as `Date.prototype.toString` prints it: a sign if negative, then at least 4 digits. */
export function formatDateYear(year: number): string {
  const digits = stringPadStart(NativeString(year < 0 ? -year : year), 4, "0");
  return year < 0 ? `-${digits}` : digits;
}

/** Parse a GMT offset string like "GMT+5:30" or "GMT-8" into fractional minutes from UTC.
 *  Returns exact fractional minutes for sub-minute offsets (e.g. "GMT+9:18:59" → 558.9833...).
 *  This matches native getTimezoneOffset() behavior which returns fractional values for
 *  historical sub-minute LMT offsets. */
export function parseGMTOffset(gmtString: string): number {
  if (gmtString === "GMT" || gmtString === "UTC") {
    return 0;
  }

  // Handle GMT±H:MM:SS (historical sub-minute offsets like GMT+0:53:28)
  // as well as the standard GMT±H:MM and GMT±H formats.
  const match = stringMatch(gmtString, /^GMT([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?$/);
  if (!match) {
    return 0;
  }

  const sign = match[1] === "+" ? 1 : -1;
  const hours = NativeParseInt(match[2], 10);
  const minutes = NativeParseInt(match[3] || "0", 10);
  const seconds = NativeParseInt(match[4] || "0", 10);
  // Return exact fractional minutes to match native getTimezoneOffset() behavior.
  // Native engines return fractional values like -558.9833... for +9:18:59.
  return sign * (hours * 60 + minutes + seconds / 60);
}

/**
 * Resolve the actual UTC offset for a given date and IANA timezone using
 * Intl.DateTimeFormat. Returns offset in minutes from UTC (positive = east).
 * `fallbackOffset` is kept for callers that estimate with it; nothing falls
 * back to it here.
 *
 * Results are cached per (epoch, timezoneId) to guarantee that repeated calls
 * for the same date always return the same offset. This is critical on Chrome
 * where the Intl engine can return non-deterministic shortOffset strings for
 * historical sub-minute LMT offsets (e.g., GMT+9:18:59 on one call vs
 * GMT+9:18:57 on the next for the same UTC instant in Asia/Tokyo 1879).
 */
let _offsetCacheEpoch = NaN;
let _offsetCacheTz = "";
let _offsetCacheValue = 0;

export function getIntlBasedOffset(date: Date, timezoneId: string, fallbackOffset: number): number {
  const epoch = dateGetTime(date);
  if (epoch === _offsetCacheEpoch && timezoneId === _offsetCacheTz) {
    logger.trace("getIntlBasedOffset: cache hit", _offsetCacheValue);
    return _offsetCacheValue;
  }
  // No fallback: callers pass valid Dates (the NaN rule runs first, and
  // offsetAt clamps probes to the range), and the zone is one this engine has
  // (checked when settings are applied), so a failure left is the engine's and
  // propagates. Only a result is remembered.
  void fallbackOffset;
  const formatter = formatterFor(offsetFormatters, timezoneId, {
    timeZoneName: "shortOffset",
  });
  const parts = dateTimeFormatFormatToParts(formatter, date);
  const tzPart = arrayFind(parts, (p) => p.type === "timeZoneName");
  const result = parseGMTOffset(tzPart?.value ?? "GMT");
  logger.trace("getIntlBasedOffset:", epoch, timezoneId, tzPart?.value ?? "GMT", result);
  _offsetCacheEpoch = epoch;
  _offsetCacheTz = timezoneId;
  _offsetCacheValue = result;
  return result;
}

/**
 * Compute the local time in the spoofed timezone by shifting the UTC epoch
 * by the Intl-based offset. Returns a Date whose UTC methods give the
 * wall-clock time in the spoofed timezone, except its year at the ends of
 * the time range, which `spoofedWallClock` corrects (month, day, weekday and
 * time are right everywhere).
 *
 * This is the same offset used by getTimezoneOffset, guaranteeing consistency
 * across all Date API overrides.
 */
export function getLocalDateViaOffset(
  date: Date,
  timezoneId: string,
  fallbackOffset: number
): Date {
  return spoofedWallClock(date, timezoneId, fallbackOffset).local;
}

/** Convert an offset in minutes east of UTC to a `GMT±HHMM` string.
 *  Prints whole minutes truncated toward zero, with the sign of the truncated
 *  value, as every engine's native toString() does (V8 date.cc, SpiderMonkey
 *  jsdate.cpp, JavaScriptCore DateConversion.cpp): 1879 Tokyo, +9:18:59, prints
 *  GMT+0918, even on engines whose getTimezoneOffset keeps the seconds. */
export function formatGMTOffset(offsetMinutes: number): string {
  const whole = MathTrunc(offsetMinutes);
  const sign = whole < 0 ? "-" : "+";
  const abs = MathAbs(whole);
  const hours = MathFloor(abs / 60);
  const minutes = abs % 60;
  return `GMT${sign}${stringPadStart(NativeString(hours), 2, "0")}${stringPadStart(NativeString(minutes), 2, "0")}`;
}

/** One day in milliseconds. */
const DAY_MS = 86400000;

/**
 * The UTC instant whose wall clock in the spoofed zone is `rawLocal`, given as
 * if that wall clock were UTC (what `Date.UTC` and the `setUTC*` methods
 * compute from components). `NaN` stays `NaN`.
 *
 * The offsets a day either side bound every instant that wall clock can mean.
 * When they agree, it means one. When they differ, each is tried, and the
 * answer is the one ECMA-262's `UTC(t)` gives, as every engine does: a wall
 * clock a transition repeats means both, and the earlier is taken; one it
 * skips means neither, and is read at the offset before the transition, which
 * lands it after the gap.
 */
export function spoofedLocalToUtc(
  rawLocal: number,
  timezoneId: string,
  fallbackOffset: number
): number {
  if (NativeIsNaN(rawLocal)) return NaN;
  const before = offsetAt(rawLocal - DAY_MS, timezoneId, fallbackOffset);
  const after = offsetAt(rawLocal + DAY_MS, timezoneId, fallbackOffset);
  if (before === after) return rawLocal - before * 60000;
  const early = rawLocal - before * 60000;
  const late = rawLocal - after * 60000;
  const earlyHolds = offsetAt(early, timezoneId, fallbackOffset) === before;
  const lateHolds = offsetAt(late, timezoneId, fallbackOffset) === after;
  if (lateHolds && !(earlyHolds && early < late)) return late;
  return early;
}

/**
 * The spoofed offset at the instant `ms`, taken at the nearer end of the time
 * range when `ms` lies past it: a wall clock near either end can put a probe
 * instant outside the range, and the zone's offset there is its earliest or
 * latest one.
 */
export function offsetAt(ms: number, timezoneId: string, fallbackOffset: number): number {
  const clamped =
    ms > MAX_TIME_VALUE ? MAX_TIME_VALUE : ms < -MAX_TIME_VALUE ? -MAX_TIME_VALUE : ms;
  return getIntlBasedOffset(new OriginalDate(clamped), timezoneId, fallbackOffset);
}

const longOffsetFormatters = new NativeMap<string, Intl.DateTimeFormat>();
const zoneNamers = new NativeMap<string, ZoneNamer>();

function timeZoneNamePart(formatter: Intl.DateTimeFormat, t: number): string {
  const parts = dateTimeFormatFormatToParts(formatter, new OriginalDate(t));
  const tzPart = arrayFind(parts, (p) => p.type === "timeZoneName");
  return tzPart?.value ?? "";
}

/**
 * The zone name `toString` and `toTimeString` print for a date (e.g. "Pacific
 * Daylight Time"): the name the engine itself would print in that zone
 * (`src/shared/zone-name.ts`).
 */
export function getLongTimezoneName(date: Date, timezoneId: string): string {
  // No fallback (see getIntlBasedOffset): an answer here is always the engine's.
  let namer = mapGet(zoneNamers, timezoneId);
  if (!namer) {
    const long = formatterFor(longNameFormatters, timezoneId, { timeZoneName: "long" });
    const longOffset = formatterFor(longOffsetFormatters, timezoneId, {
      timeZoneName: "longOffset",
    });
    namer = makeZoneNamer(
      (t) => timeZoneNamePart(long, t),
      (t) => offsetAt(t, timezoneId, 0),
      (t) => timeZoneNamePart(longOffset, t),
      dateGrammar === 1, // V8
      dateGetTime(new OriginalDate())
    );
    mapSet(zoneNamers, timezoneId, namer);
  }
  return namer(dateGetTime(date));
}

// ── Date constructor helpers ─────────────────────────────────────────

const dateStringIsLocal = makeDateStringIsLocal();
const dateGrammar = dateStringGrammar((s) => nativeCall(OriginalDateParse, OriginalDate, s));

/**
 * Whether this engine reads a date string as local time, by its own parser's
 * rules (`src/shared/date-string-zone.ts`): only such a string is moved into
 * the spoofed zone. A string that names its zone (a `Z`, an offset, one of the
 * engine's zone words, an ISO date-only form) means the same instant in every
 * zone and is left as the engine read it.
 */
export function isAmbiguousDateString(str: string): boolean {
  return dateStringIsLocal(dateGrammar, str, stringCharCodeAt);
}

/**
 * Compute the epoch adjustment in milliseconds to shift a timestamp
 * from real-local-time interpretation to spoofed-local-time interpretation.
 *
 * The wall clock the string named is recovered from the instant the engine
 * chose in the real zone, and then resolved in the spoofed zone by
 * `spoofedLocalToUtc`, the rule the constructor's components and the local
 * setters use. Both offsets are read at full sub-minute precision, so the
 * fractions of historical LMT offsets cancel.
 *
 * @param parsedDate - Date object parsed in real local time
 * @param timezoneId - Spoofed IANA timezone identifier
 * @param fallbackOffset - Fallback offset from timezoneData (minutes, positive = east)
 * @param source - The string that was parsed, when there is one
 * @returns adjustment in milliseconds (add to epoch)
 */
export function computeEpochAdjustment(
  parsedDate: Date,
  timezoneId: string,
  fallbackOffset: number,
  source?: string
): number {
  // (a) Real system offset in minutes (positive = west of UTC, getTimezoneOffset
  //     convention), resolved at FULL sub-minute precision.
  //
  //     We cannot use getTimezoneOffset() here: V8 before Chrome 156 and
  //     JavaScriptCore truncate sub-minute historical LMT offsets to a whole
  //     minute in it, while the native Date constructor (which produced
  //     parsedDate.getTime()) uses the full-precision offset. Mixing the two
  //     leaks the dropped fraction into the adjustment —
  //     e.g. spoofing America/Sao_Paulo (LMT -3:06:28) from a machine also in
  //     Sao_Paulo produced 186.9333 instead of the native 186.4667. Resolving the
  //     real offset via Intl (same shortOffset path as the spoofed offset) keeps
  //     both sides at the same precision so the fraction cancels correctly.
  const realEastFallback = -nativeCall(originalGetTimezoneOffset, parsedDate);
  let realOffset = -getIntlBasedOffset(parsedDate, getRealTimeZoneId(), realEastFallback);
  // The zone this realm cached as its real one can stop being the zone its
  // "native" getTimezoneOffset follows, in every engine. On Chromium the
  // engine's zone can change after the realm cached it (a CDP override that
  // lands after this realm installed the injected overrides, or one Chrome
  // keeps after Engine-level Spoofing is turned off). And where another
  // GeoSpoof layer patched this realm first, this layer's natives are that
  // layer's overrides: the zone cached here is the lower layer's spoofed zone,
  // which changes with the location. Native getTimezoneOffset differs from the
  // cached zone's offset by under a minute only through truncation, so a gap
  // of a minute or more means the cache is stale, whatever the payload says.
  // (`realOffset` is positive-west, `realEastFallback` positive-east.)
  if (MathAbs(realOffset + realEastFallback) >= 1) {
    _realTimeZoneId = undefined;
    realOffset = -getIntlBasedOffset(parsedDate, getRealTimeZoneId(), realEastFallback);
  }
  // (b) The wall clock, as if it were UTC: the parsed instant at the real
  //     offset it was read with.
  const parsed = dateGetTime(parsedDate);
  let wall = parsed - realOffset * 60000;
  if (source !== undefined) {
    wall = wallInRealGap(parsed, wall, -realOffset, realEastFallback, source);
  }
  // (c) That wall clock in the spoofed zone. Every engine's native Date
  //     constructor interprets local time at the FULL sub-minute offset (only
  //     getTimezoneOffset() may truncate, on its own path), so no truncation
  //     here: Asia/Tokyo 1879 resolves to -558.9833, not -558 or -560.
  return MathRound(spoofedLocalToUtc(wall, timezoneId, fallbackOffset) - parsed);
}
/**
 * The wall clock a local string named, where the real zone skipped it.
 *
 * The engine reads such a wall clock at the offset before the transition,
 * which lands its instant after the gap; there the real offset maps the
 * instant back to a wall clock as much later as the gap is wide. The string
 * after the gap names that same instant, so the instant alone can't say which
 * of the two it was. The string's own fields read as UTC can (`zonedForm`
 * writes them so the parser reads the designator), and a reading counts only
 * when it is one of the two.
 *
 * Every local string does the same work here, wherever the real zone's
 * transitions fall: the offsets a day before and before the gap, and the
 * re-readings until one gives either wall clock (outside a gap both are the
 * same), are read for every string, and only then is the gap decided.
 */
function wallInRealGap(
  parsed: number,
  wall: number,
  east: number,
  nativeEast: number,
  source: string
): number {
  const dayBefore = parsed - DAY_MS;
  const nativeDayBefore =
    dayBefore >= -MAX_TIME_VALUE
      ? -nativeCall(originalGetTimezoneOffset, new OriginalDate(dayBefore))
      : NaN;
  const realId = getRealTimeZoneId();
  const skipped = east - offsetAt(dayBefore, realId, east);
  const before = offsetAt(parsed - (skipped > 0 ? skipped : 0) * 60000, realId, east);
  const inGap = nativeDayBefore !== nativeEast && skipped > 0 && before < east;
  const other = inGap ? parsed + before * 60000 : wall;
  for (let k = 0; ; k++) {
    const zoned = zonedForm(source, k, stringCharCodeAt, stringSubstring);
    if (zoned === undefined) return wall;
    if (zoned === "" || isAmbiguousDateString(zoned)) continue;
    const time = dateGetTime(new OriginalDate(zoned));
    if (MathAbs(time - other) < 1) return other;
    if (MathAbs(time - wall) < 1) return wall;
  }
}
