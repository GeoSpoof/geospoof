/**
 * A worker whose code starts with a hashbang (`#!` on its first line, valid
 * only at the very start of a script or module) runs with the payload ahead
 * of it, as it does natively, and a Use Strict Directive after the hashbang
 * still makes the code strict.
 */
import { test, expect, REAL_TZ, SPOOF } from "./fixtures";
import type { BrowserContext } from "@playwright/test";
const TOKYO = SPOOF.timezone.identifier;
const HASHBANG = "#!/usr/bin/env node\n";
const REPORT =
  "postMessage([(function(){ return this === undefined; })(), Intl.DateTimeFormat().resolvedOptions().timeZone])";
const STRICT = `${HASHBANG}"use strict";\n${REPORT}`;
const SLOPPY = `${HASHBANG}${REPORT}`;
const MODULE = `${HASHBANG}postMessage([true, Intl.DateTimeFormat().resolvedOptions().timeZone]);`;
type Scheme = "blob" | "bom-blob" | "data" | "base64";
/** Source of a worker that starts `src` as a nested worker from `scheme` and reports what it posts. */
const nester = (src: string, scheme: Scheme, module = false): string =>
  `var src = ${JSON.stringify(src)};` +
  `var url = ${
    scheme === "blob"
      ? "URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))"
      : scheme === "bom-blob"
        ? "URL.createObjectURL(new Blob(['\\uFEFF' + src], { type: 'text/javascript' }))"
        : scheme === "data"
          ? "'data:text/javascript,' + encodeURIComponent(src)"
          : "'data:text/javascript;base64,' + btoa(src)"
  };` +
  `var w = new Worker(url${module ? ", { type: 'module' }" : ""});` +
  `w.onmessage = function (e) { postMessage(e.data); };` +
  `w.onerror = function () { postMessage('error'); };`;
const SOURCES = {
  dataStrict: STRICT,
  dataSloppy: SLOPPY,
  nestedBlob: nester(STRICT, "blob"),
  nestedBomBlob: nester(STRICT, "bom-blob"),
  nestedData: nester(STRICT, "data"),
  nestedModule: nester(MODULE, "blob", true),
  inData: nester(STRICT, "data"),
  inDataBase64: nester(STRICT, "base64"),
  inDataModule: nester(MODULE, "data", true),
};
async function run(ctx: BrowserContext, origin: string): Promise<unknown> {
  const page = await ctx.newPage();
  await page.goto(`${origin}/blank`);
  const out = await page.evaluate(
    (s) => {
      const start = (url: string, options?: WorkerOptions): Promise<unknown> =>
        new Promise((resolve) => {
          const w = new Worker(url, options);
          w.onmessage = (e) => resolve(e.data);
          w.onerror = () => resolve("error");
        });
      const blob = (src: string): string =>
        URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const data = (src: string): string => "data:text/javascript," + encodeURIComponent(src);
      const b64 = (src: string): string => "data:text/javascript;base64," + btoa(src);
      return Promise.all([
        start(data(s.dataStrict)),
        start(b64(s.dataStrict)),
        start(data(s.dataSloppy)),
        start(data(s.module), { type: "module" }),
        start(blob(s.nestedBlob)),
        start(blob(s.nestedBomBlob)),
        start(blob(s.nestedData)),
        start(blob(s.nestedModule)),
        start(data(s.inData)),
        start(data(s.inDataBase64)),
        start(data(s.inDataModule)),
      ]);
    },
    { ...SOURCES, module: MODULE }
  );
  await page.close();
  return out;
}
test("workers whose code starts with a hashbang run, strict or sloppy", async ({
  context,
  extension,
  reference,
  server,
}) => {
  await extension.setUpSpoof();
  const strict = (zone: string): [boolean, string] => [true, zone];
  const expected = (zone: string): unknown[] => [
    strict(zone),
    strict(zone),
    [false, zone],
    strict(zone),
    strict(zone),
    strict(zone),
    strict(zone),
    strict(zone),
    strict(zone),
    strict(zone),
    strict(zone),
  ];
  expect(await run(reference, server.origin)).toEqual(expected(REAL_TZ));
  expect(await run(context, server.origin)).toEqual(expected(TOKYO));
});
test.describe("early protection off", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
    const popup = await extension.openPopup();
    await popup.evaluate(() =>
      browser.runtime.sendMessage({ type: "SET_EARLY_PROTECTION", payload: { enabled: false } })
    );
    await popup.close();
  });
  test("a worker created before the settings arrive runs with a leading hashbang", async ({
    context,
    server,
  }) => {
    const PAGE = `<!doctype html><html><head><title>hashbang held</title><script>
window.__r = {};
function run(key, url) {
  var w = new Worker(url);
  w.onmessage = function (e) { __r[key] = e.data; };
  w.onerror = function () { __r[key] = "error"; };
}
var STRICT = ${JSON.stringify(STRICT)};
run("blob", URL.createObjectURL(new Blob([STRICT], { type: "text/javascript" })));
run("data", "data:text/javascript," + encodeURIComponent(STRICT));
</script></head><body></body></html>`;
    const url = `${server.origin}/hashbang-held`;
    await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    const page = await context.newPage();
    await page.goto(url);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __r: object }).__r), {
        timeout: 15_000,
      })
      .toEqual({ blob: [true, TOKYO], data: [true, TOKYO] });
  });
});
