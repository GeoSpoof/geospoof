/**
 * A module script's type is read as the browser reads it when it loads the
 * script: the last valid type of a comma-separated list wins. A module worker
 * or worklet module the browser runs gets the payload, whatever form its type
 * takes, in the page and inside a worker.
 */
import { test, expect, SPOOF } from "./fixtures";

const TOKYO = SPOOF.timezone.identifier;
const TYPES = ["text/html, text/javascript", "text/plain, text/javascript;charset=utf-8"];

test.beforeEach(async ({ extension }) => {
  await extension.setUpSpoof();
});

test("a module worker from a Blob whose type lists a JavaScript type last reads the spoofed zone", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const zones = await page.evaluate(
    (types) =>
      Promise.all(
        types.map(
          (type) =>
            new Promise((resolve) => {
              const src = "postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)";
              const w = new Worker(URL.createObjectURL(new Blob([src], { type })), {
                type: "module",
              });
              w.onmessage = (e) => resolve(e.data);
              w.onerror = () => resolve("error");
            })
        )
      ),
    TYPES
  );
  expect(zones).toEqual([TOKYO, TOKYO]);
});

test("a nested module worker from such a Blob reads the spoofed zone", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const zones = await page.evaluate(
    (types) =>
      new Promise((resolve) => {
        const inner =
          "var types = " +
          JSON.stringify(types) +
          ";" +
          "Promise.all(types.map(function (type) { return new Promise(function (resolve) {" +
          "var w = new Worker(URL.createObjectURL(new Blob(['postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)'], { type: type })), { type: 'module' });" +
          "w.onmessage = function (e) { resolve(e.data); };" +
          "w.onerror = function () { resolve('error'); };" +
          "}); })).then(function (z) { postMessage(z); });";
        const w = new Worker(URL.createObjectURL(new Blob([inner], { type: "text/javascript" })));
        w.onmessage = (e) => resolve(e.data);
        w.onerror = () => resolve("outer error");
      }),
    TYPES
  );
  expect(zones).toEqual([TOKYO, TOKYO]);
});

test("a worklet module from such a Blob reads the spoofed zone", async ({ context, server }) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const zone = await page.evaluate(async (type) => {
    const source =
      `registerProcessor("p", class extends AudioWorkletProcessor {` +
      `constructor(){super();this.port.postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)}` +
      `process(){return false}});`;
    const ctx = new OfflineAudioContext(1, 128, 44100);
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([source], { type })));
    const node = new AudioWorkletNode(ctx, "p");
    return new Promise((resolve) => {
      node.port.onmessage = (e) => resolve(e.data);
    });
  }, TYPES[0]);
  expect(zone).toBe(TOKYO);
});

test("a type whose last valid entry isn't JavaScript is still refused", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const result = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const w = new Worker(
          URL.createObjectURL(new Blob(["postMessage(1)"], { type: "text/javascript, text/html" })),
          { type: "module" }
        );
        w.onmessage = () => resolve("ran");
        w.onerror = () => resolve("error");
      })
  );
  expect(result).toBe("error");
});
