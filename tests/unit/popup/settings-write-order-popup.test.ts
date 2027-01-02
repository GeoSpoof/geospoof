/**
 * The popup entry point's own writes (Theme, Language, Debug logging,
 * Verbosity, VPN sync) and its startup read, driven through the real handlers
 * in src/popup/index.ts. A settings reload that reads while one of those writes
 * is in flight must not put the control back to the stored value from before it.
 */
import fs from "fs";
import path from "path";
import { loadSettings } from "@/popup/settings";
import { heldBackground, settle, type HeldBackground } from "../../helpers/popup-background";

/** index.ts's DOMContentLoaded handler, captured so each startup test can run it. */
let startPopup: () => void = () => {};

beforeAll(async () => {
  const html = fs.readFileSync(path.join(__dirname, "../../../assets/popup.html"), "utf8");
  document.documentElement.innerHTML = html;
  const addListener = vi.spyOn(document, "addEventListener");
  heldBackground();
  await import("@/popup/index");
  const call = addListener.mock.calls.find(([type]) => type === "DOMContentLoaded");
  addListener.mockRestore();
  if (!call) throw new Error("index.ts registered no DOMContentLoaded handler");
  const handler = call[1] as EventListener;
  startPopup = () => handler(new Event("DOMContentLoaded"));
  startPopup();
  await settle();
});

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function change(el: HTMLInputElement | HTMLSelectElement, value: string | boolean): void {
  if (el instanceof HTMLInputElement) el.checked = value as boolean;
  else el.value = value as string;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** A reload that reads while the writes are held, answered once it has started. */
async function reloadDuringWrites(bg: HeldBackground): Promise<void> {
  const loading = loadSettings();
  await settle();
  bg.answerWrites();
  await loading;
}

describe("the popup's writes and a settings reload", () => {
  test("Theme survives the reload", async () => {
    const bg = heldBackground({ theme: "system" });
    await loadSettings();
    change(byId("themeSelect"), "dark");

    await reloadDuringWrites(bg);

    expect(bg.stored.theme).toBe("dark");
    expect(byId<HTMLSelectElement>("themeSelect").value).toBe("dark");
    expect(document.body.classList.contains("theme-dark")).toBe(true);
  });

  test("Language survives the reload", async () => {
    const bg = heldBackground({ uiLanguage: "" });
    await loadSettings();
    change(byId("languageSelect"), "fr");

    await reloadDuringWrites(bg);

    expect(bg.stored.uiLanguage).toBe("fr");
    expect(byId<HTMLSelectElement>("languageSelect").value).toBe("fr");
    // Let the handler's own reload finish before the next test.
    await settle();
  });

  test("Verbosity survives the reload", async () => {
    const bg = heldBackground({ debugLogging: true, verbosityLevel: "INFO" });
    await loadSettings();
    change(byId("verbosityLevel"), "DEBUG");

    await reloadDuringWrites(bg);

    expect(bg.stored.verbosityLevel).toBe("DEBUG");
    expect(byId<HTMLSelectElement>("verbosityLevel").value).toBe("DEBUG");
  });

  test("Debug logging survives the reload", async () => {
    const bg = heldBackground({ debugLogging: false });
    await loadSettings();
    change(byId("debugLoggingToggle"), true);

    await reloadDuringWrites(bg);

    expect(bg.stored.debugLogging).toBe(true);
    expect(byId<HTMLInputElement>("debugLoggingToggle").checked).toBe(true);
    expect(byId("verbositySelector").style.display).toBe("block");
  });

  test("VPN sync turned on stays on while the sync runs", async () => {
    const bg = heldBackground({ vpnSyncEnabled: false });
    await loadSettings();
    change(byId("vpnSyncToggle"), true);

    await reloadDuringWrites(bg);

    expect(bg.stored.vpnSyncEnabled).toBe(true);
    expect(byId<HTMLInputElement>("vpnSyncToggle").checked).toBe(true);
    expect(byId("vpnSyncMode").style.display).toBe("block");
    await settle();
  });

  test("VPN sync turned off stays off while it's being turned off", async () => {
    const bg = heldBackground({
      vpnSyncEnabled: true,
      location: { latitude: 48.8566, longitude: 2.3522, accuracy: 20 },
      locationName: { city: "Paris", country: "France", displayName: "Paris, France" },
    });
    await loadSettings();
    expect(byId<HTMLInputElement>("vpnSyncToggle").checked).toBe(true);
    change(byId("vpnSyncToggle"), false);

    await reloadDuringWrites(bg);

    expect(bg.stored.vpnSyncEnabled).toBe(false);
    expect(byId<HTMLInputElement>("vpnSyncToggle").checked).toBe(false);
    expect(byId("vpnSyncMode").style.display).toBe("none");
    await settle();
  });

  test("the startup read doesn't undo a change made while it was out", async () => {
    const bg = heldBackground({ theme: "system" });
    await loadSettings();
    bg.holdNextRead();
    startPopup();
    await settle();
    expect(bg.reads()).toBe(2);

    // Theme changed while the startup read is out; the read answers first,
    // from before the write.
    change(byId("themeSelect"), "dark");
    bg.answerRead();
    await settle();
    bg.answerWrites();
    await settle();

    expect(bg.stored.theme).toBe("dark");
    expect(byId<HTMLSelectElement>("themeSelect").value).toBe("dark");
    expect(document.body.classList.contains("theme-dark")).toBe(true);
  });

  test("the startup render reads again after a change made while it loads the language", async () => {
    const bg = heldBackground({ uiLanguage: "fr", verbosityLevel: "INFO", debugLogging: true });
    await loadSettings();
    // Hold the French catalog, which startup fetches between its read and its render.
    let answerCatalog = (): void => {};
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          answerCatalog = () => resolve({ ok: false } as Response);
        })
    );
    startPopup();
    await settle();
    expect(fetch).toHaveBeenCalled();

    change(byId("verbosityLevel"), "DEBUG");
    bg.answerWrites();
    await settle();
    answerCatalog();
    await settle();

    expect(bg.stored.verbosityLevel).toBe("DEBUG");
    expect(byId<HTMLSelectElement>("verbosityLevel").value).toBe("DEBUG");
  });
});
