/**
 * Safari: the parent patches an about: frame's realm once. A second sight of
 * the same realm (a getter read again, the insertion scan and the load
 * listener all reaching it) leaves it as it is.
 */
import { describe, expect, test } from "vitest";
import * as state from "@/content/injected/state";
import { patchIframeWindow } from "@/content/injected/iframe-patching";

describe("Safari: claimRealm", () => {
  test("patches an about: frame's realm once and not again", () => {
    state.setSpoofingEnabled(true);
    state.setTimezoneData({ identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 });
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const win = frame.contentWindow!;
    const native = (win as unknown as { Date: DateConstructor }).Date;
    patchIframeWindow(win);
    const first = (win as unknown as { Date: DateConstructor }).Date;
    expect(first).not.toBe(native);
    patchIframeWindow(win);
    expect((win as unknown as { Date: DateConstructor }).Date).toBe(first);
    expect(new first(2024, 0, 15, 12).getTime()).toBe(Date.UTC(2024, 0, 15, 3));
    state.setSpoofingEnabled(false);
    state.setTimezoneData(null);
  });
});
