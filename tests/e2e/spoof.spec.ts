/**
 * Does each signal a page can read agree with the spoofed location, in a real
 * Chromium with the built extension loaded?
 */
import { test, expect, REAL_TZ, SPOOF } from "./fixtures";
import { FINDINGS } from "./findings";
import {
  geolocationProbe,
  permissionsProbe,
  valueProbe,
  webrtcProbe,
  workerProbe,
  type Realm,
} from "./probes";
import type { Page } from "@playwright/test";

const KNOWN_LIMITATIONS =
  "https://github.com/GeoSpoof/geospoof/blob/main/docs/API.md#known-limitations";

const TOKYO = SPOOF.timezone.identifier;

/** Resolves once the page's settings have arrived and the zone is spoofed. */
async function waitForSpoof(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(TOKYO);
}

/** What every time zone API should report for Asia/Tokyo at valueProbe's instants. */
function expectTokyo(values: ReturnType<typeof valueProbe>): void {
  expect.soft(values.tz, "Intl resolvedOptions().timeZone").toBe(TOKYO);
  expect.soft(values.offsetJanuary, "getTimezoneOffset in January").toBe(SPOOF.getTimezoneOffset);
  expect.soft(values.offsetJuly, "getTimezoneOffset in July").toBe(SPOOF.getTimezoneOffset);
  expect.soft(values.toString, "Date toString").toContain("GMT+0900");
  expect.soft(values.toTimeString, "Date toTimeString").toMatch(/^21:00:00 GMT\+0900/);
  expect.soft(values.hours, "getHours").toBe(21);
  expect.soft(values.localConstructor, "new Date(y, m, d, h)").toBe(Date.UTC(2024, 0, 15, 12));
  expect.soft(values.localParse, "Date.parse of a local time").toBe(Date.UTC(2024, 0, 15, 12));
  expect.soft(values.toLocaleString, "toLocaleString").toBe(values.toLocaleStringInZone);
  expect.soft(values.formatToParts, "Intl formatToParts hour").toBe("21");
  if (values.temporal !== null) {
    expect.soft(values.temporal, "Temporal.Now.timeZoneId").toBe(TOKYO);
  }
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("control: the browser's real zone is not the spoofed one", async ({ extension }) => {
  // The extension's service worker is never spoofed, so it shows what the
  // browser would report without GeoSpoof.
  const real = await extension.serviceWorker.evaluate(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone
  );
  expect(real).toBe(REAL_TZ);
});

test("geolocation reports the spoofed coordinates without a prompt", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await waitForSpoof(page);
  const position = (await page.evaluate(geolocationProbe)) as Record<string, unknown>;
  expect(position.error).toBeUndefined();
  // The extension pads short coordinates with random digits past the 7th
  // decimal (src/content/injected/geolocation.ts), so compare to 6 places.
  expect(position.latitude).toBeCloseTo(SPOOF.latitude, 6);
  expect(position.longitude).toBeCloseTo(SPOOF.longitude, 6);
  expect(position.accuracy).toBe(SPOOF.accuracy);
});

test("Permissions reports geolocation as granted", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await waitForSpoof(page);
  expect(await page.evaluate(permissionsProbe)).toMatchObject({ state: "granted" });
});

for (const realm of ["top", "sameOriginIframe"] satisfies Realm[]) {
  test(`timezone: Date, Intl and Temporal agree (${realm})`, async ({ context, server }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await waitForSpoof(page);
    expectTokyo(await page.evaluate(valueProbe, { realm, zone: TOKYO }));
  });
}

