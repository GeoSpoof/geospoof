/**
 * Opaque frames (issue #295), page side: which frames the scripts leave to
 * the parent, which frames a top-scoped seed reaches, the seed listener, and
 * geolocation where the browser would refuse it.
 */
import { describe, test, expect, vi, beforeEach } from "vitest";
import { isParentPatchedFrame } from "@/content/frame-guard";
import {
  geolocationBlockedByPolicy,
  hasOpaqueOrigin,
  isPageAuthoredOpaqueDocument,
  seedScopeApplies,
  topScopedSeedApplies,
} from "@/content/injected/frame-context";
import { presetChannel, SEED_EVENT } from "../../helpers/channel";

const SECURITY_ERROR = () => {
  throw new DOMException("Blocked a frame", "SecurityError");
};

interface FakeWindowOptions {
  protocol?: string;
  href?: string;
  parentReadable?: boolean;
  topReadable?: boolean;
  isTop?: boolean;
  ancestors?: string[] | null;
  origin?: string;
}

/** A frame window whose parent and top windows throw on `location` reads when cross-origin. */
function fakeWindow(o: FakeWindowOptions): Window {
  const readable = (ok: boolean) =>
    ({
      get location() {
        if (!ok) SECURITY_ERROR();
        return { href: "https://a.example/", origin: "https://a.example" };
      },
    }) as unknown as Window;
  const top = readable(o.topReadable ?? true);
  const list = o.ancestors ?? null;
  const location = {
    protocol: o.protocol ?? "about:",
    href: o.href ?? `${o.protocol ?? "about:"}blank`,
    ancestorOrigins:
      list === null ? undefined : { length: list.length, item: (i: number) => list[i] ?? null },
  };
  const win = {
    location,
    origin: o.origin ?? "https://a.example",
    parent: readable(o.parentReadable ?? true),
    top,
  } as unknown as Window & { top: Window };
  if (o.isTop) win.top = win;
  return win;
}

describe("isParentPatchedFrame: the about:blank double-patch guard", () => {
  test("a same-origin about:blank or srcdoc frame under a readable parent and top", () => {
    expect(isParentPatchedFrame(fakeWindow({}))).toBe(true);
    expect(isParentPatchedFrame(fakeWindow({ href: "about:srcdoc" }))).toBe(true);
  });

  test("the top window is never skipped", () => {
    expect(isParentPatchedFrame(fakeWindow({ isTop: true }))).toBe(false);
  });

  test("http(s), data: and blob: frames are never skipped", () => {
    for (const protocol of ["https:", "http:", "data:", "blob:"]) {
      expect(isParentPatchedFrame(fakeWindow({ protocol })), protocol).toBe(false);
    }
  });

  test("about:blank under an unreadable parent (an opaque frame) installs its own", () => {
    expect(isParentPatchedFrame(fakeWindow({ parentReadable: false }))).toBe(false);
  });

  test("about:blank inside a cross-origin frame installs its own: that frame doesn't patch iframes", () => {
    expect(isParentPatchedFrame(fakeWindow({ topReadable: false }))).toBe(false);
  });
});

describe("topScopedSeedApplies without ancestorOrigins (Firefox before 148)", () => {
  test("an about: frame of the top page's origin gets the seed", () => {
    expect(topScopedSeedApplies(fakeWindow({ ancestors: null }))).toBe(true);
    expect(topScopedSeedApplies(fakeWindow({ ancestors: null, href: "about:srcdoc" }))).toBe(true);
  });
  test("another origin, an opaque origin, or an unreadable top doesn't", () => {
    expect(topScopedSeedApplies(fakeWindow({ ancestors: null, origin: "https://b.example" }))).toBe(
      false
    );
    expect(topScopedSeedApplies(fakeWindow({ ancestors: null, origin: "null" }))).toBe(false);
    expect(topScopedSeedApplies(fakeWindow({ ancestors: null, topReadable: false }))).toBe(false);
    expect(
      topScopedSeedApplies(
        fakeWindow({ ancestors: null, protocol: "https:", href: "https://a.example/f" })
      )
    ).toBe(false);
  });
  test("a parent replaced with a fake whose location matches changes nothing", () => {
    const win = fakeWindow({ ancestors: null, topReadable: false });
    Object.defineProperty(win, "parent", {
      value: { location: { origin: "https://a.example", href: "https://a.example/" } },
    });
    expect(topScopedSeedApplies(win)).toBe(false);
  });
});

