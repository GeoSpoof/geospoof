/**
 * Document-level overrides for timezone-derived surfaces.
 *
 * `Document.prototype.lastModified` is a getter that returns a string
 * formatted as `"MM/DD/YYYY HH:MM:SS"` in the real system timezone —
 * it bypasses every `Date` / `Intl` / `Temporal` override because it
 * reads directly from the document metadata layer (HTTP Last-Modified
 * header, or the current time for blank / DOMParser-constructed
 * documents). TZP and similar detectors use this as a ground-truth
 * timezone source to detect spoofing: they compare the offset derived
 * from `lastModified` against `Date.prototype.toString()` etc., and
 * any disagreement flags the extension.
 *
 * We close the leak by overriding the getter to reformat the string
 * in the spoofed timezone. The value's underlying UTC epoch is
 * recovered by parsing the native string back through the REAL system
 * timezone (since that's how the browser produced it), then reformatted
 * using the SPOOFED timezone via `Intl.DateTimeFormat` — reusing the
 * same resolution path every other Date override uses for consistency.
 *
 * On Chromium the engine's zone can be emulated (Engine-level Spoofing's CDP
 * override, or one Chrome kept after the session ended) but this string isn't:
 * Chrome still formats it in the OS zone. Every Chromium realm compares the OS
 * offset it recovers from a blank document with the engine's own, whatever the
 * payload says, and parses with the OS offset where they differ (see
 * `emulatedOsOffset`). The getter follows the page's zone even where the
 * engine owns Date/Intl (`engineTimezoneData`), and where nothing is spoofed
 * it follows the engine's zone, as native Date does.
 *
 * Three call sites benefit from this automatically once the prototype
 * getter is patched:
 * - `document.lastModified` (the top-level document)
 * - `new DOMParser().parseFromString('', 'text/html').lastModified`
 * - `Document.parseHTMLUnsafe('').lastModified`
 * - `iframe.contentDocument.lastModified` (via the iframe realm's own
 *   `Document.prototype`, patched by `patchIframeWindow`)
 */

import {
  DateUTC,
  MathRound,
  NumberIsFinite,
  NumberParseInt,
  ObjectGetOwnPropertyDescriptor,
  ObjectGetPrototypeOf,
  TypeErrorPrototype,
  arrayFind,
  bareObject,
  dateGetTime,
  dateTimeFormatFormatToParts,
  nativeCall,
  regExpExec,
} from "@/shared/intrinsics";
import {
  OriginalDate,
  OriginalDateTimeFormat,
  originalGetTimezoneOffset,
  spoofingEnabled,
  timezoneData,
  engineTimezoneData,
} from "./state";
import { installScrubbedAccessor } from "./function-masking";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

// Captured at module load (document_start, before any page script), for the
// blank document below.
const NativeDocument: typeof Document | undefined =
  typeof Document !== "undefined" ? Document : undefined;
const originalDateNow = Date.now;
/**
 * This closure's native `lastModified` getter, captured at load. Every
 * install, the top realm's and each patched frame's, parses the string this
 * getter returns for the document being read, so a frame's override never
 * reads or calls the frame's own getter (which may be another GeoSpoof
 * layer's, settled or not, or the page's). Called on another realm's
 * document it returns what that realm's own native getter returns.
 */
const closureLastModifiedGet: ((this: Document) => string) | undefined = NativeDocument
  ? // eslint-disable-next-line @typescript-eslint/unbound-method -- called with nativeCall on a document
    (ObjectGetOwnPropertyDescriptor(NativeDocument.prototype, "lastModified")?.get as
      ((this: Document) => string) | undefined)
  : undefined;
/** {@link closureLastModifiedGet}: what a frame's install parses with. */
export function closureLastModifiedGetter(): ((this: Document) => string) | undefined {
  return closureLastModifiedGet;
}

/**
 * One blank document for the realm, created on first use. Chrome stamps a
 * document without a `Last-Modified` header with the current time on every
 * read, in the OS zone, so its native `lastModified` tells the realm the OS
 * offset without the page ever seeing the OS zone. Null if it can't be made.
 *
 * Made with `new Document()`, which parses nothing: every Chromium realm reads
 * it, and `DOMParser.parseFromString` is a Trusted Types sink, so on a page
 * that enforces Trusted Types it would throw and fire a CSP violation the page
 * can observe.
 */
