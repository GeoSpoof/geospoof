/**
 * A worker URL passed as an object is converted once. The native constructor
 * converts it itself, so an object whose second answer differs would start a
 * worker GeoSpoof never saw.
 */
import { test, expect, REAL_TZ, SPOOF } from "./fixtures";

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

test("workers started inside a worker are spoofed, module or classic", async ({
  context,
  server,
}) => {
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const zones = await page.evaluate(async () => {
    // Runs in the outer worker: starts the inner one and passes on what it read.
    const inner = (scheme: string, type: string) => `
      const source = "postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)";
      const url = ${JSON.stringify(scheme)} === "blob"
        ? URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
        : "data:text/javascript," + encodeURIComponent(source);
      const w = new Worker(url, { type: ${JSON.stringify(type)} });
      w.onmessage = (e) => postMessage(e.data);
      w.onerror = (e) => { e.preventDefault(); postMessage("inner error"); };`;
    const run = (outerType: WorkerType, scheme: string, innerType: string) =>
      new Promise<string>((resolve) => {
        const code = inner(scheme, innerType);
        const url =
          scheme === "blob"
            ? URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
            : "data:text/javascript," + encodeURIComponent(code);
        const w = new Worker(url, { type: outerType });
        w.onmessage = (e) => resolve(e.data as string);
        w.onerror = () => resolve("outer error");
      });
    const out: Record<string, string> = {};
    for (const outer of ["classic", "module"] as const) {
      for (const scheme of ["blob", "data"]) {
        for (const innerType of ["classic", "module"]) {
          out[`${scheme} ${innerType} in a ${outer} worker`] = await run(outer, scheme, innerType);
        }
      }
    }
    return out;
  });
  for (const [label, zone] of Object.entries(zones)) {
    expect.soft(zone, label).toBe(SPOOF.timezone.identifier);
  }
  expect(Object.keys(zones)).toHaveLength(8);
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

/**
 * How each worker construction ends, in the realm it runs in: "threw <error>",
 * "ran <zone>" (the zone the worker read, with `import.meta`'s type for the
 * type flip), or "error". A worker that started even though the constructor
 * threw is reported too ("started <zone>"). The options and `new.target` read
 * differently the second time, so a constructor that reads them twice, or
 * retries after the first failure, ends differently from the native one.
 * Self-contained: it is serialised into frames and workers.
 */
async function constructOnceProbe(): Promise<Record<string, string>> {
  const channelName = `gs-once-${Math.random()}`;
  const started: Record<string, string> = {};
  const channel = new BroadcastChannel(channelName);
  channel.onmessage = (e: MessageEvent<[string, string]>) => (started[e.data[0]] = e.data[1]);
  const zone = "Intl.DateTimeFormat().resolvedOptions().timeZone";
  const source = (label: string, type: string, shared: boolean) => {
    const report =
      `try { new BroadcastChannel(${JSON.stringify(channelName)})` +
      `.postMessage([${JSON.stringify(label)}, ${zone}]); } catch (e) {}`;
    const answer = type === "module" ? `[typeof import.meta, ${zone}].join(" ")` : zone;
    return shared
      ? `${report} onconnect = (e) => e.ports[0].postMessage(${answer});`
      : `${report} postMessage(${answer});`;
  };
  const urlFor = (scheme: string, code: string) =>
    scheme === "blob"
      ? URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
      : "data:text/javascript," + encodeURIComponent(code);
  const throwsOnce = (member: string, type: string) => {
    let reads = 0;
    const options = { type } as Record<string, unknown>;
    Object.defineProperty(options, member, {
      get: () => {
        if (reads++ === 0) throw new Error("once");
        return member === "type" ? type : undefined;
      },
    });
    return options;
  };
  // The engine reads new.target.prototype once to construct; a second read throws.
  const prototypeReadTwiceThrows = () => {
    let reads = 0;
    return new Proxy(function () {}, {
      get(target, key, receiver) {
        if (key === "prototype" && reads++ === 1) throw new Error("second read");
        return Reflect.get(target, key, receiver) as unknown;
      },
    }) as unknown as new () => object;
  };
  const typeFlips = () => {
    let reads = 0;
    return {
      get type() {
        return reads++ === 0 ? "module" : "classic";
      },
    };
  };
  type Case = [
    label: string,
    scheme: string,
    type: string,
    shared: boolean,
    make: (u: string) => unknown,
  ];
  const cases: Case[] = [];
  for (const scheme of ["blob", "data"]) {
    for (const type of ["classic", "module"]) {
      cases.push([
        `${scheme} ${type} control`,
        scheme,
        type,
        false,
        (u: string) => new Worker(u, { type: type as WorkerType }),
      ]);
      for (const member of ["credentials", "name", "type"]) {
        cases.push([
          `${scheme} ${type} ${member} throws once`,
          scheme,
          type,
          false,
          (u: string) => new Worker(u, throwsOnce(member, type)),
        ]);
      }
      cases.push([
        `${scheme} ${type} prototype read twice`,
        scheme,
        type,
        false,
        (u: string) =>
          Reflect.construct(Worker, [u, { type: type as WorkerType }], prototypeReadTwiceThrows()),
      ]);
    }
    cases.push([
      `${scheme} type flips`,
      scheme,
      "module",
      false,
      (u: string) => new Worker(u, typeFlips()),
    ]);
    if (typeof SharedWorker === "function") {
      cases.push([
        `${scheme} SharedWorker name throws once`,
        scheme,
        "classic",
        true,
        (u: string) => new SharedWorker(u, throwsOnce("name", "classic")),
      ]);
      cases.push([
        `${scheme} SharedWorker prototype read twice`,
        scheme,
        "classic",
        true,
        (u: string) => Reflect.construct(SharedWorker, [u, {}], prototypeReadTwiceThrows()),
      ]);
    }
  }
  const out: Record<string, string> = {};
  for (const [label, scheme, type, shared, make] of cases) {
    const url = urlFor(scheme, source(label, type, shared));
    let worker: Worker | SharedWorker;
    try {
      worker = make(url) as Worker | SharedWorker;
    } catch (e) {
      out[label] = `threw ${(e as Error).name}: ${(e as Error).message}`;
      continue;
    }
    // Through the natives: with another new.target the instance has neither
    // Worker's methods nor its event handler properties.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the instance
    const listen = EventTarget.prototype.addEventListener;
    out[label] = await new Promise<string>((resolve) => {
      const port = shared
        ? (Object.getOwnPropertyDescriptor(SharedWorker.prototype, "port")!.get!.call(
            worker
          ) as MessagePort)
        : worker;
      listen.call(port, "message", (e) => resolve(`ran ${(e as MessageEvent<string>).data}`));
      if (shared) (port as MessagePort).start();
      listen.call(worker, "error", (e) => {
        // Kept here: inside a worker it would also reach the outer worker's page.
        e.preventDefault();
        resolve("error");
      });
      setTimeout(() => resolve("no answer"), 5000);
    });
    if (!shared) Worker.prototype.terminate.call(worker);
  }
  await new Promise((r) => setTimeout(r, 500));
  channel.close();
  for (const label of Object.keys(out)) {
    if (out[label].startsWith("threw") && started[label])
      out[label] += `, but started ${started[label]}`;
  }
  return out;
}

const ONCE_REALMS = ["top", "same-origin frame", "worker"] as const;

for (const realm of ONCE_REALMS) {
  test(`worker options and new.target are read once (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    test.setTimeout(120_000);
    const run = (page: import("@playwright/test").Page) =>
      page.evaluate(
        async ([realm, source]) => {
          if (realm === "top")
            return ((0, eval)(`(${source})`) as () => Promise<Record<string, string>>)();
          if (realm === "same-origin frame") {
            const frame = document.createElement("iframe");
            document.body.appendChild(frame);
            const win = frame.contentWindow as unknown as typeof globalThis;
            return (win.eval(`(${source})`) as () => Promise<Record<string, string>>)();
          }
          const code = `(${source})().then(postMessage)`;
          const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
          return new Promise<Record<string, string>>((resolve) => {
            w.onmessage = (e: MessageEvent<Record<string, string>>) => resolve(e.data);
            w.onerror = (e) => resolve({ outer: `error ${e.message}` });
          });
        },
        [realm, constructOnceProbe.toString()] as const
      );
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const expected = await run(native);
    const actual = await run(page);
    await native.close();
    // What the native constructor does, with the spoofed zone wherever a worker ran.
    const spoofed = Object.fromEntries(
      Object.entries(expected).map(([label, outcome]) => [
        label,
        outcome.replaceAll(REAL_TZ, SPOOF.timezone.identifier),
      ])
    );
    expect(Object.keys(expected).length).toBeGreaterThan(10);
    expect(actual).toEqual(spoofed);
  });
}

/** Run a self-contained probe in the top window, a same-origin frame, or a blob: worker. */
function runInRealm<T>(
  page: import("@playwright/test").Page,
  realm: (typeof ONCE_REALMS)[number],
  probe: () => Promise<T>
): Promise<T> {
  return page.evaluate(
    async ([realm, source]) => {
      if (realm === "top") return ((0, eval)(`(${source})`) as () => Promise<T>)();
      if (realm === "same-origin frame") {
        const frame = document.createElement("iframe");
        document.body.appendChild(frame);
        const win = frame.contentWindow as unknown as typeof globalThis;
        return (win.eval(`(${source})`) as () => Promise<T>)();
      }
      const code = `(${source})().then(postMessage)`;
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      return new Promise<T>((resolve) => {
        w.onmessage = (e: MessageEvent<T>) => resolve(e.data);
        w.onerror = (e) => resolve({ outer: `error ${e.message}` } as T);
      });
    },
    [realm, probe.toString()] as const
  );
}

/**
 * The zone each inline worker reads, for `data:` and `blob:` URLs written the
 * ways the browser parses and decodes but a simpler reading gets wrong ("ran
 * <zone>", "error", or "threw <error>"). Self-contained: serialised into
 * frames and workers.
 */
async function inlineUrlProbe(): Promise<Record<string, string>> {
  const zone = "Intl.DateTimeFormat().resolvedOptions().timeZone";
  const src = `postMessage(${zone})`;
  const sharedSrc = `onconnect = (e) => e.ports[0].postMessage(${zone})`;
  const b64 = (code: string) => btoa(code);
  const urls = (code: string): Record<string, string> => {
    const plain = "data:text/javascript," + encodeURIComponent(code);
    const base64 = b64(code);
    const blob = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    return {
      "data: plain": plain,
      "data: lone %": plain + "//%",
      "data: percent-encoded base64":
        "data:text/javascript;base64,%" + base64.charCodeAt(0).toString(16) + base64.slice(1),
      "data: upper-case BASE64": "data:text/javascript;BASE64," + base64,
      "data: fragment": plain + "#x",
      "data: base64 and a fragment": "data:text/javascript;base64," + base64 + "#x",
      "data: leading space": " " + plain,
      "data: upper-case scheme": "DATA" + plain.slice(4),
      "data: invalid base64": "data:text/javascript;base64,@@",
      "blob: upper-case scheme": "BLOB" + blob.slice(4),
      "blob: fragment": blob + "#x",
    };
  };
  const wait = (w: Worker | SharedWorker, port: MessagePort | null) =>
    new Promise<string>((resolve) => {
      const target = port ?? (w as Worker);
      target.onmessage = (e: MessageEvent<string>) => resolve(`ran ${e.data}`);
      w.onerror = (e) => {
        e.preventDefault();
        resolve("error");
      };
      if (port) port.start();
      setTimeout(() => resolve("no answer"), 5000);
    });
  const out: Record<string, string> = {};
  for (const type of ["classic", "module"] as const) {
    for (const [label, url] of Object.entries(urls(src))) {
      try {
        const w = new Worker(url, { type });
        out[`Worker ${type} ${label}`] = await wait(w, null);
        w.terminate();
      } catch (e) {
        out[`Worker ${type} ${label}`] = `threw ${(e as Error).name}`;
      }
    }
  }
  if ("SharedWorker" in globalThis) {
    const shared = urls(sharedSrc);
    for (const label of ["data: lone %", "data: upper-case BASE64", "data: leading space"]) {
      try {
        const name = `probe ${label} ${Math.random()}`;
        const w = new SharedWorker(shared[label], { name });
        out[`SharedWorker ${label}`] = await wait(w, w.port);
      } catch (e) {
        out[`SharedWorker ${label}`] = `threw ${(e as Error).name}`;
      }
    }
  }
  return out;
}

for (const realm of ONCE_REALMS) {
  test(`inline worker URLs are read as the browser parses and decodes them (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    test.setTimeout(120_000);
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const expected = await runInRealm(native, realm, inlineUrlProbe);
    const actual = await runInRealm(page, realm, inlineUrlProbe);
    await native.close();
    // What the native constructor does, with the spoofed zone wherever a worker ran.
    const spoofed = Object.fromEntries(
      Object.entries(expected).map(([label, outcome]) => [
        label,
        outcome.replaceAll(REAL_TZ, SPOOF.timezone.identifier),
      ])
    );
    expect(Object.keys(expected).length).toBeGreaterThan(20);
    expect(expected["Worker classic data: lone %"]).toBe(`ran ${REAL_TZ}`);
    expect(expected["Worker classic data: invalid base64"]).toBe("error");
    expect(actual).toEqual(spoofed);
  });
}

/**
 * The zone each worker and worklet reads when its URL is relative and the
 * document's base URL is a `blob:` URL the page made, including a base an
 * option getter sets while the browser reads the options ("ran <zone>",
 * "error", "no answer", or "threw <error>"). Self-contained: serialised into
 * frames.
 */
async function baseUrlProbe(): Promise<Record<string, string>> {
  const zone = "Intl.DateTimeFormat().resolvedOptions().timeZone";
  const make = (code: string) => URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const dedicated = make(`postMessage(${zone})`);
  const shared = make(`onconnect = (e) => e.ports[0].postMessage(${zone})`);
  const processor = make(
    `registerProcessor("p", class extends AudioWorkletProcessor { constructor() { super(); this.port.postMessage(${zone}); } process() { return false; } });`
  );
  const wait = (w: Worker | SharedWorker, port: MessagePort | null) =>
    new Promise<string>((resolve) => {
      const target = port ?? (w as Worker);
      target.onmessage = (e: MessageEvent<string>) => resolve(`ran ${e.data}`);
      w.onerror = (e) => {
        e.preventDefault();
        resolve("error");
      };
      if (port) port.start();
      setTimeout(() => resolve("no answer"), 5000);
    });
  // A TrustedScriptURL (an object) or a string.
  type ScriptUrl = string | object;
  const worker = async (url: ScriptUrl, options?: WorkerOptions) => {
    const w = new Worker(url as string, options);
    const outcome = await wait(w, null);
    w.terminate();
    return outcome;
  };
  const sharedWorker = (url: ScriptUrl, options: object) => {
    const w = new SharedWorker(url as string, options);
    return wait(w, w.port);
  };
  // A TrustedScriptURL needs no trusted-types directive to be made.
  const policy = (
    globalThis as unknown as {
      trustedTypes: {
        createPolicy: (
          name: string,
          rules: { createScriptURL: (u: string) => string }
        ) => { createScriptURL: (u: string) => object };
      };
    }
  ).trustedTypes.createPolicy(`base ${Math.random()}`, { createScriptURL: (u) => u });
  const addModule = async (url: string, options?: WorkletOptions) => {
    const context = new OfflineAudioContext(1, 128, 44100);
    await context.audioWorklet.addModule(url, options);
    const node = new AudioWorkletNode(context, "p");
    return new Promise<string>((resolve) => {
      node.port.onmessage = (e: MessageEvent<string>) => resolve(`ran ${e.data}`);
      setTimeout(() => resolve("no answer"), 5000);
    });
  };
  const out: Record<string, string> = {};
  const run = async (label: string, start: () => Promise<string>) => {
    try {
      out[label] = await start();
    } catch (e) {
      out[label] = `threw ${(e as Error).name}`;
    }
  };
  const base = document.createElement("base");
  document.head.appendChild(base);
  base.href = dedicated;
  await run("Worker classic #x", () => worker("#x"));
  await run("Worker classic ' #x'", () => worker(" #x"));
  await run("Worker module #x", () => worker("#x", { type: "module" }));
  await run("Worker classic TrustedScriptURL #x", () => worker(policy.createScriptURL("#x")));
  base.href = shared;
  await run("SharedWorker #x", () => sharedWorker("#x", { name: `base ${Math.random()}` }));
  base.href = processor;
  await run("addModule #x", () => addModule("#x"));
  // The browser parses the URL after it has read the options.
  base.removeAttribute("href");
  await run("Worker classic #x, base set by an option getter", () =>
    worker("#x", {
      get credentials() {
        base.href = dedicated;
        return undefined;
      },
    })
  );
  base.removeAttribute("href");
  await run("addModule #x, base set by an option getter", () =>
    addModule("#x", {
      get credentials() {
        base.href = processor;
        return undefined;
      },
    })
  );
  // Chromium reads two more SharedWorker members, which GeoSpoof leaves to it.
  base.removeAttribute("href");
  await run("SharedWorker #x, base set by an extendedLifetime getter", () =>
    sharedWorker("#x", {
      name: `base ${Math.random()}`,
      get extendedLifetime() {
        base.href = shared;
        return undefined;
      },
    })
  );
  base.removeAttribute("href");
  await run("SharedWorker TrustedScriptURL #x, base set by an extendedLifetime getter", () =>
    sharedWorker(policy.createScriptURL("#x"), {
      name: `base ${Math.random()}`,
      get extendedLifetime() {
        base.href = shared;
        return undefined;
      },
    })
  );
  base.removeAttribute("href");
  await run("SharedWorker TrustedScriptURL #x, base set by a sameSiteCookies getter", () =>
    sharedWorker(policy.createScriptURL("#x"), {
      name: `base ${Math.random()}`,
      get sameSiteCookies() {
        base.href = shared;
        return undefined;
      },
    })
  );
  base.remove();
  return out;
}

for (const realm of ["top", "same-origin frame"] as const) {
  test(`worker and worklet URLs are parsed against the document's base URL (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    test.setTimeout(120_000);
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const expected = await runInRealm(native, realm, baseUrlProbe);
    const actual = await runInRealm(page, realm, baseUrlProbe);
    await native.close();
    expect(expected["Worker classic #x"]).toBe(`ran ${REAL_TZ}`);
    expect(expected["addModule #x, base set by an option getter"]).toBe(`ran ${REAL_TZ}`);
    // An unknown member's getter runs inside the native, after GeoSpoof has
    // read the base: the worker then starts from the URL as it was, a string
    // or a TrustedScriptURL, and fails to load, rather than from a base the
    // getter chose.
    const late = [
      "SharedWorker #x, base set by an extendedLifetime getter",
      "SharedWorker TrustedScriptURL #x, base set by an extendedLifetime getter",
      "SharedWorker TrustedScriptURL #x, base set by a sameSiteCookies getter",
    ];
    const expectedLate = late.map((label) => expected[label]);
    const actualLate = late.map((label) => actual[label]);
    for (const label of late) {
      delete expected[label];
      delete actual[label];
    }
    const spoofed = Object.fromEntries(
      Object.entries(expected).map(([label, outcome]) => [
        label,
        outcome.replaceAll(REAL_TZ, SPOOF.timezone.identifier),
      ])
    );
    expect(actual).toEqual(spoofed);
    expect(expectedLate).toEqual(late.map(() => `ran ${REAL_TZ}`));
    expect(actualLate).toEqual(late.map(() => "error"));
  });
}

/**
 * The zone each inline module SharedWorker reads ("ran <module?> <zone>",
 * "error", "no answer", or "threw <error>"), with a classic one beside them.
 * The module source uses `import.meta`, which only a module parses. Also
 * whether a second construction from the same URL and name reaches the first
 * worker ("connection <n>"). Self-contained: serialised into frames.
 */
async function moduleSharedWorkerProbe(): Promise<Record<string, string>> {
  const zone = "Intl.DateTimeFormat().resolvedOptions().timeZone";
  const moduleSrc = `onconnect = (e) => e.ports[0].postMessage([typeof import.meta, ${zone}].join(" "))`;
  const classicSrc = `onconnect = (e) => e.ports[0].postMessage(${zone})`;
  const countingSrc = `let n = 0; onconnect = (e) => e.ports[0].postMessage("connection " + ++n)`;
  const blob = (code: string, type = "text/javascript") =>
    URL.createObjectURL(new Blob([code], { type }));
  const data = (code: string) => "data:text/javascript," + encodeURIComponent(code);
  const start = (url: string, options: WorkerOptions) =>
    new Promise<string>((resolve) => {
      const w = new SharedWorker(url, options);
      w.port.onmessage = (e: MessageEvent<string>) => resolve(`ran ${e.data}`);
      w.onerror = (e) => {
        e.preventDefault();
        resolve("error");
      };
      w.port.start();
      setTimeout(() => resolve("no answer"), 5000);
    });
  const out: Record<string, string> = {};
  const run = async (label: string, url: string, options: WorkerOptions) => {
    try {
      out[label] = await start(url, { name: `${label} ${Math.random()}`, ...options });
    } catch (e) {
      out[label] = `threw ${(e as Error).name}`;
    }
  };
  const module = { type: "module" } as const;
  await run("classic blob:", blob(classicSrc), {});
  await run("module blob:", blob(moduleSrc), module);
  await run(
    "module blob:, upper-case scheme and a fragment",
    `BLOB${blob(moduleSrc).slice(4)}#x`,
    module
  );
  await run("module blob:, text/plain", blob(moduleSrc, "text/plain"), module);
  await run("module data:", data(moduleSrc), module);
  await run("module data:, base64", "data:text/javascript;base64," + btoa(moduleSrc), module);
  await run("module data:, text/plain", "data:text/plain," + encodeURIComponent(moduleSrc), module);
  // A data: module reached twice: the same URL and name connect to one worker.
  const twice = data(countingSrc + "//" + Math.random());
  const name = `twice ${Math.random()}`;
  out["module data:, first construction"] = await start(twice, { type: "module", name });
  out["module data:, second construction"] = await start(twice, { type: "module", name });
  return out;
}

for (const realm of ["top", "same-origin frame"] as const) {
  test(`inline module SharedWorkers are spoofed (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    test.setTimeout(120_000);
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    await expect
      .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
      .toBe(SPOOF.timezone.identifier);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const expected = await runInRealm(native, realm, moduleSharedWorkerProbe);
    const actual = await runInRealm(page, realm, moduleSharedWorkerProbe);
    await native.close();
    // A module the browser refuses fires `error`, or, in a frame, sometimes
    // nothing within the wait: either way it didn't run.
    const ranOrNot = (outcomes: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(outcomes).map(([label, outcome]) => [
          label,
          outcome.startsWith("ran ") ? outcome : "didn't run",
        ])
      );
    expect(expected["module blob:"]).toBe(`ran object ${REAL_TZ}`);
    expect(ranOrNot(expected)["module data:, text/plain"]).toBe("didn't run");
    expect(expected["module data:, second construction"]).toBe("ran connection 2");
    const spoofed = Object.fromEntries(
      Object.entries(ranOrNot(expected)).map(([label, outcome]) => [
        label,
        outcome.replaceAll(REAL_TZ, SPOOF.timezone.identifier),
      ])
    );
    expect(ranOrNot(actual)).toEqual(spoofed);
  });
}

/**
 * What the browser reads from a worker's options and new.target: the members
 * of the options object it reads, in order, for `blob:` and URL-based Worker
 * and SharedWorker; and the prototype of an instance made with a `new.target`
 * whose `prototype` has no prototype, isn't an object, or is a subclass's.
 * Self-contained: serialised into frames and workers.
 */
function optionsReadProbe(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const blobUrl = URL.createObjectURL(new Blob(["0"], { type: "text/javascript" }));
  const urls = { blob: blobUrl, "URL-based": "/blank?worker" };
  const logged = () => {
    const log: string[] = [];
    const options = new Proxy(
      {},
      {
        get(_target, key) {
          log.push(String(key));
          return undefined;
        },
      }
    );
    return { log, options };
  };
  for (const [kind, url] of Object.entries(urls)) {
    const ctors: Array<[string, unknown]> = [
      ["Worker", Worker],
      ["SharedWorker", typeof SharedWorker === "function" ? SharedWorker : null],
    ];
    for (const [name, Ctor] of ctors) {
      if (!Ctor) continue;
      const { log, options } = logged();
      try {
        const w = new (Ctor as new (u: string, o: unknown) => Worker)(url, options);
        w.onerror = (e) => e.preventDefault();
        if (name === "Worker") w.terminate();
        out[`${name} ${kind} reads`] = log.join(",");
      } catch (e) {
        out[`${name} ${kind} reads`] = `threw ${(e as Error).name}: ${log.join(",")}`;
      }
    }
  }
  if (typeof SharedWorker === "function") {
    // The receiver an inherited member's getter sees (Chromium reads members
    // GeoSpoof doesn't know).
    const seen: string[] = [];
    const options: object = Object.create({
      get extendedLifetime() {
        seen.push(this === options ? "the options" : "another object");
        return undefined;
      },
      get sameSiteCookies() {
        seen.push(this === options ? "the options" : "another object");
        return undefined;
      },
    }) as object;
    try {
      new SharedWorker(blobUrl, options);
      out["SharedWorker inherited getters see"] = seen.join(",");
    } catch (e) {
      out["SharedWorker inherited getters see"] = `threw ${(e as Error).name}`;
    }
  }
  const prototypeOf = (label: string, proto: unknown) => {
    const F = function () {} as unknown as new () => object;
    (F as unknown as { prototype: unknown }).prototype = proto;
    let instance: object;
    try {
      instance = Reflect.construct(Worker, [blobUrl], F);
    } catch (e) {
      out[label] = `threw ${(e as Error).name}`;
      return;
    }
    const got = Object.getPrototypeOf(instance) as unknown;
    out[label] =
      got === proto ? "F.prototype" : got === Worker.prototype ? "Worker.prototype" : "other";
    Worker.prototype.terminate.call(instance);
  };
  prototypeOf("new.target.prototype without a prototype", Object.create(null));
  prototypeOf("new.target.prototype a number", 5);
  prototypeOf("new.target.prototype a subclass's", Object.create(Worker.prototype));
  return Promise.resolve(out);
}

for (const realm of ONCE_REALMS) {
  test(`worker options and new.target are read as natively (${realm})`, async ({
    context,
    reference,
    server,
  }) => {
    const page = await context.newPage();
    await page.goto(`${server.origin}/blank`);
    const native = await reference.newPage();
    await native.goto(`${server.origin}/blank`);
    const expected = await runInRealm(native, realm, optionsReadProbe);
    const actual = await runInRealm(page, realm, optionsReadProbe);
    await native.close();
    expect(expected["Worker blob reads"]).toContain("credentials,name,type");
    expect(actual).toEqual(expected);
  });
}

test("importScripts converts each argument once", async ({ context, reference, server }) => {
  const probe = async () => {
    const empty = URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
    let conversions = 0;
    const once = {
      toString() {
        if (conversions++ === 0) throw new Error("first conversion");
        return empty;
      },
    };
    let outcome: string;
    try {
      (self as unknown as { importScripts: (url: unknown) => void }).importScripts(once);
      outcome = "imported";
    } catch (e) {
      outcome = `threw ${(e as Error).message}`;
    }
    return Promise.resolve({ outcome, conversions: String(conversions) });
  };
  const run = (page: import("@playwright/test").Page) =>
    page.evaluate((source) => {
      const code = `(${source})().then(postMessage)`;
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      return new Promise<Record<string, string>>((resolve) => {
        w.onmessage = (e: MessageEvent<Record<string, string>>) => resolve(e.data);
      });
    }, probe.toString());
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  const native = await reference.newPage();
  await native.goto(`${server.origin}/blank`);
  const expected = await run(native);
  await native.close();
  expect(expected).toEqual({ outcome: "threw first conversion", conversions: "1" });
  expect(await run(page)).toEqual(expected);
});

/**
 * Workers a worker starts from URLs it didn't make, or from `data:` URLs after
 * its own code replaced built-ins, and `data:` module workers whose URL is
 * near the length limit. Each case runs in a fresh parent worker (a classic
 * `blob:` one, or a `data:` module one) and reports "ran <zone>", "error" or
 * "threw <error>". Self-contained: serialised into the page.
 */
async function nestedReachProbe(): Promise<Record<string, string>> {
  const zone = "Intl.DateTimeFormat().resolvedOptions().timeZone";
  const child = `postMessage(${zone})`;
  const pageBlob = URL.createObjectURL(new Blob([child], { type: "text/javascript" }));
  const dataModule = "data:text/javascript," + encodeURIComponent(child);
  const longDataModule = dataModule + "//" + "a".repeat(1_990_000);
  const parentSource = (setup: string, url: string, type: string) =>
    `${setup};
    try {
      const w = new Worker(${JSON.stringify(url)}, { type: ${JSON.stringify(type)} });
      w.onmessage = (e) => postMessage("ran " + e.data);
      w.onerror = (e) => { e.preventDefault(); postMessage("error"); };
    } catch (e) { postMessage("threw " + e.name); }`;
  const replacements: Record<string, string> = {
    "encodeURIComponent replaced": `self.encodeURIComponent = () => ""`,
    "URL replaced": `self.URL = function () { throw new Error("replaced"); }`,
    "String.prototype.indexOf replaced": `const io = String.prototype.indexOf;
      String.prototype.indexOf = function (s, i) { return s === "," ? -1 : io.call(this, s, i); }`,
  };
  type Case = [label: string, setup: string, url: string, type: string];
  const cases: Case[] = [
    ["page-made blob: classic", "", pageBlob, "classic"],
    ["page-made blob: module", "", pageBlob, "module"],
  ];
  for (const [label, setup] of Object.entries(replacements)) {
    cases.push([`data: module, ${label}`, setup, dataModule, "module"]);
    cases.push([`data: classic, ${label}`, setup, dataModule, "classic"]);
  }
  const run = (url: string, options?: WorkerOptions) =>
    new Promise<string>((resolve) => {
      let w: Worker;
      try {
        w = new Worker(url, options);
      } catch (e) {
        resolve(`threw ${(e as Error).name}`);
        return;
      }
      w.onmessage = (e: MessageEvent<string>) => {
        resolve(e.data);
        w.terminate();
      };
      w.onerror = (e) => {
        e.preventDefault();
        resolve("parent error");
      };
      setTimeout(() => resolve("no answer"), 8000);
    });
  const out: Record<string, string> = {};
  for (const [label, setup, url, type] of cases) {
    const source = parentSource(setup, url, type);
    out[`in a blob: worker, ${label}`] = await run(
      URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
    );
    out[`in a data: module worker, ${label}`] = await run(
      "data:text/javascript," + encodeURIComponent(source),
      { type: "module" }
    );
  }
  out["in a blob: worker, a data: module near the length limit"] = await run(
    URL.createObjectURL(
      new Blob([parentSource("", longDataModule, "module")], { type: "text/javascript" })
    )
  );
  out["a data: module near the length limit"] = await run(longDataModule, { type: "module" });
  return out;
}

test("workers started inside a worker are spoofed whoever made their URL, and long data: modules load", async ({
  context,
  reference,
  server,
}) => {
  test.setTimeout(180_000);
  const run = (page: import("@playwright/test").Page) =>
    page.evaluate(
      (source) => ((0, eval)(`(${source})`) as () => Promise<Record<string, string>>)(),
      nestedReachProbe.toString()
    );
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const native = await reference.newPage();
  await native.goto(`${server.origin}/blank`);
  const expected = await run(native);
  await native.close();
  expect(expected["in a blob: worker, page-made blob: module"]).toBe(`ran ${REAL_TZ}`);
  expect(expected["a data: module near the length limit"]).toBe(REAL_TZ);
  const actual = await run(page);
  expect(actual).toEqual(
    Object.fromEntries(
      Object.entries(expected).map(([label, outcome]) => [
        label,
        outcome.replaceAll(REAL_TZ, SPOOF.timezone.identifier),
      ])
    )
  );
});

test("a URL whose conversion throws leaves the stack the native leaves", async ({
  context,
  reference,
  server,
}) => {
  // Each error's stack, as lines: the frames between the page's toString and
  // the page's call are the browser's own, so their number must match.
  const stacks = (page: import("@playwright/test").Page) =>
    page.evaluate(async () => {
      const bad = () => ({
        toString() {
          throw new Error("x");
        },
      });
      const lines = (e: unknown) => String((e as Error).stack).split("\n").length;
      const out: Record<string, number | string> = {};
      try {
        new Worker(bad() as unknown as string);
        out.worker = "no throw";
      } catch (e) {
        out.worker = lines(e);
      }
      try {
        new SharedWorker(bad() as unknown as string);
        out.sharedWorker = "no throw";
      } catch (e) {
        out.sharedWorker = lines(e);
      }
      const ctx = new OfflineAudioContext(1, 128, 44100);
      out.addModule = await ctx.audioWorklet.addModule(bad() as unknown as string).then(
        () => "resolved",
        (e: unknown) => lines(e)
      );
      // An option getter that throws: one GeoSpoof reads, and (Chromium's
      // SharedWorker) one the browser reads through GeoSpoof's copy.
      const blob = URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
      const throwing = (key: string) =>
        Object.defineProperty({}, key, {
          get() {
            throw new Error("x");
          },
        });
      try {
        new Worker(blob, throwing("name"));
        out.workerOption = "no throw";
      } catch (e) {
        out.workerOption = lines(e);
      }
      try {
        new SharedWorker(blob, throwing("extendedLifetime"));
        out.sharedWorkerUnknownOption = "no throw";
      } catch (e) {
        out.sharedWorkerUnknownOption = lines(e);
      }
      out.addModuleOption = await ctx.audioWorklet
        .addModule(blob, throwing("credentials") as WorkletOptions)
        .then(
          () => "resolved",
          (e: unknown) => lines(e)
        );
      // Inside a worker, GeoSpoof's own frame shows in the stack (docs/API.md); the
      // String built-in's must not.
      const code = `const frame = (e) => /\\bat String \\(/.test(String(e.stack)) ? "String frame" : "no String frame";
        const bad = () => ({ toString() { throw new Error("x"); } });
        const out = [];
        try { new Worker(bad()); out.push("no throw"); } catch (e) { out.push(frame(e)); }
        try { importScripts(bad()); out.push("no throw"); } catch (e) { out.push(frame(e)); }
        try { new Worker(URL.createObjectURL(new Blob([""])), { name: bad() }); out.push("no throw"); }
        catch (e) { out.push(frame(e)); }
        postMessage(out.join(", "));`;
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      out.nestedWorker = await new Promise<number | string>((r) => {
        w.onmessage = (e: MessageEvent<number | string>) => r(e.data);
        w.onerror = () => r("error");
      });
      return out;
    });
  const page = await context.newPage();
  await page.goto(`${server.origin}/blank`);
  await expect
    .poll(() => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone))
    .toBe(SPOOF.timezone.identifier);
  const native = await reference.newPage();
  await native.goto(`${server.origin}/blank`);
  const expected = await stacks(native);
  await native.close();
  expect(await stacks(page)).toEqual(expected);
});
