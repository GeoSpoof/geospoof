/**
 * Static early seeds (issue #295): mapping the bootstrap plan to
 * `scripting.registerContentScripts` registrations, and keeping them in step
 * with the settings. A seed may be absent but must never be wrong.
 */
import { describe, test, expect, vi, afterEach } from "vitest";
import type { Settings } from "@/shared/types/settings";
import { DEFAULT_SETTINGS } from "@/shared/types/settings";
import {
  planBootstrapScripts,
  planSeedRegistrations,
  type BootstrapPlanItem,
} from "@/background/bootstrap-register";
import {
  MEXICO_CITY_TZ,
  TOKYO,
  TOKYO_NAME,
  TOKYO_TZ,
  makeSiteLocation,
} from "../../helpers/site-locations";
import { flush } from "../../helpers/cadence";

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    enabled: true,
    onboardingCompleted: true,
    location: TOKYO,
    timezone: TOKYO_TZ,
    locationName: TOKYO_NAME,
    locationPrecision: { mode: "exact" },
    ...overrides,
  };
}

const plan = (s: Settings): ReturnType<typeof planSeedRegistrations> =>
  planSeedRegistrations(planBootstrapScripts(s), "9.9.9");

describe("planSeedRegistrations", () => {
  test("Filters on every site, no per-site location: every frame, scope any", () => {
    const [r, ...rest] = plan(makeSettings());
    expect(rest).toEqual([]);
    expect(r.id).toBe("gs-seed-9.9.9-gs-tz-bootstrap");
    expect(r.js).toEqual(["seed/scope-any.js", "seed/tz/Asia/Tokyo.js"]);
    expect(r.allFrames).toBe(true);
    expect(r.matchOriginAsFallback).toBe(true);
    expect(r.matches).toEqual(["http://*/*", "https://*/*"]);
  });

  test("protection off, or no zone: nothing", () => {
    expect(plan(makeSettings({ enabled: false }))).toEqual([]);
    expect(plan(makeSettings({ timezone: null }))).toEqual([]);
  });

  test("per-site locations: one registration per plan item, all scope top", () => {
    const s = makeSettings({
      siteLocations: [
        makeSiteLocation({ id: "1", patterns: ["twitch.tv"], timezone: MEXICO_CITY_TZ }),
      ],
    });
    const regs = plan(s);
    expect(regs.map((r) => r.js)).toEqual([
      ["seed/scope-top.js", "seed/tz/Asia/Tokyo.js"],
      ["seed/scope-top.js", "seed/tz/America/Mexico_City.js"],
    ]);
    // Same matches and excludes as the plan, so the same pages.
    const items = planBootstrapScripts(s);
    expect(regs.map((r) => [r.matches, r.excludeMatches])).toEqual(
      items.map((i) => [i.matches, i.excludeMatches])
    );
  });

  test("Filters in allowlist mode: scope top", () => {
    const regs = plan(makeSettings({ scopeMode: "allowlist", allowlist: ["example.com"] }));
    expect(regs).toHaveLength(1);
    expect(regs[0].js[0]).toBe("seed/scope-top.js");
    expect(regs[0].matches).toEqual(["http://*.example.com/*", "https://*.example.com/*"]);
  });

  test("an item that needs a site-group gate gets no seed", () => {
    const item = planBootstrapScripts(makeSettings())[0];
    const gated: BootstrapPlanItem = { ...item, gate: { deny: { d: "\nx.com\n", f: "\n" } } };
    expect(planSeedRegistrations([gated], "1")).toEqual([]);
  });

  test("a zone without a file gets no seed", () => {
    const s = makeSettings({ timezone: { identifier: "Not/AZone", offset: 0, dstOffset: 0 } });
    expect(plan(s)).toEqual([]);
  });

  test("Reported Language: the locale file follows the zone; a tag without a file drops the item", () => {
    expect(plan(makeSettings({ localeSpoofing: { mode: "match" } }))[0].js).toEqual([
      "seed/scope-any.js",
      "seed/tz/Asia/Tokyo.js",
      "seed/locale/ja-JP.js",
    ]);
    expect(
      plan(makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } }))[0].js
    ).toContain("seed/locale/fr-FR.js");
    // A spoofed zone next to the real language would be wrong for a moment, so nothing.
    expect(plan(makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-BE" } }))).toEqual([]);
    expect(plan(makeSettings({ localeSpoofing: { mode: "off" } }))[0].js).toHaveLength(2);
  });

  test("WebRTC Protection adds its file last", () => {
    expect(plan(makeSettings({ webrtcProtection: true }))[0].js.at(-1)).toBe("seed/webrtc.js");
  });

  test("matchOriginAsFallback only where every match has the path *", () => {
    const item = planBootstrapScripts(makeSettings())[0];
    const pathed: BootstrapPlanItem = {
      ...item,
      matches: ["https://example.com/a/*", "https://x.com/*"],
    };
    expect(planSeedRegistrations([pathed], "1")[0].matchOriginAsFallback).toBe(true);
    const narrow: BootstrapPlanItem = { ...item, matches: ["https://example.com/a"] };
    expect(planSeedRegistrations([narrow], "1")[0].matchOriginAsFallback).toBe(false);
  });
});

