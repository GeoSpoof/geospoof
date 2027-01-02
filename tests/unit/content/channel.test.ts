/**
 * The names the content script and the injected script agree on per document
 * (`shared/channel.ts`; issue #295 verification, P1 and P2). Whichever script
 * runs first leaves them in a comment on the root element; the second takes
 * them and removes it. If no second script comes, the comment is still removed
 * before the page's first script. The seed files take their name from the
 * content script, not the comment (`shared/seed/event.ts`).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { presetChannel, SETTINGS_EVENT } from "../../helpers/channel";

const MARK = `${process.env.EVENT_NAME || "__x_evt"} `;
const root = document.documentElement;
const comments = (): Comment[] =>
  Array.from(root.childNodes).filter((n): n is Comment => n.nodeType === Node.COMMENT_NODE);

async function load() {
  vi.resetModules();
  return (await import("@/shared/channel")).channelNames();
}

/** Pretend the document is still being parsed, as it is at document_start. */
function parsing(): void {
  Object.defineProperty(document, "readyState", { value: "loading", configurable: true });
}

beforeEach(() => {
  comments().forEach((c) => c.remove());
});

afterEach(() => {
  delete (document as unknown as { readyState?: string }).readyState;
  comments().forEach((c) => c.remove());
});

describe("channel names", () => {
  test("both scripts get the same names at document_start, and the second removes the comment", async () => {
    parsing();
    const first = await load();
    expect(comments()).toHaveLength(1);
    expect(comments()[0].data).toBe(
      `${MARK}${first.settings} ${first.announce} ${first.seed} ${first.frame} ${first.watch}`
    );
    const second = await load();
    expect(second).toEqual(first);
    // At once: in an initial about:blank the page script that made the frame
    // runs on as soon as both scripts return (issue #295 follow-up).
    expect(comments()).toHaveLength(0);
  });

  test("without a second script, the comment is still gone before the page's first script", async () => {
    parsing();
    await load();
    expect(comments()).toHaveLength(1);
    // jsdom's document already has its <head>, so the parser's next node ends the wait.
    document.body.appendChild(document.createElement("script"));
    await Promise.resolve();
    expect(comments()).toHaveLength(0);
  });

  test("injected late (readyState past loading), the second script removes it at once", async () => {
    // jsdom's document is "complete", like an open tab Firefox injects into.
    const first = await load();
    const second = await load();
    expect(second).toEqual(first);
    expect(comments()).toHaveLength(0);
  });

  test("names are random per document, distinct, and never the build's", async () => {
    parsing();
    const a = await load();
    comments()[0].remove();
    const b = await load();
    expect(a.settings).not.toBe(b.settings);
    const all = [a.settings, a.announce, a.seed, a.frame, a.watch];
    expect(new Set(all).size).toBe(5);
    // The build's name (`__x_evt` here, `_gsu` in releases) starts with an
    // underscore, which a random name can't hold, so no name is the build's or
    // contains it, whatever letters the random words give.
    for (const name of all) {
      expect(name).toMatch(/^g[a-z0-9]{8,}$/);
      for (const build of [MARK.trim(), "_gsu"]) {
        expect(build.startsWith("_")).toBe(true);
        expect(name).not.toContain(build);
      }
    }
  });

  test("a comment outside the root element can't supply the names", async () => {
    parsing();
    document.insertBefore(document.createComment(`${MARK}evil evil2 evil3`), root);
    document.body.appendChild(document.createComment(`${MARK}evil evil2 evil3`));
    try {
      const names = await load();
      expect(names.settings).not.toBe("evil");
      expect(names.seed).not.toBe("evil3");
    } finally {
      document.childNodes.forEach((n) => {
        if (n.nodeType === Node.COMMENT_NODE) n.remove();
      });
      document.body.innerHTML = "";
    }
  });
});

describe("the injected settings listener", () => {
  test("applies settings after the dispatch, and only then runs waiters", async () => {
    vi.resetModules();
    presetChannel();
    const state = await import("@/content/injected/state");
    const listener = await import("@/content/injected/settings-listener");
    listener.installSettingsListener();
    let waited: boolean | null = null;
    listener.whenSettings((timedOut) => (waited = timedOut));
    let seenDuringDispatch: boolean | null = null;
    // A page function running during the dispatch (as a hooked built-in
    // would) sees no settings applied yet, so the listener ran nothing then.
    window.addEventListener(SETTINGS_EVENT, () => {
      seenDuringDispatch = state.settingsReceived;
    });
    window.dispatchEvent(
      new CustomEvent(SETTINGS_EVENT, {
        detail: {
          enabled: true,
          location: null,
          timezone: { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
          locale: null,
        },
      })
    );
    expect(seenDuringDispatch).toBe(false);
    expect(state.settingsReceived).toBe(false);
    await Promise.resolve();
    expect(waited).toBe(false);
    expect(state.settingsReceived).toBe(true);
    expect(state.timezoneData?.identifier).toBe("Asia/Tokyo");
  });

  test("ignores settings on the build's public name", async () => {
    vi.resetModules();
    presetChannel();
    const state = await import("@/content/injected/state");
    const listener = await import("@/content/injected/settings-listener");
    listener.installSettingsListener();
    for (const name of ["_gsu", "__x_evt"]) {
      window.dispatchEvent(
        new CustomEvent(name, {
          detail: {
            enabled: true,
            location: null,
            timezone: { identifier: "Pacific/Kiritimati", offset: 840, dstOffset: 0 },
            locale: null,
          },
        })
      );
    }
    await Promise.resolve();
    expect(state.settingsReceived).toBe(false);
    expect(state.timezoneData).toBeNull();
  });
});