describe("topScopedSeedApplies: seeds that follow the top page", () => {
  test("the top frame", () => {
    expect(topScopedSeedApplies(fakeWindow({ isTop: true, protocol: "https:" }))).toBe(true);
  });

  test("an opaque frame whose ancestors all have the top page's origin", () => {
    for (const protocol of ["data:", "about:", "blob:"]) {
      const w = fakeWindow({ protocol, ancestors: ["https://a.example", "https://a.example"] });
      expect(topScopedSeedApplies(w), protocol).toBe(true);
    }
  });

  test("not an http(s) subframe, even a same-origin one", () => {
    expect(
      topScopedSeedApplies(fakeWindow({ protocol: "https:", ancestors: ["https://a.example"] }))
    ).toBe(false);
  });

  test("not an opaque frame inside a third-party frame", () => {
    const w = fakeWindow({
      protocol: "data:",
      ancestors: ["https://b.example", "https://a.example"],
    });
    expect(topScopedSeedApplies(w)).toBe(false);
  });

  test("not an opaque frame nested in another opaque frame: its creator can't be known", () => {
    // A sandboxed third-party frame also reads "null", and a data: frame it
    // creates is matched as that third party.
    const w = fakeWindow({ protocol: "data:", ancestors: ["null", "https://a.example"] });
    expect(topScopedSeedApplies(w)).toBe(false);
  });

  test("a data: frame (an opaque origin) where the engine has no ancestorOrigins, or none listed", () => {
    expect(
      topScopedSeedApplies(fakeWindow({ protocol: "data:", ancestors: null, origin: "null" }))
    ).toBe(false);
    expect(topScopedSeedApplies(fakeWindow({ protocol: "data:", ancestors: [] }))).toBe(false);
  });
});

describe("seedScopeApplies: never under an opaque top-level window", () => {
  test("scope any and scope top in an http(s) top frame", () => {
    const w = fakeWindow({ isTop: true, protocol: "https:" });
    expect(seedScopeApplies("a", w)).toBe(true);
    expect(seedScopeApplies("t", w)).toBe(true);
    expect(seedScopeApplies("x", w)).toBe(false);
  });

  test("a blob: page a site made takes the seed: it follows that site's settings", () => {
    const w = fakeWindow({ isTop: true, protocol: "blob:" });
    Object.assign(w.location, { origin: "https://a.example" });
    expect(seedScopeApplies("a", w)).toBe(true);
  });
  test("a popup on about:blank, data: or an opaque blob: takes no seed", () => {
    for (const protocol of ["about:", "blob:", "data:"]) {
      const w = fakeWindow({ isTop: true, protocol });
      expect(seedScopeApplies("a", w), protocol).toBe(false);
      expect(seedScopeApplies("t", w), protocol).toBe(false);
    }
  });

  test("a frame inside such a popup, when it can read the popup's location", () => {
    const popup = fakeWindow({ isTop: true, protocol: "about:" });
    const frame = { ...fakeWindow({ protocol: "https:" }), top: popup } as unknown as Window;
    expect(seedScopeApplies("a", frame)).toBe(false);
  });

  test("a frame whose top window is cross-origin follows the scope", () => {
    const w = fakeWindow({
      protocol: "data:",
      topReadable: false,
      ancestors: ["https://a.example"],
    });
    expect(seedScopeApplies("a", w)).toBe(true);
    expect(seedScopeApplies("t", w)).toBe(true);
  });
});

