/**
 * Every overridden function, called oddly, behaves as it does without the
 * extension: the same kind of result, or the same error.
 */
import { test, expect, SPOOF } from "./fixtures";
import { ODD_CALLS } from "./parity-probe";

/** The calls that make sense inside a worker, where only time and Intl exist. */
const WORKER_CALLS = `
  const out = {};
  const sym = Symbol(), big = 1n;
  const attempt = (key, fn) => {
    try { const v = fn(); out[key] = "returns " + typeof v; }
    catch (e) { out[key] = "throws " + e.name + ": " + e.message; }
  };
  const date = () => new Date(2024, 0, 15, 12);
  for (const m of ["setHours","setMinutes","setSeconds","setMilliseconds","setDate","setMonth","setFullYear"]) {
    attempt(m + "()", () => date()[m]());
    attempt(m + "(bigint)", () => date()[m](big));
    attempt(m + "(symbol)", () => date()[m](sym));
    attempt(m + " wrong this", () => Date.prototype[m].call({}));
  }
  for (const m of ["toLocaleString","toLocaleDateString","toLocaleTimeString"]) {
    attempt(m + "(null options)", () => date()[m]("en", null));
    attempt(m + "(1)", () => date()[m]("en", 1));
  }
  attempt("DateTimeFormat(,null)", () => new Intl.DateTimeFormat("en", null));
  attempt("DateTimeFormat(null)", () => new Intl.DateTimeFormat(null));
  attempt("new Date(symbol)", () => new Date(sym));
  attempt("Date.parse(symbol)", () => Date.parse(sym));
  postMessage(out);
`;

test.beforeEach(async ({ context, extension }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "ja-JP" } });
});

for (const realm of ["top", "sameOriginIframe", "worker"] as const) {
  test(`odd calls behave natively (${realm})`, async ({ context, reference, server }) => {
    const run =
      realm === "top"
        ? `(${ODD_CALLS})()`
        : realm === "sameOriginIframe"
          ? `(() => { const f = document.createElement("iframe"); document.body.appendChild(f); return f.contentWindow.eval(${JSON.stringify(`(${ODD_CALLS})()`)}); })()`
          : `new Promise((r) => { const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(WORKER_CALLS)}]))); w.onmessage = (e) => r(e.data); })`;
    const url = `${server.origin}/blank`;
    const page = await context.newPage();
    await page.goto(url);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const native = await reference.newPage();
    await native.goto(url);
    const ours = await page.evaluate<Record<string, string>>(run);
    const theirs = await native.evaluate<Record<string, string>>(run);
    // Error messages that quote the server's port are the same server here.
    expect(ours).toEqual(theirs);
    await native.close();
  });
}
