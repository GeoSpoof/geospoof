/**
 * Page-side probes for the real-browser suite.
 *
 * Every exported function here is passed to `page.evaluate`, which sends its
 * source text to the browser. So each one must be self-contained: no imports,
 * no references to anything outside its own body. The checks are written from
 * first principles: they are the reads a fingerprinting script does, not a copy
 * of any particular test page.
 */
/* eslint-disable @typescript-eslint/unbound-method -- the probes detach native methods and call them with .call(), as fingerprinting scripts do */

/**
 * Where a probe runs: "top" is the window it's evaluated in, and
 * "sameOriginIframe" is a fresh same-origin iframe reached the way scripts
 * reach it (contentWindow). The parameters are typed `string` because
 * Playwright widens literal arguments.
 */
export type Realm = "top" | "sameOriginIframe";

type ProbeWindow = Window & typeof globalThis;

/**
 * How native-looking the overridden functions and their owners are. Run with
 * and without the extension; any difference is something a script can see.
 */
export async function shapeProbe(realm: string): Promise<Record<string, unknown>> {
  let w = window;
  if (realm === "sameOriginIframe") {
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    w = frame.contentWindow as ProbeWindow;
  }
  type AnyFn = (...args: unknown[]) => unknown;
  const realmToString = w.Function.prototype.toString;
  const topToString = Function.prototype.toString;

  const resolve = (p: string): unknown =>
    p
      .split(".")
      .reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), w);
  const getter = (p: string): unknown => {
    const i = p.lastIndexOf(".");
    const owner = resolve(p.slice(0, i));
    return owner == null ? undefined : Object.getOwnPropertyDescriptor(owner, p.slice(i + 1))?.get;
  };
  const descShape = (d: PropertyDescriptor | undefined): string =>
    d === undefined
      ? "absent"
      : [
          d.writable ? "w" : "",
          d.enumerable ? "e" : "",
          d.configurable ? "c" : "",
          d.get ? "g" : "",
          d.set ? "s" : "",
          ":" + typeof d.value,
        ].join("");
  const describe = (fn: unknown): unknown => {
    if (typeof fn !== "function") return typeof fn;
    let construct = "constructor";
    try {
      Reflect.construct(String, [], fn as new () => object);
    } catch (e) {
      construct = (e as Error).name;
    }
    return {
      toString: realmToString.call(fn),
      // A parent-realm toString on a child-realm function is the "borrow a
      // clean toString" trick, run the other way round.
      topRealmToString: topToString.call(fn),
      name: (fn as AnyFn).name,
      length: (fn as AnyFn).length,
      ownKeys: Reflect.ownKeys(fn).map(String),
      ownDescriptors: Reflect.ownKeys(fn).map((k) =>
        descShape(Object.getOwnPropertyDescriptor(fn, k))
      ),
      protoIsFunctionPrototype: Object.getPrototypeOf(fn) === w.Function.prototype,
      construct,
      toStringIsShared: (fn as { toString: unknown }).toString === realmToString,
    };
  };

  const fnPaths = [
    "Function.prototype.toString",
    "Date",
    "Date.now",
    "Date.parse",
    "Date.UTC",
    "Date.prototype.getTimezoneOffset",
    "Date.prototype.getHours",
    "Date.prototype.setHours",
    "Date.prototype.toString",
    "Date.prototype.toTimeString",
    "Date.prototype.toLocaleString",
    "Date.prototype.toLocaleDateString",
    "Date.prototype.toLocaleTimeString",
    "Intl.DateTimeFormat",
    "Intl.DateTimeFormat.prototype.resolvedOptions",
    "Intl.DateTimeFormat.prototype.formatToParts",
    "Intl.DateTimeFormat.supportedLocalesOf",
    "Geolocation.prototype.getCurrentPosition",
    "Geolocation.prototype.watchPosition",
    "Geolocation.prototype.clearWatch",
    "GeolocationCoordinates.prototype.toJSON",
    "GeolocationPosition.prototype.toJSON",
    "Permissions.prototype.query",
    "RTCPeerConnection",
    "RTCPeerConnection.prototype.getStats",
    "Worker",
    "SharedWorker",
    "Node.prototype.appendChild",
    "Node.prototype.insertBefore",
    "Node.prototype.replaceChild",
    "Element.prototype.append",
    "Element.prototype.prepend",
    "Element.prototype.replaceWith",
    "Element.prototype.insertAdjacentElement",
    "Element.prototype.insertAdjacentHTML",
    "Temporal.Now.timeZoneId",
    "Temporal.Now.plainDateTimeISO",
    "Temporal.Now.zonedDateTimeISO",
  ];
  const getterPaths = [
    "HTMLIFrameElement.prototype.contentWindow",
    "HTMLIFrameElement.prototype.contentDocument",
    "Document.prototype.lastModified",
    "Element.prototype.innerHTML",
    "GeolocationCoordinates.prototype.latitude",
    "GeolocationCoordinates.prototype.accuracy",
  ];
  const ownerPaths = [
    "Function.prototype",
    "Date",
    "Date.prototype",
    "Intl",
    "Intl.DateTimeFormat",
    "Intl.DateTimeFormat.prototype",
    "Geolocation.prototype",
    "GeolocationCoordinates.prototype",
    "GeolocationPosition.prototype",
    "Permissions.prototype",
    "RTCPeerConnection",
    "RTCPeerConnection.prototype",
    "HTMLIFrameElement.prototype",
    "Document.prototype",
    "Node.prototype",
    "Element.prototype",
    "Temporal",
    "Temporal.Now",
  ];

  const setter = (p: string): unknown => {
    const i = p.lastIndexOf(".");
    const owner = resolve(p.slice(0, i));
    return owner == null ? undefined : Object.getOwnPropertyDescriptor(owner, p.slice(i + 1))?.set;
  };
  const setterPaths = ["Element.prototype.innerHTML"];
  const out: Record<string, unknown> = {};
  for (const p of fnPaths) out[`fn ${p}`] = describe(resolve(p));
  for (const p of getterPaths) out[`get ${p}`] = describe(getter(p));
  for (const p of setterPaths) out[`set ${p}`] = describe(setter(p));
  if (realm === "sameOriginIframe") {
    // Patching the iframe must not move the TOP realm's functions onto the
    // iframe's Function.prototype: the [[Prototype]] of each, by name.
    const topProto = (p: string): string => {
      const f = p
        .split(".")
        .reduce<unknown>(
          (o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]),
          window
        );
      if (typeof f !== "function") return typeof f;
      const proto: unknown = Object.getPrototypeOf(f);
      if (proto === Function.prototype) return "Function.prototype";
      if (proto === w.Function.prototype) return "iframe Function.prototype";
      return "other";
    };
    out["top realm after iframe patch"] = fnPaths.map((p) => `${p}=${topProto(p)}`);
  }
  for (const p of ownerPaths) {
    const owner = resolve(p);
    out[`own ${p}`] =
      owner == null
        ? "absent"
        : Reflect.ownKeys(owner).map(
            (k) => `${String(k)}=${descShape(Object.getOwnPropertyDescriptor(owner, k))}`
          );
  }
  for (const k of [
    "Date",
    "Intl",
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "Worker",
    "SharedWorker",
    "Temporal",
  ]) {
    out[`window.${k}`] = descShape(Object.getOwnPropertyDescriptor(w, k));
  }
  // Anything a script added to the global object, in order.
  // Playwright's own tracing helper (`__playwright_*`) is left out.
  out["window own names"] = Object.getOwnPropertyNames(w).filter(
    (n) => !n.startsWith("__playwright")
  );

  // Brand checks and subclassing.
  const D = w.Date;
  const DTF = w.Intl.DateTimeFormat;
  class SubDate extends D {}
  class SubDTF extends DTF {}
  out["brand"] = {
    dateTag: Object.prototype.toString.call(new D()),
    dtfTag: Object.prototype.toString.call(new DTF()),
    dateCtor: D.prototype.constructor === D,
    dtfCtor: DTF.prototype.constructor === DTF,
    subDate:
      new SubDate() instanceof SubDate &&
      Object.getPrototypeOf(new SubDate()) === SubDate.prototype,
    subDTF: new SubDTF() instanceof SubDTF,
    rtcCtor:
      (w.RTCPeerConnection.prototype as object).constructor === (w.RTCPeerConnection as unknown),
    webkitRtcAlias:
      (w as unknown as { webkitRTCPeerConnection?: unknown }).webkitRTCPeerConnection ===
      w.RTCPeerConnection,
    workerCtor: (w.Worker.prototype as object).constructor === (w.Worker as unknown),
    sharedWorkerCtor:
      typeof w.SharedWorker === "function"
        ? (w.SharedWorker.prototype as object).constructor === (w.SharedWorker as unknown)
        : "absent",
    dateCalledAsFunction: typeof (D as unknown as () => unknown)(),
    dtfCalledAsFunction: Object.prototype.toString.call((DTF as unknown as () => unknown)()),
  };

  // Wrong-receiver calls: the error a native method throws, and whether the
  // stack names an extension.
  const wrongThis = async (p: string): Promise<unknown> => {
    const fn = resolve(p) as AnyFn | undefined;
    if (typeof fn !== "function") return "absent";
    try {
      const r: unknown = fn.call({});
      if (r instanceof w.Promise || r instanceof Promise) {
        await r;
        return "resolved";
      }
      return "returned";
    } catch (e) {
      const err = e as Error;
      return {
        name: err.name,
        message: err.message,
        extensionInStack: /chrome-extension:\/\//.test(String(err.stack)),
      };
    }
  };
  for (const p of [
    "Date.prototype.getTimezoneOffset",
    "Date.prototype.getHours",
    "Date.prototype.toString",
    "Intl.DateTimeFormat.prototype.resolvedOptions",
    "Intl.DateTimeFormat.prototype.formatToParts",
    "Geolocation.prototype.getCurrentPosition",
    "Permissions.prototype.query",
    "RTCPeerConnection.prototype.getStats",
  ]) {
    out[`wrongThis ${p}`] = await wrongThis(p);
  }
  // `new` on a method: natives aren't constructors.
  try {
    new (w.Date.prototype.getTimezoneOffset as unknown as new () => unknown)();
    out["new method"] = "constructed";
  } catch (e) {
    out["new method"] = {
      name: (e as Error).name,
      extensionInStack: /chrome-extension:\/\//.test(String((e as Error).stack)),
    };
  }
  return out;
}

