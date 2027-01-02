/** The WebRTC Protection ⓘ: which text each build shows, and the button's wiring. */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { webrtcTooltipKey, wireWebrtcInfo } from "@/popup/webrtc-info";
const html = readFileSync("assets/popup.html", "utf8");
describe("webrtcTooltipKey", () => {
  test("a build with content scripts (Firefox, Chrome, Safari) gets the extension's text", () => {
    expect(webrtcTooltipKey({ content_scripts: [{ js: ["content/content.js"] }] })).toBe(
      "webrtc_tooltip"
    );
  });
  test("a manifest without content scripts (GeoSpoof Browser) gets the browser's text", () => {
    expect(webrtcTooltipKey({})).toBe("webrtc_tooltipGeoSpoofBrowser");
    expect(webrtcTooltipKey({ content_scripts: [] })).toBe("webrtc_tooltipGeoSpoofBrowser");
  });
  test("an unreadable manifest falls back to the extension's text", () => {
    expect(webrtcTooltipKey(undefined)).toBe("webrtc_tooltip");
  });
});
describe("wireWebrtcInfo", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = new DOMParser().parseFromString(
      html,
      "text/html"
    ).documentElement.innerHTML;
  });
  test("picks the text from the manifest before i18n runs", () => {
    vi.mocked(browser.runtime.getManifest).mockReturnValueOnce({
      manifest_version: 3,
      name: "GeoSpoof",
      version: "1.0.0",
    });
    wireWebrtcInfo();
    expect(document.getElementById("webrtcTooltip")?.dataset.i18n).toBe(
      "webrtc_tooltipGeoSpoofBrowser"
    );
  });
  test("a click opens it without touching the switch; a click elsewhere closes it", () => {
    wireWebrtcInfo();
    const info = document.getElementById("webrtcInfo")!;
    const tooltip = document.getElementById("webrtcTooltip")!;
    const toggle = document.getElementById("webrtcToggle") as HTMLInputElement;
    info.click();
    expect(info.getAttribute("aria-expanded")).toBe("true");
    expect(tooltip.classList.contains("visible")).toBe(true);
    expect(toggle.checked).toBe(false);
    info.click();
    expect(info.getAttribute("aria-expanded")).toBe("false");
    info.click();
    document.body.click();
    expect(info.getAttribute("aria-expanded")).toBe("false");
    expect(tooltip.classList.contains("visible")).toBe(false);
  });
});
