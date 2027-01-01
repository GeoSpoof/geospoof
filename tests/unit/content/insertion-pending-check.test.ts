/**
 * `document.write`, `writeln` and `execCommand` scan the document only when its
 * frames changed (finding 8), but frames in shadow trees aren't in the window's
 * frame list. The waiting shadow-tree frames must be looked at after every call
 * all the same: the parser can put back an element whose shadow tree holds one.
 */
import { describe, test, expect, vi, beforeAll, beforeEach } from "vitest";
const scan = vi.fn<(node: Node) => void>();
const checkPending = vi.fn<() => void>();
describe("document.write, writeln and execCommand", () => {
  beforeAll(async () => {
    // jsdom has no execCommand; a no-op stands in for the native.
    (Document.prototype as unknown as Record<string, unknown>).execCommand = function () {
      return false;
    };
    // The injected script agrees its channel names at init, before any write.
    const { channelNames } = await import("@/shared/channel");
    channelNames();
    const { installInsertionWrappers } = await import("@/content/injected/insertion-wrappers");
    installInsertionWrappers(window, scan, checkPending, () => {});
  });
  beforeEach(() => {
    scan.mockClear();
    checkPending.mockClear();
  });
  const calls: Array<[string, () => void]> = [
    ["write", () => document.write("<b>text</b>")],
    ["writeln", () => document.writeln("<b>text</b>")],
    ["execCommand", () => document.execCommand("insertHTML", false, "<b>text</b>")],
  ];
  test.each(calls)("%s with no new frame checks the waiting frames", (_name, run) => {
    run();
    expect(scan).not.toHaveBeenCalled();
    expect(checkPending).toHaveBeenCalledTimes(1);
  });
  test("write that adds a frame scans the document", () => {
    document.write('<iframe name="written"></iframe>');
    expect(scan).toHaveBeenCalledWith(document);
  });
});
