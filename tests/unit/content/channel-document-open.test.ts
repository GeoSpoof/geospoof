/**
 * `document.open` erases every listener on the window, the private channel's
 * included (`shared/document-open.ts`). On Firefox an `about:blank` frame that a
 * `data:` frame wrote into stopped receiving settings, so its later reads and
 * workers kept the real zone (issue #295 verification). jsdom erases them too.
 * Its own file, because `document.open` replaces the test document.
 */
import { test, expect, vi } from "vitest";

test("the settings listener still receives settings after document.open", async () => {
  vi.resetModules();
  const { channelNames } = await import("@/shared/channel");
  const { openSettingsChannel } = await import("@/content/injected/channel");
  const received: unknown[] = [];
  openSettingsChannel((detail) => received.push(detail));
  const name = channelNames().settings;

  document.open();
  document.write("<!doctype html><html><body><p>written</p></body></html>");
  document.close();
  // The re-add runs in the microtask after the writing script.
  await Promise.resolve();

  window.dispatchEvent(new CustomEvent(name, { detail: { enabled: true } }));
  await Promise.resolve();
  expect(received).toEqual([{ enabled: true }]);
});