/** The time zone as every main-realm API reports it, at fixed instants. */
export function valueProbe(args: { realm: string; zone: string }) {
  let w = window;
  if (args.realm === "sameOriginIframe") {
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    w = frame.contentWindow as ProbeWindow;
  }
  const temporal = (w as unknown as { Temporal?: { Now: { timeZoneId(): string } } }).Temporal;
  // 2024-01-15 12:00 UTC, which is 21:00 in Tokyo.
  const instant = new w.Date(w.Date.UTC(2024, 0, 15, 12, 0, 0));
  return {
    tz: new w.Intl.DateTimeFormat().resolvedOptions().timeZone,
    offsetJanuary: new w.Date(2024, 0, 15).getTimezoneOffset(),
    offsetJuly: new w.Date(2024, 6, 15).getTimezoneOffset(),
    toString: instant.toString(),
    toTimeString: instant.toTimeString(),
    hours: instant.getHours(),
    localConstructor: new w.Date(2024, 0, 15, 21, 0, 0).getTime(),
    localParse: w.Date.parse("2024-01-15T21:00:00"),
    toLocaleString: instant.toLocaleString("en-US"),
    toLocaleStringInZone: instant.toLocaleString("en-US", { timeZone: args.zone }),
    formatToParts: new w.Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23" })
      .formatToParts(instant)
      .find((p) => p.type === "hour")?.value,
    temporal: temporal ? temporal.Now.timeZoneId() : null,
  };
}

