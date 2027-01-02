/**
 * Calls every overridden function oddly: missing, wrong and extra arguments and
 * wrong receivers. Each result is described as what a page can observe. Run in
 * the page with and without the extension, the two must match.
 */
export const ODD_CALLS = `async () => {
  const out = {};
  const describe = (v) => v === undefined ? "undefined" : v === null ? "null"
    : typeof v === "number" ? (Number.isNaN(v) ? "NaN" : "number")
    : typeof v === "boolean" || typeof v === "string" ? typeof v : Object.prototype.toString.call(v);
  const attempt = async (key, fn) => {
    try {
      const v = fn();
      if (v && typeof v.then === "function") {
        try { out[key] = "resolves " + describe(await Promise.race([v, new Promise((r) => setTimeout(() => r("pending"), 1500))])); }
        catch (e) { out[key] = "rejects " + e.name + ": " + e.message; }
      } else out[key] = "returns " + describe(v);
    } catch (e) { out[key] = "throws " + e.name + ": " + e.message; }
  };
  const el = () => document.createElement("div");
  const attached = () => document.body.appendChild(el());
  const geo = navigator.geolocation, perms = navigator.permissions, date = () => new Date(2024, 0, 15, 12);
  const sym = Symbol(), big = 1n, bad = { valueOf() { throw new RangeError("boom"); } };
  const cases = {};
  const add = (k, f) => (cases[k] = f);

  for (const [name, fn] of [["getCurrentPosition", geo.getCurrentPosition], ["watchPosition", geo.watchPosition]]) {
    const call = (...a) => fn.apply(geo, a);
    add(name + "()", () => call());
    add(name + "(1)", () => call(1));
    add(name + "(fn,1)", () => call(() => {}, 1));
    add(name + "(fn,null,1)", () => call(() => {}, null, 1));
    add(name + "(fn,null,symbol timeout)", () => call(() => {}, null, { timeout: sym }));
    add(name + "(fn,null,bigint maximumAge)", () => call(() => {}, null, { maximumAge: big }));
    add(name + "(fn,null,throwing timeout)", () => call(() => {}, null, { timeout: bad }));
    add(name + " wrong this", () => fn.call({}, () => {}));
  }
  add("clearWatch()", () => geo.clearWatch());
  add("clearWatch(symbol)", () => geo.clearWatch(sym));
  add("clearWatch(bigint)", () => geo.clearWatch(big));
  add("clearWatch('x')", () => geo.clearWatch("x"));
  add("permissions.query()", () => perms.query());
  add("permissions.query(1)", () => perms.query(1));
  add("permissions.query(null)", () => perms.query(null));
  add("permissions.query({})", () => perms.query({}));
  add("permissions.query(bad name)", () => perms.query({ name: "nope" }));
  add("permissions.query wrong this", () => perms.query.call({}, { name: "geolocation" }));

  for (const m of ["getHours","getMinutes","getSeconds","getMilliseconds","getDate","getDay","getMonth","getFullYear","getTimezoneOffset","toString","toDateString","toTimeString","toLocaleString","toLocaleDateString","toLocaleTimeString","setHours","setMinutes","setSeconds","setMilliseconds","setDate","setMonth","setFullYear"]) {
    add("Date." + m + " wrong this", () => Date.prototype[m].call({}));
  }
  for (const m of ["setHours","setMinutes","setSeconds","setMilliseconds","setDate","setMonth","setFullYear"]) {
    add(m + "()", () => date()[m]());
    add(m + "(symbol)", () => date()[m](sym));
    add(m + "(bigint)", () => date()[m](big));
    add(m + "(throwing)", () => date()[m](bad));
    add(m + "(extra)", () => date()[m](1, 1, 1, 1, sym));
  }
  // Arguments whose conversion fails: the native's error, converted once.
  class Foo {}
  const nonCallable = (o) => { o[Symbol.toPrimitive] = 1; return o; };
  const shapes = {
    "non-callable toPrimitive": () => nonCallable({}),
    "non-callable toPrimitive (class)": () => nonCallable(new Foo()),
    "non-callable toPrimitive (array)": () => nonCallable([1]),
    "toPrimitive returns object": () => ({ [Symbol.toPrimitive]: () => ({}) }),
    "valueOf and toString return objects": () => ({ valueOf: () => ({}), toString: () => ({}) }),
    "valueOf returns bigint": () => ({ valueOf: () => 1n }),
    "valueOf returns symbol": () => ({ valueOf: () => Symbol() }),
  };
  for (const [k, mk] of Object.entries(shapes)) {
    add("new Date(" + k + ")", () => new Date(mk()));
    add("new Date(2024, " + k + ")", () => new Date(2024, mk()));
    add("Date.parse(" + k + ")", () => Date.parse(mk()));
    add("setHours(" + k + ")", () => date().setHours(mk()));
    add("setMinutes(1, " + k + ")", () => date().setMinutes(1, mk()));
    add("setFullYear(" + k + ")", () => date().setFullYear(mk()));
  }
  // A receiver that isn't a Date: the native's error, before any argument is read.
  for (const m of ["setHours", "setFullYear", "getHours", "toString"]) {
    add("Date." + m + " wrong this, counting", () => {
      let c = 0;
      const v = { valueOf() { c++; return 1; } };
      try { Date.prototype[m].call({}, v); } catch (e) { throw new Error(e.name + ": " + e.message + " c" + c); }
      throw new Error("returned c" + c);
    });
  }
  add("Date.parse()", () => Date.parse());
  add("Date.parse(symbol)", () => Date.parse(sym));
  add("new Date(symbol)", () => new Date(sym));
  add("new Date(bigint)", () => new Date(big));
  add("new Date(y,symbol)", () => new Date(2024, sym));
  add("toLocaleString(bad tag)", () => date().toLocaleString("!"));
  add("toLocaleString(bad zone)", () => date().toLocaleString("en", { timeZone: "No/Where" }));
  add("toLocaleString(null options)", () => date().toLocaleString("en", null));
  add("toLocaleDateString(null)", () => date().toLocaleDateString(null));
  add("toLocaleTimeString(,1)", () => date().toLocaleTimeString("en", 1));

  add("appendChild()", () => el().appendChild());
  add("appendChild(1)", () => el().appendChild(1));
  add("appendChild(null)", () => el().appendChild(null));
  add("insertBefore()", () => el().insertBefore());
  add("insertBefore(node)", () => el().insertBefore(el()));
  add("insertBefore(1,null)", () => el().insertBefore(1, null));
  add("replaceChild()", () => el().replaceChild());
  add("replaceChild(node)", () => el().replaceChild(el()));
  add("append()", () => el().append());
  add("append(symbol)", () => el().append(sym));
  add("prepend()", () => el().prepend());
  add("replaceWith()", () => attached().replaceWith());
  add("insertAdjacentElement()", () => el().insertAdjacentElement());
  add("insertAdjacentElement('beforeend')", () => el().insertAdjacentElement("beforeend"));
  add("insertAdjacentElement('x',node)", () => el().insertAdjacentElement("x", el()));
  add("insertAdjacentHTML()", () => el().insertAdjacentHTML());
  add("insertAdjacentHTML('beforeend')", () => el().insertAdjacentHTML("beforeend"));
  add("appendChild wrong this", () => Node.prototype.appendChild.call({}, el()));
  for (const [proto, m] of [[Element.prototype, "after"], [Element.prototype, "before"],
    [Element.prototype, "replaceChildren"], [Element.prototype, "moveBefore"], [CharacterData.prototype, "after"],
    [Document.prototype, "append"], [DocumentFragment.prototype, "replaceChildren"], [Range.prototype, "insertNode"],
    [Range.prototype, "surroundContents"], [Element.prototype, "setHTMLUnsafe"], [ShadowRoot.prototype, "setHTMLUnsafe"],
    [Document.prototype, "write"], [Document.prototype, "writeln"], [Document.prototype, "open"],
    [Document.prototype, "close"], [Document.prototype, "execCommand"], [Node.prototype, "cloneNode"],
    [Document.prototype, "importNode"], [Range.prototype, "cloneContents"], [Element.prototype, "attachShadow"]]) {
    const fn = proto[m];
    if (!fn) continue;
    const key = proto[Symbol.toStringTag] + "." + m;
    add(key + " shape", () => [fn.name, fn.length, "prototype" in fn, String(fn)].join());
    add(key + " wrong this", () => fn.call({}, el()));
    add(key + " symbol", () => fn.call(proto === Range.prototype ? document.createRange() : el(), Symbol()));
  }
  add("attachShadow()", () => el().attachShadow());
  add("attachShadow(bad mode)", () => el().attachShadow({ mode: "x" }));
  add("attachShadow twice", () => { const d = el(); d.attachShadow({ mode: "open" }); d.attachShadow({ mode: "open" }); });
  add("attachShadow on <a>", () => document.createElement("a").attachShadow({ mode: "open" }));
  add("append(fragment)", () => { const f = new DocumentFragment(); f.append(el()); el().append(f); return f.childNodes.length; });
  add("outerHTML without parent", () => { el().outerHTML = "<i></i>"; });
  add("outerHTML wrong this", () => Object.getOwnPropertyDescriptor(Element.prototype, "outerHTML").set.call({}, ""));
  add("shadow innerHTML wrong this", () => Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "innerHTML").set.call({}, ""));
  add("innerHTML wrong this", () => Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML").set.call({}, ""));
  add("contentWindow wrong this", () => Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow").get.call({}));
  add("terminate shape", () => [Worker.prototype.terminate.name, Worker.prototype.terminate.length, String(Worker.prototype.terminate)].join());
  add("terminate wrong this", () => Worker.prototype.terminate.call({}));
  add("createObjectURL()", () => URL.createObjectURL());
  add("createObjectURL(1)", () => URL.createObjectURL(1));
  add("revokeObjectURL()", () => URL.revokeObjectURL());
  add("serviceWorker.register()", () => navigator.serviceWorker.register());
  add("serviceWorker.register wrong this", () => navigator.serviceWorker.register.call({}, "/x"));
  add("transformToFragment()", () => new XSLTProcessor().transformToFragment());
  add("transformToDocument()", () => new XSLTProcessor().transformToDocument());
  add("getStats(1)", () => new RTCPeerConnection().getStats(1));
  add("getStats wrong this", () => RTCPeerConnection.prototype.getStats.call({}));
  add("window.open(symbol)", () => window.open(sym));
  add("document.open(symbol,1,2)", () => document.open(sym, 1, 2));
  add("DateTimeFormat bad zone", () => new Intl.DateTimeFormat("en", { timeZone: "No/Where" }));
  add("DateTimeFormat(null)", () => new Intl.DateTimeFormat(null));
  add("DateTimeFormat(,null)", () => new Intl.DateTimeFormat("en", null));
  add("DateTimeFormat(symbol)", () => new Intl.DateTimeFormat(sym));
  add("NumberFormat(null)", () => new Intl.NumberFormat(null));
  add("NumberFormat(,null)", () => new Intl.NumberFormat("en", null));
  add("PluralRules(,null)", () => new Intl.PluralRules("en", null));
  add("resolvedOptions wrong this", () => Intl.DateTimeFormat.prototype.resolvedOptions.call({}));
  add("number.toLocaleString wrong this", () => Number.prototype.toLocaleString.call("x"));
  add("localeCompare()", () => "a".localeCompare());
  add("language wrong this", () => Object.getOwnPropertyDescriptor(Navigator.prototype, "language").get.call({}));
  if (globalThis.Temporal) for (const T of ["Instant", "ZonedDateTime", "PlainDate", "Duration"]) {
    const fn = Temporal[T].prototype.toLocaleString;
    add(T + ".toLocaleString shape", () => [fn.name, fn.length, "prototype" in fn, String(fn)].join());
    add(T + ".toLocaleString wrong this", () => fn.call({}));
    add(T + ".toLocaleString(,null)", () => fn.call(T === "Duration" ? Temporal.Duration.from({ hours: 1 })
      : T === "Instant" ? Temporal.Instant.fromEpochMilliseconds(0)
      : T === "PlainDate" ? Temporal.PlainDate.from("2024-01-15")
      : Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO("UTC"), "en", null));
  }
  if (globalThis.Temporal) for (const m of ["timeZoneId","zonedDateTimeISO","plainDateTimeISO","plainDateISO","plainTimeISO"]) {
    add("Temporal." + m + "(bad)", () => Temporal.Now[m]("No/Where"));
    add("Temporal." + m + "(1)", () => Temporal.Now[m](1));
    add("Temporal." + m + "(null)", () => Temporal.Now[m](null));
  }
  for (const [k, f] of Object.entries(cases)) await attempt(k, f);
  return out;
}`;