describe("isPageAuthoredOpaqueDocument: worker patching in data: and srcdoc documents", () => {
  const loc = (href: string, ancestors: string[] | null) =>
    fakeWindow({ protocol: href.slice(0, href.indexOf(":") + 1), href, ancestors }).location;

  test("data: and srcdoc documents the page made", () => {
    expect(isPageAuthoredOpaqueDocument(loc("data:text/html,x", ["https://a.example"]))).toBe(true);
    expect(isPageAuthoredOpaqueDocument(loc("about:srcdoc", ["https://a.example"]))).toBe(true);
    expect(
      isPageAuthoredOpaqueDocument(loc("data:text/html,x", ["null", "https://a.example"]))
    ).toBe(true);
    expect(isPageAuthoredOpaqueDocument(loc("data:text/html,x", null))).toBe(true);
  });

  test("not one a third-party frame made, and not other documents", () => {
    expect(
      isPageAuthoredOpaqueDocument(
        loc("data:text/html,x", ["https://b.example", "https://a.example"])
      )
    ).toBe(false);
    expect(isPageAuthoredOpaqueDocument(loc("https://b.example/", ["https://a.example"]))).toBe(
      false
    );
    expect(isPageAuthoredOpaqueDocument(loc("about:blank", ["https://a.example"]))).toBe(false);
  });

  // Issue #295 verification, P8: these kept the real zone in their workers.
  describe("other opaque documents the page made", () => {
    const opaqueWin = (href: string, ancestors: string[], urlOrigin?: string): Window => {
      const w = fakeWindow({
        protocol: href.slice(0, href.indexOf(":") + 1),
        href,
        ancestors,
        origin: "null",
      });
      (w.location as unknown as { origin?: string }).origin = urlOrigin;
      return w;
    };
    const check = (w: Window): boolean => isPageAuthoredOpaqueDocument(w.location, w);
    const PAGE = "https://a.example";

    test("a blob: frame a data: frame made", () => {
      expect(check(opaqueWin("blob:null/1234", ["null", PAGE]))).toBe(true);
      expect(check(opaqueWin("blob:null/1234", ["null", "https://b.example", PAGE]))).toBe(false);
    });

    test("Firefox's moz-nullprincipal ancestor reads as opaque", () => {
      const moz = "moz-nullprincipal:{ab06f333-5d09-40ac-a31d-996f9e8a06e1}?https://a.example";
      expect(check(opaqueWin("about:blank", [moz, PAGE]))).toBe(true);
      expect(check(opaqueWin("blob:null/1", [moz, PAGE]))).toBe(true);
      expect(check(opaqueWin("about:blank", [moz, "https://b.example", PAGE]))).toBe(false);
    });

    test("an about:blank frame a data: frame wrote into, but not a same-origin one", () => {
      expect(check(opaqueWin("about:blank", ["null", PAGE]))).toBe(true);
      const sameOrigin = fakeWindow({ href: "about:blank", ancestors: [PAGE] });
      expect(isPageAuthoredOpaqueDocument(sameOrigin.location, sameOrigin)).toBe(false);
    });

    test("a page of the top's own origin the browser sandboxed (CSP sandbox)", () => {
      expect(check(opaqueWin(`${PAGE}/sandboxed`, [PAGE], PAGE))).toBe(true);
      // A third-party page that sandboxes itself is a widget: left alone.
      expect(check(opaqueWin("https://b.example/w", [PAGE], "https://b.example"))).toBe(false);
      // Not sandboxed: an ordinary cross-origin frame.
      const plain = fakeWindow({ protocol: "https:", href: `${PAGE}/x`, ancestors: [PAGE] });
      expect(isPageAuthoredOpaqueDocument(plain.location, plain)).toBe(false);
      // No ancestorOrigins to compare with: not accepted.
      const unknown = fakeWindow({
        protocol: "https:",
        href: `${PAGE}/x`,
        ancestors: null,
        origin: "null",
      });
      expect(isPageAuthoredOpaqueDocument(unknown.location, unknown)).toBe(false);
    });
  });
});

describe("geolocation policy and opaque origins", () => {
  const doc = (allows: unknown) =>
    ({ featurePolicy: { allowsFeature: allows } }) as unknown as Document;

  test("blocked only when the policy says geolocation isn't allowed", () => {
    expect(geolocationBlockedByPolicy(doc(() => false))).toBe(true);
    expect(geolocationBlockedByPolicy(doc(() => true))).toBe(false);
    expect(geolocationBlockedByPolicy({} as Document)).toBe(false); // Firefox: no featurePolicy
    expect(
      geolocationBlockedByPolicy(
        doc(() => {
          throw new Error("x");
        })
      )
    ).toBe(false);
  });

  test("an opaque origin serializes as null", () => {
    expect(hasOpaqueOrigin(fakeWindow({ origin: "null" }))).toBe(true);
    expect(hasOpaqueOrigin(fakeWindow({ origin: "https://a.example" }))).toBe(false);
  });
});

// ─────────────────────────────── Seed listener ───────────────────────────────

