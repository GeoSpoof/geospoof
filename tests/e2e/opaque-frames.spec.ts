/**
 * Opaque and nested frames (issue #295): `data:`, sandboxed, `<object>`,
 * `<embed>` and `blob:` frames read the spoofed zone in their first script,
 * same-origin `about:blank` frames aren't patched twice, geolocation in opaque
 * frames answers as the browser would, and per-site locations never hand a
 * frame another site's zone.
 */
import { test, expect, REAL_TZ, SPOOF, probeDocument } from "./fixtures";
import type { Page } from "@playwright/test";
import type { SiteLocation } from "../../src/shared/types/settings";

const TOKYO = SPOOF.timezone.identifier;
const PARIS = "Europe/Paris";

const KNOWN_LIMITATIONS =
  "https://github.com/GeoSpoof/geospoof/blob/main/docs/API.md#known-limitations";

interface FrameReport {
  first: string;
  later: string;
  worker: string;
}

/** Frame kinds, built in the page. `doc(tag)` is the probe document. */
const KINDS = [
  "data",
  "dataInnerHTML",
  "dataAfterJavascriptFalse",
  "sandboxedSrcdoc",
  "sandboxedData",
  "nestedData",
  "objectData",
  "embedData",
  "blob",
  "srcdoc",
  "sandboxedCrossOrigin",
  "crossOrigin",
  // Issue #295 verification, P8: their workers used to keep the real zone.
  "blobInsideData",
  "blankWrittenByData",
  "cspSandboxSameSite",
] as const;
type Kind = (typeof KINDS)[number];

/** Frames whose workers keep the real zone: worker patching is skipped in third-party frames. */
const WORKER_LIMITED: readonly Kind[] = ["sandboxedCrossOrigin", "crossOrigin"];

async function probeFrame(page: Page, kind: Kind, crossOrigin: string): Promise<FrameReport> {
  const tag = `${kind}-${Math.random().toString(36).slice(2, 8)}`;
  const doc = probeDocument(tag);
  const outer = `<!doctype html><script>const f=document.createElement("iframe");f.src=${JSON.stringify(
    "data:text/html," + encodeURIComponent(doc)
  ).replace(/</g, "\\u003c")};document.documentElement.append(f)</script>`;
  const docLiteral = JSON.stringify(doc).replace(/</g, "\\u003c");
  // A data: frame that makes a blob: frame, and one that writes into an about:blank frame.
  const outerBlob =
    `<!doctype html><script>const f=document.createElement("iframe");` +
    `f.src=URL.createObjectURL(new Blob([${docLiteral}],{type:"text/html"}));` +
    `document.documentElement.append(f)</script>`;
  const outerBlank =
    `<!doctype html><script>const f=document.createElement("iframe");` +
    `document.documentElement.append(f);const d=f.contentDocument;d.open();` +
    `d.write(${docLiteral});d.close()</script>`;
  return page.evaluate(
    ({ kind, tag, doc, outer, outerBlob, outerBlank, origin, crossOrigin }) =>
      new Promise<FrameReport>((resolve, reject) => {
        const onMessage = (e: MessageEvent) => {
          const d = e.data as { tag?: string; r?: FrameReport };
          if (d && d.tag === tag && d.r) {
            removeEventListener("message", onMessage);
            resolve(d.r);
          }
        };
        addEventListener("message", onMessage);
        setTimeout(() => reject(new Error(`${kind}: no report`)), 8000);
        const data = "data:text/html," + encodeURIComponent(doc);
        const frame = () => document.createElement("iframe");
        const f = frame();
        switch (kind) {
          case "data":
            f.src = data;
            document.body.append(f);
            break;
          case "dataInnerHTML": {
            const div = document.createElement("div");
            div.innerHTML = `<iframe src="${data.replace(/"/g, "&quot;")}"></iframe>`;
            document.body.append(div);
            break;
          }
          case "dataAfterJavascriptFalse":
            f.setAttribute("src", "javascript:false");
            document.body.append(f);
            f.src = data;
            break;
          case "sandboxedSrcdoc":
            f.sandbox.add("allow-scripts");
            f.srcdoc = doc;
            document.body.append(f);
            break;
          case "sandboxedData":
            f.sandbox.add("allow-scripts");
            f.src = data;
            document.body.append(f);
            break;
          case "nestedData":
            f.src = "data:text/html," + encodeURIComponent(outer);
            document.body.append(f);
            break;
          case "objectData": {
            const o = document.createElement("object");
            o.type = "text/html";
            o.data = data;
            document.body.append(o);
            break;
          }
          case "embedData": {
            const o = document.createElement("embed");
            o.type = "text/html";
            o.src = data;
            document.body.append(o);
            break;
          }
          case "blob":
            f.src = URL.createObjectURL(new Blob([doc], { type: "text/html" }));
            document.body.append(f);
            break;
          case "srcdoc":
            f.srcdoc = doc;
            document.body.append(f);
            break;
          case "sandboxedCrossOrigin":
            f.sandbox.add("allow-scripts");
            f.src = `${crossOrigin}/frame-probe?tag=${tag}`;
            document.body.append(f);
            break;
          case "crossOrigin":
            f.src = `${crossOrigin}/frame-probe?tag=${tag}`;
            document.body.append(f);
            break;
          case "blobInsideData":
            f.src = "data:text/html," + encodeURIComponent(outerBlob);
            document.body.append(f);
            break;
          case "blankWrittenByData":
            f.src = "data:text/html," + encodeURIComponent(outerBlank);
            document.body.append(f);
            break;
          case "cspSandboxSameSite":
            f.src = `${origin}/frame-probe?tag=${tag}&csp-sandbox=1`;
            document.body.append(f);
            break;
        }
      }),
    {
      kind,
      tag,
      doc,
      outer,
      outerBlob,
      outerBlank,
      origin: new URL(page.url()).origin,
      crossOrigin,
    }
  );
}

