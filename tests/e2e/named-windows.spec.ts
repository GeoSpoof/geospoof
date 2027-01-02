/**
 * `window.open("", name)` on the window of a named `<object>`, `<embed>` or
 * frameset `<frame>` returns that window, which GeoSpoof's own scripts may
 * already have patched. The opener's patch computes local time from its own
 * view, so it is single over whatever the window holds: GeoSpoof's own layer,
 * or anything the page did to the window first. Read at once, 1.5 s later and
 * after the location changes, against the top page's own reads.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Settings } from "../../src/shared/types/settings";
import type { BrowserContext, Page } from "@playwright/test";
import type { ExtensionHandle } from "./fixtures";

/** What the page does to the window before `window.open("", name)`. */
const CHANGES: Record<string, string> = {
  plain: "",
  wrapped: `const D = W.Date;
    const W2 = function Date() { return new.target ? Reflect.construct(D, arguments, new.target) : Reflect.apply(D, this, arguments); };
    W2.prototype = D.prototype; W2.parse = D.parse; W2.UTC = D.UTC; W2.now = D.now; W.Date = W2;
    const DTF = W.Intl.DateTimeFormat;
    const DTF2 = function DateTimeFormat() { return Reflect.construct(DTF, arguments, new.target || DTF); };
    DTF2.prototype = DTF.prototype; W.Intl.DateTimeFormat = DTF2;
    const TZO = D.prototype.getTimezoneOffset;
    D.prototype.getTimezoneOffset = function getTimezoneOffset() { return Reflect.apply(TZO, this, arguments); };`,
  throwDTF: `W.Intl.DateTimeFormat = function DateTimeFormat() { throw new W.TypeError("p"); };`,
  emptyDTF: `W.Intl.DateTimeFormat = function DateTimeFormat() { return {}; };`,
  throwTZO: `W.Date.prototype.getTimezoneOffset = function getTimezoneOffset() { throw new W.TypeError("p"); };`,
  intlAccessor: `const I = W.Intl; W.Object.defineProperty(W, "Intl", { get() { return I; }, set(v) {}, configurable: true });`,
  proxyLM: `const P = W.Document.prototype; const d = W.Object.getOwnPropertyDescriptor(P, "lastModified");
    W.Object.defineProperty(P, "lastModified", { get: new W.Proxy(d.get, {}), set: undefined, configurable: true, enumerable: true });`,
};

/**
 * Runs in the page: makes the named window of `kind`, applies the change, and
 * keeps `window.open("", name)`'s result for later reads.
 */
const SETUP = `async (kind, change) => {
  const name = "w_" + kind + "_" + Math.random().toString(36).slice(2, 8);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let W;
  if (kind === "frame") {
    W = frames[0];
    W.name = name;
  } else if (kind === "shadowIframe") {
    const f = document.createElement("iframe");
    f.name = name;
    document.body.appendChild(document.createElement("div")).attachShadow({ mode: "closed" }).appendChild(f);
    W = f.contentWindow;
  } else {
    const el = document.createElement(kind);
    el.name = name;
    el.setAttribute("name", name);
    if (kind === "object") el.data = "about:blank"; else el.src = "about:blank";
    el.width = 10; el.height = 10;
    document.body.appendChild(el);
    await wait(500);
    W = kind === "object" ? el.contentWindow : frames[frames.length - 1];
  }
  new Function("W", change)(W);
  const opened = window.open("", name);
  (window.__opened ||= []).push(opened);
  return { same: opened === W, index: window.__opened.length - 1 };
}`;

