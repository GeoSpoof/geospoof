/**
 * Firefox bootstrap planner: the bootstrap may be absent but must never be
 * wrong. Every planned script's `matches` must under-approximate, and its
 * `excludeMatches` over-approximate, the pages whose async payload agrees with
 * the script's inlined one.
 */

import { describe, test, expect, vi, afterEach } from "vitest";
import * as fc from "fast-check";
import type { Settings, SiteLocation } from "@/shared/types/settings";
import { DEFAULT_SETTINGS } from "@/shared/types/settings";
import { parsePattern } from "@/shared/utils/scope";
import {
  planSeedRegistrations,
  planBootstrapScripts,
  type BootstrapPlanItem,
} from "@/background/bootstrap-register";
import { buildPagePayload } from "@/background/page-payload";
import { RESTRICTED_DOMAINS } from "@/background/restricted-url";
import { deferred, flush, installScriptingMock, registeredValues } from "../../helpers/cadence";
import { scriptMatchesUrl } from "../../helpers/match-pattern";
import {
  DUBLIN,
  DUBLIN_NAME,
  DUBLIN_TZ,
  MEXICO_CITY,
  MEXICO_CITY_NAME,
  MEXICO_CITY_TZ,
  TOKYO,
  TOKYO_NAME,
  TOKYO_TZ,
  makeSiteLocation,
} from "../../helpers/site-locations";

const HTTP_ALL = ["http://*/*", "https://*/*"];
const RESTRICTED = RESTRICTED_DOMAINS.map((d) => `*://*.${d}/*`);

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    enabled: true,
    onboardingCompleted: true,
    location: TOKYO,
    timezone: TOKYO_TZ,
    locationName: TOKYO_NAME,
    locationPrecision: { mode: "exact" },
    localeSpoofing: { mode: "match" },
    ...overrides,
  };
}

function entry(id: string, patterns: string[], overrides: Partial<SiteLocation> = {}) {
  return makeSiteLocation({ id, patterns, ...overrides });
}

/** The planned items whose patterns run on `url`. */
function matching(plan: BootstrapPlanItem[], url: string): BootstrapPlanItem[] {
  return plan.filter((item) => scriptMatchesUrl(item, url));
}

