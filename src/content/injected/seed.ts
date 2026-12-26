/**
 * Static early seeds, page side (Firefox, Chromium; issue #295).
 *
 * The background registers MAIN-world content scripts that run at
 * document_start right after this script, before any page script. Each names
 * static files that dispatch one message on the seed event
 * (`shared/seed/catalog.ts`): first the scope, then the time zone, then the
 * Reported Language and WebRTC Protection when they apply. This listener
 * applies them synchronously, so a frame's first script already sees the
 * spoofed zone, including in `data:` and sandboxed frames.
 *
 * Rules:
 *   - Seeds are ignored once the real settings have arrived. They never mark
 *     settings as received, so the settings event stays authoritative and
 *     overwrites them with the same values moments later.
 *   - Each kind applies once. Messages before a scope, or after a scope this
 *     frame doesn't qualify for, are ignored.
 *   - A seed carries no location. Geolocation and `permissions.query` keep
 *     waiting for the real settings, so preserving the location prompt still
 *     works.
 *   - A zone the engine already reports (Engine-level Spoofing on Chromium) is
 *     left to the engine; overriding it as well would shift local times twice.
 */
import { seedEventName } from "@/shared/seed/event";
import {
  EVENT_NAME,
  OriginalDate,
  OriginalDateTimeFormat,
  settingsReceived,
  setLocaleData,
  setSpoofingEnabled,
  setTimezoneData,
  setWebRTCProtectionEnabled,
} from "./state";
import { engineReportsZone, getIntlBasedOffset } from "./timezone-helpers";
import { validateLocaleData } from "./locale-helpers";
import { topScopedSeedApplies } from "./frame-context";

const SEED_EVENT = seedEventName(EVENT_NAME);

/** `pending` until a scope message arrives, then whether this frame takes the seeds. */
let scope: "pending" | "applies" | "ignored" = "pending";
let zoneSeeded = false;
let localeSeeded = false;
let webrtcSeeded = false;

/** The zone's current offset and its seasonal (DST) difference, or null when the engine doesn't know it. */
function timezoneDataFor(identifier: string): {
  identifier: string;
  offset: number;
  dstOffset: number;
} | null {
  try {
    // Throws a RangeError for a zone this engine doesn't have.
    void new OriginalDateTimeFormat("en-US", { timeZone: identifier });
  } catch {
    return null;
  }
  // The page-facing Date is already GeoSpoof's; these are the originals.
  const now = new OriginalDate();
  const year = now.getUTCFullYear();
  const offset = getIntlBasedOffset(now, identifier, 0);
  const winter = getIntlBasedOffset(
    new OriginalDate(OriginalDate.UTC(year, 0, 1)),
    identifier,
    offset
  );
  const summer = getIntlBasedOffset(
    new OriginalDate(OriginalDate.UTC(year, 6, 1)),
    identifier,
    offset
  );
  return { identifier, offset, dstOffset: Math.abs(summer - winter) };
}

/** Apply one seed message. Exported for tests. */
export function applySeedMessage(message: unknown): void {
  if (settingsReceived || typeof message !== "string" || message.length < 3) return;
  if (message.charAt(1) !== ":") return;
  const kind = message.charAt(0);
  const value = message.slice(2);
  if (kind === "s") {
    if (scope !== "pending") return;
    scope = value === "a" || (value === "t" && topScopedSeedApplies()) ? "applies" : "ignored";
    return;
  }
  if (scope !== "applies") return;
  if (kind === "z" && !zoneSeeded) {
    zoneSeeded = true;
    if (engineReportsZone(value)) {
      setSpoofingEnabled(true);
      return;
    }
    const data = timezoneDataFor(value);
    if (data === null) return;
    setTimezoneData(data);
    setSpoofingEnabled(true);
  } else if (kind === "l" && !localeSeeded) {
    localeSeeded = true;
    const bar = value.indexOf("|");
    if (bar < 0) return;
    const locale = { tag: value.slice(0, bar), languages: value.slice(bar + 1).split(",") };
    if (!validateLocaleData(locale)) return;
    setLocaleData(locale);
    setSpoofingEnabled(true);
  } else if (kind === "w" && !webrtcSeeded) {
    webrtcSeeded = true;
    if (value === "1") setWebRTCProtectionEnabled(true);
  }
}

/** Listen for the seed event. Call before any registered content script can run. */
export function installSeedListener(): void {
  window.addEventListener(SEED_EVENT, (event: Event) => {
    applySeedMessage((event as CustomEvent<unknown>).detail);
  });
}

/** Reset the module's latches. Tests only. */
export function resetSeedStateForTests(): void {
  scope = "pending";
  zoneSeeded = false;
  localeSeeded = false;
  webrtcSeeded = false;
}
