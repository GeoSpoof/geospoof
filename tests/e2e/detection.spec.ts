/**
 * Detection checks: can a script tell the overrides from native code?
 *
 * Each probe runs twice, at the same URL in the same Chromium build: once with
 * the extension (spoofing Tokyo) and once in a plain browser with no
 * extension. The shapes must match exactly. Comparing against the real engine
 * rather than hand-written expectations means a new Chromium that changes a
 * native shape can't produce a false failure, and an override that drifts from
 * native can't hide.
 */
import { test, expect, SPOOF } from "./fixtures";
import { FINDINGS, findingsFor } from "./findings";
import { geolocationProbe, shapeProbe, workerProbe, type Realm } from "./probes";
import type { BrowserContext, Frame, Page } from "@playwright/test";

const TOKYO = SPOOF.timezone.identifier;

async function spoofedPage(context: BrowserContext, url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(TOKYO);
  return page;
}

async function referencePage(reference: BrowserContext, url: string): Promise<Page> {
  const page = await reference.newPage();
  await page.goto(url);
  return page;
}

/**
 * One soft assertion per key, so a run lists every difference at once. A key
 * with an open finding (findings.ts) must still differ, so fixing it turns
 * this red until the entry is removed.
 */
function expectSameShape(
  actual: Record<string, unknown>,
  native: Record<string, unknown>,
  label: string
): void {
  for (const key of Object.keys(native)) {
    const open = findingsFor(label, key);
    if (open.length > 0) {
      expect
        .soft(
          actual[key],
          `${label}: ${key} still differs (${open.join(", ")}); if fixed, update findings.ts`
        )
        .not.toEqual(native[key]);
    } else {
      expect.soft(actual[key], `${label}: ${key}`).toEqual(native[key]);
    }
  }
  expect.soft(Object.keys(actual), `${label}: probe keys`).toEqual(Object.keys(native));
  const ids = [...new Set(Object.keys(native).flatMap((key) => findingsFor(label, key)))].sort();
  for (const id of ids) {
    test.info().annotations.push({ type: `finding ${id}`, description: FINDINGS[id].summary });
  }
}