describe("planBootstrapScripts: unit cases", () => {
  test("master off plans nothing", () => {
    expect(planBootstrapScripts(makeSettings({ enabled: false }))).toEqual([]);
  });

  test("mode all with no site locations: one main script in every http(s) frame", () => {
    const s = makeSettings();
    const plan = planBootstrapScripts(s);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toEqual({
      id: "gs-tz-bootstrap",
      matches: HTTP_ALL,
      excludeMatches: [...RESTRICTED].sort(),
      allFrames: true,
      settings: s,
    });
  });

  test("restricted domains are excluded from every script", () => {
    const plan = planBootstrapScripts(
      makeSettings({ siteLocations: [entry("1", ["*.org"]), entry("2", ["*.com"])] })
    );
    expect(plan).toHaveLength(3);
    for (const item of plan) {
      for (const r of RESTRICTED) expect(item.excludeMatches).toContain(r);
    }
    expect(matching(plan, "https://addons.mozilla.org/")).toEqual([]);
    expect(matching(plan, "https://chrome.google.com/webstore")).toEqual([]);
  });

  test("file: pages are never seeded", () => {
    expect(matching(planBootstrapScripts(makeSettings()), "file:///tmp/x.html")).toEqual([]);
  });

  test("denylist entries exclude their whole host, on any scheme, port, or path", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "denylist",
        denylist: ["example.com", "https://foo.org/path", "test.org:8080", "127.0.0.1"],
      })
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].matches).toEqual(HTTP_ALL);
    expect(plan[0].allFrames).toBe(false);
    expect(plan[0].excludeMatches).toEqual(
      expect.arrayContaining([
        "*://*.example.com/*",
        "*://*.foo.org/*",
        "*://*.test.org/*",
        "*://127.0.0.1/*",
      ])
    );
    expect(matching(plan, "https://www.example.com/")).toEqual([]);
    expect(matching(plan, "http://foo.org/other")).toEqual([]);
    expect(matching(plan, "https://example.net/")).toHaveLength(1);
  });

  test("a denylist entry matching every host plans nothing", () => {
    for (const denylist of [["*"], ["*://*"], ["example.com", "*:8080"]]) {
      expect(planBootstrapScripts(makeSettings({ scopeMode: "denylist", denylist }))).toEqual([]);
    }
  });

  test("allowlist: only path-free, port-free entries are seeded, apexes of *.L excluded", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "allowlist",
        allowlist: ["example.com", "https://a.org", "b.org/app", "c.org:8080", "*.d.org"],
      })
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].allFrames).toBe(false);
    expect(plan[0].matches).toEqual([
      "http://*.d.org/*",
      "http://*.example.com/*",
      "https://*.a.org/*",
      "https://*.d.org/*",
      "https://*.example.com/*",
    ]);
    expect(plan[0].excludeMatches).toContain("*://d.org/*");
    expect(matching(plan, "https://d.org/")).toEqual([]);
    expect(matching(plan, "https://x.d.org/")).toHaveLength(1);
    expect(matching(plan, "http://a.org/")).toEqual([]);
    expect(matching(plan, "https://b.org/app")).toEqual([]);
  });

  test("allowlist: the apex stays seeded when another entry covers it", () => {
    const plan = planBootstrapScripts(
      makeSettings({ scopeMode: "allowlist", allowlist: ["*.d.org", "d.org"] })
    );
    expect(plan[0].excludeMatches).not.toContain("*://d.org/*");
    expect(matching(plan, "https://d.org/")).toHaveLength(1);
  });

  test("an empty or unseedable allowlist plans no main script", () => {
    expect(planBootstrapScripts(makeSettings({ scopeMode: "allowlist", allowlist: [] }))).toEqual(
      []
    );
    expect(
      planBootstrapScripts(makeSettings({ scopeMode: "allowlist", allowlist: ["a.org/x"] }))
    ).toEqual([]);
  });

  test("site locations make every script top-frame only, main first", () => {
    const plan = planBootstrapScripts(makeSettings({ siteLocations: [entry("1", ["twitch.tv"])] }));
    expect(plan.map((i) => i.id)).toEqual(["gs-tz-bootstrap", "gs-tz-bootstrap-site-0"]);
    expect(plan.map((i) => i.allFrames)).toEqual([false, false]);
    expect(plan[0].excludeMatches).toContain("*://*.twitch.tv/*");
    expect(plan[1].matches).toEqual(["http://*.twitch.tv/*", "https://*.twitch.tv/*"]);
    expect(plan[1].settings.timezone).toEqual(DUBLIN_TZ);
    expect(plan[1].settings.location).toEqual(DUBLIN);
    expect(plan[1].settings.locationName).toEqual(DUBLIN_NAME);
  });

  test("entry scripts are ordered by id", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        timezone: null,
        siteLocations: [
          entry("b", ["twitch.tv"], { timezone: MEXICO_CITY_TZ }),
          entry("a", ["chatgpt.com"]),
        ],
      })
    );
    expect(plan.map((i) => i.settings.timezone?.identifier)).toEqual([
      "Europe/Dublin",
      "America/Mexico_City",
    ]);
  });

  test("a port pattern gets no entry script, and its host is excluded from main", () => {
    const plan = planBootstrapScripts(
      makeSettings({ siteLocations: [entry("1", ["example.com:8080"])] })
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].id).toBe("gs-tz-bootstrap");
    expect(plan[0].excludeMatches).toContain("*://*.example.com/*");
    expect(matching(plan, "https://example.com/")).toEqual([]);
    expect(matching(plan, "https://example.com:8080/")).toEqual([]);
  });

  test("a *.L entry pattern excludes its apex unless the entry also covers it", () => {
    const sub = planBootstrapScripts(
      makeSettings({ siteLocations: [entry("1", ["*.example.com"])] })
    );
    expect(sub[1].matches).toEqual(["http://*.example.com/*", "https://*.example.com/*"]);
    expect(sub[1].excludeMatches).toContain("*://example.com/*");
    // Neither: main must exclude `*.example.com` whole, apex included, since
    // a match pattern can't say "subdomains only".
    expect(matching(sub, "https://example.com/")).toEqual([]);
    expect(matching(sub, "https://a.example.com/").map((i) => i.id)).toEqual([
      "gs-tz-bootstrap-site-0",
    ]);

    const both = planBootstrapScripts(
      makeSettings({ siteLocations: [entry("1", ["*.example.com", "example.com"])] })
    );
    expect(both[1].excludeMatches).not.toContain("*://example.com/*");
    expect(matching(both, "https://example.com/").map((i) => i.id)).toEqual([
      "gs-tz-bootstrap-site-0",
    ]);
  });

  test("an entry leaves hosts where a more specific entry could win unseeded", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        siteLocations: [
          entry("1", ["example.com"]),
          entry("2", ["a.example.com"], { timezone: MEXICO_CITY_TZ }),
        ],
      })
    );
    const [, broad, narrow] = plan;
    expect(broad.excludeMatches).toContain("*://*.a.example.com/*");
    expect(narrow.excludeMatches).not.toContain("*://*.example.com/*");
    expect(matching(plan, "https://b.a.example.com/")).toEqual([narrow]);
    expect(matching(plan, "https://example.com/")).toEqual([broad]);
    expect(matching(plan, "https://example.net/")).toEqual([plan[0]]);
  });

  test("allowlist: an entry pattern the allowlist doesn't cover gets no seed", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "allowlist",
        allowlist: ["chatgpt.com"],
        siteLocations: [entry("1", ["chatgpt.com", "openai.com"])],
      })
    );
    expect(plan.map((i) => i.id)).toEqual(["gs-tz-bootstrap", "gs-tz-bootstrap-site-0"]);
    const site = plan.find((i) => i.id === "gs-tz-bootstrap-site-0")!;
    expect(site.matches).toEqual(["http://*.chatgpt.com/*", "https://*.chatgpt.com/*"]);
    expect(matching(plan, "https://openai.com/")).toEqual([]);
    expect(matching(plan, "https://chatgpt.com/")).toEqual([site]);
  });

  test("no main timezone: entry scripts only", () => {
    const plan = planBootstrapScripts(
      makeSettings({ timezone: null, siteLocations: [entry("1", ["twitch.tv"])] })
    );
    expect(plan.map((i) => i.id)).toEqual(["gs-tz-bootstrap-site-0"]);
  });

  test("IDN hosts are emitted as A-labels", () => {
    const plan = planBootstrapScripts(
      makeSettings({ siteLocations: [entry("1", ["münchen.de"])] })
    );
    expect(plan[0].excludeMatches).toContain("*://*.xn--mnchen-3ya.de/*");
    expect(plan[1].matches).toEqual([
      "http://*.xn--mnchen-3ya.de/*",
      "https://*.xn--mnchen-3ya.de/*",
    ]);
    expect(matching(plan, "https://www.xn--mnchen-3ya.de/")).toEqual([plan[1]]);
  });

  test("a Unicode and an A-label pattern for one host are treated as overlapping", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        timezone: null,
        siteLocations: [
          entry("1", ["münchen.de"]),
          entry("2", ["xn--mnchen-3ya.de"], { timezone: MEXICO_CITY_TZ }),
        ],
      })
    );
    expect(matching(plan, "https://xn--mnchen-3ya.de/")).toEqual([]);
  });
});

