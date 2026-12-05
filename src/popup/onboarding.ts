/**
 * Onboarding
 * Show/close the first-run onboarding dialog.
 *
 * `#onboardingDialog` is a native `<dialog>` opened with `showModal()`, so the
 * browser makes the page behind it inert, keeps focus inside it, closes it on
 * Escape and returns focus when it closes. Every way it closes (Get Started or
 * Escape) counts as finishing onboarding: both are the user dismissing the
 * first-run tips, and a dismissed tip shouldn't come back on the next open.
 */

let wired = false;

/** Set once the dialog has closed, so a later loadSettings() pass can't reopen it. */
let dismissed = false;

function dialog(): HTMLDialogElement | null {
  return document.getElementById("onboardingDialog") as HTMLDialogElement | null;
}

function wire(el: HTMLDialogElement): void {
  if (wired) return;
  wired = true;
  el.addEventListener("close", () => {
    dismissed = true;
    void completeOnboarding();
  });
}

async function completeOnboarding(): Promise<void> {
  try {
    await browser.runtime.sendMessage({ type: "COMPLETE_ONBOARDING" });
  } catch (error: unknown) {
    console.error("Failed to complete onboarding:", error);
  }
}

export function showOnboarding(): void {
  const el = dialog();
  if (!el || el.open || dismissed) return;
  wire(el);
  el.showModal();
}

/** Get Started: close the dialog; its `close` listener records completion. */
export function closeOnboarding(): void {
  dialog()?.close();
}