/**
 * Starts a dedicated worker (`kind`: "blob", "data", or "url" for a same-origin script) and returns
 * what it reports. Inline workers also report the shape of the overridden
 * functions in the worker's own global.
 */
export function workerProbe(args: { kind: string; realm: string }): Promise<unknown> {
  let w = window;
  if (args.realm === "sameOriginIframe") {
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    w = frame.contentWindow as ProbeWindow;
  }
  const code = `self.onmessage = () => {
    const T = self.Temporal;
    const ts = Function.prototype.toString;
    const d = (f) => typeof f === "function" ? {
      toString: ts.call(f), name: f.name, length: f.length,
      ownKeys: Reflect.ownKeys(f).map(String),
      hasPrototype: Object.prototype.hasOwnProperty.call(f, "prototype"),
    } : typeof f;
    postMessage({
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      offset: new Date(2024, 0, 15).getTimezoneOffset(),
      temporal: T ? T.Now.timeZoneId() : null,
      shape: {
        Date: d(Date),
        getTimezoneOffset: d(Date.prototype.getTimezoneOffset),
        DateTimeFormat: d(Intl.DateTimeFormat),
        resolvedOptions: d(Intl.DateTimeFormat.prototype.resolvedOptions),
        toString: d(ts),
        timeZoneId: T ? d(T.Now.timeZoneId) : null,
        selfOwnNames: Object.getOwnPropertyNames(self),
      },
    });
  };`;
  let url: string;
  if (args.kind === "blob") {
    url = w.URL.createObjectURL(new w.Blob([code], { type: "text/javascript" }));
  } else if (args.kind === "data") {
    url = "data:text/javascript," + encodeURIComponent(code);
  } else {
    url = "/worker.js";
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: "timeout" }), 8000);
    const worker = new w.Worker(url);
    worker.onmessage = (e: MessageEvent) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(e.data);
    };
    worker.onerror = (e) => {
      clearTimeout(timer);
      resolve({ error: String(e.message ?? "error") });
    };
    worker.postMessage(null);
  });
}

