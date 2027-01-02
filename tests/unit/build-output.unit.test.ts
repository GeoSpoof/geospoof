/**
 * Unit tests for build output validation.
 *
 * Validates Firefox and Chromium manifest structures, shared field preservation,
 * and resolveBrowserTarget behavior.
 *
 * Requirements: 1.4, 2.5, 2.6, 9.1, 9.2, 9.3, 9.4
 */

import {
  APP_VERSION_ENV,
  generateManifest,
  isValidManifestVersion,
  resolveBrowserTarget,
  resolveManifestVersion,
} from "../../src/build/manifest";

const TEST_VERSION = "1.0.0";

function firefoxManifest(): Record<string, unknown> {
  return generateManifest("firefox", TEST_VERSION);
}

function chromiumManifest(): Record<string, unknown> {
  return generateManifest("chromium", TEST_VERSION);
}

function safariManifest(): Record<string, unknown> {
  return generateManifest("safari", TEST_VERSION);
}

// ---------------------------------------------------------------------------
// Firefox manifest structure
// ---------------------------------------------------------------------------
describe("Firefox manifest structure", () => {
  test("has background.scripts array with background/background.js", () => {
    const m = firefoxManifest();
    const bg = m.background as Record<string, unknown>;
    expect(bg.scripts).toEqual(["background/background.js"]);
  });

  test('has background.type set to "module"', () => {
    const m = firefoxManifest();
    const bg = m.background as Record<string, unknown>;
    expect(bg.type).toBe("module");
  });

  test("has browser_specific_settings with gecko section", () => {
    const m = firefoxManifest();
    expect(m.browser_specific_settings).toBeDefined();
    const bss = m.browser_specific_settings as Record<string, unknown>;
    expect(bss.gecko).toBeDefined();
  });

  test("has web_accessible_resources with injected.js", () => {
    const m = firefoxManifest();
    expect(m.web_accessible_resources).toBeDefined();
    const war = m.web_accessible_resources as Array<Record<string, unknown>>;
    const resources = war.flatMap((entry) => entry.resources as string[]);
    expect(resources).toContain("content/injected.js");
  });

  test("does NOT have background.service_worker", () => {
    const m = firefoxManifest();
    const bg = m.background as Record<string, unknown>;
    expect(bg.service_worker).toBeUndefined();
  });

  test('has a content_scripts entry with world: "MAIN" for injected.js', () => {
    const m = firefoxManifest();
    const cs = m.content_scripts as Array<Record<string, unknown>>;
    const mainWorldEntry = cs.find(
      (entry) =>
        entry.world === "MAIN" &&
        Array.isArray(entry.js) &&
        (entry.js as string[]).includes("content/injected.js")
    );
    expect(mainWorldEntry).toBeDefined();
    expect(mainWorldEntry!.run_at).toBe("document_start");
    expect(mainWorldEntry!.all_frames).toBe(true);
  });

  test("preserves all shared fields", () => {
    const m = firefoxManifest();
    expect(m.permissions).toBeDefined();
    expect(m.host_permissions).toBeDefined();
    expect(m.content_scripts).toBeDefined();
    expect(m.action).toBeDefined();
    expect(m.icons).toBeDefined();
    expect(m.manifest_version).toBe(3);
    // Name and description are now __MSG_*__ references so the browser
    // picks the right locale from _locales/<lang>/messages.json. The
    // actual displayed name/description is asserted in the i18n
    // test suite against the messages.json files themselves.
    expect(m.name).toBe("__MSG_extensionName__");
    expect(m.description).toBe("__MSG_extensionDescription__");
    expect(m.default_locale).toBe("en");
  });
});

