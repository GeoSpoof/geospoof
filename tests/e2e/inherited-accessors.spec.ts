/**
 * A page can put getters and setters on `Object.prototype` and
 * `Array.prototype` for names the browser reads or writes only when an object
 * lacks them. Every API below, and the work GeoSpoof does for it, fires exactly
 * the accessors it fires in the same browser with no extension.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

/**
 * Members of the dictionaries GeoSpoof hands to natives or builds itself:
 * date-time format fields, position JSON keys, observer, listener and event
 * options, and WebRTC stats address fields.
 */
const DICTIONARY_MEMBERS = JSON.stringify([
  "weekday",
  "era",
  "year",
  "month",
  "day",
  "dayPeriod",
  "hour",
  "minute",
  "second",
  "fractionalSecondDigits",
  "coords",
  "timestamp",
  "latitude",
  "longitude",
  "accuracy",
  "altitude",
  "altitudeAccuracy",
  "heading",
  "speed",
  "childList",
  "subtree",
  "attributes",
  "attributeFilter",
  "attributeOldValue",
  "characterData",
  "characterDataOldValue",
  "capture",
  "once",
  "passive",
  "signal",
  "bubbles",
  "cancelable",
  "composed",
  "url",
  "address",
  "ip",
  "relatedAddress",
]).slice(1, -1);
/** Records which accessors each use of a spoofed API reaches. */
const ACCESSOR_RUN = `async () => {
  const define = Object.defineProperty, bare = (fields) => Object.assign(Object.create(null), fields);
  const names = ["0", "1", "2", "3", "timeZone", "locale", "calendar", "numberingSystem", "hour12",
    "hourCycle", "localeMatcher", "timeZoneName", "toJSON", "type", "endings", "credentials", "name",
    "value", "get", "set", "writable", "enumerable", "configurable", "then", "languages", "baseName",
    "length", "maximumAge", "timeout", "enableHighAccuracy", "iceServers", "urls", "detail",
    // Error report fields: an ErrorEvent's, a rejection's, an error's.
    "filename", "message", "error", "lineno", "colno", "reason", "stack",
    // Date-time fields, position JSON keys, the observer, listener and event
    // dictionaries, and WebRTC stats address fields.
    ${DICTIONARY_MEMBERS}];
  const fired = {}, threw = {};
  let label = "", on = false, busy = false;
  const note = (what) => {
    if (!on || busy) return;
    busy = true;
    try { (fired[label] ??= new Set()).add(what); } finally { busy = false; }
  };
  const traps = [];
  const trap = (target, key, original) => {
    traps.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
    define(target, key, bare({
      configurable: true,
      get() { note("get " + String(key)); return original; },
      set(v) { note("set " + String(key)); define(this, key, bare({ value: v, writable: true, enumerable: true, configurable: true })); },
    }));
  };
  const run = async (name, fn) => {
    label = name; on = true;
    try { const v = fn(); if (v && typeof v.then === "function") await v; }
    catch (e) { threw[name] = String(e && e.message); }
    // What the browser does later for this call (a frame's load) counts here too.
    await new Promise((r) => setTimeout(r, 150));
    on = false;
  };
  const date = new Date(2024, 0, 15, 12);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const script = URL.createObjectURL(new Blob(["postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)"], { type: "text/javascript" }));
  for (const name of names) trap(Object.prototype, name, undefined);
  for (const i of [0, 1, 2, 3]) trap(Array.prototype, String(i), undefined);
  trap(Array.prototype, "constructor", Array);
  traps.push([Array, Symbol.species, Object.getOwnPropertyDescriptor(Array, Symbol.species)]);
  define(Array, Symbol.species, bare({ configurable: true, get() { note("get Array[Symbol.species]"); return Array; } }));
  try {
    for (const m of ["getHours", "getMinutes", "getSeconds", "getDate", "getDay", "getMonth", "getFullYear",
      "getTimezoneOffset", "toString", "toDateString", "toTimeString", "toLocaleString", "toLocaleDateString",
      "toLocaleTimeString"]) await run("Date." + m, () => date[m]());
    await run("toLocaleString(en, options)", () => date.toLocaleString("en", { hour: "numeric" }));
    await run("setHours", () => new Date(2024, 0, 15).setHours(1, 2));
    await run("new Date(y, m, d)", () => new Date(2024, 0, 15).getTime());
    await run("new Date(string)", () => new Date("2024-01-15T12:00:00").getTime());
    await run("Date.parse", () => Date.parse("2024-01-15T12:00:00"));
    await run("Date()", () => Date());
    await run("new DateTimeFormat()", () => new Intl.DateTimeFormat().resolvedOptions());
    await run("DateTimeFormat(en, options)", () => Intl.DateTimeFormat("en", { hour: "numeric" }).format(date));
    await run("DateTimeFormat format", () => Intl.DateTimeFormat().format(date));
    await run("DateTimeFormat formatToParts", () => Intl.DateTimeFormat().formatToParts(date));
    for (const n of ["NumberFormat", "Collator", "PluralRules", "RelativeTimeFormat", "ListFormat", "Segmenter"])
      await run("Intl." + n, () => new Intl[n]().resolvedOptions());
    await run("Intl.DisplayNames", () => new Intl.DisplayNames(undefined, { type: "region" }).of("JP"));
    await run("Number toLocaleString", () => (1234.5).toLocaleString());
    await run("localeCompare", () => "a".localeCompare("b"));
    await run("navigator.languages", () => [navigator.language, navigator.languages[0]]);
    if (globalThis.Temporal) {
      await run("Temporal.Now", () => [Temporal.Now.timeZoneId(), Temporal.Now.zonedDateTimeISO().offset]);
      await run("Temporal toLocaleString", () => Temporal.Now.plainDateTimeISO().toLocaleString());
    }
    await run("getCurrentPosition", () => new Promise((r) => navigator.geolocation.getCurrentPosition((p) => r(p.coords.latitude), r)));
    await run("append iframe", () => {
      const f = document.createElement("iframe"); document.body.append(f);
      return f.contentWindow.Intl.DateTimeFormat().resolvedOptions().timeZone;
    });
    await run("shadow-root iframe", () => {
      const host = document.createElement("div");
      host.attachShadow({ mode: "open" }).append(document.createElement("iframe"));
      document.body.append(host);
      return wait(50);
    });
    await run("innerHTML iframe", () => { const e = document.createElement("div"); document.body.appendChild(e); e.innerHTML = "<iframe></iframe>"; return wait(50); });
    await run("watchPosition", () => new Promise((r) => { const id = navigator.geolocation.watchPosition((p) => { navigator.geolocation.clearWatch(id); p.toJSON(); p.coords.toJSON(); r(); }, r, { maximumAge: 0 }); }));
    await run("permissions.query", () => navigator.permissions.query({ name: "geolocation" }).then((s) => s.state));
    await run("document.lastModified", () => document.lastModified);
    await run("insertAdjacentHTML iframe", () => { document.body.insertAdjacentHTML("beforeend", "<iframe></iframe>"); return wait(50); });
    await run("window.open", () => window.open().close());
    await run("RTCPeerConnection", () => { const p = new RTCPeerConnection({ iceServers: [] }); return p.getStats().then(() => p.close()); });
    await run("new Worker(blob:)", () => new Promise((r) => { const w = new Worker(script); w.onmessage = () => { w.terminate(); r(); }; setTimeout(r, 3000); }));
    await run("new Worker(data:)", () => new Promise((r) => { const w = new Worker("data:text/javascript,postMessage(1)"); w.onmessage = () => { w.terminate(); r(); }; setTimeout(r, 3000); }));
    await run("new Worker(url)", () => new Promise((r) => { const w = new Worker("/worker.js"); w.onmessage = () => { w.terminate(); r(); }; w.onerror = () => r(); setTimeout(r, 3000); }));
    await run("SharedWorker", () => new SharedWorker(script).port.close());
    await run("image load error", () => new Promise((r) => {
      const i = document.createElement("img"); i.onerror = r; i.src = "/missing-image.png"; document.body.append(i);
    }));
    await run("error Event", () => window.dispatchEvent(new Event("error")));
    await run("wrong receiver", () => Date.prototype.getTimezoneOffset.call({}));
    await run("unhandled rejection", () => { Promise.reject({}); Promise.reject(1); Promise.reject(new Error("page rejection")); return wait(100); });
  } finally {
    for (let i = traps.length - 1; i >= 0; i--) {
      const [target, key, d] = traps[i];
      if (d) define(target, key, bare(d)); else delete target[key];
    }
  }
  const out = {};
  for (const k of Object.keys(fired).sort()) out[k] = [...fired[k]].sort();
  return { fired: out, threw };
}`;