export function geolocationProbe(): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: "timeout" }), 8000);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        clearTimeout(timer);
        resolve({
          latitude: p.coords.latitude,
          longitude: p.coords.longitude,
          accuracy: p.coords.accuracy,
          positionTag: Object.prototype.toString.call(p),
          coordsTag: Object.prototype.toString.call(p.coords),
          positionIsInstance: p instanceof GeolocationPosition,
          coordsIsInstance: p.coords instanceof GeolocationCoordinates,
          coordsOwnKeys: Reflect.ownKeys(p.coords).map(String),
          coordsJsonKeys: Object.keys(p.coords.toJSON() as object),
          positionJsonKeys: Object.keys(p.toJSON() as object),
          timestampType: typeof p.timestamp,
        });
      },
      (e) => {
        clearTimeout(timer);
        resolve({ error: e.code, message: e.message });
      },
      { timeout: 7000 }
    );
  });
}

export async function permissionsProbe(): Promise<unknown> {
  const status = await navigator.permissions.query({ name: "geolocation" });
  return {
    state: status.state,
    tag: Object.prototype.toString.call(status),
    isInstance: status instanceof PermissionStatus,
  };
}

/**
 * Gathers ICE candidates for a data channel. The STUN server is a local
 * address nothing listens on, so the probe never reaches the network even
 * when protection is off.
 */
export async function webrtcProbe(): Promise<{
  candidates: string[];
  sdpCandidates: string[];
  statsAddresses: string[];
  isInstance: boolean;
  tag: string;
}> {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:3478" }] });
  const candidates: string[] = [];
  pc.onicecandidate = (e) => {
    if (e.candidate?.candidate) candidates.push(e.candidate.candidate);
  };
  pc.createDataChannel("probe");
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5000);
    const done = () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(timer);
        resolve();
      }
    };
    pc.onicegatheringstatechange = done;
    done();
  });
  const sdpCandidates = (pc.localDescription?.sdp ?? "")
    .split(/\r?\n/)
    .filter((l) => l.startsWith("a=candidate"));
  const statsAddresses: string[] = [];
  (await pc.getStats()).forEach((entry: { type?: string; address?: string; ip?: string }) => {
    if (entry.type === "local-candidate") {
      const address = entry.address ?? entry.ip;
      if (address) statsAddresses.push(address);
    }
  });
  const result = {
    candidates,
    sdpCandidates,
    statsAddresses,
    isInstance: pc instanceof RTCPeerConnection,
    tag: Object.prototype.toString.call(pc),
  };
  pc.close();
  return result;
}

/**
 * How every constructor GeoSpoof replaces behaves when a page constructs it:
 * subclassed, with another `new.target`, without `new` and with no arguments
 * (#311). Self-contained, because it is also serialised into iframes and inline
 * workers. Constructors the realm doesn't have are left out.
 */
