/**
 * The ⓘ beside WebRTC Protection: what the switch does, in plain words, for
 * the build the popup is running in.
 *
 * In the Firefox, Chromium and Safari builds the switch has a page layer
 * (`src/content/injected/webrtc.ts`): a page's WebRTC connections gather no
 * addresses at all, so no IP address reaches the page through WebRTC and calls
 * in websites can't connect. Firefox and Chromium also get the browser's own
 * `disable_non_proxied_udp` policy (`src/background/webrtc.ts`).
 *
 * GeoSpoof Browser's built-in add-on has no content scripts (its manifest
 * drops them), and there the switch turns on only Firefox's
 * `media.peerconnection.ice.proxy_only_if_behind_proxy` (set by the browser,
 * GeoSpoof/geospoof-browser extension patch X8): a page loaded through a proxy
 * gets WebRTC only through that proxy, and without a proxy WebRTC is stock
 * Firefox's, IP address included. So it gets its own text. The manifest is
 * the test because the missing page layer is exactly what changes the answer.
 */
type ManifestLike = { content_scripts?: unknown };
/**
 * The message key for the ⓘ's text: GeoSpoof Browser's when the manifest has no
 * content scripts, the extension's otherwise (an unreadable manifest included).
 */
export function webrtcTooltipKey(manifest: ManifestLike | undefined): string {
  if (!manifest) return "webrtc_tooltip";
  const scripts = manifest.content_scripts;
  const hasPageLayer = Array.isArray(scripts) && scripts.length > 0;
  return hasPageLayer ? "webrtc_tooltip" : "webrtc_tooltipGeoSpoofBrowser";
}
/**
 * Point the ⓘ's text at this build's message and wire the button: a click
 * toggles it, a click anywhere else closes it, as the Sync with VPN ⓘ does.
 * Call before the first `applyI18n()`, which then fills in the text.
 */
export function wireWebrtcInfo(): void {
  const button = document.getElementById("webrtcInfo");
  const tooltip = document.getElementById("webrtcTooltip");
  if (!button || !tooltip) return;
  let manifest: ManifestLike | undefined;
  try {
    manifest = browser.runtime.getManifest();
  } catch {
    manifest = undefined;
  }
  tooltip.dataset.i18n = webrtcTooltipKey(manifest);
  const setOpen = (open: boolean): void => {
    tooltip.classList.toggle("visible", open);
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(!tooltip.classList.contains("visible"));
  });
  document.addEventListener("click", (e: Event) => {
    if (!button.contains(e.target as Node)) setOpen(false);
  });
}
