/**
 * AudioWorklets and inline module workers (issue #295 verification, P4).
 * Both run in a global scope no content script reaches, and both read the
 * real zone before the payload was added there.
 */
import { test, expect, SPOOF } from "./fixtures";
import type { Page } from "@playwright/test";

const TOKYO = SPOOF.timezone.identifier;

/** What an AudioWorklet module reads, loaded from a `blob:` or `data:` URL. */
async function workletZones(
  page: Page,
  scheme: "blob" | "data",
  withImport = true
): Promise<string[]> {
  return page.evaluate(
    async ([scheme, withImport]) => {
      const source =
        // A module it imports runs before its own body.
        (withImport
          ? `import "data:text/javascript,globalThis.z0=Intl.DateTimeFormat().resolvedOptions().timeZone";\n`
          : `globalThis.z0=Intl.DateTimeFormat().resolvedOptions().timeZone;\n`) +
        `registerProcessor("p", class extends AudioWorkletProcessor {` +
        `constructor(){super();this.port.postMessage([globalThis.z0,` +
        `Intl.DateTimeFormat().resolvedOptions().timeZone,String(new Date().getTimezoneOffset())])}` +
        `process(){return false}});`;
      const url =
        scheme === "blob"
          ? URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
          : "data:text/javascript," + encodeURIComponent(source);
      const ctx = new OfflineAudioContext(1, 128, 44100);
      await ctx.audioWorklet.addModule(url);
      const node = new AudioWorkletNode(ctx, "p");
      return new Promise<string[]>((resolve) => {
        node.port.onmessage = (e) => resolve(e.data as string[]);
      });
    },
    [scheme, withImport] as const
  );
}

async function moduleWorkerZone(page: Page, scheme: "blob" | "data"): Promise<string> {
  return page.evaluate(async (scheme) => {
    const source = `postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone + " " + new Date().getTimezoneOffset())`;
    const url =
      scheme === "blob"
        ? URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
        : "data:text/javascript," + encodeURIComponent(source);
    const w = new Worker(url, { type: "module" });
    return new Promise<string>((resolve) => {
      w.onmessage = (e) => resolve(e.data as string);
      w.onerror = () => resolve("error");
    });
  }, scheme);
}