test("timezone: a cross-origin iframe agrees", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/with-cross-origin-frame`);
  await waitForSpoof(page);
  const frame = page.frames().find((f) => f.url().startsWith(server.crossOrigin));
  expect(frame, "cross-origin frame").toBeDefined();
  await expect
    .poll(() => frame!.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(TOKYO);
  expectTokyo(await frame!.evaluate(valueProbe, { realm: "top", zone: TOKYO }));
});

for (const kind of ["blob", "data"] as const) {
  for (const realm of ["top", "sameOriginIframe"] satisfies Realm[]) {
    test(`timezone: an inline ${kind}: worker agrees (${realm})`, async ({ context, server }) => {
      if (realm === "sameOriginIframe") {
        test.info().annotations.push({ type: "finding F8", description: FINDINGS.F8.summary });
        test.fail();
      }
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      await waitForSpoof(page);
      const result = (await page.evaluate(workerProbe, { kind, realm })) as Record<string, unknown>;
      expect(result.error).toBeUndefined();
      expect.soft(result.tz).toBe(TOKYO);
      expect.soft(result.offset).toBe(SPOOF.getTimezoneOffset);
      if (result.temporal !== null) expect.soft(result.temporal).toBe(TOKYO);
    });
  }
}

test("timezone: a URL-based worker agrees", async ({ context, server }) => {
  test.info().annotations.push({
    type: "known limitation",
    description: `#1 Web Workers: Chromium has no filterResponseData, so URL workers keep the real zone. ${KNOWN_LIMITATIONS}`,
  });
  test.fail();
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await waitForSpoof(page);
  const result = (await page.evaluate(workerProbe, { kind: "url", realm: "top" })) as Record<
    string,
    unknown
  >;
  expect(result.tz).toBe(TOKYO);
});

test("timezone: an inline worker inside a cross-origin iframe agrees", async ({
  context,
  server,
}) => {
  test.info().annotations.push({
    type: "known limitation",
    description: `#4 Cross-origin iframes: Worker patching is skipped in cross-origin frames. ${KNOWN_LIMITATIONS}`,
  });
  test.fail();
  const page = await context.newPage();
  await page.goto(`${server.origin}/with-cross-origin-frame`);
  await waitForSpoof(page);
  const frame = page.frames().find((f) => f.url().startsWith(server.crossOrigin))!;
  await expect
    .poll(() => frame.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(TOKYO);
  const result = (await frame.evaluate(workerProbe, { kind: "blob", realm: "top" })) as Record<
    string,
    unknown
  >;
  expect(result.tz).toBe(TOKYO);
});

test("timezone: a page's first synchronous script sees the spoofed zone", async ({
  context,
  server,
}) => {
  test.info().annotations.push({
    type: "known limitation",
    description: `#3 Extension initialization race: settings arrive after the page's first scripts. ${KNOWN_LIMITATIONS}`,
  });
  test.fail();
  const page = await context.newPage();
  await page.goto(`${server.origin}/early`);
  const early = await page.evaluate(
    () => (window as unknown as { __early: { tz: string } }).__early
  );
  expect(early.tz).toBe(TOKYO);
});

test("WebRTC protection: no ICE candidates and the browser policy is set", async ({
  context,
  extension,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await waitForSpoof(page);
  const rtc = await page.evaluate(webrtcProbe);
  expect.soft(rtc.candidates, "onicecandidate").toEqual([]);
  expect.soft(rtc.sdpCandidates, "SDP a=candidate lines").toEqual([]);
  expect.soft(rtc.statsAddresses, "getStats local-candidate addresses").toEqual([]);
  expect.soft(rtc.isInstance).toBe(true);
  expect.soft(rtc.tag).toBe("[object RTCPeerConnection]");
  const policy = await extension.serviceWorker.evaluate(async () => {
    const detail = await browser.privacy.network.webRTCIPHandlingPolicy.get({});
    return detail.value as string;
  });
  expect(policy).toBe("disable_non_proxied_udp");
});

test("turning protection off in the popup restores the real zone", async ({
  context,
  extension,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await waitForSpoof(page);

  const popup = await extension.openPopup();
  await expect(popup.locator("#protectionToggle")).toBeChecked();
  await popup.locator("#mainView").getByText("Location Protection", { exact: true }).click();
  await expect(popup.locator("#protectionToggle")).not.toBeChecked();
  await expect
    .poll(() =>
      extension.serviceWorker.evaluate(async () => {
        const { settings } = (await browser.storage.local.get("settings")) as {
          settings: { enabled: boolean };
        };
        return settings.enabled;
      })
    )
    .toBe(false);

  const fresh = await context.newPage();
  await fresh.goto(`${server.origin}/blank`);
  // Give a late settings delivery time to (wrongly) spoof the page.
  await fresh.waitForTimeout(500);
  expect(await fresh.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
    REAL_TZ
  );
});