/** What a window reports, compared with the top page's own reads. */
const READ = `(i) => {
  const fields = (s) => { const m = /(\\d+)\\/(\\d+)\\/(\\d+) (\\d+):(\\d+):(\\d+)/.exec(s || "");
    return m ? Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +m[6]) : NaN; };
  const read = (w) => {
    const t = (f) => { try { return f(); } catch (e) { return "threw " + e.name; } };
    return {
      noon: t(() => new w.Date(2024, 0, 15, 12).getTime()),
      hour: t(() => new w.Date(2024, 0, 15, 12).getHours()),
      str: t(() => new w.Date("2024-01-15T12:00:00").getTime()),
      parse: t(() => w.Date.parse("2024-01-15T12:00:00")),
      lastModified: t(() => Math.round(fields(w.document.lastModified) / 60000)),
    };
  };
  return { top: read(window), opened: read(window.__opened[i]) };
}`;

const KINDS = ["object", "embed", "frame", "shadowIframe"] as const;

async function spoofedPage(context: BrowserContext, origin: string, path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}${path}`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  return page;
}

async function moveToParis(extension: ExtensionHandle): Promise<void> {
  await extension.serviceWorker.evaluate(async () => {
    const { settings } = (await browser.storage.local.get("settings")) as { settings: Settings };
    await browser.storage.local.set({
      settings: {
        ...settings,
        location: { latitude: 48.8566, longitude: 2.3522, accuracy: 45 },
        timezone: { identifier: "Europe/Paris", offset: 60, dstOffset: 60 },
        locationName: { city: "Paris", country: "France", displayName: "Paris, France" },
        lastUpdated: Date.now(),
      },
    });
  });
  const popup = await extension.openPopup();
  await popup.evaluate(() =>
    browser.runtime.sendMessage({ type: "SET_PROTECTION_STATUS", payload: { enabled: true } })
  );
  await popup.close();
}

type Reads = Record<string, { top: unknown; opened: unknown }>;

for (const early of [true, false]) {
  test(`window.open("", name) on a named window keeps single times (early protection ${early ? "on" : "off"})`, async ({
    context,
    extension,
    server,
  }) => {
    await extension.setUpSpoof();
    if (!early) {
      const popup = await extension.openPopup();
      await popup.evaluate(() =>
        browser.runtime.sendMessage({ type: "SET_EARLY_PROTECTION", payload: { enabled: false } })
      );
      await popup.close();
    }
    const opened: Record<string, number> = {};
    const pages: Record<string, Page> = {};
    for (const kind of KINDS) {
      const page = await spoofedPage(
        context,
        server.origin,
        kind === "frame" ? "/frameset" : "/blank"
      );
      pages[kind] = page;
      for (const [change, source] of Object.entries(CHANGES)) {
        const r = await page.evaluate(
          ([src, k, c]) =>
            (
              (0, eval)(`(${src})`) as (
                k: string,
                c: string
              ) => Promise<{ same: boolean; index: number }>
            )(k, c),
          [SETUP, kind, source] as const
        );
        expect.soft(r.same, `${kind} ${change}: window.open returns the window`).toBe(true);
        opened[`${kind} ${change}`] = r.index;
      }
    }
    const readAll = async (): Promise<Reads> => {
      const out: Reads = {};
      for (const [key, index] of Object.entries(opened)) {
        out[key] = await pages[key.split(" ")[0]].evaluate(
          ([src, i]) =>
            ((0, eval)(`(${src})`) as (i: number) => { top: unknown; opened: unknown })(i),
          [READ, index] as const
        );
      }
      return out;
    };
    const check = (reads: Reads, when: string) => {
      for (const [key, { top, opened: o }] of Object.entries(reads)) {
        expect.soft(o, `${key}, ${when}`).toEqual(top);
        expect.soft((o as { hour: unknown }).hour, `${key}, ${when}: local noon`).toBe(12);
      }
    };
    check(await readAll(), "at once");
    await pages.object.waitForTimeout(1500);
    check(await readAll(), "1.5 s later");
    await moveToParis(extension);
    await expect
      .poll(() => pages.object.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe("Europe/Paris");
    await pages.object.waitForTimeout(500);
    check(await readAll(), "after the location changes");
  });
}