describe("planBootstrapScripts: exact entries and tokens", () => {
  test("an exact allowlist entry seeds its host only, on http and https", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "allowlist",
        allowlist: ["=mail.example.com", "=https://a.org", "=b.org:8080", "=c.org/app"],
      })
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].matches).toEqual([
      "http://mail.example.com/*",
      "https://a.org/*",
      "https://mail.example.com/*",
    ]);
    expect(matching(plan, "https://mail.example.com/")).toHaveLength(1);
    expect(matching(plan, "http://mail.example.com/")).toHaveLength(1);
    expect(matching(plan, "https://www.mail.example.com/")).toEqual([]);
    expect(matching(plan, "https://example.com/")).toEqual([]);
    expect(matching(plan, "http://a.org/")).toEqual([]);
    expect(matching(plan, "https://b.org:8080/")).toEqual([]);
    expect(matching(plan, "https://c.org/app")).toEqual([]);
  });

  test("allowlist: an exact entry for the apex keeps a *.L entry's apex seeded", () => {
    const plan = planBootstrapScripts(
      makeSettings({ scopeMode: "allowlist", allowlist: ["*.d.org", "=d.org"] })
    );
    expect(plan[0].excludeMatches).not.toContain("*://d.org/*");
    expect(matching(plan, "https://d.org/")).toHaveLength(1);
    expect(matching(plan, "https://x.d.org/")).toHaveLength(1);
  });

  test("an exact denylist entry excludes its host only", () => {
    const plan = planBootstrapScripts(
      makeSettings({ scopeMode: "denylist", denylist: ["=mail.example.com"] })
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].excludeMatches).toContain("*://mail.example.com/*");
    expect(matching(plan, "https://mail.example.com/")).toEqual([]);
    expect(matching(plan, "https://www.mail.example.com/")).toHaveLength(1);
    expect(matching(plan, "https://example.com/")).toHaveLength(1);
  });

  test("an exact site-location entry seeds its host, and main leaves only that host", () => {
    const plan = planBootstrapScripts(
      makeSettings({ siteLocations: [entry("1", ["=www.example.com"])] })
    );
    expect(plan.map((i) => i.id)).toEqual(["gs-tz-bootstrap", "gs-tz-bootstrap-site-0"]);
    expect(plan[0].excludeMatches).toContain("*://www.example.com/*");
    expect(plan[1].matches).toEqual(["http://www.example.com/*", "https://www.example.com/*"]);
    expect(matching(plan, "https://www.example.com/")).toEqual([plan[1]]);
    expect(matching(plan, "https://a.www.example.com/")).toEqual([plan[0]]);
    expect(matching(plan, "https://example.com/")).toEqual([plan[0]]);
  });

  test("an exact entry outranks a broader entry on its host only", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        siteLocations: [
          entry("1", ["example.com"]),
          entry("2", ["=www.example.com"], { timezone: MEXICO_CITY_TZ }),
        ],
      })
    );
    const [, broad, exact] = plan;
    expect(broad.excludeMatches).toContain("*://www.example.com/*");
    expect(exact.excludeMatches).not.toContain("*://*.example.com/*");
    expect(matching(plan, "https://www.example.com/")).toEqual([exact]);
    expect(matching(plan, "https://a.www.example.com/")).toEqual([broad]);
    expect(matching(plan, "https://example.com/")).toEqual([broad]);
  });

  test("allowlist: an exact allowlist entry covers the same exact entry, not the whole site", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "allowlist",
        allowlist: ["=chatgpt.com", "=openai.com"],
        siteLocations: [
          entry("1", ["=chatgpt.com"]),
          entry("2", ["openai.com"], { timezone: MEXICO_CITY_TZ }),
        ],
      })
    );
    expect(plan.map((i) => i.id)).toEqual(["gs-tz-bootstrap", "gs-tz-bootstrap-site-0"]);
    const site = plan[1];
    expect(site.matches).toEqual(["http://chatgpt.com/*", "https://chatgpt.com/*"]);
    expect(matching(plan, "https://chatgpt.com/")).toEqual([site]);
    expect(matching(plan, "https://openai.com/")).toEqual([]);
  });

  test("site group and link tokens never become match patterns", () => {
    const tokens = ["geosite:google", "geosite:google@cn", "list:https://example.org/a.txt"];
    const shape = (plan: BootstrapPlanItem[]) =>
      plan.map((i) => ({
        id: i.id,
        matches: i.matches,
        excludeMatches: i.excludeMatches,
        allFrames: i.allFrames,
      }));
    for (const scopeMode of ["all", "allowlist", "denylist"] as const) {
      const typed = {
        scopeMode,
        allowlist: ["example.com"],
        denylist: ["example.net"],
        siteLocations: [entry("1", ["twitch.tv"])],
      };
      const plan = planBootstrapScripts(
        makeSettings({
          scopeMode,
          allowlist: [...tokens, "example.com"],
          denylist: ["example.net", ...tokens],
          siteLocations: [entry("1", [tokens[0], "twitch.tv", tokens[2]])],
        })
      );
      expect(plan.length, scopeMode).toBeGreaterThan(0);
      for (const item of plan) {
        for (const p of [...item.matches, ...item.excludeMatches]) {
          expect(p, scopeMode).not.toMatch(/geosite|list:|example\.org/);
        }
        // No group data was passed, so there's nothing to gate on.
        expect(item, scopeMode).not.toHaveProperty("gate");
      }
      expect(shape(plan), scopeMode).toEqual(shape(planBootstrapScripts(makeSettings(typed))));
    }
  });
});

