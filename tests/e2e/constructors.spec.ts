/**
 * Every constructor GeoSpoof replaces must construct like the native one (#311):
 * subclasses keep their own prototype, and misuse throws the engine's error.
 * As in detection.spec.ts, the expected values come from the same Chromium with
 * no extension, not from hand-written expectations.
 */
import { test, expect, SPOOF } from "./fixtures";
import { constructorProbe } from "./probes";
import type { Page } from "@playwright/test";

const LOCALE = "ja-JP";
const REALMS = ["top", "sameOriginIframe", "blobWorker", "dataWorker"] as const;
type Realm = (typeof REALMS)[number];
type Shapes = Record<string, Record<string, string>>;

/** Runs `source`, a function expression, in one of the page's realms. */
function runIn(page: Page, realm: Realm, source: string): Promise<Shapes> {
  return page.evaluate(
    ([realm, source]) => {
      if (realm === "top") return (0, eval)(`(${source})()`) as Shapes;
      if (realm === "sameOriginIframe") {
        const frame = document.createElement("iframe");
        document.body.appendChild(frame);
        return (frame.contentWindow as unknown as typeof globalThis).eval(
          `(${source})()`
        ) as Shapes;
      }
      const code = `postMessage((${source})())`;
      const url =
        realm === "blobWorker"
          ? URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
          : "data:text/javascript," + encodeURIComponent(code);
      return new Promise<Shapes>((resolve, reject) => {
        const worker = new Worker(url);
        worker.onmessage = (e: MessageEvent<Shapes>) => resolve(e.data);
        worker.onerror = (e) => reject(new Error(e.message));
      });
    },
    [realm, source] as const
  );
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: LOCALE } });
});

for (const realm of REALMS) {
  test(`replaced constructors construct like native ones (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    const url = `${server.origin}/blank`;
    const page = await context.newPage();
    await page.goto(url);
    // Both settings have to be in place before the Intl constructors are replaced.
    await expect
      .poll(() =>
        page.evaluate(() => [Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language])
      )
      .toEqual([SPOOF.timezone.identifier, LOCALE]);
    const native = await reference.newPage();
    await native.goto(url);

    const source = constructorProbe.toString();
    const actual = await runIn(page, realm, source);
    const expected = await runIn(native, realm, source);

    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    for (const name of Object.keys(expected)) {
      expect.soft(actual[name], `${realm}: ${name}`).toEqual(expected[name]);
    }
    await native.close();
  });
}

for (const realm of REALMS) {
  test(`a legacy-constructed Intl object formats in the spoofed zone and locale (${realm})`, async ({
    context,
    server,
  }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() =>
        page.evaluate(() => [Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language])
      )
      .toEqual([SPOOF.timezone.identifier, LOCALE]);
    const source = (() => {
      const dtf = Object.create(Intl.DateTimeFormat.prototype) as Intl.DateTimeFormat;
      (Intl.DateTimeFormat as unknown as (this: unknown) => unknown).call(dtf);
      const nf = Object.create(Intl.NumberFormat.prototype) as Intl.NumberFormat;
      (Intl.NumberFormat as unknown as (this: unknown) => unknown).call(nf);
      const o = dtf.resolvedOptions();
      return {
        dtf: { timeZone: o.timeZone, locale: o.locale },
        nf: { locale: nf.resolvedOptions().locale },
      };
    }).toString();
    expect(await runIn(page, realm, source)).toEqual({
      dtf: { timeZone: SPOOF.timezone.identifier, locale: LOCALE },
      nf: { locale: LOCALE },
    });
  });
}
test("a Worker subclass created before settings arrive keeps its class", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/early-subclass`);
  expect(await page.evaluate("window.__earlySubclass")).toEqual({
    isSub: true,
    mine: "function",
    tz: SPOOF.timezone.identifier,
  });
});
