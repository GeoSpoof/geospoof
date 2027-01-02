/**
 * Playwright fixtures for the real-browser (Chromium) suite.
 *
 * - `server`: two local HTTP servers on 127.0.0.1 with different ports, so a
 *   page on one can embed a genuinely cross-origin iframe from the other. No
 *   test page ever loads anything from the network.
 * - `context`: a persistent Chromium context with the built extension in
 *   `dist/` loaded (Playwright supports extensions only this way, and only in
 *   Chromium). The browser's real time zone is pinned with `TZ` so it always
 *   differs from the spoofed one.
 * - `extension`: the extension's id and service worker, plus helpers that set
 *   GeoSpoof up the way a user would.
 * - `reference`: the same Chromium build with no extension, used to record
 *   what native objects look like, so detection checks compare against the
 *   real engine instead of against hand-written expectations.
 */
import {
  test as base,
  chromium,
  type BrowserContext,
  type Page,
  type Worker,
} from "@playwright/test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DEFAULT_SETTINGS, type Settings } from "../../src/shared/types/settings";

/** The browser's real zone. Chosen to differ from SPOOF.timezone in every season. */
export const REAL_TZ = "America/Los_Angeles";

/** The spoofed place: Tokyo. Asia/Tokyo has no DST, so its offset is always +09:00. */
export const SPOOF = {
  latitude: 35.6762,
  longitude: 139.6503,
  accuracy: 45,
  timezone: { identifier: "Asia/Tokyo", offset: 540, dstOffset: 0 },
  /** Date.prototype.getTimezoneOffset() for Asia/Tokyo. */
  getTimezoneOffset: -540,
} as const;

const DIST = path.resolve(import.meta.dirname, "../../dist");

const BLANK = "<!doctype html><html><head><title>blank</title></head><body></body></html>";

/**
 * A page whose first script reads the time zone synchronously, before any
 * asynchronous settings delivery can have happened.
 */
const EARLY = `<!doctype html><html><head><title>early</title><script>
window.__early = {
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  offset: new Date().getTimezoneOffset(),
};
</script></head><body></body></html>`;

/**
 * A page that tries to identify GeoSpoof from its first script (issue #295
 * verification, P1 and P2): it looks for the channel comment, then dispatches
 * forged seeds and forged settings on every name a shipped build could use, and
 * reads the zone and languages before and after. A second round a second later
 * forges settings again, after the real ones have arrived.
 */
export const FORGE_NAMES = ["_gsu", "__x_evt", "__geospoof_settings_update"] as const;
const FORGE = `<!doctype html><html><head><title>forge</title><script>
(() => {
  const read = () => Intl.DateTimeFormat().resolvedOptions().timeZone + " " +
    new Date().getTimezoneOffset() + " " + navigator.languages.join(",");
  const names = ${JSON.stringify(FORGE_NAMES)};
  const r = { before: read(), comments: 0 };
  for (const n of document.documentElement.childNodes) if (n.nodeType === 8) r.comments++;
  const seeds = ["s:a", "z:Asia/Kolkata", "l:fr-FR|fr-FR,fr", "w:1"];
  for (const name of names) for (const d of seeds) dispatchEvent(new CustomEvent(name + "_s", { detail: d }));
  r.afterSeeds = read();
  const forged = { enabled: true, location: null, locale: { tag: "fr-FR", languages: ["fr-FR", "fr"] },
    timezone: { identifier: "Pacific/Kiritimati", offset: 840, dstOffset: 0 } };
  for (const name of names) dispatchEvent(new CustomEvent(name, { detail: forged }));
  Promise.resolve().then(() => {
    r.afterSettings = read();
    setTimeout(() => {
      r.later = read();
      for (const name of names) dispatchEvent(new CustomEvent(name, { detail: forged }));
      setTimeout(() => { r.afterLateSettings = read(); window.__forge = r; }, 50);
    }, 1000);
  });
})();
</script></head><body></body></html>`;

/** A page whose first script loads an AudioWorklet that reports its zone (P4). */
const EARLY_WORKLET = `<!doctype html><html><head><title>early worklet</title><script>
(async () => {
  const src = 'registerProcessor("p", class extends AudioWorkletProcessor {' +
    'constructor(){super();this.port.postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)}' +
    'process(){return false}});';
  const ctx = new OfflineAudioContext(1, 128, 44100);
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
  const node = new AudioWorkletNode(ctx, "p");
  node.port.onmessage = (e) => { window.__worklet = e.data; };
})();
</script></head><body></body></html>`;

const WORKER_JS = `self.onmessage = () => postMessage({
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  offset: new Date().getTimezoneOffset(),
});`;

/** A page that subclasses `Worker` before settings can have arrived (#311). */
const EARLY_SUBCLASS = `<!doctype html><html><head><title>early subclass</title><script>
class Sub extends Worker { mine() {} }
const early = new Sub(URL.createObjectURL(new Blob([
  "self.onmessage = () => postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)",
])));
window.__earlySubclass = new Promise((resolve) => {
  early.onmessage = (e) =>
    resolve({ isSub: early instanceof Sub, mine: typeof early.mine, tz: e.data });
});
early.postMessage(null);
</script></head><body></body></html>`;

