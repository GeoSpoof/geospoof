/**
 * A `blob:` URL a worker makes and hands to the page (or to its own parent
 * worker), started as a worker there, on a page whose `connect-src` doesn't
 * list `blob:`: the URL can't be read with a request, so the worker that made
 * it passes the Blob along as it makes it, and the page forgets it when the
 * URL ends. The page's own listeners see only the worker's own messages.
 */
import { test, expect, REAL_TZ, SPOOF } from "./fixtures";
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
/**
 * A blob: URL lives as long as the worker that made it: once that worker is
 * terminated or closes itself, a worker started from it fails to load, with
 * GeoSpoof as without it, in the page and inside a worker.
 */
const ENDER = `onmessage = function (e) {
  postMessage(URL.createObjectURL(new Blob([e.data.src], { type: "text/javascript" })));
  if (e.data.close) close();
};`;
const ENDED = `
function blobUrl(src) { return URL.createObjectURL(new Blob([src], { type: "text/javascript" })); }
function afterEnd(how, done) {
  var m = new Worker(blobUrl(${JSON.stringify(ENDER)}));
  m.onmessage = function (e) {
    if (how === "terminate") m.terminate();
    setTimeout(function () {
      try {
        var w = new Worker(e.data);
        w.onmessage = function (ev) { done(ev.data); };
        w.onerror = function () { done("error"); };
      } catch (x) { done("threw " + x.name); }
    }, 500);
  };
  m.postMessage({ src: "postMessage(${ZONE})", close: how === "close" });
}`;
const ENDED_NESTED = `${ENDED}
var out = {};
function record(key) { return function (v) { out[key] = v; if (out.terminate && out.close && out.alive) postMessage(out); }; }
afterEnd("terminate", record("terminate"));
afterEnd("close", record("close"));
afterEnd("alive", record("alive"));`;
const endedPage = (csp: string): string => `<!doctype html><html><head>
${csp ? `<meta http-equiv="Content-Security-Policy" content="${csp}">` : ""}
<title>ended maker</title><script>${ENDED}
window.__r = {};
window.addEventListener("load", function () {
  setTimeout(function () {
    afterEnd("terminate", function (v) { __r.terminate = v; });
    afterEnd("close", function (v) { __r.close = v; });
    afterEnd("alive", function (v) { __r.alive = v; });
    var n = new Worker(blobUrl(${JSON.stringify(ENDED_NESTED)}));
    n.onmessage = function (e) { __r.nested = e.data; };
  }, 300);
});
</script></head><body></body></html>`;
for (const [name, csp] of [
  ["no policy", ""],
  [
    "a strict connect-src",
    "connect-src 'self'; worker-src blob:; script-src 'unsafe-inline' blob:",
  ],
] as const) {
  test(`a blob: URL a worker made ends with that worker (${name})`, async ({
    context,
    extension,
    reference,
    server,
  }) => {
    await extension.setUpSpoof();
    const url = `${server.origin}/ended-maker-${csp ? "csp" : "none"}`;
    const read = async (ctx: typeof context): Promise<unknown> => {
      await ctx.route(url, (route) =>
        route.fulfill({ contentType: "text/html", body: endedPage(csp) })
      );
      const page = await ctx.newPage();
      await page.goto(url);
      await expect
        .poll(
          () => page.evaluate(() => Object.keys((window as unknown as { __r: object }).__r).length),
          {
            timeout: 10_000,
          }
        )
        .toBe(4);
      return page.evaluate(() => (window as unknown as { __r: object }).__r);
    };
    const ended = { terminate: "error", close: "error" };
    const native = await read(reference);
    expect(native).toEqual({ ...ended, alive: REAL_TZ, nested: { ...ended, alive: REAL_TZ } });
    expect(await read(context)).toEqual({
      ...ended,
      alive: TOKYO,
      nested: { ...ended, alive: TOKYO },
    });
  });
}
