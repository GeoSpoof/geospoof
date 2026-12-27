/**
 * The arguments a page passes to an Intl formatter are read once, as the
 * browser reads them, in the page, a same-origin frame and a worker:
 *
 * - options: one that answers differently on a second read, `timeZone:
 *   undefined` or `null`, options that aren't a plain object, inherited
 *   options, an option getter that unsets `timeZone` on the object being
 *   converted, an option that throws and a receiver that isn't a valid Date
 *   all behave as natively, with the spoofed zone as the default;
 * - locales: a list whose `length` answers differently on a second read, a
 *   plain object tagged as an `Intl.Locale`, an empty list, a list element
 *   that converts to a tag, a receiver the method refuses and a revoked Proxy
 *   all behave as natively, with the Reported Language as the default.
 */
import { test, expect, SPOOF, REAL_TZ } from "./fixtures";

/**
 * A function expression. Each key is true when the formatter behaved as it
 * does natively, judged against explicit options naming the zone the realm
 * reports as its own (`zone`), so the same probe holds in a browser with no
 * extension.
 */
const READ = `() => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const ms = Date.UTC(2024, 0, 15, 3);
  const date = new Date(ms);
  const instant = typeof Temporal === "undefined" ? null : Temporal.Instant.fromEpochMilliseconds(ms);
  const formatters = {
    toLocaleString: (o) => date.toLocaleString("en-US", o),
    toLocaleDateString: (o) => date.toLocaleDateString("en-US", o),
    toLocaleTimeString: (o) => date.toLocaleTimeString("en-US", o),
    DateTimeFormat: (o) => new Intl.DateTimeFormat("en-US", o).format(date),
    DateTimeFormatCall: (o) => Intl.DateTimeFormat("en-US", o).format(date),
    Instant: (o) => (instant ? instant.toLocaleString("en-US", o) : "no Temporal"),
  };
  // Answers "UTC" the first time it is read and undefined after that.
  const flipping = () => {
    let reads = 0;
    return { timeZoneName: "long", get timeZone() { return reads++ ? undefined : "UTC"; } };
  };
  // Throws the first time it is read.
  const throwsOnce = () => {
    let reads = 0;
    return { get hour() { if (!reads++) throw new Error("once"); return "numeric"; } };
  };
  const fn = () => Object.assign(function () {}, { timeZoneName: "long" });
  // calendar is read before timeZone, with the options being converted as
  // this; natively that is the page's object, whose timeZone it then unsets.
  const unsetting = {
    assigning() {
      try { this.timeZone = undefined; } catch (e) {}
      return undefined;
    },
    defining() {
      try { Object.defineProperty(this, "timeZone", { value: undefined, writable: true, configurable: true }); } catch (e) {}
      return undefined;
    },
  };
  const getters = {};
  for (const [how, get] of Object.entries(unsetting)) {
    getters["own " + how] = () => Object.defineProperties({}, {
      timeZoneName: { value: "long", enumerable: true, writable: true, configurable: true },
      calendar: { get, enumerable: true, configurable: true },
    });
    getters["inherited " + how] = () => Object.create(Object.defineProperty({}, "calendar", { get, configurable: true }), {
      timeZoneName: { value: "long", enumerable: true, writable: true, configurable: true },
    });
  }
  const out = { zone };
  for (const [name, format] of Object.entries(formatters)) {
    const long = format({ timeZoneName: "long", timeZone: zone });
    out[name + " read once"] = format(flipping()) === format({ timeZoneName: "long", timeZone: "UTC" });
    out[name + " timeZone undefined"] = format({ timeZoneName: "long", timeZone: undefined }) === long;
    out[name + " function"] = format(fn()) === long;
    out[name + " string"] = format("x") === format({ timeZone: zone });
    out[name + " number"] = format(5) === format({ timeZone: zone });
    out[name + " inherited"] =
      format(Object.create({ timeZoneName: "short" })) === format({ timeZoneName: "short", timeZone: zone });
    for (const [getter, make] of Object.entries(getters)) {
      out[name + " " + getter + " calendar getter"] = format(make()) === long;
    }
    try {
      format(throwsOnce());
      out[name + " throws"] = "returned";
    } catch (e) {
      out[name + " throws"] = e.message;
    }
  }
  const resolved = (o) => new Intl.DateTimeFormat("en-US", o).resolvedOptions().timeZone;
  out["resolvedOptions read once"] = resolved(flipping()) === "UTC";
  out["resolvedOptions timeZone undefined"] = resolved({ timeZone: undefined }) === zone;
  for (const [getter, make] of Object.entries(getters)) {
    out["resolvedOptions " + getter + " calendar getter"] = resolved(make()) === zone;
  }
  // A null timeZone is the string "null", which the browser refuses.
  const errorName = (f) => { try { f(); return "returned"; } catch (e) { return e.name; } };
  out["DateTimeFormat timeZone null"] = errorName(() => new Intl.DateTimeFormat("en-US", { timeZone: null }));
  out["toLocaleString timeZone null"] = errorName(() => date.toLocaleString("en-US", { timeZone: null }));
  // A receiver that isn't a valid Date reads none of the arguments.
  let reads = 0;
  const counting = () => ({ get timeZone() { reads++; throw new Error("read"); } });
  const list = () => ({ get length() { reads++; throw new Error("read"); } });
  for (const method of ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]) {
    out[method + " invalid date"] = [
      () => new Date(NaN)[method](list(), counting()),
      () => new Date(NaN)[method](undefined, counting()),
    ]
      .map((f) => { try { return f(); } catch (e) { return "threw " + e.message; } })
      .join(" ");
    out[method + " not a date"] = errorName(() => Date.prototype[method].call({}, list(), counting()));
  }
  out["arguments read for no valid Date"] = reads;
  return out;
}`;

