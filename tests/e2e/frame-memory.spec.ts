/** A removed frame must be freed: its overrides and saved built-ins can't keep it. */
import { test, expect, SPOOF } from "./fixtures";
import type { Page } from "@playwright/test";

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
