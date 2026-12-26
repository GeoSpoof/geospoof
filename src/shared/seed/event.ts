/**
 * How a seed file finds the document's private seed event. Its own module so
 * the build can import it without the catalog's zone and locale lists.
 *
 * The content script and the injected script leave a comment on the root
 * element at document_start, `<EVENT_NAME> <settings> <announce> <seed>`
 * (`shared/channel.ts`, which owns the format). A seed file runs right after
 * both and before any page script, reads the seed name from it, and dispatches
 * on that name; a page never sees the comment, so it can't learn the name.
 */

/** The comment's mark for a build's `EVENT_NAME`. Must match `CHANNEL_MARK`. */
export function seedChannelMark(eventName: string): string {
  return `${eventName} `;
}