const GETTERS = ["own assigning", "inherited assigning", "own defining", "inherited defining"];
function expected(zone: string): Record<string, string | boolean | number> {
  const out: Record<string, string | boolean | number> = { zone };
  for (const name of [
    "toLocaleString",
    "toLocaleDateString",
    "toLocaleTimeString",
    "DateTimeFormat",
    "DateTimeFormatCall",
    "Instant",
  ]) {
    for (const key of [
      "read once",
      "timeZone undefined",
      "function",
      "string",
      "number",
      "inherited",
    ]) {
      out[`${name} ${key}`] = true;
    }
    out[`${name} throws`] = "once";
    for (const getter of GETTERS) out[`${name} ${getter} calendar getter`] = true;
  }
  out["resolvedOptions read once"] = true;
  out["resolvedOptions timeZone undefined"] = true;
  for (const getter of GETTERS) out[`resolvedOptions ${getter} calendar getter`] = true;
  out["DateTimeFormat timeZone null"] = "RangeError";
  out["toLocaleString timeZone null"] = "RangeError";
  for (const method of ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]) {
    out[`${method} invalid date`] = "Invalid Date Invalid Date";
    out[`${method} not a date`] = "TypeError";
  }
  out["arguments read for no valid Date"] = 0;
  return out;
}

test.describe("time zone option", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });

  test("date formatters read the page's options once", async ({ context, reference, server }) => {
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    expect(await native.evaluate(`(${READ})()`)).toEqual(expected(REAL_TZ));
    await native.close();

    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const seen = await page.evaluate(`(async () => {
    const read = ${READ};
    const frame = document.body.appendChild(document.createElement("iframe"));
    const code = "postMessage((" + read + ")())";
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
    return {
      top: read(),
      frame: frame.contentWindow.eval("(" + read + ")()"),
      worker: await new Promise((r) => (worker.onmessage = (e) => r(e.data))),
    };
  })()`);
    const spoofed = expected(SPOOF.timezone.identifier);
    expect(seen).toEqual({ top: spoofed, frame: spoofed, worker: spoofed });
  });
});

/**
 * A function expression, like {@link READ}, for the locale list. `language` is
 * the realm's default locale; every other key is true when the call behaved as
 * it does natively.
 */
