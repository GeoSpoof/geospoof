/**
 * A `blob:` URL a worker makes and hands to the page (or to its own parent
 * worker), started as a worker there, on a page whose `connect-src` doesn't
 * list `blob:`: the URL can't be read with a request, so the worker that made
 * it passes its bytes along as it makes it. The page's own listeners see only
 * the worker's own messages.
 */
import { test, expect, SPOOF } from "./fixtures";
const TOKYO = SPOOF.timezone.identifier;
const ZONE = "Intl.DateTimeFormat().resolvedOptions().timeZone";
/** Makes a blob: URL of the source it's sent and posts the URL back. */
const MAKER = `onmessage = function (e) { postMessage(URL.createObjectURL(new Blob([e.data], { type: "text/javascript" }))); };`;
/** A worker that starts MAKER itself and then a worker from the URL MAKER made. */
const PARENT = `var m = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(MAKER)}], { type: "text/javascript" })));
m.onmessage = function (e) {
  var w = new Worker(e.data);
  w.onmessage = function (ev) { postMessage(ev.data); };
  w.onerror = function () { postMessage("error"); };
};
m.postMessage("postMessage(${ZONE})");`;
const PAGE = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="connect-src 'self'; worker-src blob:; script-src 'unsafe-inline' blob:">
<title>worker-made blob</title><script>
window.__r = { seen: [] };
function blobUrl(src) { return URL.createObjectURL(new Blob([src], { type: "text/javascript" })); }
function fromWorker(key, options) {
  var m = new Worker(blobUrl(${JSON.stringify(MAKER)}));
  m.addEventListener("message", function (e) { __r.seen.push(typeof e.data); }, true);
  m.onmessage = function (e) {
    var w = new Worker(e.data, options);
    w.onmessage = function (ev) { __r[key] = ev.data; };
    w.onerror = function () { __r[key] = "error"; };
  };
  m.postMessage("postMessage(${ZONE})");
}
window.addEventListener("load", function () {
  setTimeout(function () {
    fromWorker("classic");
    fromWorker("module", { type: "module" });
    var p = new Worker(blobUrl(${JSON.stringify(PARENT)}));
    p.onmessage = function (e) { __r.nested = e.data; };
  }, 300);
});
</script></head><body></body></html>`;
test("workers from blob: URLs that workers made read the spoofed zone under a strict connect-src", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  const url = `${server.origin}/worker-made-blob`;
  await context.route(url, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
  const page = await context.newPage();
  await page.goto(url);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __r: object }).__r), {
      timeout: 10_000,
    })
    .toEqual({ seen: ["string", "string"], classic: TOKYO, module: TOKYO, nested: TOKYO });
});
