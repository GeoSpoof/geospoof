/**
 * loadSettings() renders the settings as stored after the toggle writes the
 * popup has in flight. Location Protection's handler reloads the settings; a
 * WebRTC Protection click while that reload read them got the setting from
 * before its write and was unchecked again (E2E setup, CI, 2027-01-02).
 */
import fs from "fs";
import path from "path";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";
import { loadSettings, trackSettingsWrite } from "@/popup/settings";
import { initAccuracyControl } from "@/popup/accuracy";
import { initPrecisionCadenceControl, initPrecisionControl } from "@/popup/precision";
import { initLocaleControl } from "@/popup/locale";
import { heldBackground, settle, type HeldBackground } from "../../helpers/popup-background";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** A background whose stored WebRTC setting the test changes; counts GET_SETTINGS reads. */
function background(onRead: () => void = () => {}): { stored: Settings; reads: () => number } {
  const stored: Settings = {
    ...DEFAULT_SETTINGS,
    onboardingCompleted: true,
    webrtcProtection: false,
  };
  let reads = 0;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(((message: { type: string }) => {
    if (message.type !== "GET_SETTINGS") return Promise.resolve(undefined);
    reads++;
    const snapshot = { ...stored };
    onRead();
    return Promise.resolve(snapshot);
  }) as never);
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  return { stored, reads: () => reads };
}

const webrtcToggle = (): HTMLInputElement =>
  document.getElementById("webrtcToggle") as HTMLInputElement;

describe("loadSettings and toggle writes", () => {
  beforeEach(() => {
    const html = fs.readFileSync(path.join(__dirname, "../../../assets/popup.html"), "utf8");
    document.documentElement.innerHTML = html;
  });

  test("reads the settings only after a write in flight has been answered", async () => {
    const { stored, reads } = background();
    const write = deferred();
    webrtcToggle().checked = true;
    void trackSettingsWrite(write.promise);

    const loading = loadSettings();
    await new Promise((r) => setTimeout(r, 0));
    expect(reads()).toBe(0);

    stored.webrtcProtection = true;
    write.resolve();
    await loading;
    expect(webrtcToggle().checked).toBe(true);
  });

  test("reads again when a write starts while it reads", async () => {
    const write = deferred();
    let first = true;
    const { stored, reads } = background(() => {
      if (!first) return;
      first = false;
      // The click lands after the read was sent, before its answer.
      webrtcToggle().checked = true;
      void trackSettingsWrite(write.promise).then(() => undefined);
      setTimeout(() => {
        stored.webrtcProtection = true;
        write.resolve();
      }, 0);
    });

    await loadSettings();
    expect(reads()).toBeGreaterThanOrEqual(2);
    expect(webrtcToggle().checked).toBe(true);
  });

  test("a failed write doesn't hold the reload back", async () => {
    const { reads } = background();
    const failed = Promise.reject(new Error("no background"));
    void trackSettingsWrite(failed).catch(() => undefined);
    await loadSettings();
    expect(reads()).toBeGreaterThanOrEqual(1);
    expect(webrtcToggle().checked).toBe(false);
  });
});

/**
 * The Settings controls with a module of their own send their writes from that
 * module. Each is changed through its real handler, a reload runs while the
 * write is held, and the control must still show the new value after it.
 */
describe("loadSettings and the Settings controls' writes", () => {
  beforeEach(() => {
    const html = fs.readFileSync(path.join(__dirname, "../../../assets/popup.html"), "utf8");
    document.documentElement.innerHTML = html;
  });

  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

  function change(el: HTMLInputElement | HTMLSelectElement, value: string): void {
    if (el instanceof HTMLInputElement && el.type === "radio") el.checked = true;
    else el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** A reload that reads while the writes are held, answered once it has started. */
  async function reloadDuringWrites(bg: HeldBackground): Promise<void> {
    const loading = loadSettings();
    await settle();
    bg.answerWrites();
    await loading;
  }

  test("Accuracy: a committed Custom value survives the reload", async () => {
    const bg = heldBackground();
    initAccuracyControl();
    change(byId("accuracySelect"), "custom");
    const input = byId<HTMLInputElement>("accuracyCustomInput");
    input.value = "50";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    byId<HTMLButtonElement>("accuracyCustomConfirm").click();

    await reloadDuringWrites(bg);

    expect(bg.stored.accuracySetting).toEqual({ mode: "fixed", meters: 50 });
    expect(byId<HTMLSelectElement>("accuracySelect").value).toBe("custom");
    expect(input.value).toBe("50");
  });

  test("Randomize: a Distance survives the reload", async () => {
    const bg = heldBackground();
    initPrecisionControl();
    const radio = byId<HTMLInputElement>("randomizeDistance100");
    change(radio, "100");

    await reloadDuringWrites(bg);

    expect(bg.stored.locationPrecision).toEqual({ mode: "approximate", radiusMeters: 100 });
    expect(radio.checked).toBe(true);
  });

  test("Randomize: a Pick a new point cadence survives the reload", async () => {
    const bg = heldBackground({ locationPrecision: { mode: "approximate", radiusMeters: 100 } });
    initPrecisionCadenceControl();
    const select = byId<HTMLSelectElement>("precisionCadenceSelect");
    change(select, "hour");

    await reloadDuringWrites(bg);

    expect(bg.stored.precisionCadence).toBe("hour");
    expect(select.value).toBe("hour");
  });

  test("Reported language: a new choice survives the reload", async () => {
    const bg = heldBackground();
    initLocaleControl();
    const select = byId<HTMLSelectElement>("localeSelect");
    change(select, "match");

    await reloadDuringWrites(bg);

    expect(bg.stored.localeSpoofing).toEqual({ mode: "match" });
    expect(select.value).toBe("match");
  });
});
