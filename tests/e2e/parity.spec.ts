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
/**
 * A write into a document that has finished loading converts its arguments and
 * runs the Trusted Types check before it opens the document. What page code
 * sees then, and what a refused write leaves, in a frame and in the page.
 */
const WRITE_ORDER = `(() => {
  const out = {};
  const st = (d) => (d.documentElement ? d.documentElement.localName : "null") + "/" + d.readyState;
  const frame = () => document.body.appendChild(document.createElement("iframe")).contentDocument;
  const attempt = (key, fn) => {
    try { out[key] = fn(); } catch (e) { out[key] = "throws " + e.name; }
  };
  attempt("object", () => {
    const d = frame();
    let seen = "none";
    d.write({ toString() { seen = st(d); return "<p>x</p>"; } });
    return seen + " then " + st(d);
  });
  attempt("throwing toString", () => {
    const d = frame();
    try { d.write({ toString() { throw new Error("x"); } }); } catch (e) { return e.message + " then " + st(d); }
    return "wrote " + st(d);
  });
  attempt("symbol", () => {
    const d = frame();
    try { d.write(Symbol("s")); } catch (e) { return e.name + " then " + st(d); }
    return "wrote " + st(d);
  });
  attempt("string", () => {
    const d = frame();
    d.write("<p>x</p>");
    return st(d);
  });
  if (window.trustedTypes && location.pathname === "/trusted-types") {
    attempt("refused in a frame", () => {
      const d = frame();
      try { d.write("<p>x</p>"); } catch (e) { return e.name + " then " + st(d); }
      return "wrote " + st(d);
    });
    attempt("refused in the page", () => {
      try { document.write("<p>x</p>"); } catch (e) {
        return e.name + " then " + (document.getElementById("kept") ? "kept" : "gone") + " " + st(document);
      }
      return "wrote " + st(document);
    });
  }
  return out;
})()`;
test("a write that opens a document converts and checks its input first", async ({
  context,
  reference,
  server,
}) => {
  const results: Array<Record<string, string>> = [];
  for (const path of ["/blank", "/trusted-types"]) {
    const url = `${server.origin}${path}`;
    const page = await context.newPage();
    await page.goto(url);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const native = await reference.newPage();
    await native.goto(url);
    const mark = `document.body.appendChild(document.createElement("p")).id = "kept"`;
    await page.evaluate(mark);
    await native.evaluate(mark);
    const ours = await page.evaluate<Record<string, string>>(WRITE_ORDER);
    const theirs = await native.evaluate<Record<string, string>>(WRITE_ORDER);
    expect(ours).toEqual(theirs);
    results.push(theirs);
    await page.close();
    await native.close();
  }
  // What the browser does, so the comparison above compares something.
  expect(results[0].object).toBe("html/complete then html/loading");
  expect(results[1]["refused in the page"]).toBe("TypeError then kept html/complete");
});
