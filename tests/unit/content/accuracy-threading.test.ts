/**
 * The accuracy a page reports comes from the user's setting and a per-install
 * seed. The content script resolves it, in the isolated world, and hands the
 * page only the number: a page that saw the seed could recognize this install
 * on every site.
 */
import { describe, test, expect, vi, type Mock } from "vitest";
import { resolveAccuracy } from "@/shared/accuracy/resolver";
import { detectDeviceClass } from "@/shared/accuracy/device-class";
import type { AccuracySetting } from "@/shared/types/settings";
import { presetChannel, SETTINGS_EVENT } from "../../helpers/channel";

const POINT = { latitude: 51.5074, longitude: -0.1278 };
const SEED = 987654;

/** Load the content script, push these settings, and return what the page gets. */
async function delivered(setting: AccuracySetting): Promise<Record<string, unknown>> {
  vi.resetModules();
  presetChannel();
  const runtime = browser.runtime as unknown as {
    sendMessage: Mock;
    onMessage: { addListener: Mock };
  };
  runtime.sendMessage.mockReturnValue(new Promise<never>(() => {}));
  runtime.onMessage.addListener.mockClear();
  await import("@/content/index");
  const push = runtime.onMessage.addListener.mock.calls.at(-1)![0] as (m: unknown) => void;

  let detail: Record<string, unknown> | undefined;
  const capture = (event: Event): void => {
    detail = (event as CustomEvent<Record<string, unknown>>).detail;
  };
  window.addEventListener(SETTINGS_EVENT, capture);
  push({
    type: "UPDATE_SETTINGS",
    payload: {
      enabled: true,
      location: { ...POINT, accuracy: 10 },
      timezone: null,
      debugLogging: false,
      verbosityLevel: "INFO",
      accuracySetting: setting,
      accuracySeed: SEED,
    },
  });
  window.removeEventListener(SETTINGS_EVENT, capture);
  return detail!;
}

describe("accuracy delivered to the page", () => {
  test("a fixed setting arrives as exactly those metres", async () => {
    const detail = await delivered({ mode: "fixed", meters: 250 });
    expect(detail.location).toEqual({ ...POINT, accuracy: 250 });
  });

  test("auto resolves with the real seed, matching the popup's Details", async () => {
    const detail = await delivered({ mode: "auto" });
    const popup = resolveAccuracy({
      setting: { mode: "auto" },
      deviceClass: detectDeviceClass(navigator),
      seed: SEED,
      ...POINT,
    });
    expect(detail.location).toEqual({ ...POINT, accuracy: popup });
  });

  test("neither the seed nor the setting reaches the page", async () => {
    const detail = await delivered({ mode: "auto" });
    expect(JSON.stringify(detail)).not.toContain(String(SEED));
    expect(JSON.stringify(detail)).not.toContain("accuracyS");
  });
});
