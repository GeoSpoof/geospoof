/**
 * The private event names the content script (isolated world), the injected
 * script (page world) and the early seed files (isolated world) talk over,
 * agreed per document (issue #295 verification, P1 and P2).
 *
 * All three talk through DOM events on `window`, which the page shares. A name
 * fixed at build time is public in every shipped copy (`EVENT_NAME` is the same
 * value, `_gsu`, in every release), so a page could forge the settings or the
 * seeds: identify GeoSpoof and pick the zone and language it reads, even with
 * protection off. So the names are random per document.
 *
 * The content script and the injected script run at document_start, before
 * anything of the page's, in either order. The first one here appends a comment
 * holding the names to the root element; the second takes them and removes it.
 * If the second never comes, the comment is removed before the page's first
 * script (`beforeFirstPageScript`), so no script of the document's own can read
 * it. The seed files the background registers run right after both, in the
 * content script's isolated world, and take the seed name from the content
 * script there, not from the comment (`shared/seed/event.ts`).
 *
 * The comment goes as soon as both scripts have it because of the initial
 * `about:blank` of a frame that a `data:` or cross-origin frame creates: both
 * scripts run synchronously inside the creating script's `append`, which reads
 * the frame's DOM as soon as it returns. Until the issue #295 follow-up the
 * comment stayed for the seed files: on Chromium that script could read it
 * (with protection on or off), and on Firefox, which removed it early there,
 * the seed files found nothing and the frame's first script read the real zone.
 *
 * What this doesn't cover, because something of the page's is already running:
 * - a same-origin parent or opener that watches a new document with a
 *   MutationObserver before it has its root element can read the comment. It
 *   can already take native functions from that document, so it can learn the
 *   real values without it.
 * - a Firefox tab that was open when the extension was installed or updated,
 *   where the browser runs these scripts late. A page written to expect that
 *   could read the comment for a moment. A reload ends it.
 *
 * Why a child node and not something simpler:
 * - No event: a page can attach listeners to a same-origin frame or popup
 *   before it loads, and they would see any event with a known name.
 * - No attribute: the root element already has its markup attributes when these
 *   scripts run, so a page could write its own names into `<html>`.
 *   It has no children yet; the parser adds them afterwards.
 *
 * Safari does the same. It runs both scripts from the manifest, the content
 * script in its own world, so the comment reaches both there too.
 *
 * Two names carry no event on `window` from the page's side: `frame` is a
 * `MessageEvent` the content script dispatches with a frame's window as its
 * `source`, and `watch` is the injected script's request, dispatched on
 * `performance` (`content/shadow-frames.ts`).
 */
import { beforeFirstPageScript } from "./before-page-scripts";

/* eslint-disable no-var */
declare var process: { env: Record<string, string | undefined> };
/* eslint-enable no-var */

/** Marks our comment: the build value and a space, then the five names. */
export const CHANNEL_MARK = `${process.env.EVENT_NAME || "__x_evt"} `;

export interface ChannelNames {
  /** Event carrying settings, content script to injected script. */
  settings: string;
  /** Event announcing a worker fetch, injected script to content script. */
  announce: string;
  /** Event carrying early seeds, seed files to injected script. */
  seed: string;
  /** Event handing over a frame in a shadow root, content script to injected script. */
  frame: string;
  /** Event asking the content script to watch a document, injected script to content script. */
  watch: string;
}

function randomName(): string {
  const words = crypto.getRandomValues(new Uint32Array(4));
  let name = "g";
  for (let i = 0; i < words.length; i++) name += words[i].toString(36);
  return name;
}

function freshNames(): ChannelNames {
  return {
    settings: randomName(),
    announce: randomName(),
    seed: randomName(),
    frame: randomName(),
    watch: randomName(),
  };
}
let agreed: ChannelNames | null = null;

/**
 * This document's names. The first call agrees them with the other script; call
 * it at module load or init, before any page script can run, and only in a
 * frame where the script is active (the frame guard's idle frames must leave
 * the DOM alone).
 */
export function channelNames(): ChannelNames {
  agreed ??= agreeNames();
  return agreed;
}

function agreeNames(): ChannelNames {
  const root = document.documentElement;
  if (!root) return freshNames();
  for (let node = root.firstChild; node; node = node.nextSibling) {
    if (node.nodeType !== Node.COMMENT_NODE) continue;
    const data = (node as Comment).data;
    if (data.indexOf(CHANNEL_MARK) !== 0) continue;
    // Runs before any page script (see `channelNames`), so nothing here is the page's.
    // eslint-disable-next-line no-restricted-syntax
    const [settings, announce, seed, frame, watch] = data.slice(CHANNEL_MARK.length).split(" ");
    if (!settings || !announce || !seed || !frame || !watch) continue;
    // Both scripts have the names now, and nothing else reads the comment (the
    // seed files take theirs from the content script). Removed at once: in an
    // initial `about:blank` both scripts run synchronously inside the page
    // script that made the frame, which would see it when control returns.
    root.removeChild(node);
    return { settings, announce, seed, frame, watch };
  }
  const names = freshNames();
  // Chromium and Safari run the injected script only at document_start. A content script
  // the background adds to an already-loaded tab has nothing to pair with, and
  // a comment would only show the page its names. That tab may still be
  // loading ("interactive"); document_start is always "loading", where skipping
  // the comment would leave the two unpaired.
  if (!__FIREFOX__ && document.readyState !== "loading") return names;
  const comment = document.createComment(
    `${CHANNEL_MARK}${names.settings} ${names.announce} ${names.seed} ${names.frame} ${names.watch}`
  );
  root.appendChild(comment);
  // Removed before the page's first script, whether or not the other script
  // and the seeds took it.
  beforeFirstPageScript(() => comment.remove());
  return names;
}
