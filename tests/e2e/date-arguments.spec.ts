/**
 * The Date constructor, Date.parse and the local setters read the page's
 * arguments once, as the browser does: a `valueOf`, `toString` or
 * `Symbol.toPrimitive` runs once, in the native's order; a failure is the
 * native's error, from the realm the call was made in; `null` and `undefined`
 * convert as the native converts them; and nothing the page passed is handed
 * to a native again after a failure. Checked in the top page, a frame the page
 * patches, a `srcdoc` frame and a `blob:` worker.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { BrowserContext, Page } from "@playwright/test";

/**
 * Runs in the realm under test, with that realm's globals. `spoofed` holds
 * reads whose right answer is the spoofed zone's; `native` holds reads that
 * don't depend on the zone, compared with the reference browser.
 */
const BODY = `(() => {
  const TOKYO_NOON = Date.UTC(2024, 0, 15, 3);
  const t = (f) => { try { return f(); } catch (e) { return "threw " + e.name; } };
  const parts = (d) => { const v = d.getTime(); return v !== v ? "invalid" :
    [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()].join(); };
  const spoofed = {};
  let n = 0;
  const once = () => ({ valueOf() { if (n++ === 0) throw new Error("once"); return 12; } });
  spoofed.ctorThrowsOnce = t(() => { n = 0; const d = new Date(2024, 0, 15, once()); return "h" + d.getHours() + " c" + n; }) + " c" + n;
  spoofed.setterThrowsOnce = t(() => { n = 0; const d = new Date(TOKYO_NOON); d.setHours(once()); return "h" + d.getHours(); }) + " c" + n;
  let k = 0;
  const toggle = { toString() { return k++ === 0 ? "2024-01-15T12:00:00Z" : "2024-01-15T12:00:00"; } };
  spoofed.parseToggle = t(() => "d" + (Date.parse(toggle) - Date.UTC(2024, 0, 15, 12)) / 60000) + " c" + k;
  spoofed.ctorToString = t(() => "n" + (new Date({ toString() { return "2024-01-15T12:00:00"; } }).getTime() - TOKYO_NOON) / 60000);
  spoofed.ctorStringObject = t(() => "n" + (new Date(new String("2024-01-15T12:00:00")).getTime() - TOKYO_NOON) / 60000);
  let p = 0;
  const prim = { [Symbol.toPrimitive](hint) { p++; return hint + "|2024-01-15T12:00:00"; } };
  const primDefault = { [Symbol.toPrimitive](hint) { p++; return hint === "default" ? "2024-01-15T12:00:00" : "wrong"; } };
  spoofed.ctorToPrimitive = t(() => { p = 0; return "n" + (new Date(primDefault).getTime() - TOKYO_NOON) / 60000 + " c" + p; });
  spoofed.parseToPrimitiveHint = t(() => { p = 0; Date.parse(prim); return "c" + p; });
  spoofed.parseToString = t(() => "n" + (Date.parse({ toString() { return "2024-01-15T12:00:00"; } }) - TOKYO_NOON) / 60000);
  let dv = 0;
  const dateArg = new Date(TOKYO_NOON);
  dateArg.valueOf = () => { dv++; return 0; };
  dateArg[Symbol.toPrimitive] = () => { dv++; return 0; };
  spoofed.ctorDate = t(() => "n" + (new Date(dateArg).getTime() - TOKYO_NOON) / 60000 + " c" + dv);
  spoofed.multiArg = t(() => "n" + (new Date(2024, 0, 15, 12).getTime() - TOKYO_NOON) / 60000);

  const native = {};
  const nullish = {
    "(2024, 0, null)": () => new Date(2024, 0, null),
    "(2024, 0, undefined)": () => new Date(2024, 0, undefined),
    "(2024, 0, 15, undefined)": () => new Date(2024, 0, 15, undefined),
    "(2024, 0, 15, null)": () => new Date(2024, 0, 15, null),
    "(2024, null)": () => new Date(2024, null),
    "(null, 0)": () => new Date(null, 0),
    "(99, 0, 1)": () => new Date(99, 0, 1),
    "(2024, 0, 15, 12, 30, 45, 500)": () => new Date(2024, 0, 15, 12, 30, 45, 500),
  };
  for (const key in nullish) native["new Date" + key] = t(() => parts(nullish[key]()));
  const base = () => new Date(2024, 0, 15, 12, 30, 45, 500);
  const setters = {
    "setHours(12, undefined)": (d) => d.setHours(12, undefined),
    "setHours(12, null)": (d) => d.setHours(12, null),
    "setHours(7)": (d) => d.setHours(7),
    "setMinutes(5, null, 1)": (d) => d.setMinutes(5, null, 1),
    "setSeconds(70)": (d) => d.setSeconds(70),
    "setMonth(0, undefined)": (d) => d.setMonth(0, undefined),
    "setMonth(13)": (d) => d.setMonth(13),
    "setDate(0)": (d) => d.setDate(0),
    "setFullYear(2023, null)": (d) => d.setFullYear(2023, null),
    "setFullYear(50)": (d) => d.setFullYear(50),
  };
  for (const key in setters) native[key] = t(() => { const d = base(); setters[key](d); return parts(d); });
  let c = 0;
  const counting = { valueOf() { c++; return 1; } };
  const invalid = {
    setHours: (d) => d.setHours(counting, counting, counting, counting),
    setMinutes: (d) => d.setMinutes(counting, counting, counting),
    setSeconds: (d) => d.setSeconds(counting, counting),
    setDate: (d) => d.setDate(counting),
    setMonth: (d) => d.setMonth(counting, counting),
    setFullYear: (d) => d.setFullYear(counting, counting, counting),
  };
  for (const key in invalid) native["Invalid Date " + key] = t(() => { c = 0; const r = invalid[key](new Date(NaN)); return (r !== r ? "NaN" : "number") + " c" + c; });
  const wrongThis = ["setHours", "setMinutes", "setSeconds", "setDate", "setMonth", "setFullYear"];
  for (const m of wrongThis) native["{} " + m] = (() => {
    c = 0;
    try { Date.prototype[m].call({}, counting, counting); return "returned c" + c; }
    catch (e) { return e.name + ": " + e.message + (e instanceof TypeError ? " (this realm's)" : " (another realm's)") + " c" + c; }
  })();
  native["new Date(Symbol())"] = t(() => new Date(Symbol()));
  native["new Date(1n)"] = t(() => new Date(1n));
  native["Date.parse()"] = t(() => String(Date.parse()));
  return { spoofed, native };
})()`;