// ─────────────────────────────── Property ───────────────────────────────

/** Patterns site locations may use (unique across entries). */
const ENTRY_POOL = [
  "example.com",
  "*.example.com",
  "a.example.com",
  "https://example.com",
  "example.com:8080",
  "*.com",
  "test.org",
  "localhost",
  "127.0.0.1",
  "münchen.de",
];

/** Filters may also use paths and a wildcard host. */
const FILTER_POOL = [...ENTRY_POOL, "*", "example.com/app", "*://test.org", "http://*.test.org"];

const URL_POOL = [
  "http://example.com/",
  "https://example.com/",
  "https://example.com:8080/",
  "http://example.com:8080/x",
  "https://www.example.com/",
  "https://a.example.com/",
  "https://b.a.example.com/",
  "https://example.com/app/page",
  "https://foo.com/",
  "https://com/",
  "https://example.net/",
  "https://test.org/",
  "http://sub.test.org/",
  "http://localhost:3000/",
  "http://dev.localhost/",
  "http://127.0.0.1/",
  "http://127.0.0.1:8080/",
  "https://xn--mnchen-3ya.de/",
  "https://www.münchen.de/",
  "https://addons.mozilla.org/",
  "https://chrome.google.com/webstore",
  "file:///tmp/x.html",
];