describe("applySeedMessage", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function load() {
    presetChannel();
    const state = await import("@/content/injected/state");
    const seed = await import("@/content/injected/seed");
    return { state, seed };
  }

  test("scope any: zone, locale and WebRTC apply before settings arrive", async () => {
    const { state, seed } = await load();
    seed.applySeedMessage("s:a");
    seed.applySeedMessage("z:Asia/Tokyo");
    seed.applySeedMessage("l:ja-JP|ja-JP,ja");
    seed.applySeedMessage("w:1");
    expect(state.spoofingEnabled).toBe(true);
    expect(state.timezoneData).toMatchObject({
      identifier: "Asia/Tokyo",
      offset: 540,
      dstOffset: 0,
    });
    expect(state.localeData).toEqual({ tag: "ja-JP", languages: ["ja-JP", "ja"] });
    expect(state.webrtcProtectionEnabled).toBe(true);
    // A seed carries no location and never stands in for the settings.
    expect(state.spoofedLocation).toBeNull();
    expect(state.settingsReceived).toBe(false);
  });

  test("a DST zone gets its seasonal difference", async () => {
    const { state, seed } = await load();
    seed.applySeedMessage("s:a");
    seed.applySeedMessage("z:Europe/Paris");
    expect(state.timezoneData?.dstOffset).toBe(60);
  });

  test("nothing applies without a scope first, and each kind applies once", async () => {
    const { state, seed } = await load();
    seed.applySeedMessage("z:Asia/Tokyo");
    expect(state.timezoneData).toBeNull();
    seed.applySeedMessage("s:a");
    seed.applySeedMessage("z:Asia/Tokyo");
    seed.applySeedMessage("z:Europe/Paris");
    expect(state.timezoneData?.identifier).toBe("Asia/Tokyo");
  });

  test("scope top: applies in the top window (jsdom's)", async () => {
    const { state, seed } = await load();
    seed.applySeedMessage("s:t");
    seed.applySeedMessage("z:Asia/Tokyo");
    expect(state.timezoneData?.identifier).toBe("Asia/Tokyo");
  });

  test("ignored once the real settings have arrived", async () => {
    const { state, seed } = await load();
    state.setSettingsReceived(true);
    seed.applySeedMessage("s:a");
    seed.applySeedMessage("z:Asia/Tokyo");
    expect(state.timezoneData).toBeNull();
    expect(state.spoofingEnabled).toBe(false);
  });

  test("malformed messages and zones the engine doesn't know change nothing", async () => {
    const { state, seed } = await load();
    seed.applySeedMessage(42);
    seed.applySeedMessage("s:a");
    seed.applySeedMessage("z:Not/AZone");
    seed.applySeedMessage("l:fr-FR|en-US");
    seed.applySeedMessage("l:nobar");
    expect(state.timezoneData).toBeNull();
    expect(state.localeData).toBeNull();
  });

  test("the zone the engine already reports is left to the engine", async () => {
    const { state, seed } = await load();
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    seed.applySeedMessage("s:a");
    seed.applySeedMessage(`z:${own}`);
    expect(state.timezoneData).toBeNull();
    expect(state.spoofingEnabled).toBe(true);
  });

  test("the listener takes seeds on the document's private seed name only", async () => {
    const { state, seed } = await load();
    seed.installSeedListener();
    // The build's public names, which every shipped copy carries (P1).
    for (const name of ["_gsu_s", "__x_evt_s", "_gsu", "__x_evt"]) {
      window.dispatchEvent(new CustomEvent(name, { detail: "s:a" }));
      window.dispatchEvent(new CustomEvent(name, { detail: "z:Asia/Kolkata" }));
    }
    expect(state.timezoneData).toBeNull();
    window.dispatchEvent(new CustomEvent(SEED_EVENT, { detail: "s:a" }));
    window.dispatchEvent(new CustomEvent(SEED_EVENT, { detail: "z:Asia/Tokyo" }));
    expect(state.timezoneData?.identifier).toBe("Asia/Tokyo");
  });

  test("the listener closes before the page's first script", async () => {
    const { state, seed } = await load();
    seed.installSeedListener();
    // jsdom's document already has its <head>, so any parser mutation counts.
    document.body.appendChild(document.createElement("script"));
    await Promise.resolve();
    window.dispatchEvent(new CustomEvent(SEED_EVENT, { detail: "s:a" }));
    window.dispatchEvent(new CustomEvent(SEED_EVENT, { detail: "z:Asia/Tokyo" }));
    expect(state.timezoneData).toBeNull();
    expect(state.spoofingEnabled).toBe(false);
  });
});

