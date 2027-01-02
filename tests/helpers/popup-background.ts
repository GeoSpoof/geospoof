/**
 * A popup-side stand-in for the background that holds every write's answer
 * until the test releases it. GET_SETTINGS answers from the stored settings as
 * they are when it's asked; a held write changes them only when it's answered,
 * as the real background stores a setting before it replies. That lets a test
 * run a settings reload while a control's write is still in flight.
 */
import { vi } from "vitest";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";

type Payload = Record<string, unknown>;

/** What each write stores once the background answers it, and what it answers. */
const WRITES: Record<string, (stored: Settings, payload: Payload) => unknown> = {
  SET_WEBRTC_PROTECTION: (s, p) => (s.webrtcProtection = p.enabled as boolean),
  SET_THEME: (s, p) => (s.theme = p.theme as Settings["theme"]),
  SET_UI_LANGUAGE: (s, p) => (s.uiLanguage = p.language as string),
  SET_VERBOSITY_LEVEL: (s, p) => (s.verbosityLevel = p.level as string),
  SET_DEBUG_LOGGING: (s, p) => (s.debugLogging = p.enabled as boolean),
  SET_ACCURACY: (s, p) => (s.accuracySetting = p.accuracySetting as Settings["accuracySetting"]),
  SET_PRECISION: (s, p) => (s.locationPrecision = p.precision as Settings["locationPrecision"]),
  SET_PRECISION_CADENCE: (s, p) => (s.precisionCadence = p.cadence as Settings["precisionCadence"]),
  SET_LOCALE_SPOOFING: (s, p) =>
    (s.localeSpoofing = p.localeSpoofing as Settings["localeSpoofing"]),
  SYNC_VPN: (s) => {
    s.vpnSyncEnabled = true;
    s.location = { latitude: 48.8566, longitude: 2.3522, accuracy: 20 };
    s.locationName = { city: "Paris", country: "France", displayName: "Paris, France" };
    return {
      latitude: 48.8566,
      longitude: 2.3522,
      city: "Paris",
      country: "France",
      ip: "1.2.3.4",
    };
  },
  DISABLE_VPN_SYNC: (s) => {
    s.vpnSyncEnabled = false;
    s.location = null;
    s.locationName = null;
  },
};

export interface HeldBackground {
  stored: Settings;
  /** GET_SETTINGS requests answered so far, plus any held. */
  reads: () => number;
  /** Answer every write held so far, in the order sent, storing each first. */
  answerWrites: () => void;
  /** Hold the answer to the next GET_SETTINGS until {@link answerRead}. */
  holdNextRead: () => void;
  /** Answer the held GET_SETTINGS with the settings stored now. */
  answerRead: () => void;
}

export function heldBackground(initial: Partial<Settings> = {}): HeldBackground {
  const stored: Settings = { ...DEFAULT_SETTINGS, onboardingCompleted: true, ...initial };
  const held: Array<() => void> = [];
  let heldRead: (() => void) | null = null;
  let holdRead = false;
  let reads = 0;

  vi.mocked(browser.runtime.sendMessage).mockImplementation(((message: {
    type: string;
    payload?: Payload;
  }) => {
    if (message.type === "GET_SETTINGS") {
      reads++;
      if (holdRead) {
        holdRead = false;
        return new Promise((resolve) => (heldRead = () => resolve({ ...stored })));
      }
      return Promise.resolve({ ...stored });
    }
    const write = WRITES[message.type];
    if (!write) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      held.push(() => {
        const answer = write(stored, message.payload ?? {});
        resolve(typeof answer === "object" && answer !== null ? answer : { success: true });
      });
    });
  }) as never);
  vi.mocked(browser.tabs.query).mockResolvedValue([]);

  return {
    stored,
    reads: () => reads,
    answerWrites: () => {
      for (const answer of held.splice(0)) answer();
    },
    holdNextRead: () => {
      holdRead = true;
    },
    answerRead: () => {
      const answer = heldRead;
      heldRead = null;
      answer?.();
    },
  };
}

/** Let every pending promise chain and zero-delay timer run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}
