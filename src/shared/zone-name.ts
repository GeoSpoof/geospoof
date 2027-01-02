/**
 * The zone name `Date.prototype.toString` prints in parentheses.
 *
 * Engines don't take it from the instant's own `Intl` name. V8, SpiderMonkey
 * and JavaScriptCore all ask ICU's `TimeZone::getDisplayName(daylight, LONG)`,
 * which names the zone as it is named today, standard or daylight by whether
 * the instant is in daylight time (V8 `DateCache::LocalTimezone`, SpiderMonkey
 * `DateTimeInfo::timeZoneDisplayName`, JavaScriptCore
 * `DateCache::timeZoneDisplayName`). Where today's zone has no such name, ICU
 * prints its standard offset as `GMT±hh:mm`. V8 also decides daylight time for
 * an instant before 1970 or after 2038 at the same date in an equivalent year
 * between 2008 and 2037 (`DateCache::EquivalentTime`).
 *
 * So this names the zone with the names `Intl` gives it this year and decides
 * daylight time by the instant's `Intl` name where that is one of them, and by
 * the offsets around it where it isn't.
 *
 * Self-contained, referring to nothing outside itself, because the worker
 * payload embeds its source text; it calls only the functions it is given.
 */

/** `(epochMs) => name`; built by {@link makeZoneNamer}. */
export type ZoneNamer = (t: number) => string;

/**
 * @param longName - the zone's `Intl` `timeZoneName: "long"` name at an instant
 * @param offsetAt - the zone's offset in minutes east of UTC at an instant
 * @param longOffset - the zone's `timeZoneName: "longOffset"` name at an instant
 * @param v8 - whether this engine is V8
 * @param now - the current time
 */
