/**
 * The injected script's end of the private channel (see `shared/channel.ts`).
 *
 * This runs in the page's world, so everything used after page scripts exist
 * comes from `shared/intrinsics.ts`: a page that replaced `dispatchEvent`,
 * `addEventListener`, `CustomEvent` or the `detail` getter would otherwise be
 * handed our events, and with them the private names.
 *
 * THE SETTINGS LISTENER MUST RUN NO CODE THE PAGE CAN REACH. While it runs,
 * `window.event` is our event, so any page function it called, such as a
 * replaced `Set.prototype.has` or a getter on `Object.prototype`, could read
 * the private name from `window.event.type` and forge settings with it. So the
 * listener only takes `detail` with captured functions and hands it to a
 * microtask, which runs after the dispatch, when there is no current event.
 *
 * The seed listener applies synchronously, because the page's first script
 * must already see the values. It is only open before the page's first script,
 * when no page code exists to reach.
 *
 * The frame listener follows the settings listener's rule: it takes the
 * event's `source` with a captured getter and hands it to a microtask.
 */
import { channelNames } from "@/shared/channel";
import { seedReadyEvent } from "@/shared/seed/event";
import { beforeFirstPageScript } from "@/shared/before-page-scripts";
import { afterDocumentOpen } from "@/shared/document-open";
import { isCrossOriginFrameContext } from "@/shared/frame-context";
import {
  NativeCustomEvent,
  NativeMessageEvent,
  NativeQueueMicrotask,
  bareObject,
  customEventDetail,
  eventTargetAddEventListener,
  eventTargetDispatchEvent,
  eventTargetRemoveEventListener,
  messageEventSource,
  windowPerformanceOf,
} from "@/shared/intrinsics";

/**
 * Deliver each settings `detail` from the content script to `receive`, in the
 * order sent, after the event's dispatch has ended. Call at init, before any
 * page script.
 */
export function openSettingsChannel(receive: (detail: unknown) => void): void {
  const name = channelNames().settings;
  const listener = (event: Event): void => {
    const detail = customEventDetail(event) as unknown;
    NativeQueueMicrotask(() => receive(detail));
  };
  eventTargetAddEventListener(window, name, listener);
  // `document.open` erases the listener; add it back (`shared/document-open.ts`).
  if (!__SAFARI__) afterDocumentOpen(() => eventTargetAddEventListener(window, name, listener));
}

/**
 * Deliver each seed `detail` to `receive` synchronously, until the page's first
 * script. Call at init, before any page script.
 */
export function openSeedChannel(receive: (detail: unknown) => void): void {
  const name = channelNames().seed;
  const listener = (event: Event): void => {
    receive(customEventDetail(event) as unknown);
  };
  eventTargetAddEventListener(window, name, listener);
  beforeFirstPageScript(() => eventTargetRemoveEventListener(window, name, listener));
}

/**
 * Ask the content script for the seeds that were sent before this script
 * listened (`shared/seed/event.ts`). They arrive during the call. Call once the
 * overrides are installed, before any page script.
 */
export function requestQueuedSeeds(): void {
  eventTargetDispatchEvent(window, new NativeCustomEvent(seedReadyEvent(channelNames().seed)));
}

/** Tell the content script a worker script is about to be fetched. */
export function announceFetch(url: string): void {
  eventTargetDispatchEvent(
    window,
    new NativeCustomEvent(channelNames().announce, bareObject({ detail: { url } }))
  );
}
/**
 * Deliver each frame the content script finds in a shadow root this script
 * can't open (`content/shadow-frames.ts`) to `receive`, after the event's
 * dispatch has ended. Not opened in a cross-origin frame context, where the
 * content script doesn't watch either. Call at init, before any page script.
 */
export function openFrameChannel(receive: (win: Window) => void): void {
  if (isCrossOriginFrameContext(window)) return;
  const name = channelNames().frame;
  const listener = (event: Event): void => {
    const source = messageEventSource(event) as Window | null;
    if (!source) return;
    NativeQueueMicrotask(() => receive(source));
  };
  eventTargetAddEventListener(window, name, listener);
  // `document.open` erases the listener; add it back (`shared/document-open.ts`).
  if (!__SAFARI__) afterDocumentOpen(() => eventTargetAddEventListener(window, name, listener));
}
/**
 * Where this closure's requests go, read once at init: an `EventTarget` both
 * worlds share, which `document.open` doesn't clear, and which no page
 * listener has a private name on. Outside Safari, this window's `performance`,
 * read with its own getter (`document.open` clears the window's listeners
 * there). On Safari, which keeps them, the window itself, which a page can't
 * replace: WebKit runs a frame's scripts again after `document.open`, after
 * the page's own code may have replaced the frame's `performance`.
 */
let ownTarget: EventTarget | null | undefined;
function requestTarget(): EventTarget | null {
  if (ownTarget === undefined) {
    if (__SAFARI__) {
      ownTarget = window;
    } else {
      try {
        ownTarget = windowPerformanceOf ? windowPerformanceOf(window) : null;
      } catch {
        ownTarget = null;
      }
    }
  }
  return ownTarget;
}
// Read now, while no page script has run.
requestTarget();
function dispatchRequest(target: EventTarget, win: Window, data: string): void {
  try {
    eventTargetDispatchEvent(
      target,
      new NativeMessageEvent(
        channelNames().watch,
        bareObject({ data, source: win }) as MessageEventInit
      )
    );
  } catch {
    // A window that is gone.
  }
}
/**
 * Ask this closure's content script about `win`'s document
 * (`content/shadow-frames.ts`): "w" watch a realm this script patched that runs
 * no content script of its own; "b" and "a" a `write`, `writeln` or `close`
 * starts and ended; "o" `document.open` ran; "c" `close` ran. The event goes to
 * `requestTarget()`, where only the content script listens under the name.
 */
export function request(win: Window, data: string): void {
  const target = requestTarget();
  if (target && NativeMessageEvent) dispatchRequest(target, win, data);
}
