/**
 * How a seed file hands its value to the injected script. Its own module so the
 * build can import it without the catalog's zone and locale lists.
 *
 * The content script agrees the document's event names with the injected
 * script at document_start (`shared/channel.ts`) and keeps the seed name on its
 * own global under `SEED_NAME_KEY`. The seed files are registered in the same
 * isolated world and run before any page script. Each keeps its message on that
 * global under `SEED_QUEUE_KEY`, and dispatches it on the name if it's there.
 * The isolated world's global belongs to the extension: no script of the
 * page's, and no other frame, can read it, so the seeds don't need the name in
 * the page's DOM.
 *
 * The queue is for browsers that run the seed files before the injected script
 * (WebKit runs them between the two manifest scripts), when nothing is
 * listening yet. Once it listens, the injected script dispatches
 * `seedReadyEvent`, and the content script dispatches the queued messages
 * again, synchronously. A message applies once, so getting it twice is fine.
 *
 * Until the issue #295 follow-up the seed files ran in the page's world and read
 * the name from the channel comment. In Firefox's initial `about:blank`, where
 * the comment has to go as soon as both scripts have paired, that left them
 * nothing to read.
 */

/** Where the content script keeps the seed name on its isolated-world global. */
export const SEED_NAME_KEY = "__gsSeedName";

/** Where the seed files keep their messages on the isolated-world global. */
export const SEED_QUEUE_KEY = "__gsSeeds";

/** The event the injected script asks for the queued messages with. */
export function seedReadyEvent(seedName: string): string {
  return `${seedName}-ready`;
}
