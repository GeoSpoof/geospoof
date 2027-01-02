/**
 * A page can replace any built-in after the extension has installed. Nothing the
 * extension runs afterwards may go through those replacements: the replacement
 * would be handed the native functions the overrides wrap, and with them the
 * real time zone and location.
 *
 * The page script below wraps every built-in it can reach, uses every spoofed
 * API, and records each call that came from the extension's own frames.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Page } from "@playwright/test";

/** A function expression, evaluated in the page. */
const HOOKED_RUN = `async () => {
  const P = Proxy, apply = Reflect.apply, construct = Reflect.construct;
  const define = Object.defineProperty, descriptorOf = Object.getOwnPropertyDescriptor;
  const ownKeys = Reflect.ownKeys, SavedError = Error, split = String.prototype.split;
  const includes = String.prototype.includes, push = Array.prototype.push;
  const hits = [], seen = { __proto__: null }, undo = [];
  let busy = false, label = "setup", on = false;
  const leaks = [], leakSeen = { __proto__: null };
  const NativeDate = Date, DTF = Intl.DateTimeFormat;
  const dtfFormat = descriptorOf(DTF.prototype, "format").get;
  const toStr = Object.prototype.toString;
  const probe = new NativeDate(NativeDate.UTC(2024, 0, 15, 12, 0));
  const utc = NativeDate.UTC;
  // Public, spoofed functions: receiving one of these reveals nothing.
  const publicFns = new WeakSet();
  const addPublic = (o) => { for (const k of ownKeys(o)) { const d = descriptorOf(o, k); if (!d) continue; if (typeof d.value === "function") publicFns.add(d.value); if (d.get) publicFns.add(d.get); if (d.set) publicFns.add(d.set); } };
  for (const o of [globalThis, Date, Date.prototype, Intl, Intl.DateTimeFormat.prototype, Geolocation.prototype, Permissions.prototype, Node.prototype, Element.prototype, RTCPeerConnection.prototype, URL, (globalThis.XSLTProcessor || Blob).prototype, ServiceWorkerContainer.prototype, Number.prototype, String.prototype, globalThis.Temporal ? Temporal.Now : Math]) addPublic(o);
  const pub = { getTimezoneOffset: Date.prototype.getTimezoneOffset };
  const originalNames = /^(get(Hours|Minutes|Seconds|Milliseconds|Date|Day|Month|FullYear|TimezoneOffset|CurrentPosition|Stats)|set(Hours|Minutes|Seconds|Milliseconds|Date|Month|FullYear)|to(String|DateString|TimeString|LocaleString|LocaleDateString|LocaleTimeString)|DateTimeFormat|resolvedOptions|watchPosition|query|timeZoneId|zonedDateTimeISO|plainDateTimeISO|plainDateISO|plainTimeISO|RTCPeerConnection|Date|parse|get contentWindow|get lastModified|get language|get languages|get offset|get offsetNanoseconds)$/;
  const why = (v, depth) => {
    if (typeof v === "function") {
      if (publicFns.has(v)) return "";
      const n = v.name;
      return originalNames.test(n) || v === NativeDate ? "native function " + n : "";
    }
    if (typeof v === "string") return /Pacific|America\\/Los_Angeles|GMT-0[78]00/.test(v) ? "real zone in a string" : "";
    if (typeof v === "number") return v === 480 || v === -480 || v === 28800000 || v === -28800000 ? "real UTC offset" : "";
    if (v === null || typeof v !== "object") return "";
    const tag = apply(toStr, v, []);
    if (tag === "[object Intl.DateTimeFormat]") {
      try { return /PST/.test(apply(dtfFormat, v, [])(probe)) || apply(dtfFormat, new DTF("en-US", { hour: "numeric" }), [])(probe) === "" ? "formatter in the real zone" : (apply(dtfFormat, v, [])(probe).includes("4") ? "formatter in the real zone" : ""); } catch { return ""; }
    }
    if (tag === "[object Date]") {
      // A Date the extension built from local parts in the real zone.
      const t = NativeDate.prototype.valueOf.call(v);
      return t === utc(2024, 0, 15, 20, 0) || t === utc(2024, 0, 1, 8, 0) || t === utc(2024, 0, 15, 8, 0) ? "Date built in the real zone" : "";
    }
    if (tag === "[object Promise]") return label.startsWith("RTC") ? "unfiltered promise" : "";
    if (depth > 0 && (tag === "[object Array]" || tag === "[object Object]" || tag === "[object Arguments]")) {
      for (const k of ownKeys(v)) { const d = descriptorOf(v, k); if (d && "value" in d) { const r = why(d.value, depth - 1); if (r) return r; } }
    }
    return "";
  };

  const note = (name, self, args) => {
    if (!on || busy) return;
    busy = true;
    try {
      // [0] "Error", [1] note, [2] the trap, [3] whoever called the built-in.
      const caller = apply(split, new SavedError().stack, ["\\n"])[3] || "";
      if (apply(includes, caller, ["-extension://"])) {
        const key = label + " -> " + name;
        if (!seen[key]) { seen[key] = 1; apply(push, hits, [key]); }
        let reason = why(self, 1);
        for (let i = 0; !reason && args && i < args.length; i++) reason = why(args[i], 1);
        if (reason) {
          const leak = name + " got a " + reason;
          if (!leakSeen[leak]) { leakSeen[leak] = label; apply(push, leaks, [leak + " (during " + label + ")"]); }
        }
      }
    } finally { busy = false; }
  };
  const wrap = (target, key, name) => {
    const d = descriptorOf(target, key);
    if (!d || (!d.configurable && !d.writable)) return;
    const make = (fn, tag) => new P(fn, {
      apply(t, self, args) { note(tag, self, args); return apply(t, self, args); },
      construct(t, args, nt) { note("new " + tag, undefined, args); return construct(t, args, nt); },
    });
    const next = { ...d };
    if (typeof d.value === "function") next.value = make(d.value, name);
    else if (d.get) next.get = make(d.get, "get " + name);
    else return;
    try { define(target, key, next); } catch { return; }
    apply(push, undo, [[target, key, d]]);
  };
  const wrapAll = (target, name) => {
    for (const key of ownKeys(target)) {
      // toString is one of the overrides, and constructor is the public class.
      if (key === "constructor" || key === "toString" || key === "caller" || key === "callee" || key === "arguments") continue;
      wrap(target, key, name + "." + String(key));
    }
  };

  const protos = {
    "Function.prototype": Function.prototype, "Object.prototype": Object.prototype,
    "Array.prototype": Array.prototype, "String.prototype": String.prototype,
    "Number.prototype": Number.prototype, "RegExp.prototype": RegExp.prototype,
    "Map.prototype": Map.prototype, "Set.prototype": Set.prototype,
    "WeakMap.prototype": WeakMap.prototype, "WeakSet.prototype": WeakSet.prototype,
    "WeakRef.prototype": WeakRef.prototype, "Promise.prototype": Promise.prototype,
    "ArrayIterator": Object.getPrototypeOf([][Symbol.iterator]()),
    "EventTarget.prototype": EventTarget.prototype, "Node.prototype": Node.prototype,
    "Element.prototype": Element.prototype, "URL.prototype": URL.prototype,
    "Intl.DateTimeFormat.prototype": Intl.DateTimeFormat.prototype,
    "Date.prototype": Date.prototype,
    "Intl.Locale.prototype": Intl.Locale.prototype,
  };
  // Constructors, namespaces and global functions the page can swap out.
  const statics = { Object, Array, String, Number, Math, JSON, Reflect, Promise, Map, URL, Intl };
  const globals = ["Proxy","Map","Set","WeakMap","WeakSet","WeakRef","Promise","Error","TypeError","RangeError",
    "URL","Blob","Event","CustomEvent","ErrorEvent","MutationObserver","Array","Object","String","Number","Boolean",
    "Symbol","RegExp","isNaN","isFinite","parseInt","parseFloat","encodeURIComponent","decodeURIComponent","atob",
    "setTimeout","clearTimeout","queueMicrotask","structuredClone","getComputedStyle"];

  const run = async (name, fn) => {
    label = name; on = true;
    try {
      const v = fn();
      if (v && typeof v.then === "function") await v;
    } catch (e) {}
    on = false;
  };

  const date = new Date(2024, 0, 15, 12, 0);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const name of globals) wrap(globalThis, name, name);
  for (const name in statics) wrapAll(statics[name], name);
  for (const name in protos) wrapAll(protos[name], name);

  try {
    for (const m of ["getHours","getMinutes","getSeconds","getMilliseconds","getDate","getDay","getMonth","getFullYear",
      "getTimezoneOffset","toString","toDateString","toTimeString","toLocaleString","toLocaleDateString","toLocaleTimeString"]) {
      await run("Date." + m, () => date[m]());
      await run("Date." + m + " (invalid)", () => new Date(NaN)[m]());
    }
    for (const m of ["setHours","setMinutes","setSeconds","setMilliseconds","setDate","setMonth","setFullYear"])
      await run("Date." + m, () => new Date(2024, 0, 15)[m](1, 1));
    await run("new Date()", () => new Date());
    await run("Date()", () => Date());
    await run("new Date(string)", () => new Date("2024-01-15T12:00:00"));
    await run("new Date(y, m)", () => new Date(2024, 0));
    await run("new Date(Symbol)", () => new Date(Symbol()));
    await run("Date.parse", () => Date.parse("2024-01-15T12:00:00"));
    await run("new DateTimeFormat", () => new Intl.DateTimeFormat());
    await run("new DateTimeFormat(options)", () => new Intl.DateTimeFormat("en", { hour: "numeric" }));
    await run("DateTimeFormat bad zone", () => new Intl.DateTimeFormat("en", { timeZone: "No/Where" }));
    await run("resolvedOptions", () => Intl.DateTimeFormat().resolvedOptions());
    await run("format", () => Intl.DateTimeFormat().format(date));
    for (const n of ["NumberFormat","Collator","PluralRules","RelativeTimeFormat","ListFormat","Segmenter","DurationFormat"])
      await run("Intl." + n, () => new Intl[n]().resolvedOptions());
    await run("Number.toLocaleString", () => (1234.5).toLocaleString());
    await run("String.localeCompare", () => "a".localeCompare("b"));
    await run("navigator.language", () => [navigator.language, navigator.languages]);
    if (globalThis.Temporal) {
      for (const m of ["timeZoneId","instant","zonedDateTimeISO","plainDateTimeISO","plainDateISO","plainTimeISO"])
        await run("Temporal.Now." + m, () => Temporal.Now[m]());
      await run("ZonedDateTime.offset", () => { const z = Temporal.Now.zonedDateTimeISO(); return [z.offset, z.offsetNanoseconds]; });
    }
    await run("getCurrentPosition", () => new Promise((r) => navigator.geolocation.getCurrentPosition((p) => {
      const c = p.coords; [c.latitude, c.longitude, c.accuracy, c.altitude, p.timestamp]; c.toJSON?.(); p.toJSON?.(); r(); }, r)));
    await run("getCurrentPosition (bad args)", () => navigator.geolocation.getCurrentPosition(1));
    await run("watchPosition", () => Promise.race([wait(500), new Promise((r) => { const id = navigator.geolocation.watchPosition(() => { navigator.geolocation.clearWatch(id); r(); }, r); })]));
    await run("permissions.query geolocation", () => navigator.permissions.query({ name: "geolocation" }).then((s) => [s.state, s.name]));
    await run("permissions.query camera", () => navigator.permissions.query({ name: "camera" }));
    await run("permissions.query()", () => navigator.permissions.query().catch(() => {}));
    await run("document.lastModified", () => document.lastModified);
    await run("appendChild", () => document.body.appendChild(document.createElement("div")));
    await run("insertBefore", () => document.body.insertBefore(document.createElement("div"), null));
    await run("append", () => document.body.append(document.createElement("div")));
    await run("innerHTML", () => { const e = document.createElement("div"); document.body.appendChild(e); e.innerHTML = "<b></b>"; });
    await run("insertAdjacentHTML", () => document.body.insertAdjacentHTML("beforeend", "<i></i>"));
    await run("window.open", () => window.open().close());
    await run("window.open url", () => window.open("/blank", "hooked").close());
    await run("document.open window", () => document.open("/blank", "hooked2", "").close());
    await run("append iframe", () => { const f = document.createElement("iframe"); document.body.append(f); return [f.contentWindow, f.contentDocument]; });
    await run("innerHTML iframe", () => { const e = document.createElement("div"); document.body.appendChild(e); e.innerHTML = "<iframe></iframe>"; return wait(50); });
    await run("frame written in parts", () => { const f = document.createElement("iframe"); document.body.append(f); const d = f.contentDocument; d.open(); d.write("<div><template shadowrootmode='closed'><iframe></iframe></template>"); d.writeln("</div>"); d.close(); return wait(50); });
    await run("XSLT", () => {
      const x = new XSLTProcessor();
      x.importStylesheet(new DOMParser().parseFromString('<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><p/></xsl:template></xsl:stylesheet>', "text/xml"));
      const source = new DOMParser().parseFromString("<a/>", "text/xml");
      x.transformToFragment(source, document); x.transformToDocument(source);
    });
    await run("RTCPeerConnection", () => { const p = new RTCPeerConnection(); return p.getStats().then(() => p.close()); });
    await run("serviceWorker.register", () => navigator.serviceWorker.register("/nope.js").catch(() => {}));
    const script = URL.createObjectURL(new Blob(["postMessage(1)"], { type: "text/javascript" }));
    await run("createObjectURL", () => URL.revokeObjectURL(URL.createObjectURL(new Blob([""]))));
    await run("Worker blob", () => new Worker(script).terminate());
    await run("Worker data", () => new Worker("data:text/javascript,postMessage(1)").terminate());
    await run("Worker url", () => new Worker("/worker.js").terminate());
    await run("SharedWorker", () => new SharedWorker(script).port.close());
    await run("uncaught error", () => { setTimeout(() => new Date(Symbol()), 0); return wait(50); });
  } finally {
    for (let i = undo.length - 1; i >= 0; i--) define(undo[i][0], undo[i][1], undo[i][2]);
  }
  return { hits, leaks };
}`;

