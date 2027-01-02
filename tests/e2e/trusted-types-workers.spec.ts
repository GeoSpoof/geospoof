/**
 * A page served with `require-trusted-types-for 'script'` refuses the string
 * GeoSpoof composes for an inline worker, with no default policy and with one
 * that refuses script URLs it doesn't expect. Where the page passed a
 * TrustedScriptURL of its own, or a string its default policy accepts, the
 * composed URL goes through a policy GeoSpoof makes, so the worker reads the
 * spoofed zone. A string the default policy answers for starts, throws or is
 * refused as it is in a browser without the extension. The same holds in a
 * same-origin frame and inside a worker, which inherits the policy.
 */
import { test, expect, REAL_TZ, SPOOF } from "./fixtures";
import type { BrowserContext } from "@playwright/test";
const TOKYO = SPOOF.timezone.identifier;
const ZONE = "postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)";
/** A worker that makes its own policy and starts a nested blob: worker from a TrustedScriptURL. */
const NESTER = `var p = trustedTypes.createPolicy("inner" + Math.random(), { createScriptURL: function (s) { return s; } });
var w = new Worker(p.createScriptURL(URL.createObjectURL(new Blob([${JSON.stringify(ZONE)}], { type: "text/javascript" }))));
w.onmessage = function (e) { postMessage(e.data); };
w.onerror = function () { postMessage("error"); };`;
async function run(
  ctx: BrowserContext,
  origin: string,
  rejectingDefault: boolean
): Promise<unknown> {
  const page = await ctx.newPage();
  await page.goto(`${origin}/trusted-types`);
  const out = await page.evaluate(
    async ({ zone, nester, rejectingDefault }) => {
      const tt = (
        globalThis as unknown as {
          trustedTypes: {
            createPolicy: (
              name: string,
              rules: { createScriptURL: (u: string) => string | null }
            ) => { createScriptURL: (u: string) => string };
          };
        }
      ).trustedTypes;
      const p = tt.createPolicy("page", { createScriptURL: (u) => u });
      if (rejectingDefault) tt.createPolicy("default", { createScriptURL: () => null });
      const start = (make: () => Worker): Promise<unknown> =>
        new Promise((resolve) => {
          try {
            const w = make();
            w.onmessage = (e) => resolve(e.data);
            w.onerror = () => resolve("error");
          } catch (e) {
            resolve(`threw ${(e as Error).name}`);
          }
        });
      const blob = (src: string): string =>
        URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const data = "data:text/javascript," + encodeURIComponent(zone);
      return {
        blob: await start(() => new Worker(p.createScriptURL(blob(zone)))),
        data: await start(() => new Worker(p.createScriptURL(data))),
        module: await start(() => new Worker(p.createScriptURL(blob(zone)), { type: "module" })),
        again: await start(() => new Worker(p.createScriptURL(blob(zone)))),
        nested: await start(() => new Worker(p.createScriptURL(blob(nester)))),
        string: await start(() => new Worker(blob(zone))),
      };
    },
    { zone: ZONE, nester: NESTER, rejectingDefault }
  );
  await page.close();
  return out;
}
for (const [name, rejectingDefault] of [
  ["no default policy", false],
  ["a default policy that refuses script URLs", true],
] as const) {
  test(`inline workers started from a Trusted Types page's own TrustedScriptURLs read the spoofed zone (${name})`, async ({
    context,
    extension,
    reference,
    server,
  }) => {
    await extension.setUpSpoof();
    const expected = (zone: string) => ({
      blob: zone,
      data: zone,
      module: zone,
      again: zone,
      nested: zone,
      string: "threw TypeError",
    });
    expect(await run(reference, server.origin, rejectingDefault)).toEqual(expected(REAL_TZ));
    expect(await run(context, server.origin, rejectingDefault)).toEqual(expected(TOKYO));
  });
}
/** A worker whose default policy accepts only the URL it starts, from a string. */
const SELECTIVE_NESTER = `var known = URL.createObjectURL(new Blob([${JSON.stringify(ZONE)}], { type: "text/javascript" }));
var seen = 0;
trustedTypes.createPolicy("default", { createScriptURL: function (s) { if (s !== known) return null; seen++; return s; } });
var w = new Worker(known);
w.onmessage = function (e) { postMessage([e.data, seen]); };
w.onerror = function () { postMessage(["error", seen]); };`;
test("inline workers started from strings a Trusted Types page's default policy accepts read the spoofed zone", async ({
  context,
  extension,
  reference,
  server,
}) => {
  await extension.setUpSpoof();
  const read = async (ctx: BrowserContext): Promise<unknown> => {
    const page = await ctx.newPage();
    await page.goto(`${server.origin}/trusted-types`);
    const out = await page.evaluate(
      async ({ zone, nester }) => {
        const tt = (
          globalThis as unknown as {
            trustedTypes: {
              createPolicy: (
                name: string,
                rules: { createScriptURL: (u: string) => string | null }
              ) => { createScriptURL: (u: string) => string };
            };
          }
        ).trustedTypes;
        const known = new Map<string, number>();
        tt.createPolicy("default", {
          createScriptURL: (u) => {
            const count = known.get(u);
            if (count === undefined) return null;
            known.set(u, count + 1);
            return u;
          },
        });
        const p = tt.createPolicy("page", { createScriptURL: (u) => u });
        const own = (url: string): string => (known.set(url, 0), url);
        const blob = (src: string): string =>
          own(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
        const start = (make: () => Worker | SharedWorker): Promise<unknown> =>
          new Promise((resolve) => {
            try {
              const w = make();
              const target = "port" in w ? w.port : w;
              target.onmessage = (e: MessageEvent) => resolve(e.data);
              w.onerror = () => resolve("error");
            } catch (e) {
              resolve(`threw ${(e as Error).name}`);
            }
          });
        const shared = `onconnect = function (e) { e.ports[0].postMessage(${zone.slice(12, -1)}); };`;
        const result = {
          blob: await start(() => new Worker(blob(zone))),
          data: await start(
            () => new Worker(own("data:text/javascript," + encodeURIComponent(zone)))
          ),
          module: await start(() => new Worker(blob(zone), { type: "module" })),
          shared: await start(() => new SharedWorker(blob(shared))),
          nested: await start(() => new Worker(p.createScriptURL(blob(nester)))),
          seen: [] as number[],
        };
        known.forEach((count) => result.seen.push(count));
        return result;
      },
      { zone: ZONE, nester: SELECTIVE_NESTER }
    );
    await page.close();
    return out;
  };
  const expected = (zone: string) => ({
    blob: zone,
    data: zone,
    module: zone,
    shared: zone,
    nested: [zone, 1],
    seen: [1, 1, 1, 1, 0],
  });
  expect(await read(reference)).toEqual(expected(REAL_TZ));
  expect(await read(context)).toEqual(expected(TOKYO));
});
/**
 * A worker whose default policy answers for the URL it starts with another
 * URL: the browser starts that one, and asks the policy once.
 */
const REWRITING_NESTER = `var known = URL.createObjectURL(new Blob([${JSON.stringify(ZONE)}], { type: "text/javascript" }));
var seen = 0;
trustedTypes.createPolicy("default", { createScriptURL: function (s) { if (s !== known) return null; seen++; return s + "#r"; } });
var w = new Worker(known);
w.onmessage = function (e) { postMessage([e.data, seen]); };
w.onerror = function () { postMessage(["error", seen]); };`;
/**
 * In a page, and in a same-origin frame of it, that enforce Trusted Types:
 * the default policy's answer for each string the page passes is what the
 * browser starts, throws or refuses, and the policy is asked once.
 */
async function answers(ctx: BrowserContext, origin: string): Promise<unknown> {
  const page = await ctx.newPage();
  await page.goto(`${origin}/trusted-types`);
  const out = await page.evaluate(
    async ({ zone, nester }) => {
      type Factory = {
        createPolicy: (
          name: string,
          rules: { createScriptURL: (u: string) => string | null }
        ) => { createScriptURL: (u: string) => string };
      };
      const frame = document.createElement("iframe");
      document.body.appendChild(frame);
      const frameWin = frame.contentWindow as unknown as typeof globalThis & {
        trustedTypes: Factory;
      };
      const realm = (win: typeof globalThis & { trustedTypes: Factory }) => {
        const modes = new Map<string, string>();
        const seen = new Map<string, number>();
        const thrown = new win.RangeError("refused");
        const used = new Set<string>();
        win.trustedTypes.createPolicy("default", {
          createScriptURL: (u) => {
            const mode = modes.get(u);
            if (mode === undefined || mode === "refuse") return null;
            seen.set(mode, (seen.get(mode) ?? 0) + 1);
            if (mode === "throws") throw thrown;
            if (mode === "once") {
              if (used.has(u)) return null;
              used.add(u);
            }
            return u + "#r";
          },
        });
        const p = win.trustedTypes.createPolicy("page", { createScriptURL: (u) => u });
        const url = (mode: string, src: string): string => {
          const u = win.URL.createObjectURL(new win.Blob([src], { type: "text/javascript" }));
          modes.set(u, mode);
          return u;
        };
        const start = (make: () => Worker | SharedWorker): Promise<unknown> =>
          new Promise((resolve) => {
            try {
              const w = make();
              const target = "port" in w ? w.port : w;
              target.onmessage = (e: MessageEvent) => resolve(e.data);
              w.onerror = () => resolve("error");
            } catch (e) {
              resolve(e === thrown ? "threw its RangeError" : `threw ${(e as Error).name}`);
            }
          });
        return { win, modes, seen, p, url, start };
      };
      const shared = `onconnect = function (e) { e.ports[0].postMessage(${zone.slice(12, -1)}); };`;
      const top = realm(globalThis as typeof globalThis & { trustedTypes: Factory });
      const data = "data:text/javascript," + encodeURIComponent(zone);
      top.modes.set(data, "data");
      const result = {
        blob: await top.start(() => new Worker(top.url("blob", zone))),
        data: await top.start(() => new Worker(data)),
        module: await top.start(() => new Worker(top.url("module", zone), { type: "module" })),
        shared: await top.start(() => new SharedWorker(top.url("shared", shared))),
        once: await top.start(() => new Worker(top.url("once", zone))),
        throws: await top.start(() => new Worker(top.url("throws", zone))),
        refuse: await top.start(() => new Worker(top.url("refuse", zone))),
        nested: await top.start(() => new Worker(top.p.createScriptURL(top.url("tt", nester)))),
        seen: Object.fromEntries(top.seen),
        frame: {} as Record<string, unknown>,
      };
      const inFrame = realm(frameWin);
      const FrameWorker = frameWin.Worker;
      result.frame = {
        rewrite: await inFrame.start(() => {
          const u = inFrame.url("rewrite", zone);
          inFrame.modes.set(u + "#r", "asked again");
          return new FrameWorker(u);
        }),
        throws: await inFrame.start(() => new FrameWorker(inFrame.url("throws", zone))),
        seen: Object.fromEntries(inFrame.seen),
      };
      return result;
    },
    { zone: ZONE, nester: REWRITING_NESTER }
  );
  await page.close();
  return out;
}
test("inline workers a Trusted Types page starts from strings its default policy answers for start as the browser would", async ({
  context,
  extension,
  reference,
  server,
}) => {
  await extension.setUpSpoof();
  const expected = (zone: string) => ({
    blob: zone,
    data: zone,
    module: zone,
    shared: zone,
    once: zone,
    throws: "threw its RangeError",
    refuse: "threw TypeError",
    nested: [zone, 1],
    seen: { blob: 1, data: 1, module: 1, shared: 1, once: 1, throws: 1 },
    frame: { rewrite: zone, throws: "threw its RangeError", seen: { rewrite: 1, throws: 1 } },
  });
  expect(await answers(reference, server.origin)).toEqual(expected(REAL_TZ));
  expect(await answers(context, server.origin)).toEqual(expected(TOKYO));
});