// ─────────────────────────────── Geolocation ───────────────────────────────

describe("geolocation where the browser would refuse it", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const DENIED = { code: 1, message: "User denied Geolocation" };

  async function overrides(
    realm: { policyDenies?: boolean; nativeFirst?: boolean },
    native: "deny" | "grant"
  ) {
    const state = await import("@/content/injected/state");
    const { buildGeolocationOverrides } = await import("@/content/injected/geolocation");
    state.setSettingsReceived(true);
    state.setSpoofingEnabled(true);
    state.setSpoofedLocation({ latitude: 35.6762, longitude: 139.6503, accuracy: 45 });
    const realGet = vi.fn((ok: PositionCallback, err?: PositionErrorCallback | null) => {
      if (native === "deny") err?.(DENIED as GeolocationPositionError);
      else ok({ coords: { latitude: 1, longitude: 2 } } as GeolocationPosition);
    });
    const realWatch = vi.fn(() => 77);
    class Geo {}
    const o = buildGeolocationOverrides({
      Geolocation: Geo,
      origGetCurrentPosition: realGet,
      origWatchPosition: realWatch,
      origClearWatch: vi.fn(),
      nativeGetCurrentPosition: vi.fn(),
      nativeWatchPosition: vi.fn(),
      nativeClearWatch: vi.fn(),
      buildPosition: () => ({
        coords: {
          latitude: 35.6762,
          longitude: 139.6503,
          accuracy: 45,
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
        },
        timestamp: 0,
      }),
      isAlive: () => true,
      ...realm,
    });
    return { o, geo: new Geo(), realGet, realWatch };
  }

  const call = (o: Awaited<ReturnType<typeof overrides>>) =>
    new Promise<string>((resolve) => {
      o.o.getCurrentPosition.call(
        o.geo,
        (p) => resolve(`pos ${p.coords.latitude}`),
        (e) => resolve(`err${e.code}`)
      );
    });

  test("a policy that forbids geolocation: the native refusal, as without GeoSpoof", async () => {
    const o = await overrides({ policyDenies: true }, "deny");
    expect(await call(o)).toBe("err1");
    expect(o.o.watchPosition.call(o.geo, () => undefined)).toBe(77);
  });

  test("an opaque frame asks the native API first: a refusal passes through", async () => {
    const o = await overrides({ nativeFirst: true }, "deny");
    expect(await call(o)).toBe("err1");
    expect(o.realGet).toHaveBeenCalledOnce();
  });

  test("an opaque frame the embedder delegated to: the real position is replaced", async () => {
    const o = await overrides({ nativeFirst: true }, "grant");
    expect(await call(o)).toBe("pos 35.6762");
  });

  test("other frames stay prompt-free", async () => {
    const o = await overrides({}, "deny");
    expect(await call(o)).toBe("pos 35.6762");
    expect(o.realGet).not.toHaveBeenCalled();
  });

  test("permissions.query gives the browser's answer where geolocation is refused or native-first", async () => {
    const state = await import("@/content/injected/state");
    const { buildPermissionsQueryOverride } = await import("@/content/injected/permissions");
    state.setSettingsReceived(true);
    state.setSpoofingEnabled(true);
    class Perms {}
    const boundQuery = vi.fn(() => Promise.resolve({ state: "denied" } as PermissionStatus));
    for (const realm of [{ policyDenies: true }, { nativeFirst: true }]) {
      const q = buildPermissionsQueryOverride({
        Permissions: Perms,
        nativeQueryUnbound: undefined,
        boundQuery,
        PermissionStatusCtor: undefined,
        ...realm,
      });
      expect((await q.call(new Perms(), { name: "geolocation" })).state).toBe("denied");
    }
    const open = buildPermissionsQueryOverride({
      Permissions: Perms,
      nativeQueryUnbound: undefined,
      boundQuery,
      PermissionStatusCtor: undefined,
    });
    expect((await open.call(new Perms(), { name: "geolocation" })).state).toBe("granted");
  });
});
