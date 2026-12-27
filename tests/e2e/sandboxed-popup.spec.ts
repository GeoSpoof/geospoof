/**
 * A sandboxed frame can open a `blob:` page of its own. That page has an opaque
 * origin, so no site can be read from its URL.
 */
import { test, expect, SPOOF } from "./fixtures";

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("a sandboxed frame's blob: pop-up reads the spoofed zone", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  // The frame opens the pop-up and passes its answer on. Read a little after it
  // loads, past the settings' arrival.
  const answer = await page.evaluate(`new Promise((resolve) => {
    addEventListener("message", (e) => resolve(e.data));
    const popup = "<script>setTimeout(() => opener.postMessage(" +
      "Intl.DateTimeFormat().resolvedOptions().timeZone + ' ' + location.protocol, '*'), 1500)</" + "script>";
    const frame = document.createElement("iframe");
    frame.sandbox = "allow-scripts allow-popups";
    frame.srcdoc = "<script>" +
      "addEventListener('message', (e) => parent.postMessage(e.data, '*'));" +
      "window.open(URL.createObjectURL(new Blob([" + JSON.stringify(popup).replace(/</g, "\\\\u003c") +
      "], { type: 'text/html' })));" +
      "</" + "script>";
    document.body.appendChild(frame);
  })`);
  expect(answer).toBe(`${SPOOF.timezone.identifier} blob:`);
});