/** The same, inside a worker the extension has patched. */
const WORKER_ACCESSORS = `
const define = Object.defineProperty, bare = (fields) => Object.assign(Object.create(null), fields);
const names = ["0", "1", "2", "3", "timeZone", "locale", "calendar", "numberingSystem", "hour12", "hourCycle",
  "localeMatcher", "timeZoneName", "toJSON", "type", "endings", "credentials", "name", "value", "get", "set",
  "writable", "enumerable", "configurable", "languages", "baseName", "length", ${DICTIONARY_MEMBERS}];
const fired = {};
let label = "", on = false, busy = false;
const note = (what) => {
  if (!on || busy) return;
  busy = true;
  try { (fired[label] ??= new Set()).add(what); } finally { busy = false; }
};
const traps = [];
const trap = (target, key, original) => {
  traps.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
  define(target, key, bare({
    configurable: true,
    get() { note("get " + String(key)); return original; },
    set(v) { note("set " + String(key)); define(this, key, bare({ value: v, writable: true, enumerable: true, configurable: true })); },
  }));
};
const date = new Date(2024, 0, 15, 12);
const uses = {
  getters: () => [date.getHours(), date.getMinutes(), date.getSeconds(), date.getDate(), date.getDay(),
    date.getMonth(), date.getFullYear(), date.getTimezoneOffset()],
  strings: () => [date.toString(), date.toTimeString(), date.toDateString()],
  locale: () => [date.toLocaleString(), date.toLocaleDateString(), date.toLocaleTimeString(), date.toLocaleString("en", { hour: "numeric" })],
  setters: () => new Date(2024, 0, 15).setHours(1, 2),
  construct: () => [new Date(2024, 0, 15).getTime(), new Date("2024-01-15T12:00:00").getTime(), Date.parse("2024-01-15T12:00:00"), Date()],
  dtf: () => [new Intl.DateTimeFormat().resolvedOptions().timeZone, Intl.DateTimeFormat("en", { hour: "numeric" }).format(date), Intl.DateTimeFormat().formatToParts(date)],
  intl: () => [new Intl.NumberFormat().resolvedOptions(), new Intl.Collator().resolvedOptions(), (1234.5).toLocaleString(), "a".localeCompare("b"), navigator.language, navigator.languages[0]],
  temporal: () => globalThis.Temporal ? [Temporal.Now.timeZoneId(), Temporal.Now.plainDateTimeISO().toLocaleString()] : [],
  nested: () => { new Worker(URL.createObjectURL(new Blob([""]))).terminate(); new Worker("data:text/javascript,").terminate(); },
};
for (const name of names) trap(Object.prototype, name, undefined);
for (const i of [0, 1, 2, 3]) trap(Array.prototype, String(i), undefined);
trap(Array.prototype, "constructor", Array);
traps.push([Array, Symbol.species, Object.getOwnPropertyDescriptor(Array, Symbol.species)]);
define(Array, Symbol.species, bare({ configurable: true, get() { note("get Array[Symbol.species]"); return Array; } }));
const threw = {};
for (const name in uses) { label = name; on = true; try { uses[name](); } catch (e) { threw[name] = String(e && e.message); } on = false; }
for (let i = traps.length - 1; i >= 0; i--) {
  const [target, key, d] = traps[i];
  if (d) define(target, key, bare(d)); else delete target[key];
}
const out = {};
for (const k of Object.keys(fired).sort()) out[k] = [...fired[k]].sort();
postMessage({ fired: out, threw });
`;

