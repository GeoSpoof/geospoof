/**
 * The content script, the injected script and the seed files agree on random
 * event names per document (`shared/channel.ts`). A test that loads one side
 * leaves known names on the root element first, as the other side would have,
 * and then talks to the module under test on them.
 */
export const SETTINGS_EVENT = "gtestsettings0";
export const ANNOUNCE_EVENT = "gtestannounce0";
export const SEED_EVENT = "gtestseed0";
export const FRAME_EVENT = "gtestframe0";
export const WATCH_EVENT = "gtestwatch0";

/** Call before each fresh import of a module that opens the channel. */
export function presetChannel(): void {
  const mark = `${process.env.EVENT_NAME || "__x_evt"} `;
  document.documentElement.appendChild(
    document.createComment(
      `${mark}${SETTINGS_EVENT} ${ANNOUNCE_EVENT} ${SEED_EVENT} ${FRAME_EVENT} ${WATCH_EVENT}`
    )
  );
}

/**
 * Dispatch settings to the injected script, and wait for the microtask in
 * which it applies them (`content/injected/channel.ts`).
 */
export async function deliverSettings(detail: unknown): Promise<void> {
  window.dispatchEvent(new CustomEvent(SETTINGS_EVENT, { detail }));
  await Promise.resolve();
}
