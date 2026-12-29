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
 */
import { channelNames } from "@/shared/channel";
import { seedReadyEvent } from "@/shared/seed/event";
import { beforeFirstPageScript } from "@/shared/before-page-scripts";
import { afterDocumentOpen } from "@/shared/document-open";
import {
  NativeCustomEvent,
  NativeQueueMicrotask,
  bareObject,
  customEventDetail,
  eventTargetAddEventListener,
  eventTargetDispatchEvent,
  eventTargetRemoveEventListener,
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