test.describe("default settings", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });

  for (const kind of KINDS) {
    test(`timezone: the ${kind} frame's first script, later reads and worker agree`, async ({
      context,
      server,
    }) => {
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      const r = await probeFrame(page, kind, server.crossOrigin);
      expect.soft(r.first, "first script").toBe(TOKYO);
      expect.soft(r.later, "a second later").toBe(TOKYO);
      if (WORKER_LIMITED.includes(kind)) {
        // Known Limitation #4: worker patching is skipped in third-party frames.
        expect.soft(r.worker, "blob: worker (real zone, known limitation)").toBe(REAL_TZ);
      } else {
        expect.soft(r.worker, "blob: worker").toBe(TOKYO);
      }
    });
  }

  test("same-origin about:blank frames build local times like the top frame", async ({
    context,
    server,
  }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const out = await page.evaluate(async () => {
      const read = (w: Window) =>
        (w as unknown as { eval(s: string): string }).eval(
          "[new Date(2020, 0, 1, 12).getHours(), new Date(2020, 0, 1, 12).getTime(), Intl.DateTimeFormat().resolvedOptions().timeZone].join()"
        );
      const res: Record<string, string> = { top: read(window) };
      const made = document.createElement("iframe");
      document.body.append(made);
      const div = document.createElement("div");
      div.innerHTML = "<iframe></iframe>";
      document.body.append(div);
      const srcdoc = document.createElement("iframe");
      srcdoc.srcdoc = "<p>";
      document.body.append(srcdoc);
      // Long enough for the browser to run the content scripts in them.
      await new Promise((r) => setTimeout(r, 700));
      res.createElement = read(made.contentWindow!);
      res.innerHTML = read((div.firstChild as HTMLIFrameElement).contentWindow!);
      res.srcdoc = read(srcdoc.contentWindow!);
      return res;
    });
    expect(out.top.startsWith("12,")).toBe(true);
    expect.soft(out.createElement).toBe(out.top);
    expect.soft(out.innerHTML).toBe(out.top);
    expect.soft(out.srcdoc).toBe(out.top);
  });

  test("geolocation in opaque frames answers as the browser does", async ({
    context,
    reference,
    server,
  }) => {
    const probe = (page: Page) =>
      page.evaluate(async () => {
        const code =
          "<script>navigator.geolocation.getCurrentPosition(" +
          "p => parent.postMessage('pos ' + p.coords.latitude.toFixed(4), '*')," +
          "e => parent.postMessage('err' + e.code, '*'), { timeout: 3000 })</script>";
        const out: Record<string, string> = {};
        const kinds: Record<string, (f: HTMLIFrameElement) => void> = {
          data: (f) => (f.src = "data:text/html," + encodeURIComponent(code)),
          sandboxedSrcdoc: (f) => {
            f.sandbox.add("allow-scripts");
            f.srcdoc = code;
          },
          delegatedData: (f) => {
            f.allow = "geolocation *";
            f.src = "data:text/html," + encodeURIComponent(code);
          },
        };
        for (const [k, set] of Object.entries(kinds)) {
          const f = document.createElement("iframe");
          set(f);
          out[k] = await new Promise<string>((resolve) => {
            addEventListener("message", (e) => resolve(String(e.data)), { once: true });
            setTimeout(() => resolve("no answer"), 5000);
            document.body.append(f);
          });
          f.remove();
        }
        return out;
      });
    // The same grant as the reference, so only GeoSpoof differs.
    await context.grantPermissions(["geolocation"]);
    await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const nativePage = await reference.newPage();
    await nativePage.goto(`${server.origin}/blank`);
    const [ours, native] = await Promise.all([probe(page), probe(nativePage)]);
    for (const k of Object.keys(native)) {
      const kind = (v: string) => (v.startsWith("pos") ? "pos" : v);
      expect.soft(kind(ours[k]), k).toBe(kind(native[k]));
      // A position the browser allows is still the spoofed one.
      if (ours[k].startsWith("pos"))
        expect.soft(ours[k], k).toBe(`pos ${SPOOF.latitude.toFixed(4)}`);
    }
    expect(native.data).toBe("err1");
  });
  test("an opaque frame's own position methods run only when the page calls them", async ({
    context,
    server,
  }) => {
    // The frame replaces the position methods first, then watches once and
    // asks once; each callback marks the answer delivered before it reads.
    const code =
      "<script>const calls = []; let delivered = false;" +
      "const P = GeolocationPosition.prototype, C = GeolocationCoordinates.prototype;" +
      "const pTo = P.toJSON, cTo = C.toJSON, coords = Object.getOwnPropertyDescriptor(P, 'coords');" +
      "P.toJSON = function () { if (!delivered) calls.push('position toJSON'); return pTo.call(this); };" +
      "C.toJSON = function () { if (!delivered) calls.push('coords toJSON'); return cTo.call(this); };" +
      "Object.defineProperty(P, 'coords', { configurable: true, get() { if (!delivered) calls.push('coords'); return coords.get.call(this); } });" +
      "const lat = [];" +
      "const done = () => parent.postMessage(JSON.stringify({ calls, lat }), '*');" +
      "const id = navigator.geolocation.watchPosition(q => { delivered = true; lat.push(q.coords.latitude.toFixed(4)); delivered = false;" +
      "  navigator.geolocation.clearWatch(id);" +
      "  navigator.geolocation.getCurrentPosition(p => { delivered = true; lat.push(p.coords.latitude.toFixed(4)); done(); }," +
      "    e => { lat.push('err' + e.code); done(); }, { timeout: 3000 });" +
      "}, e => { lat.push('err' + e.code); done(); });</script>";
    await context.grantPermissions(["geolocation"]);
    await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const out = await page.evaluate(
      (src) =>
        new Promise<string>((resolve) => {
          const f = document.createElement("iframe");
          f.sandbox.add("allow-scripts");
          f.allow = "geolocation *";
          f.srcdoc = src;
          addEventListener("message", (e) => resolve(String(e.data)), { once: true });
          setTimeout(() => resolve("no answer"), 8000);
          document.body.append(f);
        }),
      code
    );
    expect(out).not.toBe("no answer");
    const spoofed = SPOOF.latitude.toFixed(4);
    expect(JSON.parse(out)).toEqual({ calls: [], lat: [spoofed, spoofed] });
  });

  test("about:blank and blob: popups keep one zone from their first script", async ({
    context,
    server,
  }) => {
    // window.open() gives a popup its opener's overrides (window-open.ts). They
    // stay when it then loads a same-origin page, here a blob: one.
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const out = await page.evaluate(async () => {
      const zone = (w: Window) =>
        (w as unknown as typeof globalThis).Intl.DateTimeFormat().resolvedOptions().timeZone;
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const res: Record<string, { first: string; later: string }> = {};
      for (const url of ["", "about:blank"]) {
        const w = window.open(url)!;
        const first = zone(w);
        await wait(1000);
        res[url || "empty"] = { first, later: zone(w) };
        w.close();
      }
      const doc =
        "<!doctype html><script>const first = Intl.DateTimeFormat().resolvedOptions().timeZone;" +
        "setTimeout(() => opener.postMessage({ blobPopup: { first, later: " +
        "Intl.DateTimeFormat().resolvedOptions().timeZone } }, '*'), 1500)</script>";
      const blobUrl = URL.createObjectURL(new Blob([doc], { type: "text/html" }));
      const report = new Promise<{ first: string; later: string }>((resolve, reject) => {
        addEventListener("message", (e) => {
          const d = e.data as { blobPopup?: { first: string; later: string } };
          if (d && d.blobPopup) resolve(d.blobPopup);
        });
        setTimeout(() => reject(new Error("blob popup: no report")), 8000);
      });
      const w = window.open(blobUrl)!;
      res.blob = await report;
      w.close();
      return res;
    });
    for (const [kind, r] of Object.entries(out)) {
      expect.soft(r.first, `${kind}: first script`).toBe(r.later);
      expect.soft(r.later, `${kind}: zone`).toBe(SPOOF.timezone.identifier);
    }
  });

  test("turning protection off removes the early seeds", async ({ extension }) => {
    const seeds = () =>
      extension.serviceWorker.evaluate(async () =>
        (await browser.scripting.getRegisteredContentScripts())
          .map((s) => s.id)
          .filter((id) => id.startsWith("gs-seed-"))
      );
    await expect.poll(seeds).toHaveLength(1);
    const popup = await extension.openPopup();
    await popup.locator("#mainView").getByText("Location Protection", { exact: true }).click();
    await expect(popup.locator("#protectionToggle")).not.toBeChecked();
    await expect.poll(seeds).toEqual([]);
  });
});