/**
 * Runs in a probed frame: the zone its first script reads, the zone a second
 * later, and the zone a blob: worker started then reads, posted to the top
 * window with the tag from the query or the frame's name.
 */
export const FRAME_PROBE = `(() => {
  const read = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  const r = { first: read() };
  const tag = self.__tag || new URLSearchParams(location.search).get("tag") || window.name;
  setTimeout(() => {
    r.later = read();
    let w;
    try {
      w = new Worker(URL.createObjectURL(new Blob(
        ["postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)"],
        { type: "text/javascript" })));
    } catch (e) { r.worker = "error " + e.name; top.postMessage({ tag, r }, "*"); return; }
    w.onmessage = (e) => { r.worker = e.data; top.postMessage({ tag, r }, "*"); };
    w.onerror = () => { r.worker = "worker error"; top.postMessage({ tag, r }, "*"); };
  }, 1000);
})()`;

/** A frame document whose first script is {@link FRAME_PROBE}, reporting as `tag` when given. */
export const probeDocument = (tag?: string): string =>
  `<!doctype html><html><body><script>${tag ? `var __tag = ${JSON.stringify(tag)};` : ""}` +
  `${FRAME_PROBE}</script></body></html>`;

function handler(otherOrigin: () => string) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (type: string, body: string) => {
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    switch (url.pathname) {
      case "/early":
        return send("text/html", EARLY);
      case "/early-subclass":
        return send("text/html", EARLY_SUBCLASS);
      case "/frame-probe":
        if (url.searchParams.has("csp-sandbox")) {
          // Served sandboxed by its own CSP: an opaque origin on the page's own site.
          res.writeHead(200, {
            "content-type": "text/html",
            "cache-control": "no-store",
            "content-security-policy": "sandbox allow-scripts",
          });
          return res.end(probeDocument());
        }
        return send("text/html", probeDocument());
      case "/makes-data-frame": {
        // A frame that creates its own data: frame, which reports with the tag.
        const child = JSON.stringify("data:text/html," + encodeURIComponent(probeDocument()));
        return send(
          "text/html",
          `<!doctype html><html><body><script>const f = document.createElement("iframe");` +
            `f.name = new URLSearchParams(location.search).get("tag");` +
            `f.src = ${child}; document.body.append(f);</script></body></html>`
        );
      }
      case "/frameset":
        // A frameset document whose one frame is a named about:blank window.
        return send(
          "text/html",
          `<!doctype html><html><head><title>frameset</title></head>` +
            `<frameset rows="*"><frame name="f1" src="about:blank"></frameset></html>`
        );
      case "/grandchildren":
        // A frame page whose own script inserts three frames while it parses:
        // one with its src set, a javascript: one, and an initial about:blank one.
        return send(
          "text/html",
          `<!doctype html><html><body><script>window.__g = {};` +
            `const g1 = document.createElement("iframe"); g1.src = "/blank"; document.body.append(g1); __g.src = g1;` +
            `const g2 = document.createElement("iframe"); g2.src = "javascript:'<p>j</p>'"; document.body.append(g2); __g.javascript = g2;` +
            `const g3 = document.createElement("iframe"); document.body.append(g3); __g.blank = g3;` +
            `</script></body></html>`
        );
      case "/document-write":
        // A page that writes a table one row per document.write while it
        // parses, with ten frames already in it, and records how long it took.
        return send(
          "text/html",
          `<!doctype html><html><head><title>write</title></head><body>` +
            `<iframe></iframe>`.repeat(10) +
            `<table><script>window.__t0 = performance.now();` +
            `for (let i = 0; i < 20000; i++) document.write("<tr><td>" + i + "</td><td><span>x</span></td></tr>");` +
            `window.__ms = performance.now() - window.__t0;</script></table></body></html>`
        );
      case "/forge":
        return send("text/html", FORGE);
      case "/early-worklet":
        return send("text/html", EARLY_WORKLET);
      case "/trusted-types":
        res.writeHead(200, {
          "content-type": "text/html",
          "cache-control": "no-store",
          "content-security-policy": "require-trusted-types-for 'script'",
        });
        return res.end(BLANK);
      case "/csp-blob":
        // Allows blob: scripts and nothing else beyond the page itself.
        res.writeHead(200, {
          "content-type": "text/html",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'self'; script-src 'self' blob:; worker-src blob:",
        });
        return res.end(BLANK);
      case "/worker.js":
        return send("text/javascript", WORKER_JS);
      case "/with-cross-origin-frame":
        return send(
          "text/html",
          `<!doctype html><html><head><title>parent</title></head><body>` +
            `<iframe id="xo" src="${otherOrigin()}/blank"></iframe></body></html>`
        );
      case "/slow-frame":
        // A frame page whose first script has run long before it finishes
        // loading: its load event comes 1.5 s later.
        res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
        res.write(
          `<!doctype html><html><head><script>window.__early = true;</script></head><body>`
        );
        setTimeout(() => res.end(`</body></html>`), 1500);
        return;
      case "/favicon.ico":
        res.writeHead(204);
        return res.end();
      default:
        return send("text/html", BLANK);
    }
  };
}

