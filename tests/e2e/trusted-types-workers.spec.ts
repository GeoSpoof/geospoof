/**
 * A page that enforces Trusted Types with no `trusted-types` allowlist
 * (`require-trusted-types-for 'script'` alone) refuses the string GeoSpoof
 * composes for an inline worker. Where the page passed a TrustedScriptURL of
 * its own, the composed URL goes through a policy GeoSpoof makes, so the
 * worker reads the spoofed zone; a string the page passes is still refused,
 * as natively. The same holds inside a worker, which inherits the policy.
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
async function run(ctx: BrowserContext, origin: string): Promise<unknown> {
  const page = await ctx.newPage();
  await page.goto(`${origin}/trusted-types`);
  const out = await page.evaluate(
    async ({ zone, nester }) => {
      const tt = (
        globalThis as unknown as {
          trustedTypes: {
            createPolicy: (
              name: string,
              rules: { createScriptURL: (u: string) => string }
            ) => { createScriptURL: (u: string) => string };
          };
        }
      ).trustedTypes;
      const p = tt.createPolicy("page", { createScriptURL: (u) => u });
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
    { zone: ZONE, nester: NESTER }
  );
  await page.close();
  return out;
}
test("inline workers started from a Trusted Types page's own TrustedScriptURLs read the spoofed zone", async ({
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
  expect(await run(reference, server.origin)).toEqual(expected(REAL_TZ));
  expect(await run(context, server.origin)).toEqual(expected(TOKYO));
});