// ---------------------------------------------------------------------------
// Chromium manifest structure
// ---------------------------------------------------------------------------
describe("Chromium manifest structure", () => {
  test('has background.service_worker set to "background/background.js"', () => {
    const m = chromiumManifest();
    const bg = m.background as Record<string, unknown>;
    expect(bg.service_worker).toBe("background/background.js");
  });

  test('has background.type set to "module"', () => {
    const m = chromiumManifest();
    const bg = m.background as Record<string, unknown>;
    expect(bg.type).toBe("module");
  });

  test("does NOT have browser_specific_settings", () => {
    const m = chromiumManifest();
    expect(m.browser_specific_settings).toBeUndefined();
  });

  test("does NOT have background.scripts", () => {
    const m = chromiumManifest();
    const bg = m.background as Record<string, unknown>;
    expect(bg.scripts).toBeUndefined();
  });

  test("has TWO content_scripts entries", () => {
    const m = chromiumManifest();
    const cs = m.content_scripts as Array<Record<string, unknown>>;
    expect(cs).toHaveLength(2);
  });

  test('second content_scripts entry has world: "MAIN", run_at: "document_start", and includes injected.js', () => {
    const m = chromiumManifest();
    const cs = m.content_scripts as Array<Record<string, unknown>>;
    const injectedEntry = cs[1];
    expect(injectedEntry.world).toBe("MAIN");
    expect(injectedEntry.run_at).toBe("document_start");
    expect(injectedEntry.js).toContain("content/injected.js");
  });

  test("does NOT have web_accessible_resources", () => {
    const m = chromiumManifest();
    expect(m.web_accessible_resources).toBeUndefined();
  });

  test("preserves all shared fields", () => {
    const m = chromiumManifest();
    expect(m.permissions).toBeDefined();
    expect(m.host_permissions).toBeDefined();
    expect(m.content_scripts).toBeDefined();
    expect(m.action).toBeDefined();
    expect(m.icons).toBeDefined();
    expect(m.manifest_version).toBe(3);
    // Chromium overrides the name AND description with literal strings for the
    // Chrome Web Store listing (Firefox/Safari keep the localized __MSG_*__
    // references).
    expect(m.name).toBe("GeoSpoof: Spoof Geolocation & Timezone");
    expect(m.description).toBe(
      "Spoof geolocation, fake your GPS location & timezone — change your location to any city or sync it to your VPN. No account."
    );
    expect(m.default_locale).toBe("en");
  });
});