const ENTRY_PLACES = [
  { location: DUBLIN, timezone: DUBLIN_TZ, locationName: DUBLIN_NAME },
  { location: MEXICO_CITY, timezone: MEXICO_CITY_TZ, locationName: MEXICO_CITY_NAME },
  {
    location: { latitude: 40.7128, longitude: -74.006, accuracy: 45 },
    timezone: { identifier: "America/New_York", offset: 300, dstOffset: 60 },
    locationName: null,
  },
];

const settingsArb = fc
  .record({
    scopeMode: fc.constantFrom("all" as const, "allowlist" as const, "denylist" as const),
    allowlist: fc.subarray(FILTER_POOL),
    denylist: fc.subarray(FILTER_POOL),
    // For each pool pattern: which entry owns it (-1 = none).
    owners: fc.array(fc.integer({ min: -1, max: ENTRY_PLACES.length - 1 }), {
      minLength: ENTRY_POOL.length,
      maxLength: ENTRY_POOL.length,
    }),
    ids: fc.shuffledSubarray(["10", "20", "30"], { minLength: 3, maxLength: 3 }),
    updatedAt: fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 3, maxLength: 3 }),
    hasMainTimezone: fc.boolean(),
  })
  .map((r): Settings => {
    const siteLocations: SiteLocation[] = [];
    ENTRY_PLACES.forEach((place, i) => {
      const patterns = ENTRY_POOL.filter((_, p) => r.owners[p] === i);
      if (patterns.length === 0) return;
      siteLocations.push(
        makeSiteLocation({ id: r.ids[i], patterns, updatedAt: r.updatedAt[i], ...place })
      );
    });
    return makeSettings({
      scopeMode: r.scopeMode,
      allowlist: r.allowlist,
      denylist: r.denylist,
      timezone: r.hasMainTimezone ? TOKYO_TZ : null,
      siteLocations,
    });
  });

describe("planBootstrapScripts: property", () => {
  test("pools are canonical patterns", () => {
    for (const p of FILTER_POOL) expect(parsePattern(p)).toBe(p);
  });

  test("at most one script matches a URL, and a matching script agrees with the page payload", async () => {
    await fc.assert(
      fc.property(settingsArb, async (settings) => {
        const plan = planBootstrapScripts(settings);
        for (const url of URL_POOL) {
          const hits = matching(plan, url);
          expect(hits.length, `${url}: ${hits.map((h) => h.id).join(", ")}`).toBeLessThanOrEqual(1);
          if (hits.length === 0) continue;
          const page = await buildPagePayload(settings, url);
          const reg = planSeedRegistrations([hits[0]], "1")[0];
          // Absent is allowed (a zone or language without a file), never wrong.
          if (!reg) continue;
          const early = registeredValues(reg);
          expect(page.enabled, url).toBe(true);
          expect(early.zone, url).toBe(page.timezone?.identifier);
          expect(early.locale, url).toBe(page.locale?.tag);
        }
      }),
      { numRuns: 300 }
    );
  });
});