test.describe("per-site location", () => {
  const paris: SiteLocation = {
    id: "1",
    kind: "location",
    patterns: ["localhost"],
    location: { latitude: 48.8566, longitude: 2.3522, accuracy: 45 },
    timezone: { identifier: PARIS, offset: 60, dstOffset: 60 },
    locationName: { city: "Paris", country: "France", displayName: "Paris, France" },
    label: null,
    updatedAt: 1,
  };

  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof({ siteLocations: [paris] });
  });

  for (const [site, host, zone, otherZone] of [
    ["the main location's site", "127.0.0.1", TOKYO, PARIS],
    ["the per-site location's site", "localhost", PARIS, TOKYO],
  ] as const) {
    test(`no frame on ${site} gets another site's zone`, async ({ context, server }) => {
      const origin = server.origin.replace("127.0.0.1", host);
      const otherHost = host === "localhost" ? "127.0.0.1" : "localhost";
      const crossOrigin = server.crossOrigin.replace("127.0.0.1", otherHost);

      const early = await context.newPage();
      await early.goto(`${origin}/early`);
      expect(
        await early.evaluate(() => (window as unknown as { __early: { tz: string } }).__early.tz),
        "top frame's first script"
      ).toBe(zone);

      const page = await context.newPage();
      await page.goto(`${origin}/blank`);
      const direct = await probeFrame(page, "data", crossOrigin);
      expect.soft(direct.first, "a data: frame's first script").toBe(zone);
      expect.soft(direct.later).toBe(zone);

      // A data: frame inside another site's frame: matched as that site, so
      // never seeded; it may read the real zone first, never the other site's.
      const tag = `third-${Math.random().toString(36).slice(2, 8)}`;
      const inside = await page.evaluate(
        ({ src, tag }) =>
          new Promise<FrameReport>((resolve, reject) => {
            addEventListener("message", (e) => {
              const d = e.data as { tag?: string; r?: FrameReport };
              if (d && d.tag === tag && d.r) resolve(d.r);
            });
            setTimeout(() => reject(new Error("no report")), 8000);
            const f = document.createElement("iframe");
            f.src = src;
            document.body.append(f);
          }),
        { src: `${crossOrigin}/makes-data-frame?tag=${tag}`, tag }
      );
      expect.soft(inside.first, "first script inside a third-party frame").not.toBe(otherZone);
      expect.soft(inside.later).toBe(zone);
    });
  }

  test("a data: frame nested in another data: frame never gets another site's zone", async ({
    context,
    server,
  }) => {
    test.info().annotations.push({
      type: "known limitation",
      description: `#4: with per-site locations, an opaque frame inside another opaque frame isn't seeded, so its first script can read the real zone. ${KNOWN_LIMITATIONS}`,
    });
    const page = await context.newPage();
    await page.goto(`${server.origin.replace("127.0.0.1", "localhost")}/blank`);
    const r = await probeFrame(page, "nestedData", server.crossOrigin);
    expect([REAL_TZ, PARIS]).toContain(r.first);
    expect(r.later).toBe(PARIS);
  });
});
