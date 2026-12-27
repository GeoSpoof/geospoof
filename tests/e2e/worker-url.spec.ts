/**
 * A worker URL passed as an object is converted once. The native constructor
 * converts it itself, so an object whose second answer differs would start a
 * worker GeoSpoof never saw.
 */
import { test, expect, SPOOF } from "./fixtures";

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

const SHAPES = ["changing toString", "URL with a replaced toString"] as const;

for (const kind of ["Worker", "SharedWorker", "nested Worker"] as const) {
  for (const shape of SHAPES) {
    test(`${kind}: ${shape} starts the spoofed worker`, async ({ context, server }) => {
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      await expect
        .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
        .toBe(SPOOF.timezone.identifier);
      const [reads, answer] = await page.evaluate(
        async ([kind, shape]) => {
          // Runs in the page, or inside a worker for the nested case.
          const start = `(kind, shape) => new Promise((resolve) => {
            const zone = "Intl.DateTimeFormat().resolvedOptions().timeZone";
            const source = kind === "SharedWorker"
              ? "onconnect = (e) => e.ports[0].postMessage(" + zone + ")"
              : "postMessage(" + zone + ")";
            const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
            let reads = 0;
            let argument;
            if (shape === "changing toString") {
              // The first answer names no script; only a second read sees the worker.
              argument = { toString: () => (reads++ ? url : location.origin + "/missing.js") };
            } else {
              argument = new URL("/missing.js", "http://127.0.0.1");
              URL.prototype.toString = () => (reads++, url);
            }
            const done = (answer) => resolve([reads, answer]);
            const w = kind === "SharedWorker" ? new SharedWorker(argument) : new Worker(argument);
            (kind === "SharedWorker" ? w.port : w).onmessage = (e) => done(e.data);
            w.onerror = () => done("error");
          })`;
          if (kind !== "nested Worker") {
            const run = (0, eval)(`(${start})`) as (
              k: string,
              s: string
            ) => Promise<[number, string]>;
            return run(kind, shape);
          }
          const outer = `(${start})("Worker", ${JSON.stringify(shape)}).then(postMessage)`;
          const w = new Worker(URL.createObjectURL(new Blob([outer], { type: "text/javascript" })));
          return new Promise<[number, string]>((resolve) => {
            w.onmessage = (e) => resolve(e.data as [number, string]);
            w.onerror = () => resolve([0, "outer error"]);
          });
        },
        [kind, shape] as const
      );
      // Read once, as natively, and whatever that one answer named is spoofed.
      expect(reads).toBe(1);
      expect(answer).toBe(shape === "changing toString" ? "error" : SPOOF.timezone.identifier);
    });
  }
}

test("a blob: URL made inside a worker starts a spoofed worker", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const zones = await page.evaluate(async () => {
    const run = (url: string, type?: WorkerType) =>
      new Promise<string>((resolve) => {
        const worker = new Worker(url, type ? { type } : {});
        worker.onmessage = (e) => resolve(e.data as string);
        worker.onerror = () => resolve("error");
      });
    // The maker posts back a URL this page never saw created.
    const make = async () => {
      const source = `postMessage(URL.createObjectURL(new Blob(
        ["postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)"],
        { type: "text/javascript" })))`;
      return run(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    };
    return { classic: await run(await make()), module: await run(await make(), "module") };
  });
  expect(zones).toEqual({
    classic: SPOOF.timezone.identifier,
    module: SPOOF.timezone.identifier,
  });
});

test("terminating an inline worker releases the URL composed for it", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const readable = await page.evaluate(async () => {
    const source = `postMessage(self.location.href)`;
    const results: Record<string, boolean> = {};
    for (const type of ["classic", "module"] as const) {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      const worker = new Worker(url, { type });
      const href = await new Promise<string>(
        (r) => (worker.onmessage = (e) => r(e.data as string))
      );
      worker.terminate();
      URL.revokeObjectURL(url);
      results[type] = await fetch(href).then(
        () => true,
        () => false
      );
    }
    return results;
  });
  expect(readable).toEqual({ classic: false, module: false });
});
