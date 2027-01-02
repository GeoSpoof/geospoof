/**
 * A page served with `require-trusted-types-for 'script'` refuses the string
 * GeoSpoof composes for an inline worker, with no default policy and with one
 * that refuses script URLs it doesn't expect. Where the page passed a
 * TrustedScriptURL of its own, or a string its default policy accepts, the
 * composed URL goes through a policy GeoSpoof makes, so the worker reads the
 * spoofed zone, and the default policy sees each of the page's strings once.
 * The same holds inside a worker, which inherits the policy.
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