const READ_LOCALES = `() => {
  const language = new Intl.NumberFormat().resolvedOptions().locale;
  const ms = Date.UTC(2024, 0, 15, 3);
  const date = new Date(ms);
  const plainDate = typeof Temporal === "undefined" ? null : Temporal.PlainDate.from("2024-01-15");
  const calls = {
    toLocaleString: (l) => date.toLocaleString(l),
    toLocaleDateString: (l) => date.toLocaleDateString(l),
    toLocaleTimeString: (l) => date.toLocaleTimeString(l),
    DateTimeFormat: (l) => new Intl.DateTimeFormat(l).format(date),
    NumberFormat: (l) => new Intl.NumberFormat(l).format(1234.5),
    NumberFormatCall: (l) => Intl.NumberFormat(l).format(1234.5),
    numberToLocaleString: (l) => (1234.5).toLocaleString(l),
    arrayToLocaleString: (l) => [1234.5].toLocaleString(l),
    PlainDate: (l) => (plainDate ? plainDate.toLocaleString(l) : "no Temporal"),
    ListFormat: (l) => new Intl.ListFormat(l).format(["a", "b", "c"]),
    RelativeTimeFormat: (l) => new Intl.RelativeTimeFormat(l).format(-1, "day"),
  };
  // Has one element the first time its length is read and none after.
  const shrinking = () => {
    let reads = 0;
    return { 0: "fr-FR", get length() { return reads++ ? 0 : 1; } };
  };
  const tagged = () => ({ length: 0, [Symbol.toStringTag]: "Intl.Locale" });
  const out = { language };
  for (const [name, call] of Object.entries(calls)) {
    out[name + " read once"] = call(shrinking()) === call("fr-FR");
    out[name + " tagged object"] = call(tagged()) === call(undefined);
    out[name + " empty list"] = call([]) === call(undefined);
    out[name + " number"] = call(5) === call(undefined);
    out[name + " Intl.Locale"] = call(new Intl.Locale("fr-FR")) === call("fr-FR");
    let conversions = 0;
    const element = { toString() { conversions++; return "fr-FR"; } };
    out[name + " element"] = call([element]) === call("fr-FR");
    out[name + " element converted"] = conversions;
  }
  const resolved = (l) => new Intl.DateTimeFormat(l).resolvedOptions().locale;
  out["resolvedOptions tagged object"] = resolved(tagged()) === language;
  out["resolvedOptions read once"] = resolved(shrinking()) === "fr-FR";
  out["Collator tagged object"] = new Intl.Collator(tagged()).resolvedOptions().locale === language;
  out["toLocaleUpperCase read once"] =
    "i".toLocaleUpperCase({ 0: "tr", get length() { return this.n = (this.n || 0) + 1, this.n > 1 ? 0 : 1; } }) === "\\u0130";
  let indexReads = 0;
  const counted = { get 0() { indexReads++; return "fr-FR"; }, length: 1 };
  new Intl.NumberFormat(counted);
  out["index reads"] = indexReads;
  const throwsOnce = () => {
    let reads = 0;
    return { get style() { if (!reads++) throw new Error("once"); return "decimal"; } };
  };
  try {
    new Intl.NumberFormat(undefined, throwsOnce());
    out["NumberFormat throws"] = "returned";
  } catch (e) {
    out["NumberFormat throws"] = e.message;
  }
  try {
    (1234.5).toLocaleString(undefined, throwsOnce());
    out["toLocaleString throws"] = "returned";
  } catch (e) {
    out["toLocaleString throws"] = e.message;
  }
  // A receiver the native refuses: it throws before reading any argument.
  const errorName = (f) => { try { f(); return "returned"; } catch (e) { return e.name; } };
  let receiverReads = 0;
  const list = () => ({ get length() { receiverReads++; return 0; } });
  const opts = () => ({ get timeZone() { receiverReads++; return undefined; } });
  out["Number bad receiver"] = errorName(() => Number.prototype.toLocaleString.call("x", list()));
  out["BigInt bad receiver"] = errorName(() => BigInt.prototype.toLocaleString.call(1, list()));
  const temporalTypes = ["Instant", "ZonedDateTime", "PlainDateTime", "PlainDate", "PlainTime", "PlainYearMonth", "PlainMonthDay", "Duration"];
  out["Temporal bad receiver"] = typeof Temporal === "undefined" ? "TypeError" : temporalTypes
    .map((t) => errorName(() => Temporal[t].prototype.toLocaleString.call({}, list(), opts())))
    .filter((name) => name !== "TypeError").join() || "TypeError";
  out["bad receiver reads"] = receiverReads;
  // A revoked Proxy fails where the native first reads it.
  const message = (f) => { try { f(); return "returned"; } catch (e) { return e.message; } };
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  out["revoked proxy"] = message(() => new Intl.NumberFormat(proxy)) === message(() => proxy.length);
  out["revoked proxy element"] = message(() => new Intl.NumberFormat([proxy])) === message(() => String(proxy));
  return out;
}`;

function expectedLocales(language: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = { language };
  for (const name of [
    "toLocaleString",
    "toLocaleDateString",
    "toLocaleTimeString",
    "DateTimeFormat",
    "NumberFormat",
    "NumberFormatCall",
    "numberToLocaleString",
    "arrayToLocaleString",
    "PlainDate",
    "ListFormat",
    "RelativeTimeFormat",
  ]) {
    for (const key of [
      "read once",
      "tagged object",
      "empty list",
      "number",
      "Intl.Locale",
      "element",
    ]) {
      out[`${name} ${key}`] = true;
    }
    out[`${name} element converted`] = 1;
  }
  out["resolvedOptions tagged object"] = true;
  out["resolvedOptions read once"] = true;
  out["Collator tagged object"] = true;
  out["toLocaleUpperCase read once"] = true;
  out["index reads"] = 1;
  out["NumberFormat throws"] = "once";
  out["toLocaleString throws"] = "once";
  out["Number bad receiver"] = "TypeError";
  out["BigInt bad receiver"] = "TypeError";
  out["Temporal bad receiver"] = "TypeError";
  out["bad receiver reads"] = 0;
  out["revoked proxy"] = true;
  out["revoked proxy element"] = true;
  return out;
}

test.describe("locale list", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof({ localeSpoofing: { mode: "custom", locale: "de-DE" } });
  });

  test("locale-taking calls read the page's locales once", async ({
    context,
    reference,
    server,
  }) => {
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const nativeLanguage = await native.evaluate(() => navigator.language);
    expect(await native.evaluate(`(${READ_LOCALES})()`)).toEqual(expectedLocales(nativeLanguage));
    await native.close();

    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect.poll(() => page.evaluate(() => navigator.language)).toBe("de-DE");
    const seen = await page.evaluate(`(async () => {
      const read = ${READ_LOCALES};
      const frame = document.body.appendChild(document.createElement("iframe"));
      const code = "postMessage((" + read + ")())";
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      return {
        top: read(),
        frame: frame.contentWindow.eval("(" + read + ")()"),
        worker: await new Promise((r) => (worker.onmessage = (e) => r(e.data))),
      };
    })()`);
    const spoofed = expectedLocales("de-DE");
    expect(seen).toEqual({ top: spoofed, frame: spoofed, worker: spoofed });
  });
});