let blankDocument: Document | null | undefined;
function getBlankDocument(): Document | null {
  if (blankDocument !== undefined) return blankDocument;
  try {
    blankDocument = NativeDocument ? new NativeDocument() : null;
  } catch {
    blankDocument = null;
  }
  return blankDocument;
}

const LAST_MODIFIED_FORMAT = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/;

/**
 * The wall clock of a native `lastModified` string (`"MM/DD/YYYY HH:MM:SS"`),
 * read as if it were UTC, in ms. Null when the format doesn't match.
 */
export function parseLastModifiedWallClock(str: string): number | null {
  const m = regExpExec(LAST_MODIFIED_FORMAT, str);
  if (!m) return null;
  const ms = DateUTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]);
  return NumberIsFinite(ms) ? ms : null;
}

/**
 * The OS zone's offset now, in minutes east of UTC, from a blank document's
 * `lastModified` (`osNow`, "now" in the OS zone) and the epoch read right after
 * it. The string drops the milliseconds, so the result is rounded to a minute.
 */
export function osOffsetMinutesEast(osNow: string, nowMs: number): number | null {
  const wall = parseLastModifiedWallClock(osNow);
  if (wall === null) return null;
  return MathRound((wall - nowMs) / 60000);
}

/** What {@link lastModifiedEpoch} needs from the realm; a seam for tests. */
export interface LastModifiedContext {
  /**
   * The engine's zone can differ from the OS zone the string is printed in:
   * true on Chromium, where a CDP override can be in effect whatever the
   * payload says (Chrome can keep one after the session ends, also after
   * Engine-level Spoofing is turned off). False on Firefox and Safari.
   */
  engineCanBeEmulated: boolean;
  /** Now, read right after `osNow`. */
  nowMs: number;
  /** A blank document's native `lastModified`, or null. */
  osNow: () => string | null;
  /** The engine's own (possibly emulated) offset at an instant, minutes east. */
  engineOffsetEastAt: (ms: number) => number;
  /** Parse the string as the engine's local time (the injected path's way). */
  parseLocal: (str: string) => number | null;
}

/**
 * The OS zone's offset now, in minutes east, when the engine reports a
 * different one (its zone is emulated); null when it doesn't, can't, or the OS
 * offset can't be read. Decided by what the realm observes, not by the
 * payload, so an override Chrome kept after the session ended is seen too.
 */
export function emulatedOsOffset(ctx: LastModifiedContext): number | null {
  if (!ctx.engineCanBeEmulated) return null;
  const osNow = ctx.osNow();
  const osOffset = osNow === null ? null : osOffsetMinutesEast(osNow, ctx.nowMs);
  if (osOffset === null || osOffset === ctx.engineOffsetEastAt(ctx.nowMs)) return null;
  return osOffset;
}

/** {@link lastModifiedEpoch} with {@link emulatedOsOffset}'s answer already known. */
function epochFromNative(
  native: string,
  osOffset: number | null,
  parseLocal: (str: string) => number | null
): number | null {
  if (osOffset === null) return parseLocal(native);
  const wall = parseLastModifiedWallClock(native);
  return wall === null ? null : wall - osOffset * 60000;
}

/**
 * The instant a native `lastModified` string stands for.
 *
 * Chrome formats it in the OS zone, which the engine's emulated zone doesn't
 * change. So on Firefox and Safari, and wherever the engine isn't emulating a
 * different offset, it's parsed as engine-local time, with exact DST handling.
 * Where the engine is emulated, it's parsed with the OS offset the realm
 * recovers from a blank document. That offset is today's, so a `Last-Modified`
 * header from the other side of an OS DST change comes back off by the DST
 * delta (documented in `docs/API.md`).
 */
export function lastModifiedEpoch(native: string, ctx: LastModifiedContext): number | null {
  return epochFromNative(native, emulatedOsOffset(ctx), ctx.parseLocal);
}