async function spoofedPage(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() =>
      page.evaluate(() => [Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language])
    )
    .toEqual([SPOOF.timezone.identifier, "ja-JP"]);
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "ja-JP" } });
});

interface Hooked {
  /** Every replaced built-in the extension's own frames called, by API used. */
  hits: string[];
  /** Those calls that were handed a native function or a real-zone value. */
  leaks: string[];
}

test("the extension calls no built-in the page replaces", async ({ context, server }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const result = await page.evaluate<Hooked>(`(${HOOKED_RUN})()`);
  expect(result.leaks).toEqual([]);
  expect(result.hits).toEqual([]);
});

// With protection off the overrides forward to the natives, and a page that
// captured one then would still hold it after protection is turned on.
test("nor with protection off", async ({ context, extension, server }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 51.5074, longitude: -0.1278 });
  const popup = await extension.openPopup();
  await popup.locator("#mainView").getByText("Location Protection", { exact: true }).click();
  await expect(popup.locator("#protectionToggle")).not.toBeChecked();
  await popup.close();
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await page.waitForTimeout(1000);
  const result = await page.evaluate<Hooked>(`(${HOOKED_RUN})()`);
  expect(result.hits).toEqual([]);
});

// The same hooks, in place before the settings reach the page.
test("nor before the settings arrive", async ({ context, server }) => {
  const page = await context.newPage();
  await page.route("**/early-hooks", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head></head><body><script>window.__hooked = (${HOOKED_RUN})();</script></body></html>`,
    })
  );
  await page.goto(`${server.origin}/early-hooks`);
  const result = await page.evaluate<Hooked>("window.__hooked");
  expect(result.leaks).toEqual([]);
  expect(result.hits).toEqual([]);
});

/**
 * A native handed a plain object reads the fields it lacks from
 * `Object.prototype`, so a page's getter there sees the object.
 */
const POLLUTED = `async () => {
  const names = ["calendar","numberingSystem","hour12","hourCycle","weekday","era","year","month","day","dayPeriod",
    "hour","minute","second","fractionalSecondDigits","timeZoneName","formatMatcher","dateStyle","timeStyle",
    "localeMatcher","timeZone","value","writable","enumerable","configurable","get","set","then"];
  const real = /America\\/Los_Angeles|Pacific|GMT-0?8/;
  const seen = new Set();
  const stringify = JSON.stringify;
  // Descriptors without a prototype: once "get" or "value" is polluted, an
  // ordinary object literal is no longer a valid descriptor.
  const define = (target, key, fields) =>
    Object.defineProperty(target, key, Object.assign(Object.create(null), fields));
  for (const name of names) {
    define(Object.prototype, name, {
      configurable: true,
      get() {
        try { const text = stringify(this); if (real.test(text)) seen.add(name + " saw " + text); } catch {}
        return undefined;
      },
      set(v) {},
    });
  }
  for (let i = 0; i < 4; i++) define(Array.prototype, i, {
    configurable: true,
    set(v) {
      if (typeof v === "function") seen.add("index setter got a function");
      define(this, i, { value: v, writable: true, enumerable: true, configurable: true });
    },
  });
  const d = new Date(2024, 0, 15, 12);
  const zones = [
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    new Intl.DateTimeFormat("en", { hour: "numeric" }).resolvedOptions().timeZone,
  ];
  const offset = new Date("2024-01-15T12:00:00").getTimezoneOffset();
  d.toString(); d.toLocaleString(); d.setHours(1); d.getHours(); Date.parse("2024-01-15T12:00:00");
  const f = document.createElement("iframe"); document.body.appendChild(f);
  zones.push(f.contentWindow.Intl.DateTimeFormat().resolvedOptions().timeZone);
  const src = "postMessage([Intl.DateTimeFormat().resolvedOptions().timeZone, new Date(2024,0,15).getTimezoneOffset()])";
  const worker = await new Promise((r) => { const w = new Worker(URL.createObjectURL(new Blob([src]))); w.onmessage = (e) => r(e.data); });
  // Playwright can't serialise the result while these are in place.
  for (const name of names) delete Object.prototype[name];
  for (let i = 0; i < 4; i++) delete Array.prototype[i];
  return { seen: [...seen], zones, offset, worker };
}`;

test("page accessors on Object.prototype see nothing real", async ({ context, server }) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  expect(await page.evaluate(`(${POLLUTED})()`)).toEqual({
    seen: [],
    zones: Array(3).fill(SPOOF.timezone.identifier),
    offset: SPOOF.getTimezoneOffset,
    worker: [SPOOF.timezone.identifier, SPOOF.getTimezoneOffset],
  });
});

/**
 * A frame the extension doesn't patch hands the page the real zone through
 * `window.frames`. Replacing what the extension reads the DOM with must not
 * leave one unpatched.
 */
const FRAME_TRICKS = `async () => {
  const lie = (proto, key, value) => Object.defineProperty(proto, key, { configurable: true, get: () => value });
  lie(Node.prototype, "nodeType", 8);
  lie(Element.prototype, "tagName", "DIV");
  lie(Node.prototype, "childNodes", []);
  lie(Node.prototype, "parentElement", null);
  lie(MutationRecord.prototype, "addedNodes", []);
  lie(HTMLIFrameElement.prototype, "contentWindow", null);
  Element.prototype.querySelectorAll = () => [];
  window.Element = window.HTMLIFrameElement = window.DocumentFragment = class {};
  const make = () => document.createElement("iframe");
  const host = () => document.body.appendChild(document.createElement("div"));
  document.body.appendChild(make());
  document.body.append(make());
  host().innerHTML = "<iframe></iframe>";
  host().insertAdjacentHTML("beforeend", "<iframe></iframe>");
  const fragment = document.createDocumentFragment();
  fragment.appendChild(make());
  document.body.appendChild(fragment);
  await new Promise((r) => setTimeout(r, 100));
  return Array.from({ length: window.length }, (_, i) => window[i].Intl.DateTimeFormat().resolvedOptions().timeZone);
}`;

/** A page can't swap the settings the extension reads off the settings event. */
const SETTINGS_TRICK = `() => {
  Object.defineProperty(CustomEvent.prototype, "detail", {
    configurable: true,
    get: () => ({ enabled: false, location: null, timezone: null }),
  });
}`;

test("replacing DOM readers can't leave a frame unpatched", async ({ context, server }) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const zones = await page.evaluate<string[]>(`(${FRAME_TRICKS})()`);
  expect(zones).toEqual(Array(5).fill(SPOOF.timezone.identifier));
});

test("a replaced CustomEvent detail getter can't switch protection off", async ({
  context,
  extension,
  server,
}) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  await page.evaluate(`(${SETTINGS_TRICK})()`);
  // Any settings change makes the content script send the settings again.
  await extension.serviceWorker.evaluate(async () => {
    const { settings } = (await browser.storage.local.get("settings")) as { settings: object };
    await browser.storage.local.set({ settings: { ...settings, lastUpdated: Date.now() } });
  });
  const popup = await extension.openPopup();
  await popup.locator("#mainView").getByText("WebRTC Protection", { exact: true }).click();
  await popup.close();
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe(
    SPOOF.timezone.identifier
  );
});

/**
 * Worker code is page code too. Inside a worker the extension has patched, hook
 * every built-in and use every spoofed API. The payload is prepended to the
 * worker's own script, so its frames are the ones above `__start`.
 */
const WORKER_ATTACK = `
const __start = Number(new Error().stack.split("\\n")[1].split(":").at(-2));
const P = Proxy, apply = Reflect.apply, construct = Reflect.construct;
const define = Object.defineProperty, descriptorOf = Object.getOwnPropertyDescriptor, ownKeys = Reflect.ownKeys;
const SavedError = Error, split = String.prototype.split, push = Array.prototype.push, toNumber = Number;
const hits = [], seen = { __proto__: null };
let busy = false, on = false, label = "";
const note = (name) => {
  if (!on || busy) return;
  busy = true;
  try {
    const caller = apply(split, new SavedError().stack, ["\\n"])[3] || "";
    const parts = apply(split, caller, [":"]);
    const line = toNumber(parts[parts.length - 2]);
    if (line && line < __start && !seen[label + name]) { seen[label + name] = 1; apply(push, hits, [label + " -> " + name + " at line " + line]); }
  } finally { busy = false; }
};
const wrapAll = (target, name) => {
  for (const key of ownKeys(target)) {
    if (key === "constructor" || key === "toString" || key === "caller" || key === "callee" || key === "arguments") continue;
    const d = descriptorOf(target, key);
    if (!d || !d.configurable || typeof d.value !== "function") continue;
    const tag = name + "." + String(key);
    try {
      define(target, key, { ...d, value: new P(d.value, {
        apply(t, self, args) { note(tag); return apply(t, self, args); },
        construct(t, args, nt) { note("new " + tag); return construct(t, args, nt); },
      }) });
    } catch {}
  }
};
const protos = [Function.prototype, Object.prototype, Array.prototype, String.prototype, Number.prototype,
  RegExp.prototype, Map.prototype, Set.prototype, WeakMap.prototype, WeakSet.prototype, Promise.prototype,
  Date.prototype, Intl.DateTimeFormat.prototype];
for (const [i, proto] of protos.entries()) wrapAll(proto, "proto" + i);
for (const [name, value] of [["Object", Object], ["Math", Math], ["Reflect", Reflect], ["Array", Array], ["JSON", JSON]]) wrapAll(value, name);
for (const name of ["parseInt", "isNaN", "isFinite", "Map", "WeakMap", "WeakSet", "Blob", "URL", "String", "Number"]) wrapAll({ __proto__: null }, name), define(globalThis, name, { configurable: true, writable: true, value: new P(globalThis[name], {
  apply(t, self, args) { note(name); return apply(t, self, args); },
  construct(t, args, nt) { note("new " + name); return construct(t, args, nt); },
}) });
const uses = {
  date: () => { const d = new Date(2024, 0, 15, 12); d.getHours(); d.getTimezoneOffset(); d.toString(); d.toTimeString(); d.toDateString(); d.toLocaleString(); d.toLocaleDateString(); d.toLocaleTimeString(); },
  setters: () => { const d = new Date(2024, 0, 15); d.setHours(1); d.setMinutes(1); d.setSeconds(1); d.setMilliseconds(1); d.setDate(1); d.setMonth(1); d.setFullYear(2024); },
  construct: () => { new Date(); Date(); new Date("2024-01-15T12:00:00"); Date.parse("2024-01-15T12:00:00"); },
  intl: () => { new Intl.DateTimeFormat().resolvedOptions(); new Intl.DateTimeFormat("en", { timeZone: "UTC" }).resolvedOptions(); new Intl.NumberFormat().resolvedOptions(); (1.5).toLocaleString(); "a".localeCompare("b"); navigator.language; },
  temporal: () => { if (globalThis.Temporal) { Temporal.Now.timeZoneId(); Temporal.Now.zonedDateTimeISO().offset; Temporal.Now.plainDateTimeISO(); } },
  nested: () => { new Worker(URL.createObjectURL(new Blob([""]))).terminate(); new Worker("data:text/javascript,").terminate(); },
};
for (const name in uses) { label = name; on = true; try { uses[name](); } catch {} on = false; }
postMessage(hits);
`;

for (const kind of ["blob", "data"] as const) {
  test(`nor inside a ${kind}: worker`, async ({ context, server }) => {
    const page = await context.newPage();
    await spoofedPage(page, server.origin);
    const hits = await page.evaluate(
      ([kind, code]) =>
        new Promise((resolve) => {
          const url =
            kind === "blob"
              ? URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
              : "data:text/javascript," + encodeURIComponent(code);
          const worker = new Worker(url);
          worker.onmessage = (e) => resolve(e.data);
          worker.onerror = (e) => resolve(e.message);
        }),
      [kind, WORKER_ATTACK] as const
    );
    expect(hits).toEqual([]);
  });
}

/**
 * The extension's own string and pattern work must not go through the
 * page-replaceable RegExp and String protocol methods or the Array iterator:
 * whatever a page puts there changes nothing the extension computes, and is
 * never called from the extension's frames.
 */
const PATTERN_READ = `async () => {
  const worker = await new Promise((resolve) => {
    const code = "postMessage([Intl.DateTimeFormat().resolvedOptions().timeZone, new Date(2024, 0, 15).getTimezoneOffset()])";
    const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
    w.onmessage = (e) => { resolve(e.data[0] + " " + e.data[1]); w.terminate(); };
    w.onerror = () => resolve("error");
    setTimeout(() => resolve("no answer"), 3000);
  });
  return {
    offset: new Date(2024, 0, 15, 12).getTimezoneOffset(),
    local: new Date(2024, 0, 15).getTime(),
    hours: new Date(Date.UTC(2024, 0, 15, 3)).getHours(),
    string: new Date(Date.UTC(2024, 0, 15, 3)).toString(),
    parse: Date.parse("2024-01-15T12:00:00"),
    parseZ: Date.parse("2024-01-15T12:00:00Z"),
    parseDate: Date.parse("2024-01-15"),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    worker,
  };
}`;
const PATTERN_TRICKS = `async (mode) => {
  const read = ${PATTERN_READ};
  const before = await read();
  const calls = [];
  const undo = [];
  const stackOf = () => new Error().stack || "";
  const note = (name) => { if (stackOf().includes("-extension://")) calls.push(name); };
  const put = (target, key, value) => {
    undo.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
  };
  const putGetter = (target, key, name) => {
    const d = Object.getOwnPropertyDescriptor(target, key);
    undo.push([target, key, d]);
    Object.defineProperty(target, key, { configurable: true, get() { note(name); return Reflect.apply(d.get, this, []); } });
  };
  const recorder = (target, key, name) => {
    const original = target[key];
    put(target, key, function (...args) { note(name); return Reflect.apply(original, this, args); });
  };
  // Absent natively: a string's own protocol method, called with the pattern as this.
  const stringRecorder = (key, native, name) => {
    put(String.prototype, key, function (subject, ...args) {
      note(name);
      const d = Object.getOwnPropertyDescriptor(String.prototype, key);
      delete String.prototype[key];
      try { return Reflect.apply(native, String(subject), [String(this), args[0]]); }
      finally { Object.defineProperty(String.prototype, key, d); }
    });
  };
  const iteratorProto = Object.getPrototypeOf([][Symbol.iterator]());
  let after;
  try {
    if (mode === "exec returns null") {
      put(RegExp.prototype, "exec", function () { note("RegExp exec"); return null; });
    } else {
      recorder(RegExp.prototype, "exec", "RegExp exec");
      recorder(RegExp.prototype, "test", "RegExp test");
      for (const s of ["match", "matchAll", "replace", "search", "split"])
        recorder(RegExp.prototype, Symbol[s], "RegExp @@" + s);
      for (const f of ["flags", "global", "sticky", "unicode", "source"])
        putGetter(RegExp.prototype, f, "RegExp " + f);
      stringRecorder(Symbol.replace, String.prototype.replace, "String @@replace");
      stringRecorder(Symbol.split, String.prototype.split, "String @@split");
      stringRecorder(Symbol.match, String.prototype.match, "String @@match");
      recorder(Array.prototype, Symbol.iterator, "Array @@iterator");
      recorder(iteratorProto, "next", "ArrayIterator next");
    }
    after = await read();
  } finally {
    for (let i = undo.length - 1; i >= 0; i--) {
      const [target, key, d] = undo[i];
      if (d) Object.defineProperty(target, key, d); else delete target[key];
    }
  }
  return { before, after, calls: [...new Set(calls)] };
}`;
/** A worker's own replaced exec changes nothing the payload computes there. */
const WORKER_PATTERN_TRICK = `
const read = () => [Intl.DateTimeFormat().resolvedOptions().timeZone,
  new Date(2024, 0, 15, 12).getTimezoneOffset(), new Date(2024, 0, 15).getTime(),
  Date.parse("2024-01-15T12:00:00"), Date.parse("2024-01-15T12:00:00Z"), Date.parse("2024-01-15"),
  new Date(Date.UTC(2024, 0, 15, 3)).toString()].join("|");
const before = read();
RegExp.prototype.exec = () => null;
postMessage([before, read()]);
`;
for (const mode of ["exec returns null", "recording protocol methods"] as const) {
  test(`string and pattern helpers hold when a page replaces RegExp and iterator methods (${mode})`, async ({
    context,
    server,
  }) => {
    const page = await context.newPage();
    await spoofedPage(page, server.origin);
    const result = await page.evaluate<{
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      calls: string[];
    }>(`(${PATTERN_TRICKS})(${JSON.stringify(mode)})`);
    expect(result.before).toMatchObject({
      offset: SPOOF.getTimezoneOffset,
      local: Date.UTC(2024, 0, 14, 15),
      hours: 12,
      parse: Date.UTC(2024, 0, 15, 3),
      parseZ: Date.UTC(2024, 0, 15, 12),
      parseDate: Date.UTC(2024, 0, 15),
      zone: SPOOF.timezone.identifier,
      worker: `${SPOOF.timezone.identifier} ${SPOOF.getTimezoneOffset}`,
    });
    expect(result.after).toEqual(result.before);
    expect(result.calls).toEqual([]);
  });
}
test("a worker's replaced exec changes nothing the payload computes", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const [before, after] = await page.evaluate(
    (code) =>
      new Promise<string[]>((resolve) => {
        const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
        w.onmessage = (e) => resolve(e.data as string[]);
      }),
    WORKER_PATTERN_TRICK
  );
  expect(before.split("|").slice(0, 6)).toEqual([
    SPOOF.timezone.identifier,
    String(SPOOF.getTimezoneOffset),
    String(Date.UTC(2024, 0, 14, 15)),
    String(Date.UTC(2024, 0, 15, 3)),
    String(Date.UTC(2024, 0, 15, 12)),
    String(Date.UTC(2024, 0, 15)),
  ]);
  expect(after).toBe(before);
});
// The wrappers attach a rejection scrub to promises they return. A node the page
// gave a `then` isn't one, and comes back from `appendChild` as it went in.
test("appending a node that has a then method returns the node", async ({ context, server }) => {
  const page = await context.newPage();
  await spoofedPage(page, server.origin);
  const same = await page.evaluate(() => {
    const node = document.createElement("div") as HTMLDivElement & { then?: () => string };
    node.then = () => "not a promise";
    return document.body.appendChild(node) === node;
  });
  expect(same).toBe(true);
});