// ─────────────────────────────── Registration ───────────────────────────────

interface Registered {
  id: string;
  [key: string]: unknown;
}

function installScriptingMock(options: { rejectFallbackKey?: boolean } = {}) {
  const registered: Registered[] = [];
  const log: string[] = [];
  const scripting = browser.scripting as unknown as Record<string, unknown>;
  const saved = { ...scripting };
  scripting.registerContentScripts = vi.fn((scripts: Registered[]) => {
    if (options.rejectFallbackKey && scripts.some((s) => "matchOriginAsFallback" in s)) {
      log.push("register-rejected");
      return Promise.reject(
        new Error("Error at parameter 'scripts': Unexpected property: 'matchOriginAsFallback'.")
      );
    }
    log.push("register " + scripts.map((s) => s.id).join(","));
    registered.push(...scripts.map((s) => ({ ...s })));
    return Promise.resolve();
  });
  scripting.unregisterContentScripts = vi.fn((filter?: { ids?: string[] }) => {
    log.push("unregister " + (filter?.ids ?? ["*"]).join(","));
    for (let i = registered.length - 1; i >= 0; i--) {
      if (!filter?.ids || filter.ids.includes(registered[i].id)) registered.splice(i, 1);
    }
    return Promise.resolve();
  });
  scripting.getRegisteredContentScripts = vi.fn(() =>
    Promise.resolve(registered.map((s) => ({ ...s })))
  );
  return {
    registered,
    log,
    restore() {
      for (const k of Object.keys(scripting)) delete scripting[k];
      Object.assign(scripting, saved);
    },
  };
}

describe("seed registration", () => {
  afterEach(() => {
    vi.resetModules();
  });

  test("registers the planned seeds as MAIN-world document_start scripts", async () => {
    vi.resetModules();
    const m = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      expect(m.registered).toHaveLength(1);
      expect(m.registered[0]).toMatchObject({
        id: "gs-seed-1.0.0-gs-tz-bootstrap",
        js: ["seed/scope-any.js", "seed/tz/Asia/Tokyo.js"],
        allFrames: true,
        runAt: "document_start",
        world: "MAIN",
        matchOriginAsFallback: true,
        persistAcrossSessions: true,
      });
    } finally {
      m.restore();
    }
  });

  test("unchanged settings leave the registration alone (a service worker restart)", async () => {
    vi.resetModules();
    const m = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      await updateBootstrapRegistration(makeSettings());
      expect(m.log).toEqual(["register gs-seed-1.0.0-gs-tz-bootstrap"]);
    } finally {
      m.restore();
    }
  });

  test("a change replaces the seeds; protection off removes them", async () => {
    vi.resetModules();
    const m = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      await updateBootstrapRegistration(makeSettings({ timezone: MEXICO_CITY_TZ }));
      expect(m.registered.map((r) => r.js)).toEqual([
        ["seed/scope-any.js", "seed/tz/America/Mexico_City.js"],
      ]);
      await updateBootstrapRegistration(makeSettings({ enabled: false }));
      expect(m.registered).toEqual([]);
    } finally {
      m.restore();
    }
  });

  test("leaves other extension content scripts alone", async () => {
    vi.resetModules();
    const m = installScriptingMock();
    m.registered.push({ id: "gs-main-world" });
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      await updateBootstrapRegistration(makeSettings({ enabled: false }));
      expect(m.registered.map((r) => r.id)).toEqual(["gs-main-world"]);
    } finally {
      m.restore();
    }
  });

  test("Chrome before 119 rejects matchOriginAsFallback: seeds register without it", async () => {
    vi.resetModules();
    const m = installScriptingMock({ rejectFallbackKey: true });
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      expect(m.log).toEqual(["register-rejected", "register gs-seed-1.0.0-gs-tz-bootstrap"]);
      expect(m.registered[0]).not.toHaveProperty("matchOriginAsFallback");
      // And a restart doesn't keep re-registering it.
      await updateBootstrapRegistration(makeSettings());
      expect(m.log).toHaveLength(2);
    } finally {
      m.restore();
    }
  });

  test("a write window removes the seeds before the write and registers the stored settings after", async () => {
    vi.resetModules();
    const m = installScriptingMock();
    try {
      const reg = await import("@/background/bootstrap-register");
      await reg.updateBootstrapRegistration(makeSettings({ revision: 1 }));
      expect(m.registered).toHaveLength(1);
      const w = reg.openBootstrapWriteWindow();
      expect(w.removed).not.toBeNull();
      await w.removed;
      expect(m.registered).toEqual([]);
      w.stored(makeSettings({ timezone: MEXICO_CITY_TZ, revision: 2 }));
      await flush();
      expect(m.registered.map((r) => r.js)).toEqual([
        ["seed/scope-any.js", "seed/tz/America/Mexico_City.js"],
      ]);
    } finally {
      m.restore();
    }
  });
});
