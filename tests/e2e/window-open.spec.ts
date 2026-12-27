/**
 * A window the page opens is readable at once, on an `about:blank` document,
 * before any content script of its own runs. It has to be spoofed by then.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Page } from "@playwright/test";

/** Noon on 15 January 2024 in Tokyo, which `new Date(2024, 0, 15, 12)` must mean. */
const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);
const SPOOFED = `0,-540,${SPOOF.timezone.identifier}`;

/** A function expression: what a window reports about time, from its own realm. */
const READ = `(w) => w.eval("[new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}, new Date(${TOKYO_NOON}).getTimezoneOffset(), Intl.DateTimeFormat().resolvedOptions().timeZone].join()")`;

async function spoofedPage(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("every way of opening a window returns a spoofed one", async ({ context, server }) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const seen = await page.evaluate(`(async () => {
    const read = ${READ};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const out = {};
    let w = window.open(); out.blank = read(w); w.close();
    w = window.open("/blank"); out.url = read(w);
    const Saved = w.Date;
    await wait(1000);
    out.urlLoaded = read(w);
    out.savedConstructor = new Saved(2024, 0, 15, 12).getTime() - ${TOKYO_NOON};
    w.close();
    w = document.open("/blank", "by-document", ""); out.documentOpen = read(w); w.close();
    // about:blank with a fragment or query is the same empty document.
    w = window.open("about:blank#x"); out.fragment = read(w);
    await wait(1000);
    out.fragmentLater = read(w); w.close();
    w = window.open("about:blank?x"); out.query = read(w);
    await wait(1000);
    out.queryLater = read(w); w.close();
    w = window.open(); const inner = w.open(); out.fromOpenedWindow = read(inner); inner.close(); w.close();
    const frame = document.createElement("iframe"); document.body.appendChild(frame);
    w = frame.contentWindow.open(); out.fromFrame = read(w); w.close();
    const detached = window.open; w = detached(); out.detached = read(w); w.close();
    w = window.open("", "written");
    w.document.write("<script>window.first = [new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}, new Date(${TOKYO_NOON}).getTimezoneOffset(), Intl.DateTimeFormat().resolvedOptions().timeZone].join()</" + "script>");
    out.writtenFirstScript = w.first; w.close();
    return out;
  })()`);
  expect(seen).toEqual({
    blank: SPOOFED,
    url: SPOOFED,
    urlLoaded: SPOOFED,
    savedConstructor: 0,
    documentOpen: SPOOFED,
    fragment: SPOOFED,
    fragmentLater: SPOOFED,
    query: SPOOFED,
    queryLater: SPOOFED,
    fromOpenedWindow: SPOOFED,
    fromFrame: SPOOFED,
    detached: SPOOFED,
    writtenFirstScript: SPOOFED,
  });
});

test("an opened window's geolocation and workers are spoofed", async ({ context, server }) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const seen = await page.evaluate(`(async () => {
    const w = window.open();
    const latitude = await new Promise((r) => w.navigator.geolocation.getCurrentPosition(
      (p) => r(p.coords.latitude.toFixed(2)), (e) => r(e.message)));
    const zone = await new Promise((r) => {
      const worker = new w.Worker(w.URL.createObjectURL(new w.Blob(["postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)"])));
      worker.onmessage = (e) => r(e.data);
    });
    w.close();
    return { latitude, zone };
  })()`);
  expect(seen).toEqual({
    latitude: SPOOF.latitude.toFixed(2),
    zone: SPOOF.timezone.identifier,
  });
});

// A window reached twice, by two scripts that each have their own copy of the
// overrides, must not have its times shifted twice.
test("a window patched from two realms keeps the right times", async ({ context, server }) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const seen = await page.evaluate(`(async () => {
    const read = ${READ};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const other = window.open("/blank?other", "other");
    await wait(1000);
    const shared = window.open("", "shared");
    const script = other.document.createElement("script");
    script.textContent = 'window.got = window.open("", "shared")';
    other.document.body.appendChild(script);
    const out = { same: other.got === shared, times: read(shared) };
    other.close(); shared.close();
    return out;
  })()`);
  expect(seen).toEqual({ same: true, times: SPOOFED });
});

