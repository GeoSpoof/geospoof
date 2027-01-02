/**
 * A classic worker whose code starts with a Use Strict Directive runs that
 * code in strict mode with the payload ahead of it, as it does natively, and
 * sloppy code stays sloppy.
 */
import { test, expect, SPOOF } from "./fixtures";

const TOKYO = SPOOF.timezone.identifier;
const REPORT =
  "postMessage([(function(){ return this === undefined; })(), Intl.DateTimeFormat().resolvedOptions().timeZone])";
const STRICT = `"use strict";\n${REPORT}`;
const SLOPPY = REPORT;
/** A worker that starts `src` as a nested classic worker from `scheme` and reports what it posts. */
const nester = (src: string, scheme: "blob" | "data"): string =>
  `var src = ${JSON.stringify(src)};` +
  `var w = new Worker(${
    scheme === "blob"
      ? "URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))"
      : "'data:text/javascript,' + encodeURIComponent(src)"
  });` +
  `w.onmessage = function (e) { postMessage(e.data); };` +
  `w.onerror = function () { postMessage('error'); };`;

test("strict classic workers keep strict mode, sloppy ones stay sloppy", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const results = await page.evaluate(
    (sources) => {
      const run = (url: string): Promise<unknown> =>
        new Promise((resolve) => {
          const w = new Worker(url);
          w.onmessage = (e) => resolve(e.data);
          w.onerror = () => resolve("error");
        });
      const blob = (src: string): string =>
        URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const data = (src: string): string => "data:text/javascript," + encodeURIComponent(src);
      return Promise.all([
        run(data(sources.strict)),
        run(data(sources.sloppy)),
        run(blob(sources.nestedBlobStrict)),
        run(blob(sources.nestedDataStrict)),
        run(blob(sources.nestedBlobSloppy)),
        run(data(sources.nestedBlobStrict)),
      ]);
    },
    {
      strict: STRICT,
      sloppy: SLOPPY,
      nestedBlobStrict: nester(STRICT, "blob"),
      nestedDataStrict: nester(STRICT, "data"),
      nestedBlobSloppy: nester(SLOPPY, "blob"),
    }
  );
  expect(results).toEqual([
    [true, TOKYO],
    [false, TOKYO],
    [true, TOKYO],
    [true, TOKYO],
    [false, TOKYO],
    [true, TOKYO],
  ]);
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
  test("a strict worker created before the settings arrive keeps strict mode", async ({
    context,
    server,
  }) => {
    const PAGE = `<!doctype html><html><head><title>strict held</title><script>
window.__r = {};
function run(key, url) {
  var w = new Worker(url);
  w.onmessage = function (e) { __r[key] = e.data; };
  w.onerror = function () { __r[key] = "error"; };
}
var STRICT = ${JSON.stringify(STRICT)};
run("blob", URL.createObjectURL(new Blob([STRICT], { type: "text/javascript" })));
run("data", "data:text/javascript," + encodeURIComponent(STRICT));
run("sloppy", URL.createObjectURL(new Blob([${JSON.stringify(SLOPPY)}], { type: "text/javascript" })));
</script></head><body></body></html>`;
    const url = `${server.origin}/strict-held`;
    await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    const page = await context.newPage();
    await page.goto(url);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __r: object }).__r), {
        timeout: 15_000,
      })
      .toEqual({ blob: [true, TOKYO], data: [true, TOKYO], sloppy: [false, TOKYO] });
  });
});
