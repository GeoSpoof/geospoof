/**
 * `data:` workers too long for Chrome to start once GeoSpoof's code is in
 * their URL. Chrome refuses worker URLs past about 2 MiB, so such a worker's
 * code starts from a `blob:` URL with the payload, held or not, and so does a
 * nested one that a patched `data:` worker starts.
 */
import { test, expect, SPOOF } from "./fixtures";
const TOKYO = SPOOF.timezone.identifier;
const ZONE = "Intl.DateTimeFormat().resolvedOptions().timeZone";
/** 1,900,000 characters of comment: loads alone, too long with the payload. */
const PAD = `"/*" + "x".repeat(1900000) + "*/"`;
/** A short data: worker's source that starts a long data: worker of its own. */
const NESTED =
  `var w = new Worker("data:text/javascript," + encodeURIComponent(${PAD} + "postMessage(${ZONE})"));` +
  `w.onmessage = function (e) { postMessage(e.data); };` +
  `w.onerror = function () { postMessage("error"); };`;
const PAGE = `<!doctype html><html><head><title>long data</title><script>
var NESTED = ${JSON.stringify(NESTED)};
window.__r = {};
function run(key, url) {
  var w = new Worker(url);
  w.onmessage = function (e) { __r[key] = e.data; };
  w.onerror = function (e) { __r[key] = "error"; };
}
run("long", "data:text/javascript," + encodeURIComponent(${PAD} + "postMessage(${ZONE})"));
run("nested", "data:text/javascript," + encodeURIComponent(NESTED));
</script></head><body></body></html>`;
test.describe("early protection off", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
    const popup = await extension.openPopup();
    await popup.evaluate(() =>
      browser.runtime.sendMessage({ type: "SET_EARLY_PROTECTION", payload: { enabled: false } })
    );
    await popup.close();
  });
  test("a held data: worker too long for its URL, and its nested one, read the spoofed zone", async ({
    context,
    server,
  }) => {
    const url = `${server.origin}/long-data`;
    await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
    const page = await context.newPage();
    await page.goto(url);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __r: object }).__r), {
        timeout: 15_000,
      })
      .toEqual({ long: TOKYO, nested: TOKYO });
  });
});
test("a data: worker too long for its URL, started after the settings, reads the spoofed zone in its nested one", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const zones = await page.evaluate(
    ({ outer }) =>
      new Promise((resolve) => {
        const w = new Worker("data:text/javascript," + encodeURIComponent(outer), {
          type: "module",
        });
        w.onmessage = (e) => resolve(e.data);
        w.onerror = () => resolve("outer error");
      }),
    { outer: NESTED }
  );
  expect(zones).toBe(TOKYO);
});
