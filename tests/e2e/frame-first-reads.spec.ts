/**
 * A subframe's first scripts read the spoofed zone even where no early seed
 * reaches them: the frame's content script starts with the settings its
 * same-origin parent already applied. An Allowlist entry with a port gets no
 * seed, so without that the frame's first script reads the real zone until
 * its own settings arrive. A cross-origin frame can't adopt anything.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Settings } from "../../src/shared/types/settings";
import type { Page } from "@playwright/test";

interface FrameReport {
  first: string;
  later: string;
  worker: string;
}

/** Insert an iframe, then navigate it to the probe, and collect its report. */
async function probeNavigatedFrame(page: Page, origin: string, tag: string): Promise<FrameReport> {
  return page.evaluate(
    ({ src, tag }) =>
      new Promise<FrameReport>((resolve, reject) => {
        addEventListener("message", (e) => {
          const d = e.data as { tag?: string; r?: FrameReport };
          if (d && d.tag === tag && d.r) resolve(d.r);
        });
        setTimeout(() => reject(new Error("no report")), 8000);
        const f = document.createElement("iframe");
        document.body.append(f);
        f.src = src;
      }),
    { src: `${origin}/frame-probe?tag=${tag}`, tag }
  );
}

/** Protection on for this origin only, through an Allowlist entry with a port: no seed. */
async function withoutSeeds(
  extension: import("./fixtures").ExtensionHandle,
  origin: string
): Promise<void> {
  await extension.setUpSpoof();
  const port = new URL(origin).port;
  await extension.serviceWorker.evaluate(async (entry) => {
    const { settings } = (await browser.storage.local.get("settings")) as { settings: Settings };
    await browser.storage.local.set({
      settings: {
        ...settings,
        scopeMode: "allowlist",
        allowlist: [entry],
        lastUpdated: Date.now(),
      },
    });
  }, `127.0.0.1:${port}`);
  const popup = await extension.openPopup();
  await popup.evaluate(() =>
    browser.runtime.sendMessage({ type: "SET_PROTECTION_STATUS", payload: { enabled: true } })
  );
  await popup.close();
  // No seed covers this page: an entry with a port has no match pattern.
  await expect
    .poll(() =>
      extension.serviceWorker.evaluate(async () =>
        (await browser.scripting.getRegisteredContentScripts())
          .map((s) => s.id)
          .filter((id) => id.startsWith("gs-seed-"))
      )
    )
    .toEqual([]);
}

test("a navigated same-origin frame's first script reads the spoofed zone without a seed", async ({
  context,
  extension,
  server,
}) => {
  await withoutSeeds(extension, server.origin);
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  for (let i = 0; i < 5; i++) {
    const r = await probeNavigatedFrame(page, server.origin, `same${i}`);
    expect.soft(r, `same-origin frame, load ${i + 1}`).toEqual({
      first: SPOOF.timezone.identifier,
      later: SPOOF.timezone.identifier,
      worker: SPOOF.timezone.identifier,
    });
  }
  // A cross-origin frame has nothing to adopt (frame-adoption.test.ts pins
  // that); what its first script reads depends on whether its own settings
  // arrive first, so only its later reads are checked.
  const cross = await probeNavigatedFrame(page, server.crossOrigin, "cross");
  expect(cross.later).toBe(SPOOF.timezone.identifier);
});

test("without a seed, page code inside the insertion reads a new frame spoofed", async ({
  context,
  extension,
  server,
}) => {
  await withoutSeeds(extension, server.origin);
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(() => {
    const zone = (w: Window) =>
      (w as Window & typeof globalThis).Intl.DateTimeFormat().resolvedOptions().timeZone;
    let inside = "";
    customElements.define(
      "gs-first-read",
      class extends HTMLElement {
        connectedCallback() {
          inside = zone(frames[frames.length - 1]);
        }
      }
    );
    const frag = document.createDocumentFragment();
    frag.append(document.createElement("iframe"), document.createElement("gs-first-read"));
    document.body.append(frag);
    return { inside, after: zone(frames[frames.length - 1]) };
  });
  expect(seen).toEqual({ inside: SPOOF.timezone.identifier, after: SPOOF.timezone.identifier });
});