/** What a page reads after a throwing index getter is in place. */
const THROWING_INDEX = `async () => {
  Object.defineProperty(Object.prototype, "0", { configurable: true, get() { throw new Error("page getter"); } });
  const out = {};
  const t = async (k, f) => { try { out[k] = await f(); } catch (e) { out[k] = "threw " + e.message; } };
  await t("DateTimeFormat()", () => typeof Intl.DateTimeFormat().resolvedOptions().timeZone);
  await t("new DateTimeFormat(en)", () => typeof new Intl.DateTimeFormat("en").format(0));
  await t("toLocaleString", () => typeof (1234.5).toLocaleString());
  await t("NumberFormat", () => typeof new Intl.NumberFormat().format(1));
  await t("Collator", () => typeof new Intl.Collator().compare("a", "b"));
  await t("getTimezoneOffset", () => typeof new Date(2024, 0, 15).getTimezoneOffset());
  await t("getHours", () => typeof new Date(2024, 0, 15).getHours());
  await t("toString", () => typeof new Date(2024, 0, 15).toString());
  await t("Date.parse", () => typeof Date.parse("2024-01-15T12:00:00"));
  await t("frame Intl", () => {
    const f = document.createElement("iframe"); document.body.append(f);
    return typeof f.contentWindow.Intl.DateTimeFormat().resolvedOptions().timeZone;
  });
  delete Object.prototype[0];
  return out;
}`;