function crossOriginFrame(page: Page, origin: string): Frame {
  const frame = page.frames().find((f) => f.url().startsWith(origin));
  if (!frame) throw new Error(`no frame from ${origin}`);
  return frame;
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

for (const realm of ["top", "sameOriginIframe"] satisfies Realm[]) {
  test(`overrides look native (${realm})`, async ({ context, reference, server }) => {
    const url = `${server.origin}/blank`;
    const page = await spoofedPage(context, url);
    const native = await referencePage(reference, url);
    expectSameShape(
      await page.evaluate(shapeProbe, realm),
      await native.evaluate(shapeProbe, realm),
      realm
    );
  });
}

test("overrides look native (cross-origin iframe)", async ({ context, reference, server }) => {
  const url = `${server.origin}/with-cross-origin-frame`;
  const page = await spoofedPage(context, url);
  const frame = crossOriginFrame(page, server.crossOrigin);
  await expect
    .poll(() => frame.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(TOKYO);
  const native = await referencePage(reference, url);
  await native.waitForLoadState("load");
  expectSameShape(
    await frame.evaluate(shapeProbe, "top" as Realm),
    await crossOriginFrame(native, server.crossOrigin).evaluate(shapeProbe, "top" as Realm),
    "cross-origin iframe"
  );
});

for (const kind of ["blob", "data"] as const) {
  test(`overrides look native inside an inline ${kind}: worker`, async ({
    context,
    reference,
    server,
  }) => {
    const url = `${server.origin}/blank`;
    const page = await spoofedPage(context, url);
    const native = await referencePage(reference, url);
    const actual = (await page.evaluate(workerProbe, { kind, realm: "top" })) as {
      tz: string;
      shape: Record<string, unknown>;
    };
    const expected = (await native.evaluate(workerProbe, { kind, realm: "top" })) as {
      shape: Record<string, unknown>;
    };
    expect(actual.tz, "the worker is spoofed").toBe(TOKYO);
    expectSameShape(actual.shape, expected.shape, `${kind} worker`);
  });
}

test("a geolocation position looks native", async ({ context, reference, server }) => {
  const url = `${server.origin}/blank`;
  const page = await spoofedPage(context, url);
  const native = await referencePage(reference, url);
  const actual = (await page.evaluate(geolocationProbe)) as Record<string, unknown>;
  const expected = (await native.evaluate(geolocationProbe)) as Record<string, unknown>;
  expect(expected.error, "the reference browser produced a real position").toBeUndefined();
  for (const key of [
    "positionTag",
    "coordsTag",
    "positionIsInstance",
    "coordsIsInstance",
    "coordsOwnKeys",
    "coordsJsonKeys",
    "positionJsonKeys",
    "timestampType",
  ]) {
    expect.soft(actual[key], key).toEqual(expected[key]);
  }
});

test("a same-origin iframe's toString mask hides itself", async ({ context, server }) => {
  // Regression check: the iframe realm's toString override wasn't in the
  // registry, so reading it with itself returned its own source.
  const page = await spoofedPage(context, `${server.origin}/blank`);
  const result = await page.evaluate(() => {
    /* eslint-disable @typescript-eslint/unbound-method -- detached on purpose, as a detection script does */
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const toString = (frame.contentWindow as Window & typeof globalThis).Function.prototype
      .toString;
    return [toString.call(toString), Function.prototype.toString.call(toString)];
    /* eslint-enable @typescript-eslint/unbound-method */
  });
  expect(result).toEqual([
    "function toString() { [native code] }",
    "function toString() { [native code] }",
  ]);
});

test("a same-origin frame's overrides look native from the parent, whatever document it shows", async ({
  context,
  server,
}) => {
  // A frame's first same-origin document keeps the window of its initial
  // about:blank, so the frame's own scripts install over the parent's patch
  // there; a later document is a new realm. Read each with the parent's
  // Function.prototype.toString, as a detection script does.
  const page = await spoofedPage(context, `${server.origin}/blank`);
  const result = await page.evaluate(async () => {
    /* eslint-disable @typescript-eslint/unbound-method -- detached on purpose, as a detection script does */
    type W = Window & typeof globalThis;
    const topToString = Function.prototype.toString;
    const check = (w: W): string[] => {
      const fns: Array<[string, unknown]> = [
        ["Date", w.Date],
        ["Date.parse", w.Date.parse],
        ["getHours", w.Date.prototype.getHours],
        ["Intl.DateTimeFormat", w.Intl.DateTimeFormat],
        ["resolvedOptions", w.Intl.DateTimeFormat.prototype.resolvedOptions],
        ["toString", w.Function.prototype.toString],
        ["getCurrentPosition", w.Geolocation.prototype.getCurrentPosition],
        ["appendChild", w.Node.prototype.appendChild],
        ["write", w.Document.prototype.write],
        ["open", w.Document.prototype.open],
        ["close", w.Document.prototype.close],
      ];
      return fns
        .filter(([, f]) => !topToString.call(f).includes("[native code]"))
        .map(([name]) => name);
    };
    const loaded = (f: HTMLIFrameElement) =>
      new Promise((r) => f.addEventListener("load", r, { once: true }));
    const out: Record<string, string[]> = {};
    const a = document.createElement("iframe");
    a.srcdoc = "<p>one</p>";
    let l = loaded(a);
    document.body.append(a);
    await l;
    out.srcdoc = check(a.contentWindow as W);
    l = loaded(a);
    a.srcdoc = "<p>two</p>";
    await l;
    out.srcdocAgain = check(a.contentWindow as W);
    const b = document.createElement("iframe");
    b.src = "/blank";
    l = loaded(b);
    document.body.append(b);
    await l;
    out.http = check(b.contentWindow as W);
    l = loaded(b);
    b.src = "about:blank";
    await l;
    out.httpThenBlank = check(b.contentWindow as W);
    return out;
    /* eslint-enable @typescript-eslint/unbound-method */
  });
  expect(result).toEqual({ srcdoc: [], srcdocAgain: [], http: [], httpThenBlank: [] });
});