// ─────────────────────────────── registerNow ───────────────────────────────

describe("registerNow", () => {
  afterEach(() => {
    vi.doUnmock("@/background/restricted-url");
    vi.resetModules();
  });

  type Registration = Record<string, unknown> & { id: string; js: string[] };

  function batches(register: { mock: { calls: unknown[][] } }): Registration[][] {
    return register.mock.calls.map((c) => c[0] as Registration[]);
  }

  test("one batched register, main first; an unchanged call touches nothing", async () => {
    vi.resetModules();
    const scripting = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      const s = makeSettings({
        siteLocations: [entry("1", ["twitch.tv"], { timezone: MEXICO_CITY_TZ })],
      });
      await updateBootstrapRegistration(s);
      await updateBootstrapRegistration(s);

      expect(scripting.log).toEqual(["register"]);
      const [batch] = batches(scripting.register);
      expect(batch.map((r) => r.id)).toEqual([
        "gs-seed-1.0.0-gs-tz-bootstrap",
        "gs-seed-1.0.0-gs-tz-bootstrap-site-0",
      ]);
      for (const r of batch) {
        expect(r.runAt).toBe("document_start");
        expect(r.world).toBe("ISOLATED");
        // Every frame; the scope file decides in the page.
        expect(r.allFrames).toBe(true);
        expect(r.js[0]).toBe("content/seed/scope-top.js");
        expect(r).toHaveProperty("excludeMatches");
      }
      expect(registeredValues(batch[0]).zone).toBe(TOKYO_TZ.identifier);
      expect(registeredValues(batch[1]).zone).toBe(MEXICO_CITY_TZ.identifier);
      for (const r of batch) {
        expect(r.persistAcrossSessions).toBe(true);
        for (const file of r.js) expect(file).toMatch(/^content\/seed\//);
      }
    } finally {
      scripting.restore();
    }
  });

  test("nothing to seed: nothing registered, and the old seeds are removed", async () => {
    vi.resetModules();
    const scripting = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      expect(scripting.registered).toHaveLength(1);
      await updateBootstrapRegistration(makeSettings({ enabled: false }));
      await updateBootstrapRegistration(makeSettings({ timezone: null }));
      await updateBootstrapRegistration(makeSettings({ earlyProtection: false }));
      expect(scripting.log).toEqual(["register", "unregister"]);
      expect(scripting.registered).toEqual([]);
    } finally {
      scripting.restore();
    }
  });

  test("an empty excludeMatches list is omitted, not sent empty", async () => {
    vi.resetModules();
    vi.doMock("@/background/restricted-url", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/background/restricted-url")>()),
      RESTRICTED_DOMAINS: [],
    }));
    const scripting = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(makeSettings());
      const [batch] = batches(scripting.register);
      expect(batch).toHaveLength(1);
      expect(batch[0]).not.toHaveProperty("excludeMatches");
      expect(batch[0].matches).toEqual(HTTP_ALL);
      expect(batch[0].allFrames).toBe(true);
    } finally {
      scripting.restore();
    }
  });

  // Review F19: the scripts from older settings must not stay live while their
  // replacements are registered, and an overtaken call must not register.
  describe("replacing the live scripts", () => {
    const A = "https://a.test/";
    const MOVED = makeSettings({
      siteLocations: [entry("1", ["b.test"], { timezone: MEXICO_CITY_TZ })],
    });
    const START = makeSettings({
      siteLocations: [entry("1", ["a.test"], { timezone: MEXICO_CITY_TZ })],
    });
    const REMOVED = makeSettings({ siteLocations: [] });

    /** The scripting mock, plus the scripts registered right now. */
    function liveScripting() {
      const scripting = installScriptingMock();
      return { scripting, live: () => scripting.registered as Registration[] };
    }

    /** The zones the live scripts would seed on `url`. */
    function seededZones(live: Registration[], url: string): unknown[] {
      return live
        .filter((r) =>
          scriptMatchesUrl(r as unknown as { matches: string[]; excludeMatches?: string[] }, url)
        )
        .map((r) => registeredValues(r).zone);
    }

    async function importRegistrar() {
      vi.resetModules();
      return import("@/background/bootstrap-register");
    }

    for (const [label, next] of [
      ["moving the pattern", MOVED],
      ["removing the entry", REMOVED],
    ] as const) {
      test(`${label}: no stale script covers the old host while the new ones register`, async () => {
        const { scripting, live } = liveScripting();
        try {
          const { updateBootstrapRegistration } = await importRegistrar();
          await updateBootstrapRegistration(START);
          expect(seededZones(live(), A)).toEqual([MEXICO_CITY_TZ.identifier]);

          const gate = deferred<void>();
          const register = scripting.register.getMockImplementation() as (
            s: unknown
          ) => Promise<void>;
          scripting.register.mockImplementationOnce(async (scripts: unknown) => {
            await gate.promise;
            return register(scripts);
          });
          const refresh = updateBootstrapRegistration(next);
          await flush();
          expect(seededZones(live(), A), "while registering").toEqual([]);
          gate.resolve();
          await refresh;
          expect(seededZones(live(), A)).toEqual([TOKYO_TZ.identifier]);
        } finally {
          scripting.restore();
        }
      });
    }

    test("a failed registration leaves no scripts", async () => {
      const { scripting, live } = liveScripting();
      try {
        const { updateBootstrapRegistration } = await importRegistrar();
        await updateBootstrapRegistration(START);
        scripting.register.mockImplementationOnce(() => Promise.reject(new Error("rejected")));
        await updateBootstrapRegistration(MOVED);
        expect(live()).toEqual([]);
      } finally {
        scripting.restore();
      }
    });

    test("an overtaken call unregisters but never registers", async () => {
      const { scripting, live } = liveScripting();
      try {
        const { updateBootstrapRegistration } = await importRegistrar();
        await updateBootstrapRegistration(START);
        scripting.register.mockClear();

        const gate = deferred<void>();
        const unregister = scripting.unregister.getMockImplementation() as () => Promise<void>;
        scripting.unregister.mockImplementationOnce(async () => {
          await gate.promise;
          return unregister();
        });
        const older = updateBootstrapRegistration(MOVED);
        await flush();
        const newer = updateBootstrapRegistration(REMOVED);
        gate.resolve();
        await Promise.all([older, newer]);

        // Only REMOVED's scripts were ever registered: none seeds b.test with
        // MOVED's entry.
        expect(scripting.register).toHaveBeenCalledTimes(1);
        expect(seededZones(live(), "https://b.test/")).toEqual([TOKYO_TZ.identifier]);
        expect(seededZones(live(), A)).toEqual([TOKYO_TZ.identifier]);
      } finally {
        scripting.restore();
      }
    });

    // Issue #295 verification, P5: a zone change used to remove the seeds and
    // register new ones, so an opaque frame made in between read the real zone.
    test("a zone-only change swaps the files in place: the page is never unseeded", async () => {
      const { scripting, live } = liveScripting();
      try {
        const { updateBootstrapRegistration } = await importRegistrar();
        await updateBootstrapRegistration(START);
        scripting.log.length = 0;
        const gate = deferred<void>();
        const update = scripting.update.getMockImplementation() as (s: unknown) => Promise<void>;
        scripting.update.mockImplementationOnce(async (scripts: unknown) => {
          await gate.promise;
          return update(scripts);
        });
        const refresh = updateBootstrapRegistration({ ...START, timezone: DUBLIN_TZ });
        await flush();
        expect(seededZones(live(), "https://c.test/"), "while swapping").toEqual([
          TOKYO_TZ.identifier,
        ]);
        gate.resolve();
        await refresh;
        expect(scripting.log).toEqual(["update"]);
        expect(seededZones(live(), "https://c.test/")).toEqual([DUBLIN_TZ.identifier]);
        expect(seededZones(live(), A)).toEqual([MEXICO_CITY_TZ.identifier]);
      } finally {
        scripting.restore();
      }
    });

    test("a failed swap falls back to re-registering", async () => {
      const { scripting, live } = liveScripting();
      try {
        const { updateBootstrapRegistration } = await importRegistrar();
        await updateBootstrapRegistration(START);
        scripting.update.mockImplementationOnce(() => Promise.reject(new Error("no")));
        await updateBootstrapRegistration({ ...START, timezone: DUBLIN_TZ });
        expect(seededZones(live(), "https://c.test/")).toEqual([DUBLIN_TZ.identifier]);
      } finally {
        scripting.restore();
      }
    });
  });
});
