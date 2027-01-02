/**
 * A zone this browser has.
 *
 * Stored settings can name a zone this browser's `Intl` doesn't have: a zone
 * stored by another browser version, or a time zone database that has since
 * dropped or renamed it. Every page-bound path (the page payload, the seeds,
 * the Firefox worker payloads, Engine-level Spoofing) takes its zone through
 * {@link zoneThisEngineHas}, so a page never receives a zone its engine can't
 * format in: such a zone is replaced by the `Etc/GMT` zone nearest its stored
 * offset, the same fallback `buildFallbackTimezone` uses for a location it
 * can't place. The background runs in the same engine as the pages, so its
 * answer is theirs. The stored settings and the popup keep the stored zone.
 *
 * Twin of `zoneThisEngineHas` in `src/content/injected/timezone-helpers.ts`,
 * which applies the same rule to settings that reach a page another way.
 */
import type { Settings, Timezone } from "@/shared/types/settings";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("BG");

const known = new Map<string, boolean>();

function engineHas(identifier: string): boolean {
  let has = known.get(identifier);
  if (has === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: identifier });
      has = true;
    } catch {
      has = false;
    }
    known.set(identifier, has);
  }
  return has;
}

/**
 * The `Etc/GMT` zone nearest `offset` (minutes east of UTC): whole hours,
 * rounded with `Math.round` (a half hour rounds up, so -210 is `Etc/GMT+3`),
 * clamped to -12…+14, no DST. `Etc/GMT` signs are inverted.
 */
export function nearestEtcZone(offset: number): Timezone {
  let hours = Math.round(offset / 60);
  if (!(hours <= 14)) hours = 14;
  if (hours < -12) hours = -12;
  const identifier = hours === 0 ? "Etc/GMT" : hours > 0 ? `Etc/GMT-${hours}` : `Etc/GMT+${-hours}`;
  return { identifier, offset: hours * 60, dstOffset: 0 };
}

/** `tz` when this browser has its zone, otherwise {@link nearestEtcZone} of its offset. */
export function zoneThisEngineHas(tz: Timezone): Timezone {
  if (engineHas(tz.identifier)) return tz;
  const replacement = nearestEtcZone(tz.offset);
  logger.error("Time zone not available in this browser; using", replacement.identifier);
  return replacement;
}

/** `settings` with its zone replaced where this browser doesn't have it; the same object otherwise. */
export function withZoneThisEngineHas(settings: Settings): Settings {
  const tz = settings.timezone;
  if (!tz) return settings;
  const zone = zoneThisEngineHas(tz);
  return zone === tz ? settings : { ...settings, timezone: zone };
}
