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