/**
 * Parse the native `lastModified` string (`"MM/DD/YYYY HH:MM:SS"`)
 * into a UTC epoch in milliseconds.
 *
 * The native string is in the real system local timezone, so we
 * build a Date in local time and read `.getTime()` to get the UTC
 * epoch. Returns `null` when the format doesn't match.
 */
function parseNativeLastModified(str: string): number | null {
  const match = regExpExec(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/, str);
  if (!match) return null;
  const month = NumberParseInt(match[1], 10) - 1;
  const day = NumberParseInt(match[2], 10);
  const year = NumberParseInt(match[3], 10);
  const hours = NumberParseInt(match[4], 10);
  const minutes = NumberParseInt(match[5], 10);
  const seconds = NumberParseInt(match[6], 10);
  if (
    !NumberIsFinite(year) ||
    !NumberIsFinite(month) ||
    !NumberIsFinite(day) ||
    !NumberIsFinite(hours) ||
    !NumberIsFinite(minutes) ||
    !NumberIsFinite(seconds)
  ) {
    return null;
  }
  // `new Date(year, month, day, h, m, s)` interprets the arguments
  // in the REAL system local timezone, which is exactly what the
  // native `lastModified` emitted. `.getTime()` then returns UTC.
  const d = new OriginalDate(year, month, day, hours, minutes, seconds);
  const epoch = dateGetTime(d);
  if (!NumberIsFinite(epoch)) return null;
  return epoch;
}

/**
 * Reformat a UTC epoch into the `"MM/DD/YYYY HH:MM:SS"` string format
 * that `Document.prototype.lastModified` emits, but rendered in the
 * SPOOFED timezone. Uses `Intl.DateTimeFormat` via `formatToParts` so
 * we can assemble the exact format the native getter produces without
 * going through any of our overridden `Date.prototype` methods.
 */
