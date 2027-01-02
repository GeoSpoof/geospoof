/**
 * Chromium's `<geolocation>` element reads its position from the browser. On
 * a site with location permission, its `position` is the spoofed one, the
 * same `getCurrentPosition` delivers, with the native object's shape.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

const REAL = { latitude: 51.5074, longitude: -0.1278 };

async function grantedPage(context: BrowserContext, origin: string): Promise<Page> {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(REAL);
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  return page;
}

/**
 * Puts `<geolocation autolocate>` into `doc` and waits for its first
 * `location` event, then reads what a page would: the position, read twice,
 * against `getCurrentPosition` in the same realm.
 */
const READ_ELEMENT = `async (w) => {
  const el = w.document.createElement("geolocation");
  el.setAttribute("autolocate", "");
  const got = new Promise((r) => {
    el.addEventListener("location", () => r("location"), { once: true });
    setTimeout(() => r("no location event"), 8000);
  });
  w.document.body.append(el);
  const event = await got;
  const pos = el.position;
  const api = await new Promise((r) =>
    w.navigator.geolocation.getCurrentPosition(
      (p) => r({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }),
      (e) => r("error " + e.code)
    )
  );
  const desc = Object.getOwnPropertyDescriptor(w.HTMLGeolocationElement.prototype, "position");
  return {
    event,
    lat: pos && pos.coords.latitude,
    lon: pos && pos.coords.longitude,
    acc: pos && pos.coords.accuracy,
    api,
    sameObject: pos === el.position,
    sameCoords: pos !== null && pos.coords === el.position.coords,
    isPosition: pos instanceof w.GeolocationPosition,
    ownKeys: pos ? Object.getOwnPropertyNames(pos).length + Object.getOwnPropertyNames(pos.coords).length : -1,
    jsonLat: pos ? JSON.parse(JSON.stringify(pos)).coords.latitude : null,
    timestampIsNumber: pos ? typeof pos.timestamp === "number" && pos.timestamp === el.position.timestamp : false,
    getter: w.Function.prototype.toString.call(desc.get),
    getterName: desc.get.name,
  };
}`;

function expectSpoofed(seen: Record<string, unknown>): void {
  const api = seen.api as { lat: number; lon: number; acc: number };
  expect(seen.event).toBe("location");
  expect(api.lat).toBeCloseTo(SPOOF.latitude, 5);
  expect.soft(seen.lat, "element latitude").toBe(api.lat);
  expect.soft(seen.lon, "element longitude").toBe(api.lon);
  expect.soft(seen.acc, "element accuracy").toBe(api.acc);
  expect.soft(seen.sameObject, "position read twice is one object").toBe(true);
  expect.soft(seen.sameCoords, "coords read twice is one object").toBe(true);
  expect.soft(seen.isPosition, "instanceof GeolocationPosition").toBe(true);
  expect.soft(seen.ownKeys, "no own properties").toBe(0);
  expect.soft(seen.jsonLat, "toJSON latitude").toBe(api.lat);
  expect.soft(seen.timestampIsNumber, "timestamp").toBe(true);
  expect.soft(seen.getter, "getter source").toBe("function get position() { [native code] }");
  expect.soft(seen.getterName, "getter name").toBe("get position");
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("the element's position is the spoofed one", async ({ context, server }) => {
  const page = await grantedPage(context, server.origin);
  test.skip(
    !(await page.evaluate(`typeof HTMLGeolocationElement === "function"`)),
    "this Chromium has no <geolocation> element"
  );
  const seen = await page.evaluate(`(${READ_ELEMENT})(window)`);
  expectSpoofed(seen as Record<string, unknown>);
});

test("the element's position is the spoofed one in a same-origin frame", async ({
  context,
  server,
}) => {
  const page = await grantedPage(context, server.origin);
  test.skip(
    !(await page.evaluate(`typeof HTMLGeolocationElement === "function"`)),
    "this Chromium has no <geolocation> element"
  );
  const seen = await page.evaluate(`(async () => {
    const f = document.createElement("iframe");
    f.style.width = "400px";
    f.style.height = "200px";
    document.body.append(f);
    return (${READ_ELEMENT})(f.contentWindow);
  })()`);
  expectSpoofed(seen as Record<string, unknown>);
});