export interface Servers {
  /** Origin of the main test server, e.g. http://127.0.0.1:51234 */
  origin: string;
  /** A second origin (same host, other port), cross-origin to `origin`. */
  crossOrigin: string;
}

export interface ExtensionHandle {
  id: string;
  serviceWorker: Worker;
  /** Opens the toolbar popup's page in a tab. */
  openPopup(): Promise<Page>;
  /**
   * Stores a chosen location and time zone, as the popup does after a search
   * resolves (that path needs the network: geocoding and the geo-tz CDN), then
   * turns protection and WebRTC protection on through the popup's own toggles.
   */
  setUpSpoof(options?: {
    webrtcProtection?: boolean;
    localeSpoofing?: Settings["localeSpoofing"];
    siteLocations?: Settings["siteLocations"];
  }): Promise<void>;
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export const test = base.extend<
  { context: BrowserContext; extension: ExtensionHandle },
  { server: Servers; reference: BrowserContext }
>({
  server: [
    // eslint-disable-next-line no-empty-pattern -- Playwright fixtures must destructure their first argument
    async ({}, use) => {
      let crossOrigin = "";
      let origin = "";
      const a = createServer(handler(() => crossOrigin));
      const b = createServer(handler(() => origin));
      origin = await listen(a);
      crossOrigin = await listen(b);
      await use({ origin, crossOrigin });
      a.close();
      b.close();
    },
    { scope: "worker" },
  ],

  reference: [
    // eslint-disable-next-line no-empty-pattern -- Playwright fixtures must destructure their first argument
    async ({}, use) => {
      const browser = await chromium.launch({
        channel: "chromium",
        env: { ...process.env, TZ: REAL_TZ },
      });
      // A granted permission and a fixed position, so geolocation probes get a
      // genuine native GeolocationPosition to compare against.
      const context = await browser.newContext({
        geolocation: { latitude: 51.5074, longitude: -0.1278 },
        permissions: ["geolocation"],
      });
      await use(context);
      await browser.close();
    },
    { scope: "worker" },
  ],

  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures must destructure their first argument
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      env: { ...process.env, TZ: REAL_TZ },
      args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
    });
    // Belt and braces for "no third-party network": pages may only reach the
    // local test servers. The extension's service worker isn't covered by this
    // route, so the setup stores the location instead of searching for one,
    // which is what would make it call the geocoder and the geo-tz CDN.
    // `localhost` reaches the same servers as a second site.
    await context.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)[:/])/, (route) => route.abort());
    await use(context);
    await context.close();
  },

  extension: async ({ context }, use) => {
    let [serviceWorker] = context.serviceWorkers();
    serviceWorker ??= await context.waitForEvent("serviceworker");
    const id = new URL(serviceWorker.url()).host;

    const openPopup = async () => {
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${id}/popup/popup.html`);
      return popup;
    };

    const setUpSpoof: ExtensionHandle["setUpSpoof"] = async (options = {}) => {
      const settings: Settings = {
        ...DEFAULT_SETTINGS,
        enabled: false,
        onboardingCompleted: true,
        location: {
          latitude: SPOOF.latitude,
          longitude: SPOOF.longitude,
          accuracy: SPOOF.accuracy,
        },
        timezone: { ...SPOOF.timezone },
        locationName: { city: "Tokyo", country: "Japan", displayName: "Tokyo, Japan" },
        // Fixed, so pages can be checked for an exact accuracy (auto derives one).
        accuracySetting: { mode: "fixed", meters: SPOOF.accuracy },
        localeSpoofing: options.localeSpoofing ?? DEFAULT_SETTINGS.localeSpoofing,
        siteLocations: options.siteLocations ?? DEFAULT_SETTINGS.siteLocations,
        lastUpdated: Date.now(),
      };
      await serviceWorker.evaluate(async (s) => {
        await browser.storage.local.set({ settings: s });
      }, settings);

      const popup = await openPopup();
      await base.expect(popup.locator("#locationName")).toContainText("Tokyo");
      // The checkboxes are visually hidden behind a slider; a user clicks the row.
      await popup.locator("#mainView").getByText("Location Protection", { exact: true }).click();
      await base.expect(popup.locator("#protectionToggle")).toBeChecked();
      if (options.webrtcProtection ?? true) {
        await popup.locator("#mainView").getByText("WebRTC Protection", { exact: true }).click();
        await base.expect(popup.locator("#webrtcToggle")).toBeChecked();
      }
      // Wait for both writes to reach storage before any page asks for settings.
      await base.expect
        .poll(() =>
          serviceWorker.evaluate(async () => {
            const { settings } = (await browser.storage.local.get("settings")) as {
              settings: Settings;
            };
            return { enabled: settings.enabled, webrtc: settings.webrtcProtection };
          })
        )
        .toEqual({ enabled: true, webrtc: options.webrtcProtection ?? true });
      await popup.close();
    };

    await use({ id, serviceWorker, openPopup, setUpSpoof });
  },
});

export const expect = test.expect;
