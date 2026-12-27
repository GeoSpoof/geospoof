/** WebRTC Protection holds on a connection the page already has. */
import { test, expect, SPOOF } from "./fixtures";

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("setConfiguration can't turn protection off", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const seen = await page.evaluate(() => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const out: Record<string, string> = {};
    const realms = { top: window, frame: frame.contentWindow as Window & typeof globalThis };
    for (const [name, realm] of Object.entries(realms)) {
      const pc = new realm.RTCPeerConnection();
      const read = () => {
        const c = pc.getConfiguration();
        return `${c.iceTransportPolicy} ${c.iceServers?.length ?? 0}`;
      };
      pc.setConfiguration({
        iceTransportPolicy: "all",
        iceServers: [{ urls: "stun:127.0.0.1:3478" }],
      });
      out[`${name} set`] = read();
      pc.setConfiguration();
      out[`${name} no argument`] = read();
      pc.close();
    }
    return out;
  });
  expect(seen).toEqual({
    "top set": "relay 0",
    "top no argument": "relay 0",
    "frame set": "relay 0",
    "frame no argument": "relay 0",
  });
});
