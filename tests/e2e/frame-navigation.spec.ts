/**
 * Frames and pop-ups whose document is replaced, and realms the parent and
 * the frame's own scripts both reach. Every realm reads the spoofed zone and
 * position, at once and 1.5 s later, and local times are shifted once:
 * `read(w)` is the realm's zone and the minutes between local noon there and
 * Tokyo noon (0 = spoofed once, 1020 = real, -1020 = twice).
 */
import { test, expect, SPOOF, REAL_TZ } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";
import type { Settings, SiteLocation } from "../../src/shared/types/settings";

const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);
const TOKYO = SPOOF.timezone.identifier;
const PARIS = "Europe/Paris";
const OK = `${TOKYO} 0`;
const LAT = SPOOF.latitude.toFixed(2);

const HELPERS = `
  const read = (w) => {
    try {
      return w.Intl.DateTimeFormat().resolvedOptions().timeZone + " " +
        (new w.Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000;
    } catch (e) { return "error " + e; }
  };
  const geo = (w) => new Promise((r) => {
    try {
      w.navigator.geolocation.getCurrentPosition((p) => r(p.coords.latitude.toFixed(2)), (e) => r("err " + e.message));
    } catch (e) { r("throw " + e); }
    setTimeout(() => r("no answer"), 3000);
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const loaded = (f) => new Promise((r) => f.addEventListener("load", r, { once: true }));
  const posted = {};
  addEventListener("message", (e) => { if (e.data && e.data.tag) posted[e.data.tag] = e.data.read; });
  const REPORT = (tag) => "<script>top.postMessage({ tag: '" + tag + "', read: Intl.DateTimeFormat().resolvedOptions().timeZone + ' ' + (new Date(2024, 0, 15, 12).getTime() - ${TOKYO_NOON}) / 60000 }, '*')</scr" + "ipt>";
`;

async function spoofedPage(
  context: BrowserContext,
  origin: string,
  zone: string = TOKYO
): Promise<Page> {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(zone);
  return page;
}

