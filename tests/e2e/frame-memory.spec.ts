/** A removed frame must be freed: its overrides and saved built-ins can't keep it. */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

const CHURN = (n: number) => `(async () => { 
  for (let i = 0; i < ${n}; i++) {
    const f = document.createElement("iframe");
    document.body.appendChild(f);
    void f.contentWindow.Date;
    f.remove();
    if (i % 20 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return 1;
})()`;

async function heapAfterChurn(page: Page, n: number): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(CHURN(n));
  for (let i = 0; i < 3; i++) {
    await cdp.send("HeapProfiler.collectGarbage");
    await page.waitForTimeout(300);
  }
  const { usedSize } = (await cdp.send("Runtime.getHeapUsage")) as { usedSize: number };
  return Math.round(usedSize / 1024 / 1024);
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("removed same-origin frames are freed", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  // 2.3.0 kept about 0.5 MB per removed frame; 300 of them passed 100 MB.
  expect(await heapAfterChurn(page, 300)).toBeLessThan(30);
});

/** How many of the page's `window.__refs` still hold their object after garbage collection. */
async function aliveAfterGc(page: Page): Promise<{ made: number; alive: number }> {
  const cdp = await page.context().newCDPSession(page);
  for (let i = 0; i < 4; i++) {
    await cdp.send("HeapProfiler.collectGarbage");
    await page.waitForTimeout(150);
  }
  return page.evaluate(() => {
    const refs = (window as unknown as { __refs: WeakRef<object>[] }).__refs;
    let alive = 0;
    for (const ref of refs) if (ref.deref()) alive++;
    return { made: refs.length, alive };
  });
}

async function spoofedBlank(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  return page;
}

for (const mode of ["closed", "open"] as const) {
  test(`hosts removed from ${mode === "open" ? "an" : "a"} ${mode} shadow root the page keeps are freed`, async ({
    context,
    server,
  }) => {
    const page = await spoofedBlank(context, server.origin);
    // 300 hosts with a root each, added to one root that lives on and then
    // removed, 100 at a time, as a component page renders and drops them.
    await page.evaluate(async (m) => {
      const tick = () => new Promise((r) => setTimeout(r, 30));
      const outer = document.body.appendChild(document.createElement("div"));
      const root = outer.attachShadow({ mode: m });
      const refs: WeakRef<object>[] = [];
      for (let round = 0; round < 3; round++) {
        const hosts: Element[] = [];
        for (let i = 0; i < 100; i++) {
          const host = document.createElement("div");
          host.attachShadow({ mode: m }).innerHTML = "<p>x</p>";
          root.append(host);
          hosts.push(host);
        }
        await tick();
        for (const host of hosts) {
          refs.push(new WeakRef(host));
          host.remove();
        }
        await tick();
      }
      Object.assign(window, { __refs: refs, __keep: root });
    }, mode);
    const { made, alive } = await aliveAfterGc(page);
    expect(made).toBe(300);
    // Without the extension a few survive at most.
    expect(alive).toBeLessThan(30);
  });

  test(`a frame removed from ${mode === "open" ? "an" : "a"} ${mode} shadow root frees its window while the page keeps the element`, async ({
    context,
    server,
  }) => {
    const page = await spoofedBlank(context, server.origin);
    await page.evaluate(async (m) => {
      const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const host = document.body.appendChild(document.createElement("div"));
      const root = host.attachShadow({ mode: m });
      const refs: WeakRef<object>[] = [];
      const kept: Element[] = [];
      for (let i = 0; i < 20; i++) {
        const frame = root.appendChild(document.createElement("iframe"));
        await tick(20);
        refs.push(new WeakRef(frame.contentWindow as Window));
        frame.remove();
        kept.push(frame);
      }
      await tick(50);
      Object.assign(window, { __refs: refs, __kept: kept });
    }, mode);
    const { made, alive } = await aliveAfterGc(page);
    expect(made).toBe(20);
    expect(alive).toBeLessThan(3);
  });
}

test("hosts removed from a document that stays open are freed", async ({ context, server }) => {
  const page = await spoofedBlank(context, server.origin);
  // A frame's document opened and written, never closed, so it never stops
  // loading, with hosts added to it and removed.
  await page.evaluate(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument as Document;
    doc.open();
    doc.write("<body><div></div>");
    const refs: WeakRef<object>[] = [];
    for (let round = 0; round < 3; round++) {
      const hosts: Element[] = [];
      for (let i = 0; i < 100; i++) {
        const host = doc.createElement("div");
        host.attachShadow({ mode: "closed" }).innerHTML = "<p>x</p>";
        doc.body.append(host);
        hosts.push(host);
      }
      await tick();
      for (const host of hosts) {
        refs.push(new WeakRef(host));
        host.remove();
      }
      await tick();
    }
    Object.assign(window, { __refs: refs, __keep: frame });
  });
  const { made, alive } = await aliveAfterGc(page);
  expect(made).toBe(300);
  expect(alive).toBeLessThan(30);
});
