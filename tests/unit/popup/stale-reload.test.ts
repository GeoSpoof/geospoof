/**
 * A settings reload the popup started before the user changed a control can
 * be answered after the change, with the stored value from before it. The
 * control keeps what the user chose: Location Protection reloads the popup
 * once its write (and the injection into open tabs) finishes, which can take
 * seconds with many tabs open, and a WebRTC Protection click in that time
 * used to flip back off while the stored setting turned on.
 *
 * Runs the real loadSettings against the full assets/popup.html.
 */
import fs from "fs";
import path from "path";
import type { Settings } from "@/shared/types/settings";
import { DEFAULT_SETTINGS } from "@/shared/types/settings";
import { loadSettings } from "@/popup/settings";
import { userChangeMark } from "@/popup/user-changes";
import { __resetSiteLocationsForTest } from "@/popup/site-locations";
import { TOKYO, TOKYO_NAME, TOKYO_TZ } from "../../helpers/site-locations";
const HTML = fs.readFileSync(path.join(__dirname, "../../../assets/popup.html"), "utf8");
const STORED: Settings = {
  ...DEFAULT_SETTINGS,
  enabled: true,
  onboardingCompleted: true,
  location: TOKYO,
  timezone: TOKYO_TZ,
  locationName: TOKYO_NAME,
  webrtcProtection: false,
  preserveGeolocationPrompt: false,
  debugLogging: false,
  showAddress: true,
  theme: "system",
};
/** loadSettings with its GET_SETTINGS answered only when `answer` is called. */
function heldReload(): { done: Promise<void>; answer: (s: Settings) => void } {
  let answer!: (s: Settings) => void;
  const held = new Promise<Settings>((resolve) => (answer = resolve));
  vi.mocked(browser.runtime.sendMessage).mockImplementation((message: unknown) => {
    const { type } = message as { type: string };
    if (type === "GET_SETTINGS") return held;
    if (type === "CHECK_TAB_INJECTION") return Promise.resolve({ injected: true, error: null });
    return Promise.resolve(undefined);
  });
  return { done: loadSettings(), answer };
}
function toggle(id: string): HTMLInputElement {
  return document.getElementById(id) as HTMLInputElement;
}
function userSets(el: HTMLInputElement | HTMLSelectElement, value: boolean | string): void {
  if (typeof value === "boolean") (el as HTMLInputElement).checked = value;
  else el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
describe("a reload answered after the user changed a control", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = HTML;
    __resetSiteLocationsForTest();
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 1, url: "https://example.org/" } as browser.tabs.Tab,
    ]);
  });
  afterEach(() => {
    vi.mocked(browser.tabs.query).mockReset().mockResolvedValue([]);
    vi.mocked(browser.runtime.sendMessage).mockReset();
  });
  test("keeps the switches and menus the user changed", async () => {
    const reload = heldReload();
    userSets(toggle("webrtcToggle"), true);
    userSets(toggle("preserveGeoPromptToggle"), true);
    userSets(toggle("debugLoggingToggle"), true);
    userSets(toggle("showAddressToggle"), false);
    userSets(document.getElementById("themeSelect") as HTMLSelectElement, "dark");
    reload.answer(STORED);
    await reload.done;
    expect(toggle("webrtcToggle").checked).toBe(true);
    expect(toggle("preserveGeoPromptToggle").checked).toBe(true);
    expect(toggle("debugLoggingToggle").checked).toBe(true);
    expect(toggle("showAddressToggle").checked).toBe(false);
    expect((document.getElementById("themeSelect") as HTMLSelectElement).value).toBe("dark");
  });
  test("still reflects every control the user left alone", async () => {
    toggle("webrtcToggle").checked = true;
    toggle("preserveGeoPromptToggle").checked = true;
    const reload = heldReload();
    userSets(toggle("debugLoggingToggle"), true);
    reload.answer(STORED);
    await reload.done;
    expect(toggle("protectionToggle").checked).toBe(true);
    expect(toggle("webrtcToggle").checked).toBe(false);
    expect(toggle("preserveGeoPromptToggle").checked).toBe(false);
  });
  test("a change made before the reload started is reflected from storage", async () => {
    userSets(toggle("webrtcToggle"), true);
    const reload = heldReload();
    reload.answer(STORED);
    await reload.done;
    expect(toggle("webrtcToggle").checked).toBe(false);
  });
  test("a preloaded snapshot keeps changes made after the caller's mark", async () => {
    vi.mocked(browser.runtime.sendMessage).mockResolvedValue(undefined);
    const mark = userChangeMark();
    userSets(toggle("webrtcToggle"), true);
    await loadSettings(STORED, mark);
    expect(toggle("webrtcToggle").checked).toBe(true);
  });
});