test.describe("with default settings", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });

  test("a frame whose document is replaced", async ({ context, server }) => {
    const page = await spoofedPage(context, server.origin);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const out = {};
      const f1 = document.createElement("iframe");
      f1.srcdoc = "<p>one</p>"; let l = loaded(f1); document.body.append(f1); await l;
      l = loaded(f1); f1.srcdoc = REPORT("srcdocTwice"); await l;
      out.srcdocTwice = read(frames[0]);
      out.srcdocTwiceGeo = await geo(frames[0]);
      const f2 = document.createElement("iframe");
      f2.srcdoc = "<p>s</p>"; l = loaded(f2); document.body.append(f2); await l;
      // srcdoc wins over src while it's there; removing it loads src.
      l = loaded(f2); f2.src = "about:blank"; f2.removeAttribute("srcdoc"); await l;
      out.srcdocThenBlank = read(frames[1]);
      const f3 = document.createElement("iframe");
      l = loaded(f3); f3.src = "/blank"; document.body.append(f3); await l;
      l = loaded(f3); f3.src = "about:blank"; await l;
      out.httpThenBlank = read(frames[2]);
      out.httpThenBlankGeo = await geo(frames[2]);
      const f4 = document.createElement("iframe"); document.body.append(f4);
      l = loaded(f4); frames[3].location.replace("about:blank?x"); await l;
      out.blankQuery = read(frames[3]);
      out.firstScript = posted.srcdocTwice;
      await sleep(1500);
      out.later = [read(frames[0]), read(frames[1]), read(frames[2]), read(frames[3])].join();
      return out;
    })()`);
    expect(seen).toEqual({
      srcdocTwice: OK,
      srcdocTwiceGeo: LAT,
      srcdocThenBlank: OK,
      httpThenBlank: OK,
      httpThenBlankGeo: LAT,
      blankQuery: OK,
      firstScript: OK,
      later: [OK, OK, OK, OK].join(),
    });
  });

  test("pop-ups, and pop-ups sent to about:blank", async ({ context, server }) => {
    const page = await spoofedPage(context, server.origin);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const out = {};
      const w0 = window.open(); out.initial = read(w0);
      const w1 = window.open("/blank");
      await new Promise((r) => w1.addEventListener("load", r, { once: true }));
      w1.location.href = "about:blank";
      for (let i = 0; i < 60; i++) { await sleep(50); try { if (w1.location.href === "about:blank" && w1.document.readyState === "complete") break; } catch {} }
      await sleep(300);
      out.thenBlank = read(w1);
      out.thenBlankGeo = await geo(w1);
      const w2 = window.open("/blank");
      await new Promise((r) => w2.addEventListener("load", r, { once: true }));
      w2.eval("location.replace('about:blank?x')");
      for (let i = 0; i < 60; i++) { await sleep(50); try { if (w2.location.href === "about:blank?x" && w2.document.readyState === "complete") break; } catch {} }
      await sleep(300);
      out.itselfToBlankQuery = read(w2);
      await sleep(1500);
      out.later = [read(w0), read(w1), read(w2)].join();
      w0.close(); w1.close(); w2.close();
      return out;
    })()`);
    expect(seen).toEqual({
      initial: OK,
      thenBlank: OK,
      thenBlankGeo: LAT,
      itselfToBlankQuery: OK,
      later: [OK, OK, OK].join(),
    });
  });

  test("realms reused before insertion, and their own frames", async ({ context, server }) => {
    const page = await spoofedPage(context, server.origin);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const out = {};
      const a = document.createElement("iframe");
      a.srcdoc = "<iframe srcdoc=\\"" + REPORT("srcdocChild").replace(/"/g, "&quot;") + "\\"></iframe>";
      let l = loaded(a); document.body.append(a); await l;
      const b = document.createElement("iframe");
      b.src = "/grandchildren";
      l = loaded(b); document.body.append(b); await l;
      await sleep(500);
      out.srcdocParent = read(a.contentWindow);
      out.srcdocChild = read(a.contentWindow.frames[0]);
      const g = b.contentWindow.__g;
      out.grandchildSrc = read(g.src.contentWindow);
      out.grandchildJavascript = read(g.javascript.contentWindow);
      out.grandchildBlank = read(g.blank.contentWindow);
      out.childFirstScript = posted.srcdocChild;
      await sleep(1500);
      out.later = [read(a.contentWindow.frames[0]), read(g.src.contentWindow), read(g.javascript.contentWindow), read(g.blank.contentWindow)].join();
      return out;
    })()`);
    expect(seen).toEqual({
      srcdocParent: OK,
      srcdocChild: OK,
      grandchildSrc: OK,
      grandchildJavascript: OK,
      grandchildBlank: OK,
      childFirstScript: OK,
      later: [OK, OK, OK, OK].join(),
    });
  });

  test("frames a same-origin frame's own script makes are the parent's, through the getters", async ({
    context,
    server,
  }) => {
    // A same-origin frame loaded from a URL and the frames its script makes,
    // read through the getters: with the top's Function.prototype.toString,
    // each realm's Date, Intl.DateTimeFormat and appendChild must be the
    // parent's own: "n" is [native code], "S" source.
    const page = await spoofedPage(context, server.origin);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const toString = Function.prototype.toString;
      const nat = (f) => toString.call(f).includes("[native code]") ? "n" : "S";
      const st = (w) => nat(w.Date) + nat(w.Intl.DateTimeFormat) + nat(w.Node.prototype.appendChild) + " " + read(w);
      const f = document.createElement("iframe");
      f.src = "/grandchildren";
      const l = loaded(f);
      document.body.append(f);
      await l;
      await sleep(300);
      const out = {};
      out.frame = st(f.contentWindow);
      const g = f.contentWindow.__g;
      out.blank = st(g.blank.contentWindow);
      out.javascript = st(g.javascript.contentWindow);
      out.src = st(g.src.contentWindow);
      // One its document appends later, read by index.
      const d = f.contentWindow.document;
      d.body.append(d.createElement("iframe"));
      out.appended = st(f.contentWindow[3]);
      return out;
    })()`);
    const native = `nnn ${OK}`;
    expect(seen).toEqual({
      frame: native,
      blank: native,
      javascript: native,
      src: native,
      appended: native,
    });
  });

  test("no realm is shifted twice, however its frame was made", async ({ context, server }) => {
    const page = await spoofedPage(context, server.origin);
    const sweep = `(async () => {
      ${HELPERS}
      const made = {};
      const box = () => document.body.appendChild(document.createElement("div"));
      const shadow = () => box().attachShadow({ mode: "open" });
      const kinds = {
        blank: (f) => {},
        src: (f) => { f.src = "/blank"; },
        srcdoc: (f) => { f.srcdoc = "<p>s</p>"; },
        javascript: (f) => { f.src = "javascript:'<p>j</p>'"; },
        sandbox: (f) => { f.setAttribute("sandbox", "allow-scripts allow-same-origin"); f.srcdoc = "<p>s</p>"; },
      };
      for (const [k, setup] of Object.entries(kinds)) {
        for (const where of ["light", "shadow"]) {
          const f = document.createElement("iframe");
          setup(f);
          const l = loaded(f);
          (where === "light" ? box() : shadow()).appendChild(f);
          await Promise.race([l, sleep(2000)]);
          made[k + " " + where] = f.contentWindow;
        }
      }
      window.__sweep = made;
      const out = {};
      for (const [k, w] of Object.entries(made)) out[k] = read(w);
      return out;
    })()`;
    const at = await page.evaluate<Record<string, string>>(sweep);
    const every = (zone: string, reads: Record<string, string>) =>
      Object.fromEntries(Object.keys(reads).map((k) => [k, `${zone} ${zone === TOKYO ? 0 : 480}`]));
    expect(at).toEqual(every(TOKYO, at));
    await page.waitForTimeout(1500);
    const reread = `(() => { ${HELPERS} const out = {}; for (const [k, w] of Object.entries(window.__sweep)) out[k] = read(w); return out; })()`;
    expect(await page.evaluate<Record<string, string>>(reread)).toEqual(every(TOKYO, at));
  });

  test("window.open on a named frame whose srcdoc was set twice", async ({ context, server }) => {
    const page = await spoofedPage(context, server.origin);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const f = document.createElement("iframe"); f.name = "twice";
      f.srcdoc = "<p>one</p>"; let l = loaded(f); document.body.append(f); await l;
      l = loaded(f); f.srcdoc = "<p>two</p>"; await l;
      const w = window.open("", "twice");
      const out = { same: w === f.contentWindow, atOnce: read(w) };
      await sleep(1500);
      out.later = read(w);
      return out;
    })()`);
    expect(seen).toEqual({ same: true, atOnce: OK, later: OK });
  });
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

  test("frames read in the statement after appendChild, and an initial pop-up", async ({
    context,
    server,
  }) => {
    const page = await spoofedPage(context, server.origin);
    const seen = await page.evaluate(`(() => {
      ${HELPERS}
      const fields = (s) => { const m = /(\\d+)\\/(\\d+)\\/(\\d+) (\\d+):(\\d+)/.exec(s || ""); return m ? m.slice(1).join() : s; };
      const bad = [];
      for (let i = 0; i < 50; i++) {
        // The top page's time before and after, to the minute: the minute can
        // turn between the reads, a zone or an hour can't.
        const before = fields(document.lastModified);
        const f = document.createElement("iframe");
        document.body.appendChild(f);
        const w = frames[frames.length - 1];
        const r = read(w);
        const h = new w.Date(${TOKYO_NOON}).getHours();
        const lm = fields(w.document.lastModified);
        const after = fields(document.lastModified);
        if (r !== "${OK}" || h !== 12 || (lm !== before && lm !== after))
          bad.push(i + ": " + r + " h" + h + " " + lm + " vs " + before + " / " + after);
      }
      const p = window.open();
      const popup = read(p);
      p.close();
      return { bad, popup };
    })()`);
    expect(seen).toEqual({ bad: [], popup: OK });
  });
});

test.describe("per-site locations and Filters", () => {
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

  test("a pop-up and a frame follow the site's own location", async ({
    context,
    extension,
    server,
  }) => {
    await extension.setUpSpoof({ siteLocations: [paris] });
    const origin = server.origin.replace("127.0.0.1", "localhost");
    const page = await spoofedPage(context, origin, PARIS);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const zone = (w) => w.Intl.DateTimeFormat().resolvedOptions().timeZone;
      const f = document.createElement("iframe");
      document.body.appendChild(f);
      const frame = zone(frames[frames.length - 1]);
      const w = window.open("/blank");
      await new Promise((r) => w.addEventListener("load", r, { once: true }));
      w.location.href = "about:blank";
      for (let i = 0; i < 60; i++) { await sleep(50); try { if (w.location.href === "about:blank" && w.document.readyState === "complete") break; } catch {} }
      await sleep(1500);
      const popup = zone(w);
      w.close();
      return { frame, popup };
    })()`);
    expect(seen).toEqual({ frame: PARIS, popup: PARIS });
  });

  test("a pop-up from a page in the Denylist keeps the real zone", async ({
    context,
    extension,
    server,
  }) => {
    await extension.setUpSpoof();
    await extension.serviceWorker.evaluate(async () => {
      const { settings } = (await browser.storage.local.get("settings")) as { settings: Settings };
      await browser.storage.local.set({
        settings: {
          ...settings,
          scopeMode: "denylist",
          denylist: ["localhost"],
          lastUpdated: Date.now(),
        },
      });
    });
    const popupPage = await extension.openPopup();
    await popupPage.evaluate(() =>
      browser.runtime.sendMessage({ type: "SET_PROTECTION_STATUS", payload: { enabled: true } })
    );
    await popupPage.close();
    const origin = server.origin.replace("127.0.0.1", "localhost");
    const page = await context.newPage();
    await page.goto(`${origin}/blank`);
    await page.waitForTimeout(1000);
    const seen = await page.evaluate(`(async () => {
      ${HELPERS}
      const zone = (w) => w.Intl.DateTimeFormat().resolvedOptions().timeZone;
      const w = window.open("/blank");
      await new Promise((r) => w.addEventListener("load", r, { once: true }));
      w.location.href = "about:blank";
      for (let i = 0; i < 60; i++) { await sleep(50); try { if (w.location.href === "about:blank" && w.document.readyState === "complete") break; } catch {} }
      await sleep(1500);
      const out = { top: zone(window), popup: zone(w) };
      w.close();
      return out;
    })()`);
    expect(seen).toEqual({ top: REAL_TZ, popup: REAL_TZ });
  });
});
