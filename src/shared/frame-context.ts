/**
 * Whether a script runs in a cross-origin frame context: a frame whose top
 * window it can't read (a third-party frame, an opaque `data:` or sandboxed
 * document, or a frame inside one). Iframe patching, insertion wrapping and
 * the shadow-root watch (`content/shadow-frames.ts`) aren't installed there:
 * installing them inside third-party frames such as Cloudflare Turnstile
 * breaks those scripts' self-checks (docs/API.md Known Limitations #4).
 *
 * The same test in the page's world and the content script's: reading
 * `top.location.origin` throws `SecurityError` in both for a cross-origin top
 * (measured in Firefox ESR 153, where content scripts read with their own
 * principal). Call before any page script can run in the realm; `top` and
 * `location` are unforgeable.
 */
export function isCrossOriginFrameContext(win: Window = window): boolean {
  try {
    if (win === win.top) return false;
    void win.top?.location.origin;
    return false;
  } catch {
    return true;
  }
}