async function spoofedPage(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
}

async function nativePage(reference: BrowserContext, origin: string): Promise<Page> {
  await reference.grantPermissions(["geolocation"]);
  await reference.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
  const page = await reference.newPage();
  await page.goto(`${origin}/blank`);
  return page;
}

interface Accessors {
  fired: Record<string, string[]>;
  threw: Record<string, string>;
}

/** Counts calls to the error-report events' getters while errors are reported. */
const REPORT_GETTERS = `async () => {
  const calls = {};
  const restore = [];
  const hook = (proto, key) => {
    const d = Object.getOwnPropertyDescriptor(proto, key);
    restore.push([proto, key, d]);
    Object.defineProperty(proto, key, { ...d, get() { calls[key] = (calls[key] || 0) + 1; return d.get.call(this); } });
  };
  for (const k of ["filename", "message", "error", "lineno", "colno"]) hook(ErrorEvent.prototype, k);
  if (typeof PromiseRejectionEvent === "function") hook(PromiseRejectionEvent.prototype, "reason");
  for (const k of ["bubbles", "cancelable", "composed"]) hook(Event.prototype, k);
  try {
    setTimeout(() => { throw new Error("page error"); });
    window.dispatchEvent(new ErrorEvent("error", Object.assign(Object.create(null), { message: "dispatched" })));
    Promise.reject(new Error("page rejection"));
    await new Promise((r) => setTimeout(r, 200));
  } finally {
    for (const [proto, key, d] of restore) Object.defineProperty(proto, key, d);
  }
  return calls;
}`;
test.describe("error reports", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });
  test("GeoSpoof calls none of the event's getters a page can replace", async ({
    context,
    reference,
    server,
  }) => {
    const page = await context.newPage();
    await spoofedPage(page, server.origin);
    const native = await nativePage(reference, server.origin);
    const spoofed = await page.evaluate<Record<string, number>>(`(${REPORT_GETTERS})()`);
    const expected = await native.evaluate<Record<string, number>>(`(${REPORT_GETTERS})()`);
    await native.close();
    expect(spoofed).toEqual(expected);
  });
});
for (const reportedLanguage of [false, true]) {
  test.describe(reportedLanguage ? "with Reported Language" : "without Reported Language", () => {
    test.beforeEach(async ({ extension }) => {
      await extension.setUpSpoof(
        reportedLanguage ? { localeSpoofing: { mode: "custom", locale: "en-US" } } : {}
      );
    });

    test("GeoSpoof reaches no inherited accessor the browser doesn't", async ({
      context,
      reference,
      server,
    }) => {
      await context.grantPermissions(["geolocation"]);
      await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
      const page = await context.newPage();
      await spoofedPage(page, server.origin);
      const native = await nativePage(reference, server.origin);
      const spoofed = await page.evaluate<Accessors>(`(${ACCESSOR_RUN})()`);
      const expected = await native.evaluate<Accessors>(`(${ACCESSOR_RUN})()`);
      await native.close();
      expect(spoofed).toEqual(expected);
    });

    test("nor inside a worker", async ({ context, reference, server }) => {
      const page = await context.newPage();
      await spoofedPage(page, server.origin);
      const native = await nativePage(reference, server.origin);
      const inWorker = (code: string) =>
        new Promise((resolve) => {
          const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
          w.onmessage = (e) => resolve(e.data);
          w.onerror = (e) => resolve(e.message);
        });
      const spoofed = await page.evaluate(inWorker, WORKER_ACCESSORS);
      const expected = await native.evaluate(inWorker, WORKER_ACCESSORS);
      await native.close();
      expect(spoofed).toEqual(expected);
    });

    test("a throwing index getter breaks nothing the browser alone doesn't break", async ({
      context,
      reference,
      server,
    }) => {
      const page = await context.newPage();
      await spoofedPage(page, server.origin);
      const native = await nativePage(reference, server.origin);
      const spoofed = await page.evaluate(`(${THROWING_INDEX})()`);
      const expected = await native.evaluate(`(${THROWING_INDEX})()`);
      await native.close();
      expect(spoofed).toEqual(expected);
    });
  });
}

