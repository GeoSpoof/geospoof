/**
 * How a seed file finds the document's private seed event. Its own module so
 * the build can import it without the catalog's zone and locale lists.
 *
 * The content script agrees the document's event names with the injected
 * script at document_start (`shared/channel.ts`) and keeps the seed name on its
 * own global under `SEED_NAME_KEY`. The seed files are registered in the same
 * isolated world, run right after both manifest scripts and before any page
 * script, read the name there and dispatch on it. The isolated world's global
 * belongs to the extension: no script of the page's, and no other frame, can
 * read it, so the seeds don't need the name in the page's DOM.
 *
 * Until the issue #295 follow-up the seed files ran in the page's world and read
 * the name from the channel comment. In Firefox's initial `about:blank`, where
 * the comment has to go as soon as both scripts have paired, that left them
 * nothing to read.
 */

/** Where the content script keeps the seed name on its isolated-world global. */
export const SEED_NAME_KEY = "__gsSeedName";
