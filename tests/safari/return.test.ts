/**
 * Changing settings in the GeoSpoof app and coming back to Safari loads nothing
 * and switches no tab, so an open page asks for its settings when returned to.
 */
import { afterEach, describe, expect, test, vi, type Mock } from "vitest";
import { presetChannel } from "../helpers/channel";

function visibility(value: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", { value, configurable: true });
}

afterEach(() => {
  delete (document as unknown as { visibilityState?: string }).visibilityState;
});

describe("returning to Safari", () => {
  test("asks for the settings again, at most once a second", async () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const send = browser.runtime.sendMessage as unknown as Mock;
    send.mockReset();
    send.mockReturnValue(new Promise<never>(() => {}));
    const requests = (): number =>
      send.mock.calls.filter(([m]) => (m as { type: string }).type === "GET_SETTINGS").length;

    vi.resetModules();
    presetChannel();
    visibility("visible");
    await import("@/content/index");
    expect(requests()).toBe(1); // the page load

    // Just loaded: nothing can have changed yet.
    clock = 500;
    window.dispatchEvent(new Event("focus"));
    expect(requests()).toBe(1);

    // Left for the app: hidden asks nothing.
    clock = 10_000;
    visibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(requests()).toBe(1);

    // Back: iOS reports both, and one request is enough.
    visibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(requests()).toBe(2);

    // A Mac window that stayed visible only regains focus.
    clock = 20_000;
    window.dispatchEvent(new Event("focus"));
    expect(requests()).toBe(3);
  });
});