export function makeZoneNamer(
  longName: (t: number) => string,
  offsetAt: (t: number) => number,
  longOffset: (t: number) => string,
  v8: boolean,
  now: number
): ZoneNamer {
  const DAY = 86400000;
  const MONTH = 30 * DAY;
  const MAX = 8.64e15;
  function floorDiv(a: number, b: number): number {
    return (a - (((a % b) + b) % b)) / b;
  }
  // Days since 1970-01-01 of a proleptic Gregorian date, and back.
  function daysFrom(y: number, m: number, d: number): number {
    const yy = m <= 2 ? y - 1 : y;
    const era = floorDiv(yy, 400);
    const yoe = yy - era * 400;
    const doy = floorDiv(153 * (m + (m > 2 ? -3 : 9)) + 2, 5) + d - 1;
    const doe = yoe * 365 + floorDiv(yoe, 4) - floorDiv(yoe, 100) + doy;
    return era * 146097 + doe - 719468;
  }
  function civil(days: number): number[] {
    const z = days + 719468;
    const era = floorDiv(z, 146097);
    const doe = z - era * 146097;
    const yoe = floorDiv(
      doe - floorDiv(doe, 1460) + floorDiv(doe, 36524) - floorDiv(doe, 146096),
      365
    );
    const doy = doe - (365 * yoe + floorDiv(yoe, 4) - floorDiv(yoe, 100));
    const mp = floorDiv(5 * doy + 2, 153);
    const d = doy - floorDiv(153 * mp + 2, 5) + 1;
    const m = mp < 10 ? mp + 3 : mp - 9;
    return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
  }
  function isLeap(y: number): boolean {
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  }
  // V8's EquivalentYear and EquivalentTime.
  function equivalentTime(t: number): number {
    const days = floorDiv(t, DAY);
    const within = t - days * DAY;
    const c = civil(days);
    const weekDay = (((daysFrom(c[0], 1, 1) + 4) % 7) + 7) % 7;
    const recent = (isLeap(c[0]) ? 1956 : 1967) + ((weekDay * 12) % 28);
    const year = 2008 + ((recent + 3 * 28 - 2008) % 28);
    return daysFrom(year, c[1], c[2]) * DAY + within;
  }

  const thisYear = civil(floorDiv(now, DAY))[0];
  const jan = daysFrom(thisYear, 1, 15) * DAY + DAY / 2;
  const jul = daysFrom(thisYear, 7, 15) * DAY + DAY / 2;
  const offJan = offsetAt(jan);
  const offJul = offsetAt(jul);
  const observesDst = offJan !== offJul;
  const stdAt = offJan <= offJul ? jan : jul;
  const dstAt = offJan < offJul ? jul : jan;
  const dstOffset = offJan > offJul ? offJan : offJul;
  // An offset form (`GMT+09:00`, `GMT`): what Intl gives where a zone has no
  // name. In en-US every offset form starts with "GMT" and no zone's name does.
  // (Read by index: a string's own characters, never its prototype's.)
  function isOffsetForm(name: string): boolean {
    return name.length >= 3 && name[0] === "G" && name[1] === "M" && name[2] === "T";
  }
  const standard = longName(stdAt);
  let daylight: string | undefined = observesDst ? longName(dstAt) : undefined;
  let daylightNamed = daylight !== undefined && !isOffsetForm(daylight);
  // A zone Intl names nowhere this year is printed by its offset today, the
  // daylight one in daylight time where the zone has daylight time today.
  const unnamed = isOffsetForm(standard) && !daylightNamed;

  // The lowest offset within a year either side of the 30-day span `b`, kept
  // per span: a page that prints many dates asks for few spans. The cache is a
  // prototype-less object, so a miss reads nothing a page can define, and it
  // starts again once it holds LOWS entries.
  const LOWS = 2048;
  let lows = { __proto__: null } as unknown as Record<number, number | undefined>;
  let lowCount = 0;
  function lowAround(b: number): number {
    const hit = lows[b];
    if (hit !== undefined) return hit;
    let low = offsetAt(b * MONTH + MONTH / 2);
    for (let k = -12; k <= 12; k++) {
      const u = (b + k) * MONTH + MONTH / 2;
      if (k === 0 || u < -MAX || u > MAX) continue;
      const v = offsetAt(u);
      if (v < low) low = v;
    }
    if (lowCount >= LOWS) {
      lows = { __proto__: null } as unknown as Record<number, number | undefined>;
      lowCount = 0;
    }
    lows[b] = low;
    lowCount++;
    return low;
  }
  // Daylight time by the offsets: the offset is above the lowest one within a
  // year either side by more than half an hour.
  function aboveNearby(t: number): boolean {
    const o = offsetAt(t);
    const low = lowAround(floorDiv(t, MONTH));
    return o - (low < o ? low : o) > 30;
  }
  function isDaylight(t: number): boolean {
    // After today, the zone's rules are today's.
    if (t > now && observesDst) return offsetAt(t) === dstOffset;
    const n = longName(t);
    if (n === standard) return false;
    if (daylightNamed && n === daylight) return true;
    return aboveNearby(t);
  }
  // Whether a standard time within a year of t had today's standard name, so
  // the zone was named then as it is today.
  function namedAsToday(t: number): boolean {
    const o = offsetAt(t);
    for (let k = -12; k <= 12; k++) {
      const u = t + k * MONTH;
      if (u < -MAX || u > MAX) continue;
      if (offsetAt(u) < o && longName(u) === standard) return true;
    }
    return false;
  }
  function daylightName(): string {
    if (daylight !== undefined) return daylight;
    // No daylight time this year: the name a past summer of the zone had,
    // while it was named as it is today.
    for (let t = jan; t > -2208988800000; t -= MONTH) {
      const n = longName(t);
      if (n !== standard && !isOffsetForm(n) && aboveNearby(t) && namedAsToday(t)) {
        daylight = n;
        daylightNamed = true;
        return n;
      }
    }
    daylight = longOffset(stdAt);
    return daylight;
  }
  return function zoneName(t: number): string {
    const at = v8 && (t < 0 || t > 2147483647000) ? equivalentTime(t) : t;
    if (unnamed) return observesDst && isDaylight(at) ? longOffset(dstAt) : standard;
    return isDaylight(at) ? daylightName() : standard;
  };
}