// Sign-in pop-ups post a token back to their opener and then close or return.
test("a sign-in style pop-up still works", async ({ context, server }) => {
  await context.route(/\/signin\?/, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><script>
        const back = new URL(location.href).searchParams.get("back");
        opener.postMessage("token", back);
        setTimeout(() => (location.href = back + "/blank?done"), 100);
      </script>`,
    })
  );
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const seen = await page.evaluate(async (other) => {
    let popup: Window | null = null;
    const message = new Promise<[unknown, boolean]>((resolve) =>
      window.addEventListener("message", (e) => resolve([e.data, e.source === popup]), {
        once: true,
      })
    );
    popup = window.open(
      `${other}/signin?back=${encodeURIComponent(location.origin)}`,
      "auth",
      "width=400,height=500"
    );
    const [data, fromPopup] = await message;
    await new Promise((r) => setTimeout(r, 800));
    const returned = popup?.location.pathname;
    popup?.close();
    return {
      data,
      fromPopup,
      returned,
      noopener: window.open("/blank", "_blank", "noopener"),
      self: window.open("", "_self") === window,
    };
  }, server.crossOrigin);
  expect(seen).toEqual({
    data: "token",
    fromPopup: true,
    returned: "/blank",
    noopener: null,
    self: true,
  });
});

test("open and Document.prototype.open look native", async ({ context, reference, server }) => {
  const shape = () =>
    [
      [window, "open"],
      [Document.prototype, "open"],
    ].map(([target, key]) => {
      const d = Object.getOwnPropertyDescriptor(target, key as string)!;
      const f = d.value as () => unknown;
      return [
        String(f),
        f.name,
        f.length,
        Reflect.ownKeys(f).map(String),
        d.writable,
        d.enumerable,
        d.configurable,
      ];
    });
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const native = await reference.newPage();
  await native.goto(`${server.origin}/blank`);
  expect(await page.evaluate(shape)).toEqual(await native.evaluate(shape));
});

// A blob: page belongs to the site that made it. Switching off there would let a
// page send itself to one and read the real location, with no pop-up or click.
for (const how of ["the same tab", "a new tab"] as const) {
  test(`a blob: page opened in ${how} is spoofed`, async ({ context, extension, server }) => {
    await context.grantPermissions(["geolocation"]);
    await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
    const page = await context.newPage();
    await spoofedPage(page, server.origin);
    const opened = how === "a new tab" ? context.waitForEvent("page") : Promise.resolve(page);
    await page.evaluate(
      (target) => {
        const html =
          "<!doctype html><script>window.first = Intl.DateTimeFormat().resolvedOptions().timeZone;</script>";
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
        link.target = target;
        document.body.appendChild(link);
        link.click();
      },
      how === "a new tab" ? "_blank" : "_self"
    );
    const blob = await opened;
    await blob.waitForURL(/^blob:/);
    const read = () =>
      blob.evaluate(async () => {
        const position = await new Promise<GeolocationPosition>((resolve, reject) =>
          navigator.geolocation.getCurrentPosition(resolve, reject)
        );
        return {
          first: (window as unknown as { first: string }).first,
          zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          latitude: position.coords.latitude.toFixed(2),
        };
      });
    const spoofed = {
      first: SPOOF.timezone.identifier,
      zone: SPOOF.timezone.identifier,
      latitude: SPOOF.latitude.toFixed(2),
    };
    await blob.waitForTimeout(1000);
    expect(await read()).toEqual(spoofed);
    // A later settings change pushes to the tab, whose URL the background can't
    // read from the tab itself.
    await extension.serviceWorker.evaluate(async () => {
      const { settings } = (await browser.storage.local.get("settings")) as { settings: object };
      await browser.storage.local.set({ settings: { ...settings, lastUpdated: Date.now() } });
    });
    const popup = await extension.openPopup();
    await popup.locator("#mainView").getByText("WebRTC Protection", { exact: true }).click();
    await popup.close();
    await blob.waitForTimeout(800);
    expect(await read()).toEqual(spoofed);
  });
}