// ---------------------------------------------------------------------------
// Safari 18+ manifest structure
// ---------------------------------------------------------------------------
describe("Safari manifest structure", () => {
  test('declares injected.js once in world: "MAIN" at document_start', () => {
    const m = safariManifest();
    const scripts = m.content_scripts as Array<Record<string, unknown>>;
    const injectedEntries = scripts.filter(
      (entry) => Array.isArray(entry.js) && (entry.js as string[]).includes("content/injected.js")
    );

    expect(injectedEntries).toHaveLength(1);
    expect(injectedEntries[0].world).toBe("MAIN");
    expect(injectedEntries[0].run_at).toBe("document_start");
    expect(injectedEntries[0].all_frames).toBe(true);
  });

  test("keeps the isolated relay as the other declarative content script", () => {
    const scripts = safariManifest().content_scripts as Array<Record<string, unknown>>;
    expect(scripts).toHaveLength(2);
    expect(scripts[0].js).toEqual(["content/content.js"]);
    expect(scripts[0].world).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Shared fields preservation (Firefox vs Chromium)
// ---------------------------------------------------------------------------
describe("Shared fields preservation", () => {
  // NOTE: `permissions` intentionally diverges between Firefox and Chromium
  // because Firefox needs `webRequest` for worker filterResponseData
  // (Firefox-only in MV3). That divergence is tested below with a
  // dedicated assertion instead of the identity check. `description` also
  // diverges (Chromium uses a literal store string), so it's excluded here and
  // covered by its own divergence test.
  const sharedKeys = ["host_permissions", "action", "icons", "manifest_version"] as const;

  test.each(sharedKeys)("Firefox and Chromium manifests have identical %s", (key) => {
    const ff = firefoxManifest();
    const cr = chromiumManifest();
    expect(ff[key]).toEqual(cr[key]);
  });

  // `name` intentionally diverges: Chromium overrides it with a literal
  // keyword-rich string for the Chrome Web Store listing, while Firefox keeps
  // the localized `__MSG_extensionName__` reference (→ "GeoSpoof" on AMO).
  test("name diverges — Firefox localized, Chromium literal", () => {
    expect(firefoxManifest().name).toBe("__MSG_extensionName__");
    expect(chromiumManifest().name).toBe("GeoSpoof: Spoof Geolocation & Timezone");
  });

  // `description` intentionally diverges: Chromium overrides it with a literal
  // store string that drops WebRTC (a low-volume search term) and leads with
  // the geolocation/timezone + VPN-sync value prop, while Firefox/Safari keep
  // the localized `__MSG_extensionDescription__` reference.
  test("description diverges — Firefox localized, Chromium literal", () => {
    expect(firefoxManifest().description).toBe("__MSG_extensionDescription__");
    expect(chromiumManifest().description).toBe(
      "Spoof geolocation, fake your GPS location & timezone — change your location to any city or sync it to your VPN. No account."
    );
  });

  test("Firefox manifest includes the Chromium permission set plus required worker-filter permissions", () => {
    const ff = firefoxManifest().permissions as string[];
    const cr = chromiumManifest().permissions as string[];

    // Every Chromium permission must appear on Firefox, except the two that are
    // deliberately Chromium-only:
    //   - `debugger` powers the browser-level CDP spoofing mode; Firefox has no
    //     chrome.debugger equivalent.
    //   - `declarativeNetRequestWithHostAccess` powers the Reported Language
    //     Accept-Language rewrite, which Chromium needs because MV3 removed
    //     blocking webRequest. Firefox rewrites the header with blocking
    //     `webRequest.onBeforeSendHeaders` instead — a permission it already
    //     holds for the worker script filter — so requesting DNR there would be
    //     an unused permission.
    const CHROMIUM_ONLY = new Set(["debugger", "declarativeNetRequestWithHostAccess"]);
    for (const p of cr) {
      if (CHROMIUM_ONLY.has(p)) continue;
      expect(ff).toContain(p);
    }
    expect(cr).toContain("declarativeNetRequestWithHostAccess");
    expect(ff).not.toContain("declarativeNetRequestWithHostAccess");

    // `debugger` is Chromium-only. It maps to the "Access your data on all
    // websites" warning already triggered by `<all_urls>`, so it adds no new
    // install prompt there; it must be a required (not optional) permission
    // because Chrome forbids `debugger` in optional_permissions.
    expect(cr).toContain("debugger");
    expect(ff).not.toContain("debugger");

    // Firefox adds the webRequest.filterResponseData permission set
    // as required permissions so the background can always-on the
    // worker script filter without a runtime prompt. Chromium MV3
    // removed response-body modification so these are deliberately
    // absent there.
    expect(ff).toContain("webRequest");
    expect(ff).toContain("webRequestBlocking");
    expect(ff).toContain("webRequestFilterResponse");
    expect(ff).toContain("webRequestFilterResponse.serviceWorkerScript");
    expect(cr).not.toContain("webRequest");
    expect(cr).not.toContain("webRequestBlocking");
    expect(cr).not.toContain("webRequestFilterResponse");
    expect(cr).not.toContain("webRequestFilterResponse.serviceWorkerScript");

    // Early protection registers packaged files with `scripting`, so Firefox
    // asks for no `userScripts` permission (Mozilla allows that API only for
    // user script managers). Chromium declares `webNavigation` as an optional
    // permission, requested at runtime when the user enables browser-level
    // (debugger) spoofing for race-free early attach (onBeforeNavigate); it
    // must not appear under required permissions.
    // `webNavigation` as its own optional permission, requested at runtime when
    // the user enables browser-level (debugger) spoofing for race-free early
    // attach (onBeforeNavigate); it must not appear under required permissions.
    expect(firefoxManifest()).not.toHaveProperty("optional_permissions");
    expect(ff).not.toContain("userScripts");
    expect(chromiumManifest().optional_permissions).toEqual(["webNavigation"]);
    expect(cr).not.toContain("webNavigation");
  });
});

// ---------------------------------------------------------------------------
// resolveBrowserTarget
// ---------------------------------------------------------------------------
describe("resolveBrowserTarget", () => {
  test('returns "firefox" when env is undefined', () => {
    expect(resolveBrowserTarget(undefined)).toBe("firefox");
  });

  test('returns "firefox" when env is "firefox"', () => {
    expect(resolveBrowserTarget("firefox")).toBe("firefox");
  });

  test('returns "chromium" when env is "chromium"', () => {
    expect(resolveBrowserTarget("chromium")).toBe("chromium");
  });

  test.each(["edge", "Chrome"])("throws for invalid value %j", (value) => {
    expect(() => resolveBrowserTarget(value)).toThrow();
  });

  test('returns "safari" when env is "safari"', () => {
    expect(resolveBrowserTarget("safari")).toBe("safari");
  });

  test('returns "firefox" for empty string (falsy, treated as unset)', () => {
    expect(resolveBrowserTarget("")).toBe("firefox");
  });
});

// ---------------------------------------------------------------------------
// Manifest version: the app's version for Safari, package.json's otherwise
// ---------------------------------------------------------------------------

describe("Safari manifest version (GEOSPOOF_APP_VERSION)", () => {
  const PACKAGE_VERSION = "2.3.0";

  /** The manifest `build:safari` writes, given the build's environment. */
  function safariBuildVersion(env: Record<string, string | undefined>): unknown {
    return generateManifest("safari", resolveManifestVersion("safari", PACKAGE_VERSION, env))
      .version;
  }

  test("the variable the app's build sets is GEOSPOOF_APP_VERSION", () => {
    expect(APP_VERSION_ENV).toBe("GEOSPOOF_APP_VERSION");
  });

  test("a supplied app version becomes the Safari manifest's version", () => {
    expect(safariBuildVersion({ GEOSPOOF_APP_VERSION: "2.5.0" })).toBe("2.5.0");
  });

  test("without a supplied version, Safari falls back to package.json's version", () => {
    expect(safariBuildVersion({})).toBe(PACKAGE_VERSION);
  });

  test.each(["2.5", "2", "2.5.0.37", "0.0.1", "65535.0.0"])(
    "accepts the valid version %j",
    (version) => {
      expect(isValidManifestVersion(version)).toBe(true);
      expect(safariBuildVersion({ GEOSPOOF_APP_VERSION: version })).toBe(version);
    }
  );

  test.each([
    "",
    " 2.5.0",
    "2.5.0 ",
    "v2.5.0",
    "2.5.0-beta",
    "2..5",
    "2.5.",
    "02.5.0",
    "1.2.3.4.5",
    "65536.0.0",
    "$(MARKETING_VERSION)",
  ])("refuses the malformed version %j instead of building", (version) => {
    expect(isValidManifestVersion(version)).toBe(false);
    expect(() => safariBuildVersion({ GEOSPOOF_APP_VERSION: version })).toThrow(
      /Invalid GEOSPOOF_APP_VERSION/
    );
  });

  test.each(["firefox", "chromium"] as const)(
    "%s keeps package.json's version and refuses the app's",
    (target) => {
      expect(resolveManifestVersion(target, PACKAGE_VERSION, {})).toBe(PACKAGE_VERSION);
      expect(() =>
        resolveManifestVersion(target, PACKAGE_VERSION, { GEOSPOOF_APP_VERSION: "2.5.0" })
      ).toThrow(/Only the Safari build/);
    }
  );
});

describe("match_origin_as_fallback (issue #295)", () => {
  type Entry = Record<string, unknown>;
  const entries = (m: Record<string, unknown>) => m.content_scripts as Entry[];

  test("every browser runs both content scripts in opaque frames", () => {
    for (const m of [firefoxManifest(), chromiumManifest(), safariManifest()]) {
      const cs = entries(m);
      expect(cs.map((e) => e.js)).toEqual([["content/content.js"], ["content/injected.js"]]);
      for (const e of cs) expect(e.match_origin_as_fallback).toBe(true);
    }
  });

  test("Safari: both entries carry the key, so both scripts run in srcdoc frames", () => {
    const [content, injected] = entries(safariManifest());
    expect(content).toMatchObject({ run_at: "document_start", all_frames: true });
    expect(content.match_origin_as_fallback).toBe(true);
    expect(injected).toMatchObject({ world: "MAIN", run_at: "document_start", all_frames: true });
    expect(injected.match_origin_as_fallback).toBe(true);
  });

  test("the key needs every match pattern's path to be *", () => {
    for (const m of [firefoxManifest(), chromiumManifest(), safariManifest()]) {
      for (const e of entries(m)) expect(e.matches).toEqual(["<all_urls>"]);
    }
  });
});
