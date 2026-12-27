/**
 * Frames GeoSpoof's own scripts must leave alone.
 *
 * `match_origin_as_fallback` (see `src/build/manifest.ts`) makes the browser
 * run the content scripts in `about:blank` and `about:srcdoc` frames, which
 * they never ran in before. When such a frame's parent and top window are
 * readable, the parent's iframe patching (`injected/iframe-patching.ts`)
 * already installed the overrides in it. Installing them a second time stacks
 * one `Date` wrapper on another, and local-time construction shifts twice:
 * with Tokyo spoofed from Los Angeles, `new Date(2020, 0, 1, 12).getHours()`
 * returned 19 on Firefox 162 and Chromium 160.
 *
 * Only `<iframe>` windows are patched by the parent. A window in `<object>`,
 * `<embed>` or `<frame>` runs these scripts itself.
 *
 * Both parent checks are needed. A readable parent under an unreadable top is an
 * `about:blank` frame inside a cross-origin frame, and the injected script
 * skips iframe patching there (`isCrossOriginFrame`), so nothing else covers
 * it. Opaque frames (`data:`, sandboxed) can't read their parent at all.
 */
import { tagNameOf } from "@/shared/intrinsics";

export function isParentPatchedFrame(win: Window = window): boolean {
  try {
    if (win === win.top) return false;
    if (win.location.protocol !== "about:") return false;
    const owner = win.frameElement;
    // The saved getter: the element is the parent's, and so is its `tagName`.
    if (owner && tagNameOf(owner) !== "IFRAME") return false;
    // Each read throws a SecurityError when that window is cross-origin.
    void win.parent.location.href;
    void win.top?.location.href;
    return win.top !== null;
  } catch {
    return false;
  }
}
