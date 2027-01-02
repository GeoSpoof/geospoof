/**
 * DOM insertion wrapping for the top window.
 *
 * Arkenfox creates iframes via innerHTML + appendChild and immediately
 * accesses window[numberOfIframes] synchronously. MutationObserver is
 * async and fires too late. `insertion-wrappers.ts` scans for frames
 * synchronously; the observer catches what the HTML parser inserts.
 */
import {
  NativeMutationObserver,
  addedNodesOf,
  bareObject,
  mutationObserverObserve,
} from "@/shared/intrinsics";
import { patchIframeWindow, scanAndPatchIframes, schedulePendingCheck } from "./iframe-patching";
import { installInsertionWrappers } from "./insertion-wrappers";

/**
 * Install DOM insertion method wrappers and MutationObserver fallback.
 * Called by index.ts during initialization.
 */
export function installDomInsertionWrapping(): void {
  installInsertionWrappers(window, scanAndPatchIframes, schedulePendingCheck, patchIframeWindow);

  // Fallback: MutationObserver for edge cases (e.g., iframes created by
  // browser internals or patterns we haven't wrapped).
  const iframeObserver = new NativeMutationObserver((mutations) => {
    for (let i = 0; i < mutations.length; i++) {
      const mutation = mutations[i];
      const items = addedNodesOf(mutation);
      for (let j = 0; j < items.length; j++) {
        const node = items[j];
        scanAndPatchIframes(node);
      }
    }
  });

  if (document.documentElement) {
    mutationObserverObserve(
      iframeObserver,
      document.documentElement,
      bareObject({ childList: true, subtree: true })
    );
  }
}
