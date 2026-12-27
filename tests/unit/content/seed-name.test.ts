/**
 * The content script keeps the document's seed name on its own global for the
 * seed files, which run in its isolated world (`shared/seed/event.ts`; issue
 * #295 follow-up). In Firefox's initial `about:blank` the channel comment is
 * gone before the seed files run, so this is the only place they can read it.
 */
import { describe, test, expect, vi, afterEach, type Mock } from "vitest";
import { presetChannel, SEED_EVENT } from "../../helpers/channel";
import { SEED_NAME_KEY } from "@/shared/seed/event";

const scope = globalThis as Record<string, unknown>;

afterEach(() => {
  delete scope[SEED_NAME_KEY];
  for (const n of Array.from(document.documentElement.childNodes)) {
    if (n.nodeType === Node.COMMENT_NODE) n.remove();
  }
});

describe("content script seed name", () => {
  test("is the name agreed with the injected script, set at load", async () => {
    vi.resetModules();
    (browser.runtime.sendMessage as unknown as Mock).mockReturnValue(new Promise<never>(() => {}));
    presetChannel();
    await import("@/content/index");
    expect(scope[SEED_NAME_KEY]).toBe(SEED_EVENT);
  });
});