test.describe("default settings", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });

  for (const scheme of ["blob", "data"] as const) {
    test(`an AudioWorklet from a ${scheme}: URL reads the spoofed zone, in its imports too`, async ({
      context,
      server,
    }) => {
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      expect(await workletZones(page, scheme)).toEqual([
        TOKYO,
        TOKYO,
        String(SPOOF.getTimezoneOffset),
      ]);
    });

    test(`an inline module worker from a ${scheme}: URL reads the spoofed zone`, async ({
      context,
      server,
    }) => {
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      expect(await moduleWorkerZone(page, scheme)).toBe(`${TOKYO} ${SPOOF.getTimezoneOffset}`);
    });
  }

  test("an AudioWorklet from a blob: URL made inside a worker reads the spoofed zone", async ({
    context,
    server,
  }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(TOKYO);
    const zones = await page.evaluate(async () => {
      const source =
        `registerProcessor("p", class extends AudioWorkletProcessor {` +
        `constructor(){super();this.port.postMessage([` +
        `Intl.DateTimeFormat().resolvedOptions().timeZone,String(new Date().getTimezoneOffset())])}` +
        `process(){return false}});`;
      // The maker posts back a URL this page never saw created.
      const maker = `postMessage(URL.createObjectURL(new Blob([${JSON.stringify(source)}], { type: "text/javascript" })))`;
      const w = new Worker(URL.createObjectURL(new Blob([maker], { type: "text/javascript" })));
      const url = await new Promise<string>((r) => (w.onmessage = (e) => r(e.data as string)));
      const ctx = new OfflineAudioContext(1, 128, 44100);
      await ctx.audioWorklet.addModule(url);
      const node = new AudioWorkletNode(ctx, "p");
      return new Promise<string[]>((resolve) => {
        node.port.onmessage = (e) => resolve(e.data as string[]);
      });
    });
    expect(zones).toEqual([TOKYO, String(SPOOF.getTimezoneOffset)]);
  });

  test("an AudioWorklet loaded from the page's first script reads the spoofed zone", async ({
    context,
    server,
  }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/early-worklet`);
    await page.waitForFunction(() => (window as unknown as { __worklet?: unknown }).__worklet);
    expect(await page.evaluate(() => (window as unknown as { __worklet: string }).__worklet)).toBe(
      TOKYO
    );
  });

  test("under a CSP that allows only blob: scripts, both still load with no violation", async ({
    context,
    server,
  }) => {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __violations: string[] }).__violations = seen;
      document.addEventListener("securitypolicyviolation", (e) =>
        seen.push(`${e.violatedDirective} ${e.blockedURI}`)
      );
    });
    await page.goto(`${server.origin}/csp-blob`);
    expect(await workletZones(page, "blob", false)).toEqual([
      TOKYO,
      TOKYO,
      String(SPOOF.getTimezoneOffset),
    ]);
    expect(await moduleWorkerZone(page, "blob")).toBe(`${TOKYO} ${SPOOF.getTimezoneOffset}`);
    expect(
      await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations)
    ).toEqual([]);
  });

  test("a module that isn't a JavaScript MIME type fails as it does natively", async ({
    context,
    server,
    reference,
  }) => {
    // Browsers refuse a module worker or worklet module of any other type.
    // Re-emitting it as JavaScript would make the load succeed only with the
    // extension, which identifies it.
    const probe = async () => {
      const out: Record<string, string> = {};
      const worker = (url: string) =>
        new Promise<string>((resolve) => {
          const w = new Worker(url, { type: "module" });
          w.onmessage = () => resolve("ok");
          w.onerror = () => resolve("error");
          setTimeout(() => resolve("timeout"), 3000);
        });
      const worklet = async (url: string) => {
        try {
          await new OfflineAudioContext(1, 128, 44100).audioWorklet.addModule(url);
          return "ok";
        } catch (e) {
          return `fail:${(e as Error).name}`;
        }
      };
      const workerSource = "postMessage(1)";
      const workletSource = `registerProcessor("p", class extends AudioWorkletProcessor { process() { return false } })`;
      for (const type of ["", "text/plain", "text/javascript"]) {
        out[`worker blob "${type}"`] = await worker(
          URL.createObjectURL(new Blob([workerSource], { type }))
        );
        out[`worklet blob "${type}"`] = await worklet(
          URL.createObjectURL(new Blob([workletSource], { type }))
        );
      }
      for (const type of ["text/plain", ""]) {
        out[`worker data "${type}"`] = await worker(
          `data:${type},${encodeURIComponent(workerSource)}`
        );
        out[`worklet data "${type}"`] = await worklet(
          `data:${type},${encodeURIComponent(workletSource)}`
        );
      }
      return out;
    };
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const expected = await native.evaluate(probe);
    expect(expected['worker blob "text/plain"']).not.toBe("ok");
    expect(expected['worker blob "text/javascript"']).toBe("ok");
    expect(await page.evaluate(probe)).toEqual(expected);
    await native.close();
  });
  test("addModule keeps its native shape", async ({ context, server, reference }) => {
    const probe = () => {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- only inspected
      const fn = Worklet.prototype.addModule;
      return [
        fn.name,
        fn.length,
        Function.prototype.toString.call(fn),
        Object.prototype.hasOwnProperty.call(fn, "prototype"),
        Object.getOwnPropertyNames(fn).join(","),
      ];
    };
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    expect(await page.evaluate(probe)).toEqual(await native.evaluate(probe));
    await native.close();
  });
});

test.describe("a page that enforces Trusted Types", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });

  // Its own TrustedScriptURL must still start the worker when our rewrite of it
  // is refused. The zone there stays the real one (docs/API.md, Known Limitations).
  for (const scheme of ["blob", "data"] as const) {
    test(`still starts its ${scheme}: module workers`, async ({ context, server }) => {
      const page = await context.newPage();
      await page.goto(`${server.origin}/trusted-types`);
      await expect
        .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
        .toBe(TOKYO);
      const started = await page.evaluate(async (scheme) => {
        const policy = (
          window as unknown as {
            trustedTypes: {
              createPolicy: (
                name: string,
                rules: { createScriptURL: (u: string) => string }
              ) => { createScriptURL: (u: string) => string };
            };
          }
        ).trustedTypes.createPolicy("page", { createScriptURL: (u) => u });
        const source = `postMessage("started")`;
        const url =
          scheme === "blob"
            ? URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
            : "data:text/javascript," + encodeURIComponent(source);
        const w = new Worker(policy.createScriptURL(url), { type: "module" });
        return new Promise<string>((resolve) => {
          w.onmessage = (e) => resolve(e.data as string);
          w.onerror = () => resolve("error");
        });
      }, scheme);
      expect(started).toBe("started");
    });
  }
});

test.describe("an AudioWorklet URL passed as an object", () => {
  test.beforeEach(async ({ extension }) => {
    await extension.setUpSpoof();
  });

  // The native method converts it, so a skipped object would load unpatched.
  for (const shape of ["String object", "toString", "changing toString", "URL"] as const) {
    test(`reads the spoofed zone (${shape})`, async ({ context, server }) => {
      const page = await context.newPage();
      await page.goto(`${server.origin}/blank`);
      await expect
        .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
        .toBe(TOKYO);
      const zone = await page.evaluate(async (shape) => {
        const source =
          `registerProcessor("p", class extends AudioWorkletProcessor {` +
          `constructor(){super();this.port.postMessage(` +
          `Intl.DateTimeFormat().resolvedOptions().timeZone)}process(){return false}});`;
        const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        let reads = 0;
        const argument = {
          "String object": new String(url),
          toString: { toString: () => url },
          // A second read names a module that doesn't exist.
          "changing toString": { toString: () => (reads++ ? "/missing.js" : url) },
          URL: new URL(url),
        }[shape];
        const ctx = new OfflineAudioContext(1, 128, 44100);
        await ctx.audioWorklet.addModule(argument as string);
        const node = new AudioWorkletNode(ctx, "p");
        return new Promise<string>((resolve) => {
          node.port.onmessage = (e) => resolve(e.data as string);
        });
      }, shape);
      expect(zone).toBe(TOKYO);
    });
  }
});