function formatInSpoofedZone(epoch: number, timezoneId: string): string {
  const d = new OriginalDate(epoch);
  const fmt = new OriginalDateTimeFormat(
    "en-US",
    bareObject({
      timeZone: timezoneId,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
  );
  const parts = dateTimeFormatFormatToParts(fmt, d);
  const get = (type: string): string => arrayFind(parts, (p) => p.type === type)?.value ?? "00";
  // `en-US` with `hour12: false` can emit "24" for midnight on some
  // engines — normalize to "00" so the output format is stable.
  let hour = get("hour");
  if (hour === "24") hour = "00";
  return `${get("month")}/${get("day")}/${get("year")} ${hour}:${get("minute")}:${get("second")}`;
}

/**
 * Install the `Document.prototype.lastModified` override on the given
 * realm's `Document.prototype`. Exported so `iframe-patching.ts` can
 * call it for each patched iframe realm; the top-level `installDocumentOverrides`
 * calls it with the main window's Document prototype.
 *
 * `nativeGet` is the getter whose string is parsed. The top-level install
 * omits it and uses the getter on `documentProto`, which at `document_start`
 * is the native one. A frame's install passes `closureLastModifiedGet`: the
 * frame's current getter is then never asked for a document's string, so the
 * override is installed over whatever is there. That getter is called only
 * for a receiver that isn't a Document, so the brand-check error is that
 * realm's own.
 */
export function installLastModifiedOverride(
  documentProto: object,
  nativeGet?: (this: Document) => string
): void {
  const desc = ObjectGetOwnPropertyDescriptor(documentProto, "lastModified");
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with nativeCall
  const getter = nativeGet ?? (desc?.get as ((this: Document) => string) | undefined);
  if (!desc || !getter) {
    logger.debug("[lastModified-install] getter not found on Document.prototype, skipping", {
      isTopLevel: documentProto === (typeof Document !== "undefined" ? Document.prototype : null),
    });
    return;
  }
  if (desc.configurable === false) {
    // Defensive: WebIDL spec says this is configurable, and all known
    // engines comply, but if a future engine locks it down we'd throw
    // at `Object.defineProperty` and crash the whole injection. Skip
    // the override and let the native value leak rather than breaking
    // every other override.
    logger.warn(
      "[lastModified-install] Document.prototype.lastModified is non-configurable, skipping override"
    );
    return;
  }
  const originalGet = getter;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with nativeCall
  const realmGet = desc.get as ((this: unknown) => string) | undefined;
  const brandGet = realmGet !== originalGet ? realmGet : undefined;
  const readNative = (self: Document): string => {
    try {
      return nativeCall(originalGet, self);
    } catch (err) {
      // A TypeError here is the brand check: let the realm's getter throw its
      // own. Anything it returns instead is dropped; the first error stands.
      if (
        brandGet &&
        err !== null &&
        typeof err === "object" &&
        ObjectGetPrototypeOf(err) === TypeErrorPrototype
      ) {
        nativeCall(brandGet, self);
      }
      throw err;
    }
  };

  // The getter body. Nothing after the native read is caught: every step is
  // total for the native's string and a zone this engine has, so a failure
  // left is the engine's and propagates. A foreign `this` makes the read throw
  // a native brand-check TypeError; `installScrubbedAccessor` wraps this (no
  // prototype / [[Construct]], and strips our injected frames from any thrown
  // error), so we don't repeat that plumbing here.
  function spoofedLastModified(this: Document): string {
    const native = readNative(this);
    // Where the engine owns Date/Intl (Engine-level Spoofing), `timezoneData`
    // is null but this getter still has to follow the page's zone.
    const zone = spoofingEnabled ? (timezoneData ?? engineTimezoneData) : null;
    // With nothing spoofed, Firefox and Safari return the native string. On
    // Chromium native Date can still report an emulated zone (an override
    // Chrome kept after protection off or a Filters exclusion), so it's checked.
    if (!zone && !__CHROMIUM__) {
      logger.debug("[lastModified-get] spoofing disabled, returning native", {
        native,
        spoofingEnabled,
        hasTimezoneData: zone !== null,
      });
      return native;
    }
    {
      let osNow: string | null = null;
      let nowMs = 0;
      if (__CHROMIUM__) {
        // The blank document first, then the epoch, so the rounding in
        // osOffsetMinutesEast absorbs the gap.
        const blank = getBlankDocument();
        osNow = blank ? nativeCall(originalGet, blank) : null;
        nowMs = originalDateNow();
      }
      const engineOffsetEastAt = (ms: number): number =>
        -nativeCall(originalGetTimezoneOffset, new OriginalDate(ms));
      const osOffset = emulatedOsOffset({
        engineCanBeEmulated: __CHROMIUM__,
        nowMs,
        osNow: () => osNow,
        engineOffsetEastAt,
        parseLocal: parseNativeLastModified,
      });
      if (!zone && osOffset === null) {
        // The engine reports the OS zone, so the native string agrees with Date.
        return native;
      }
      const epoch = epochFromNative(native, osOffset, parseNativeLastModified);
      if (epoch === null) {
        logger.debug("[lastModified-get] parse failed, returning native", { native });
        return native;
      }
      // Nothing spoofed: native Date reports the engine's emulated zone, so
      // print the engine's wall clock (its offset at that instant).
      const spoofed = zone
        ? formatInSpoofedZone(epoch, zone.identifier)
        : formatInSpoofedZone(epoch + engineOffsetEastAt(epoch) * 60000, "UTC");
      logger.debug("[lastModified-get] spoofed", {
        native,
        spoofed,
        zone: zone?.identifier ?? "engine",
      });
      return spoofed;
    }
  }

  installScrubbedAccessor(documentProto, "lastModified", { get: spoofedLastModified });

  logger.debug("[lastModified-install] override installed on Document.prototype", {
    isTopLevel: documentProto === (typeof Document !== "undefined" ? Document.prototype : null),
  });
}

/**
 * Install all Document-level overrides on the top-level realm. Called
 * by `src/content/injected/index.ts` during initialization.
 */
export function installDocumentOverrides(): void {
  if (typeof Document === "undefined" || !Document.prototype) {
    logger.warn("Document not available, skipping Document overrides");
    return;
  }
  installLastModifiedOverride(Document.prototype);
}
