/**
 * The content script keeps the document's seed name on its own global for the
 * seed files, which run in its isolated world (`shared/seed/event.ts`; issue
 * #295 follow-up). In Firefox's initial `about:blank` the channel comment is
 * gone before the seed files run, so this is the only place they can read it.
 */
import { describe, test, expect, vi, afterEach, type Mock } from "vitest";
import { presetChannel, SEED_EVENT } from "../../helpers/channel";
import { SEED_NAME_KEY, SEED_QUEUE_KEY, seedReadyEvent } from "@/shared/seed/event";
import { seedFileSource } from "@/shared/seed/catalog";

const scope = globalThis as Record<string, unknown>;

afterEach(() => {
  delete scope[SEED_NAME_KEY];
  delete scope[SEED_QUEUE_KEY];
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

  // WebKit runs the seed files before the injected script listens.
  test("sends the seeds again when the injected script asks, once", async () => {
    vi.resetModules();
    (browser.runtime.sendMessage as unknown as Mock).mockReturnValue(new Promise<never>(() => {}));
    // Its own names: the previous test's content script still listens on the others.
    const comment = document.createComment(
      `${process.env.EVENT_NAME || "__x_evt"} gsettings1 gannounce1 gseed1 gframe1 gwatch1`
    );
    document.documentElement.appendChild(comment);
    await import("@/content/index");
    // Run the files as the browser does, on the content script's global.
    for (const message of ["s:a", "z:Asia/Tokyo"]) {
      const run = window.eval(`(function (globalThis) {${seedFileSource(message)}})`) as (
        g: unknown
      ) => void;
      run(scope);
    }

    const got: unknown[] = [];
    const listener = (e: Event): void => {
      got.push((e as CustomEvent<unknown>).detail);
    };
    window.addEventListener("gseed1", listener);
    try {
      window.dispatchEvent(new CustomEvent(seedReadyEvent("gseed1")));
      window.dispatchEvent(new CustomEvent(seedReadyEvent("gseed1")));
      expect(got).toEqual(["s:a", "z:Asia/Tokyo"]);
    } finally {
      window.removeEventListener("gseed1", listener);
    }
  });
});
