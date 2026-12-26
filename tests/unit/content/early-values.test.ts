/**
 * The page side of the packaged early files (Firefox): each file's real source
 * is run before or after the injected script starts listening, which are the
 * two orders Firefox can run them in.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { earlyFileSource, type EarlyPart } from "@/shared/early-files";

const KEY = (process.env.EVENT_NAME || "__x_evt") + "_b";

/** Run a packaged file the way a content script runs: as a script in the page. */
function runFile(part: EarlyPart): void {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  (new Function(earlyFileSource(KEY, part)) as () => void)();
}

const leftover = (): boolean => Object.prototype.hasOwnProperty.call(globalThis, KEY);

let added: Array<Parameters<typeof window.addEventListener>>;

beforeEach(() => {
  vi.resetModules();
  added = [];
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((...args) => {
    added.push(args);
    add(...args);
  });
});

afterEach(() => {
  // Each test imports a fresh receiver; drop the previous one's listener.
  for (const [type, listener] of added) window.removeEventListener(type, listener);
  Reflect.deleteProperty(globalThis, KEY);
  vi.restoreAllMocks();
});

async function load() {
  const state = await import("@/content/injected/state");
  const { installEarlyValues } = await import("@/content/injected/bootstrap");
  return { state, installEarlyValues };
}

const PARTS: EarlyPart[] = [
  { timezone: "Asia/Kolkata" },
  { locale: { tag: "hi-IN", languages: ["hi-IN", "hi"] } },
  { webrtcProtection: true },
];

describe.each([
  ["before the injected script", true],
  ["after the injected script", false],
])("files that run %s", (_name, filesFirst) => {
  test("apply their values and leave nothing on the global", async () => {
    const { state, installEarlyValues } = await load();
    if (filesFirst) PARTS.forEach(runFile);
    installEarlyValues();
    if (!filesFirst) PARTS.forEach(runFile);

    expect(state.spoofingEnabled).toBe(true);
    // Offsets come from Intl, not from the file.
    expect(state.timezoneData).toEqual({ identifier: "Asia/Kolkata", offset: 330, dstOffset: 0 });
    expect(state.localeData).toEqual({ tag: "hi-IN", languages: ["hi-IN", "hi"] });
    expect(state.webrtcProtectionEnabled).toBe(true);
    // The settings event still decides; geolocation keeps waiting for it.
    expect(state.settingsReceived).toBe(false);
    expect(leftover()).toBe(false);
  });

  test("a zone this browser doesn't know changes nothing", async () => {
    const { state, installEarlyValues } = await load();
    if (filesFirst) runFile({ timezone: "Mars/Olympus_Mons" });
    installEarlyValues();
    if (!filesFirst) runFile({ timezone: "Mars/Olympus_Mons" });

    expect(state.spoofingEnabled).toBe(false);
    expect(state.timezoneData).toBeNull();
  });
});

test("a zone with daylight saving gets both offsets from Intl", async () => {
  const { state, installEarlyValues } = await load();
  installEarlyValues();
  runFile({ timezone: "Europe/Berlin" });
  expect(state.timezoneData?.dstOffset).toBe(60);
  expect([60, 120]).toContain(state.timezoneData?.offset);
});

test("values arriving after the real settings are ignored", async () => {
  const { state, installEarlyValues } = await load();
  installEarlyValues();
  state.setSettingsReceived(true);
  runFile({ timezone: "Europe/Berlin" });
  expect(state.timezoneData).toBeNull();
});