/** The spoofed reads, as a browser in Tokyo gives them. */
const SPOOFED = {
  ctorThrowsOnce: "threw Error c1",
  setterThrowsOnce: "threw Error c1",
  parseToggle: "d0 c1",
  ctorToString: "n0",
  ctorStringObject: "n0",
  ctorToPrimitive: "n0 c1",
  parseToPrimitiveHint: "c1",
  parseToString: "n0",
  ctorDate: "n0 c0",
  multiArg: "n0",
};

type Reads = { spoofed: Record<string, string>; native: Record<string, string> };

async function realmReads(page: Page, realm: string): Promise<Reads> {
  switch (realm) {
    case "top":
      return page.evaluate<Reads>(BODY);
    case "frame":
      return page.evaluate<Reads>(`(() => {
        const f = document.createElement("iframe");
        document.body.appendChild(f);
        return f.contentWindow.eval(${JSON.stringify(BODY)});
      })()`);
    case "srcdoc":
      return page.evaluate<Reads>(`new Promise((resolve) => {
        const f = document.createElement("iframe");
        f.srcdoc = "<p>s</p>";
        f.onload = () => resolve(f.contentWindow.eval(${JSON.stringify(BODY)}));
        document.body.appendChild(f);
      })`);
    default:
      return page.evaluate<Reads>(`new Promise((resolve, reject) => {
        const w = new Worker(URL.createObjectURL(new Blob(
          ["postMessage(" + ${JSON.stringify(BODY)} + ")"], { type: "text/javascript" })));
        w.onmessage = (e) => resolve(e.data);
        w.onerror = (e) => reject(new Error("worker error " + e.message));
      })`);
  }
}

async function spoofedPage(context: BrowserContext, origin: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  return page;
}

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

for (const realm of ["top", "frame", "srcdoc", "worker"] as const) {
  test(`the page's Date arguments are read once (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    const page = await spoofedPage(context, server.origin);
    const ours = await realmReads(page, realm);
    const plain = await reference.newPage();
    await plain.goto(`${server.origin}/blank`);
    const theirs = await realmReads(plain, realm);
    await plain.close();
    expect.soft(ours.spoofed).toEqual(SPOOFED);
    expect(ours.native).toEqual(theirs.native);
  });
}