export function constructorProbe(): Record<string, Record<string, string>> {
  type Ctor = new (...args: unknown[]) => object;
  const g = globalThis as unknown as Record<string, unknown>;
  const script = () => URL.createObjectURL(new Blob([""], { type: "text/javascript" }));
  const cases: Array<[label: string, path: string, args: () => unknown[]]> = [
    ["Worker blob:", "Worker", () => [script()]],
    ["Worker data:", "Worker", () => ["data:text/javascript,"]],
    ["Worker module", "Worker", () => [script(), { type: "module" }]],
    ["SharedWorker blob:", "SharedWorker", () => [script()]],
    ["SharedWorker data:", "SharedWorker", () => ["data:text/javascript,"]],
    ["Date", "Date", () => [0]],
    ["RTCPeerConnection", "RTCPeerConnection", () => []],
    ["DateTimeFormat", "Intl.DateTimeFormat", () => []],
    ["NumberFormat", "Intl.NumberFormat", () => []],
    ["Collator", "Intl.Collator", () => []],
    ["RelativeTimeFormat", "Intl.RelativeTimeFormat", () => []],
    ["ListFormat", "Intl.ListFormat", () => []],
    ["PluralRules", "Intl.PluralRules", () => []],
    ["DisplayNames", "Intl.DisplayNames", () => ["en", { type: "region" }]],
    ["Segmenter", "Intl.Segmenter", () => []],
    ["DurationFormat", "Intl.DurationFormat", () => []],
  ];
  if (typeof document !== "undefined") {
    cases.push(["Worker URL", "Worker", () => ["/worker.js"]]);
    cases.push(["SharedWorker URL", "SharedWorker", () => ["/worker.js"]]);
  }
  const dispose = (value: unknown) => {
    const v = value as { terminate?: () => void; close?: () => void } | undefined;
    v?.terminate?.();
    v?.close?.();
  };
  const attempt = (fn: () => unknown): string => {
    try {
      const value = fn();
      const tag = Object.prototype.toString.call(value);
      dispose(value);
      return `returned ${tag}`;
    } catch (e) {
      return `threw ${(e as Error).name}: ${(e as Error).message}`;
    }
  };
  const out: Record<string, Record<string, string>> = {};
  for (const [label, path, args] of cases) {
    const C = path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], g) as
      Ctor | undefined;
    if (typeof C !== "function") continue;
    out[label] = {
      subclass: attempt(() => {
        class Sub extends (C as Ctor) {
          field = 7;
          mine() {}
        }
        const x = new Sub(...args());
        const facts = [
          x instanceof Sub,
          x instanceof C,
          Object.getPrototypeOf(x) === Sub.prototype,
          typeof x.mine,
          x.field,
        ].join(" ");
        dispose(x);
        if (facts !== "true true true function 7") throw new Error(facts);
        return x;
      }),
      otherNewTarget: attempt(() => {
        class Other {}
        const x = Reflect.construct(C, args(), Other) as object;
        const same = Object.getPrototypeOf(x) === Other.prototype;
        if (!same) {
          dispose(x);
          throw new Error("prototype isn't new.target's");
        }
        return x;
      }),
      plain: attempt(() => {
        const x = new C(...args()) as { constructor: unknown };
        const facts = `${x instanceof C} ${x.constructor === C}`;
        dispose(x);
        if (facts !== "true true") throw new Error(facts);
        return x;
      }),
      withoutNew: attempt(() => (C as unknown as (...a: unknown[]) => unknown)(...args())),
      noArguments: attempt(() => new C()),
      // Called without `new` on an object that inherits from the prototype:
      // ECMA-402's legacy chaining for DateTimeFormat and NumberFormat.
      legacyCall: (() => {
        try {
          const proto = C.prototype as Record<string, unknown>;
          const o = Object.create(proto) as object;
          const r = (C as unknown as (...a: unknown[]) => unknown).call(o, ...args());
          const use = (key: string, ...a: unknown[]): string => {
            const fn = proto[key];
            if (typeof fn !== "function") return "-";
            try {
              (fn as (...x: unknown[]) => unknown).call(r, ...a);
              return "ok";
            } catch (e) {
              return (e as Error).name;
            }
          };
          const facts = [
            r === o,
            Object.getOwnPropertySymbols(o).length,
            Reflect.ownKeys(o).length,
            use("resolvedOptions"),
            use("formatToParts", 0),
          ].join(" ");
          dispose(r);
          return facts;
        } catch (e) {
          return `threw ${(e as Error).name}: ${(e as Error).message}`;
        }
      })(),
    };
  }
  return out;
}
