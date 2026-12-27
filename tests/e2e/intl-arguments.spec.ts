/**
 * The arguments a page passes to a date formatter are read once, as the browser
 * reads them: an option that answers differently on a second read, `timeZone:
 * undefined` or `null`, options that aren't a plain object, inherited options,
 * an option getter that unsets `timeZone` on the object being converted, an
 * option that throws and a receiver that isn't a valid Date all behave as they
 * do natively, with the spoofed zone as the default, in the page, a
 * same-origin frame and a worker.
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
