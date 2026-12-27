/**
 * Safari pairs the content script and the injected script on random names too.
 * With the build's public name, a page could send its own settings event and
 * switch protection off.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const BUILD_NAME = process.env.EVENT_NAME || "__x_evt";
const root = document.documentElement;
const comments = (): Comment[] =>
  Array.from(root.childNodes).filter((n): n is Comment => n.nodeType === Node.COMMENT_NODE);

async function load() {
  vi.resetModules();
  return (await import("@/shared/channel")).channelNames();
}

function readyState(value: DocumentReadyState): void {
  Object.defineProperty(document, "readyState", { value, configurable: true });
}

beforeEach(() => comments().forEach((c) => c.remove()));
afterEach(() => {
  delete (document as unknown as { readyState?: string }).readyState;
  comments().forEach((c) => c.remove());
});

describe("Safari channel names", () => {
  test("are random, shared by both scripts, and leave nothing behind", async () => {
    readyState("loading");
    const first = await load();
    const second = await load();
    expect(second).toEqual(first);
    expect(comments()).toHaveLength(0);
    for (const name of Object.values(first)) expect(name).not.toContain(BUILD_NAME);
  });

  test("differ from one document to the next", async () => {
    readyState("loading");
    const first = await load();
    comments().forEach((c) => c.remove());
    expect((await load()).settings).not.toBe(first.settings);
  });

  test("a script added to a loaded tab leaves no comment for the page to read", async () => {
    readyState("complete");
    await load();
    expect(comments()).toHaveLength(0);
  });
});
