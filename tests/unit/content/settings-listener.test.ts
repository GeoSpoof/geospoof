/**
 * The injected script's settings listener against a hostile page.
 *
 * A page shares `window` and every built-in with this script, and it runs
 * before the settings arrive. Each test is something a page could do then:
 * forge the settings, replace a built-in the listener or a deferred call would
 * use, or ask for a location early. None may bring back the real values.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { presetChannel, SETTINGS_EVENT } from "../../helpers/channel";

const REAL = { latitude: 1.5, longitude: 2.5 };
const SPOOFED = { latitude: 52.52, longitude: 13.405, accuracy: 20 };
const SETTINGS = {
  enabled: true,
  location: SPOOFED,
  timezone: { identifier: "Europe/Berlin", offset: 60, dstOffset: 60 },
  locale: { tag: "de-DE", languages: ["de-DE", "de"] },
  webrtcProtection: true,
  preserveGeolocationPrompt: false,
  debugLogging: false,
  verbosityLevel: "INFO",
};

const nativeGet = vi.fn((ok: PositionCallback) => ok({ coords: REAL } as GeolocationPosition));
const nativeWatch = vi.fn((ok: PositionCallback) => {
  ok({ coords: REAL } as GeolocationPosition);
  return 99;
});

class FakeGeolocation {}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  nativeGet.mockClear();
  nativeWatch.mockClear();
  Object.assign(FakeGeolocation.prototype, {
    getCurrentPosition: nativeGet,
    watchPosition: nativeWatch,
    clearWatch: vi.fn(),
  });
  vi.stubGlobal("Geolocation", FakeGeolocation);
  // jsdom has no geolocation interfaces.
  vi.stubGlobal("GeolocationPositionError", {
    PERMISSION_DENIED: 1,
    POSITION_UNAVAILABLE: 2,
    TIMEOUT: 3,
  });
  Object.defineProperty(navigator, "geolocation", {
    value: new FakeGeolocation(),
    configurable: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "geolocation");
});

async function load() {
  presetChannel();
  const state = await import("@/content/injected/state");
  const listener = await import("@/content/injected/settings-listener");
  const geolocation = await import("@/content/injected/geolocation");
  listener.installSettingsListener();
  geolocation.installGeolocationOverrides();
  return { state, listener };
}

/** What the content script does. */
async function deliver(detail: object = SETTINGS): Promise<void> {
  window.dispatchEvent(new CustomEvent(SETTINGS_EVENT, { detail }));
  // The listener applies settings in a microtask, after the dispatch.
  await Promise.resolve();
}

describe("forged settings", () => {
  test("an event on the build's public name does nothing", async () => {
    const { state } = await load();
    await deliver();
    const off = { enabled: false, location: null, timezone: null, locale: null };
    for (const name of [process.env.EVENT_NAME || "__x_evt", "__x_evt"]) {
      window.dispatchEvent(new CustomEvent(name, { detail: off }));
    }
    expect(state.spoofingEnabled).toBe(true);
    expect(state.timezoneData).toEqual(SETTINGS.timezone);
    expect(state.localeData).toEqual(SETTINGS.locale);
    expect(state.webrtcProtectionEnabled).toBe(true);
  });
});

describe("replaced built-ins", () => {
  test.each([
    ["Number.isFinite", Number, "isFinite"],
    ["Array.isArray", Array, "isArray"],
    ["Array.prototype.every", Array.prototype, "every"],
  ])("%s can't stop the timezone or language applying", async (_name, target, key) => {
    const { state } = await load();
    const spy = vi
      .spyOn(target as unknown as Record<string, () => boolean>, key)
      .mockReturnValue(false);
    try {
      await deliver();
    } finally {
      spy.mockRestore();
    }
    expect(state.timezoneData).toEqual(SETTINGS.timezone);
    expect(state.localeData).toEqual(SETTINGS.locale);
  });
});

describe("location asked for before the settings", () => {
  test("getCurrentPosition gets the spoofed point once they arrive", async () => {
    await load();
    const got = vi.fn();
    navigator.geolocation.getCurrentPosition(got);
    await deliver();
    await vi.advanceTimersByTimeAsync(100);
    expect(got).toHaveBeenCalledTimes(1);
    expect((got.mock.calls[0][0] as GeolocationPosition).coords.latitude).toBeCloseTo(
      SPOOFED.latitude,
      4
    );
    expect(nativeGet).not.toHaveBeenCalled();
  });

  test("watchPosition waits, and never calls the real API", async () => {
    await load();
    const got = vi.fn();
    const id = navigator.geolocation.watchPosition(got);
    expect(nativeWatch).not.toHaveBeenCalled();
    await deliver();
    await vi.advanceTimersByTimeAsync(100);
    expect((got.mock.calls[0][0] as GeolocationPosition).coords.latitude).toBeCloseTo(
      SPOOFED.latitude,
      4
    );
    expect(nativeWatch).not.toHaveBeenCalled();
    navigator.geolocation.clearWatch(id);
    got.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).not.toHaveBeenCalled();
  });

  test("a watch cleared while waiting never starts", async () => {
    await load();
    const got = vi.fn();
    navigator.geolocation.clearWatch(navigator.geolocation.watchPosition(got));
    await deliver();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).not.toHaveBeenCalled();
    expect(nativeWatch).not.toHaveBeenCalled();
  });

  test("with protection off, the held watch goes to the real API", async () => {
    await load();
    const got = vi.fn();
    navigator.geolocation.watchPosition(got);
    await deliver({ ...SETTINGS, enabled: false });
    expect(nativeWatch).toHaveBeenCalledTimes(1);
  });

  test("if they never arrive, both report a timeout rather than the real point", async () => {
    await load();
    const errors: number[] = [];
    const ok = vi.fn();
    navigator.geolocation.getCurrentPosition(ok, (e) => errors.push(e.code));
    navigator.geolocation.watchPosition(ok, (e) => errors.push(e.code));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(errors).toEqual([3, 3]);
    expect(ok).not.toHaveBeenCalled();
    expect(nativeGet).not.toHaveBeenCalled();
    expect(nativeWatch).not.toHaveBeenCalled();
  });

  test("a replaced Promise or setTimeout can't answer early", async () => {
    await load();
    const got = vi.fn();
    vi.spyOn(Promise.prototype, "then").mockImplementation(() => Promise.resolve());
    vi.stubGlobal("setTimeout", (f: () => void) => f());
    navigator.geolocation.getCurrentPosition(got, got);
    vi.restoreAllMocks();
    expect(got).not.toHaveBeenCalled();
    expect(nativeGet).not.toHaveBeenCalled();
  });
});

describe("page code and the settings event", () => {
  test("nothing the listener leads to runs while the event is being dispatched", async () => {
    const { listener } = await load();
    const seen: Array<string | undefined> = [];
    const look = (): void => {
      seen.push(window.event?.type);
    };
    // Each of these is something the page could have replaced.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with .call below
    const has = Set.prototype.has;
    vi.spyOn(Set.prototype, "has").mockImplementation(function (this: Set<unknown>, v) {
      look();
      return has.call(this, v);
    });
    listener.onSettingsApplied(look);
    listener.whenSettings(look);
    await deliver();
    vi.restoreAllMocks();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(SETTINGS_EVENT);
  });
});