/**
 * A `timeZone` setter in place before GeoSpoof builds its formatters: the page's
 * first script installs it, so every formatter is built after it.
 */
const SETTER_FIRST = `<!doctype html><html><head><title>setter</title><script>
Object.defineProperty(Object.prototype, "timeZone", { configurable: true, set(v) {}, get() { return undefined; } });
</script></head><body></body></html>`;

test("a timeZone setter installed first changes no spoofed value", async ({
  context,
  extension,
  server,
}) => {
  await extension.setUpSpoof();
  const page = await context.newPage();
  await page.route("**/setter-first", (route) =>
    route.fulfill({ contentType: "text/html", body: SETTER_FIRST })
  );
  await page.goto(`${server.origin}/setter-first`);
  await expect
    .poll(() => page.evaluate(() => new Date(Date.UTC(2024, 0, 15, 3)).getHours()))
    .toBe(12);
  const read = await page.evaluate(() => {
    const d = new Date(Date.UTC(2024, 0, 15, 3));
    return {
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hours: d.getHours(),
      offset: d.getTimezoneOffset(),
      string: d.toString(),
      time: d.toTimeString(),
      local: new Date(2024, 0, 15).getTime(),
    };
  });
  expect(read).toEqual({
    zone: SPOOF.timezone.identifier,
    hours: 12,
    offset: SPOOF.getTimezoneOffset,
    string: "Mon Jan 15 2024 12:00:00 GMT+0900 (Japan Standard Time)",
    time: "12:00:00 GMT+0900 (Japan Standard Time)",
    local: Date.UTC(2024, 0, 14, 15),
  });
});
