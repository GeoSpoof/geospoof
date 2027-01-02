/**
 * Safari: a frame's `Document` can't be reached through its window (WebKit
 * treats an `about:blank` frame's window globals as cross-origin), so the
 * parent reaches its `Document.prototype` through the document instance.
 * The parent's `lastModified` getter goes in there too, and parses the string
 * GeoSpoof's own getter returns: the frame's getter, whatever it is, is never
 * asked for a document's string.
 */
import { describe, expect, test, beforeAll, afterAll } from "vitest";
import * as state from "@/content/injected/state";
import { patchIframeWindow } from "@/content/injected/iframe-patching";

const TOKYO = { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 };

beforeAll(() => {
  state.setSpoofingEnabled(true);
  state.setTimezoneData(TOKYO);
});
afterAll(() => {
  state.setSpoofingEnabled(false);
  state.setTimezoneData(null);
});

describe("Safari: the parent's lastModified on a frame reached through its document", () => {
  test("installs over the frame's getter and never calls it for a document", () => {
    let frameCalls = 0;
    const frameProto = Object.create(Document.prototype) as object;
    Object.defineProperty(frameProto, "lastModified", {
      get() {
        frameCalls++;
        return "01/01/2000 00:00:00";
      },
      configurable: true,
      enumerable: true,
    });
    const doc = document.implementation.createHTMLDocument("frame");
    Object.setPrototypeOf(doc, frameProto);
    // A window whose `Document` throws, as WebKit's does for these frames.
    const frameWindow = {
      get Document(): never {
        throw new DOMException("Blocked a frame", "SecurityError");
      },
      document: doc,
    } as unknown as Window;
    patchIframeWindow(frameWindow);
    const read = (doc as unknown as { lastModified: string }).lastModified;
    expect(read).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);
    expect(read).not.toBe("01/01/2000 00:00:00");
    expect(frameCalls).toBe(0);
  });
});
