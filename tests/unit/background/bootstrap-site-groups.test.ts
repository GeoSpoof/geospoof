/**
 * Firefox early protection with site groups (plan item 13). A group's entries
 * become match patterns: allowed groups in a script's `matches`, denied groups
 * and the site locations' groups in `excludeMatches`. The invariant still
 * holds: the bootstrap may be absent but must never be wrong.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import * as fc from "fast-check";
import type { Settings, SiteLocation } from "@/shared/types/settings";
import { DEFAULT_SETTINGS } from "@/shared/types/settings";
import {
  createSiteGroupLookup,
  frameEntries,
  unionGroupStrings,
  type SiteGroupData,
  type SiteGroupStrings,
} from "@/shared/site-groups/matcher";
import {
  MAX_GROUP_PATTERNS,
  planSeedRegistrations,
  earlyGroupPatternCount,
  planBootstrapScripts,
  type BootstrapPlanItem,
} from "@/background/bootstrap-register";
import { buildPagePayload } from "@/background/page-payload";
import { RESTRICTED_DOMAINS } from "@/background/restricted-url";
import {
  __resetSiteGroupStoreForTest,
  writeSiteGroupData,
  type StoredSiteGroup,
} from "@/background/site-groups-store";
import { flush, installScriptingMock, registeredValues } from "../../helpers/cadence";
import { scriptMatchesUrl } from "../../helpers/match-pattern";
import { installLocalStore, storedGroup } from "../../helpers/site-groups";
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
import vectors from "../../fixtures/site-group-vectors.json";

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

function strings(domains: readonly string[], fulls: readonly string[] = []): SiteGroupStrings {
  return { d: frameEntries(domains), f: frameEntries(fulls) };
}

/** The planned items that run on `url`. */
function seeding(plan: BootstrapPlanItem[], url: string): BootstrapPlanItem[] {
  return plan.filter((item) => scriptMatchesUrl(item, url));
}

function ids(plan: BootstrapPlanItem[]): string[] {
  return plan.map((i) => i.id);
}

// ─────────────────────────────── Planner ───────────────────────────────

describe("planBootstrapScripts: allowlist groups", () => {
  const T = strings(["example.com"]);
  const S = strings(["stream.example.com"]);
  const groups = { "geosite:t": T, "geosite:s": S };

  test("a groups script on the allowed groups' hosts, minus the site locations'", () => {
    const s = makeSettings({
      scopeMode: "allowlist",
      allowlist: ["geosite:t", "example.org"],
      siteLocations: [entry("1", ["geosite:s", "twitch.tv"])],
    });
    const plan = planBootstrapScripts(s, groups);
    expect(ids(plan)).toEqual(["gs-tz-bootstrap", "gs-tz-bootstrap-groups"]);
    expect(plan[0].excludeMatches).toContain("*://*.stream.example.com/*");
    expect(plan[0].groupPatterns).toBe(1);
    expect(plan[1]).toEqual({
      id: "gs-tz-bootstrap-groups",
      matches: ["*://*.example.com/*"],
      excludeMatches: [
        ...[...RESTRICTED, "*://*.twitch.tv/*"].sort(),
        "*://*.stream.example.com/*",
      ],
      allFrames: false,
      settings: s,
      groupPatterns: 2,
    });

    expect(ids(seeding(plan, "https://www.example.com/"))).toEqual(["gs-tz-bootstrap-groups"]);
    expect(seeding(plan, "https://stream.example.com/"), "a site location's group").toEqual([]);
    expect(ids(seeding(plan, "https://example.org/"))).toEqual(["gs-tz-bootstrap"]);
    expect(seeding(plan, "https://other.net/")).toEqual([]);
    expect(seeding(plan, "https://twitch.tv/")).toEqual([]);
    expect(seeding(plan, "https://addons.mozilla.org/")).toEqual([]);
  });

  test("the groups script also leaves out a site location's typed hosts", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "allowlist",
        allowlist: ["geosite:t"],
        siteLocations: [entry("1", ["=www.example.com", "a.example.com:8080"])],
      }),
      groups
    );
    expect(ids(plan)).toEqual(["gs-tz-bootstrap-groups"]);
    expect(plan[0].matches).toEqual(["*://*.example.com/*"]);
    expect(plan[0].excludeMatches).toEqual(
      expect.arrayContaining(["*://www.example.com/*", "*://*.a.example.com/*"])
    );
    expect(seeding(plan, "https://www.example.com/")).toEqual([]);
    expect(seeding(plan, "https://a.example.com/")).toEqual([]);
    expect(seeding(plan, "https://b.example.com/")).toEqual(plan);
  });

  test("several allowed groups become one script, as their union", () => {
    const plan = planBootstrapScripts(
      makeSettings({ scopeMode: "allowlist", allowlist: ["geosite:t", "geosite:s"] }),
      groups
    );
    expect(ids(plan)).toEqual(["gs-tz-bootstrap-groups"]);
    expect([...plan[0].matches].sort()).toEqual([
      "*://*.example.com/*",
      "*://*.stream.example.com/*",
    ]);
  });

  test("no groups script without allowed group data or a main timezone", () => {
    expect(
      planBootstrapScripts(makeSettings({ scopeMode: "allowlist", allowlist: ["geosite:t"] }), {})
    ).toEqual([]);
    const typedOnly = planBootstrapScripts(
      makeSettings({ scopeMode: "allowlist", allowlist: ["geosite:missing", "example.org"] }),
      groups
    );
    expect(ids(typedOnly)).toEqual(["gs-tz-bootstrap"]);
    expect(typedOnly[0]).not.toHaveProperty("groupPatterns");
    expect(
      planBootstrapScripts(
        makeSettings({ scopeMode: "allowlist", allowlist: ["geosite:t"], timezone: null }),
        groups
      )
    ).toEqual([]);
  });

  test("allowed groups only count in allowlist mode", () => {
    for (const scopeMode of ["all", "denylist"] as const) {
      const plan = planBootstrapScripts(
        makeSettings({ scopeMode, allowlist: ["geosite:t"] }),
        groups
      );
      expect(ids(plan), scopeMode).toEqual(["gs-tz-bootstrap"]);
      expect(plan[0], scopeMode).not.toHaveProperty("groupPatterns");
    }
  });
});

describe("planBootstrapScripts: denylist groups", () => {
  const T = strings(["example.com"], ["exact.example.net"]);
  const groups = { "geosite:t": T };

  test("the main script skips the denied groups' hosts", () => {
    const plan = planBootstrapScripts(
      makeSettings({ scopeMode: "denylist", denylist: ["geosite:t", "example.org"] }),
      groups
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].matches).toEqual(HTTP_ALL);
    expect(plan[0].allFrames).toBe(false);
    expect(plan[0].excludeMatches).toEqual([
      ...[...RESTRICTED, "*://*.example.org/*"].sort(),
      "*://*.example.com/*",
      "*://exact.example.net/*",
    ]);

    expect(seeding(plan, "https://example.com/")).toEqual([]);
    expect(seeding(plan, "https://www.example.com/")).toEqual([]);
    expect(seeding(plan, "https://exact.example.net/")).toEqual([]);
    expect(seeding(plan, "https://a.exact.example.net/")).toEqual(plan);
    expect(seeding(plan, "https://example.net/")).toEqual(plan);
    expect(seeding(plan, "https://foo.org/")).toEqual(plan);
    expect(seeding(plan, "https://example.org/")).toEqual([]);
  });

  test("denied groups only count in denylist mode", () => {
    for (const scopeMode of ["all", "allowlist"] as const) {
      const plan = planBootstrapScripts(
        makeSettings({ scopeMode, allowlist: ["example.org"], denylist: ["geosite:t"] }),
        groups
      );
      expect(plan, scopeMode).toHaveLength(1);
      expect(plan[0], scopeMode).not.toHaveProperty("groupPatterns");
    }
  });

  test("site-location groups and denied groups are both excluded from the main script", () => {
    const S = strings(["twitch.tv"]);
    const plan = planBootstrapScripts(
      makeSettings({
        scopeMode: "denylist",
        denylist: ["geosite:t"],
        siteLocations: [entry("1", ["geosite:s"])],
      }),
      { ...groups, "geosite:s": S }
    );
    expect(ids(plan)).toEqual(["gs-tz-bootstrap"]);
    expect(plan[0].groupPatterns).toBe(3);
    expect(seeding(plan, "https://www.twitch.tv/")).toEqual([]);
    expect(seeding(plan, "https://www.example.com/")).toEqual([]);
    expect(seeding(plan, "https://foo.org/")).toEqual(plan);
  });
});

describe("planBootstrapScripts: site-location groups", () => {
  const S = strings(["example.com"]);
  const groups = { "geosite:s": S };

  test("excluded from the main script; per-site scripts get no group data", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        siteLocations: [
          entry("1", ["geosite:s", "twitch.tv"]),
          entry("2", ["chatgpt.com"], { timezone: MEXICO_CITY_TZ }),
        ],
      }),
      groups
    );
    expect(ids(plan)).toEqual([
      "gs-tz-bootstrap",
      "gs-tz-bootstrap-site-0",
      "gs-tz-bootstrap-site-1",
    ]);
    expect(plan[0].excludeMatches).toContain("*://*.example.com/*");
    expect(plan[0].allFrames).toBe(false);
    for (const site of plan.slice(1)) {
      expect(site).not.toHaveProperty("groupPatterns");
      for (const p of [...site.matches, ...site.excludeMatches]) {
        expect(p).not.toMatch(/geosite|example\.com/);
      }
    }
    expect(plan[1].matches).toEqual(["http://*.twitch.tv/*", "https://*.twitch.tv/*"]);

    expect(seeding(plan, "https://www.example.com/"), "the group's location applies").toEqual([]);
    expect(ids(seeding(plan, "https://twitch.tv/"))).toEqual(["gs-tz-bootstrap-site-0"]);
    expect(ids(seeding(plan, "https://chatgpt.com/"))).toEqual(["gs-tz-bootstrap-site-1"]);
    expect(ids(seeding(plan, "https://other.org/"))).toEqual(["gs-tz-bootstrap"]);
  });

  test("a typed pattern of another entry still seeds inside a group's hosts (typed beats group)", () => {
    const plan = planBootstrapScripts(
      makeSettings({
        siteLocations: [
          entry("1", ["geosite:s"]),
          entry("2", ["www.example.com"], { timezone: MEXICO_CITY_TZ }),
        ],
      }),
      groups
    );
    const site = plan.find((i) => i.id === "gs-tz-bootstrap-site-1")!;
    expect(seeding(plan, "https://www.example.com/")).toEqual([site]);
    expect(site.settings.timezone).toEqual(MEXICO_CITY_TZ);
  });
});

describe("planBootstrapScripts: denied groups and per-site scripts", () => {
  /** A deny group with domain entries, full entries, a single-label entry and nested names. */
  const DENY = strings(
    ["ads.example.com", "cn", "b.sub.example.net"],
    ["exact.example.org", "x.full.example.io"]
  );

  /** [pattern, a URL the pattern matches, whether a denied group may touch its hosts] */
  const CASES: Array<[string, string, boolean]> = [
    ["example.com", "https://example.com/", true],
    ["*.example.com", "https://a.example.com/", true],
    ["ads.example.com", "https://ads.example.com/", true],
    ["www.ads.example.com", "https://www.ads.example.com/", true],
    ["=www.ads.example.com", "https://www.ads.example.com/", true],
    ["foo.cn", "https://foo.cn/", true],
    ["=exact.example.org", "https://exact.example.org/", true],
    ["exact.example.org", "https://exact.example.org/", true],
    ["*.exact.example.org", "https://a.exact.example.org/", false],
    ["example.org", "https://example.org/", true],
    ["=example.org", "https://example.org/", false],
    ["*.full.example.io", "https://a.full.example.io/", true],
    ["=full.example.io", "https://full.example.io/", false],
    ["*.example.io", "https://a.example.io/", true],
    ["sub.example.net", "https://sub.example.net/", true],
    ["=sub.example.net", "https://sub.example.net/", false],
    ["=b.sub.example.net", "https://b.sub.example.net/", true],
    ["*.b.sub.example.net", "https://x.b.sub.example.net/", true],
    ["twitch.tv", "https://twitch.tv/", false],
    ["https://twitch.tv", "https://twitch.tv/", false],
    ["127.0.0.1", "http://127.0.0.1/", false],
  ];

  test.each(CASES)("%s seeds %s unless a denied group touches it (%s)", (pattern, url, touched) => {
    const settings = makeSettings({
      scopeMode: "denylist",
      denylist: ["geosite:t"],
      siteLocations: [entry("1", [pattern])],
    });
    const plan = planBootstrapScripts(settings, { "geosite:t": DENY });
    const site = plan.find((i) => i.id === "gs-tz-bootstrap-site-0");
    expect(site).toBeDefined();
    expect(site).not.toHaveProperty("groupPatterns");
    expect(seeding(plan, url)).toEqual(touched ? [] : [site]);

    // Without the group's data the token matches nothing, and the pattern seeds.
    const bare = planBootstrapScripts(settings, {});
    expect(ids(seeding(bare, url))).toEqual(["gs-tz-bootstrap-site-0"]);
  });

  test("in allowlist and all modes the denylist's groups don't touch per-site scripts", () => {
    for (const scopeMode of ["all", "allowlist"] as const) {
      const plan = planBootstrapScripts(
        makeSettings({
          scopeMode,
          allowlist: ["example.com"],
          denylist: ["geosite:t"],
          siteLocations: [entry("1", ["example.com"])],
        }),
        { "geosite:t": DENY }
      );
      expect(ids(seeding(plan, "https://example.com/")), scopeMode).toEqual([
        "gs-tz-bootstrap-site-0",
      ]);
    }
  });
});

// ─────────────────────────────── Patterns ───────────────────────────────

describe("group match patterns", () => {
  describe("agree with createSiteGroupLookup on every fixture lookup case", () => {
    const fixtureGroups = vectors.lookup.groups as Record<
      string,
      { domains: string[]; full: string[] }
    >;
    const data: Record<string, SiteGroupData> = Object.fromEntries(
      Object.entries(fixtureGroups).map(([token, g]) => [
        token,
        {
          d: frameEntries(g.domains),
          f: frameEntries(g.full),
          n: g.domains.length + g.full.length,
        },
      ])
    );
    const lookup = createSiteGroupLookup(data);

    test.each(vectors.lookup.cases)("$token has $host → $expected", ({ token, host, expected }) => {
      const has = lookup.has(token, host);
      expect(has).toBe(expected);
      const g = unionGroupStrings(data, [token]);
      if (g === null || host === "") {
        // No data or no hostname: no page to run on.
        expect(has).toBe(false);
        return;
      }
      const url = `https://${host}/`;
      const planned = (scopeMode: "allowlist" | "denylist") =>
        planBootstrapScripts(makeSettings({ scopeMode, allowlist: [token], denylist: [token] }), {
          [token]: g,
        });
      expect(seeding(planned("allowlist"), url).length > 0, "allow").toBe(has);
      expect(seeding(planned("denylist"), url).length > 0, "deny").toBe(!has);
    });
  });

  const BAD = strings(["example.com", "bad host"], ["[2001:db8::1]", "a.test:80"]);
  const groups = { "geosite:t": BAD };

  test("a denied group with an entry no pattern can name drops the script", () => {
    expect(
      planBootstrapScripts(makeSettings({ scopeMode: "denylist", denylist: ["geosite:t"] }), groups)
    ).toEqual([]);
  });

  test("an allowed group keeps the entries a pattern can name", () => {
    const plan = planBootstrapScripts(
      makeSettings({ scopeMode: "allowlist", allowlist: ["geosite:t"] }),
      groups
    );
    expect(plan[0].matches).toEqual(["*://*.example.com/*", "*://[2001:db8::1]/*"]);
  });

  test("a script that would pass the pattern limit is dropped", () => {
    const many = strings(Array.from({ length: MAX_GROUP_PATTERNS + 1 }, (_, i) => `h${i}.test`));
    const settings = makeSettings({ scopeMode: "denylist", denylist: ["geosite:t"] });
    expect(planBootstrapScripts(settings, { "geosite:t": many })).toEqual([]);
    const fits = strings(Array.from({ length: MAX_GROUP_PATTERNS }, (_, i) => `h${i}.test`));
    expect(planBootstrapScripts(settings, { "geosite:t": fits })).toHaveLength(1);
  }, 30_000);

  test("with no pattern budget (Chromium), a script that needs group patterns is dropped", () => {
    const settings = makeSettings({ scopeMode: "denylist", denylist: ["geosite:t"] });
    expect(planBootstrapScripts(settings, groups, 0)).toEqual([]);
    const allow = makeSettings({ scopeMode: "allowlist", allowlist: ["geosite:t", "a.test"] });
    expect(planBootstrapScripts(allow, groups, 0).map((i) => i.id)).toEqual(["gs-tz-bootstrap"]);
  });

  test("turned off, nothing is planned", () => {
    expect(planBootstrapScripts(makeSettings({ earlyProtection: false }), {})).toEqual([]);
  });
});

// ─────────────────────────────── Property ───────────────────────────────

/** The group data the property runs with; `geosite:missing` has none. */
const GROUPS: Record<string, StoredSiteGroup> = {
  "geosite:a": storedGroup(["example.com", "cn"], {}, ["exact.test.org"]),
  "geosite:b": storedGroup(["a.example.com", "twitch.tv"]),
  "list:https://example.org/l.txt": storedGroup(["sub.test.org"], { source: "link" }, [
    "example.net",
  ]),
};

const TOKENS = ["geosite:a", "geosite:b", "geosite:missing", "list:https://example.org/l.txt"];

/** Entries site locations may use (unique across entries). */
const ENTRY_POOL = [
  "example.com",
  "*.example.com",
  "a.example.com",
  "=example.com",
  "=www.example.com",
  "https://example.com",
  "test.org",
  "=test.org",
  "*.test.org",
  "twitch.tv",
  "localhost",
  "127.0.0.1",
  ...TOKENS,
];

/** Filters may also use paths, ports and a wildcard host. */
const FILTER_POOL = [
  ...ENTRY_POOL,
  "*",
  "example.com/app",
  "=https://example.com",
  "=a.example.com:8080",
  "foo.cn",
];

const URL_POOL = [
  "http://example.com/",
  "https://example.com/",
  "https://example.com:8080/",
  "https://example.com/app/page",
  "https://www.example.com/",
  "https://a.example.com/",
  "https://a.example.com:8080/",
  "https://b.a.example.com/",
  "https://foo.cn/",
  "https://exact.test.org/",
  "https://test.org/",
  "https://sub.test.org/",
  "https://x.sub.test.org/",
  "https://example.net/",
  "https://www.example.net/",
  "https://twitch.tv/",
  "https://www.twitch.tv/",
  "http://localhost:3000/",
  "http://127.0.0.1/",
  "https://other.org/",
  "https://addons.mozilla.org/",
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

describe("planBootstrapScripts with site groups: property", () => {
  beforeEach(async () => {
    __resetSiteGroupStoreForTest();
    installLocalStore();
    // The page payload reads the same data through the store's lookup.
    await writeSiteGroupData(GROUPS);
  });

  afterEach(() => {
    __resetSiteGroupStoreForTest();
  });

  test("every script that seeds a URL agrees with the page payload", async () => {
    await fc.assert(
      fc.property(settingsArb, async (settings) => {
        const plan = planBootstrapScripts(settings, GROUPS);
        for (const url of URL_POOL) {
          const hits = seeding(plan, url);
          if (hits.length === 0) continue;
          const page = await buildPagePayload(settings, url);
          for (const hit of hits) {
            const at = `${url} (${hit.id})`;
            expect(page.enabled, at).toBe(true);
            const reg = planSeedRegistrations([hit], "1")[0];
            // Absent is allowed (a zone or language without a file), never wrong.
            if (!reg) continue;
            const early = registeredValues(reg);
            expect(early.zone, at).toBe(page.timezone?.identifier);
            expect(early.locale, at).toBe(page.locale?.tag);
          }
        }
      }),
      { numRuns: 300 }
    );
  });
});

// ─────────────────────────────── registerNow ───────────────────────────────

describe("registerNow uses the store's group data", () => {
  afterEach(() => {
    vi.resetModules();
  });

  type Registration = BootstrapPlanItem & { js: string[] };

  test("the groups' hosts are registered as match patterns", async () => {
    vi.resetModules();
    installLocalStore();
    const scripting = installScriptingMock();
    try {
      const store = await import("@/background/site-groups-store");
      await store.writeSiteGroupData({
        "geosite:t": storedGroup(["example.com"]),
        "geosite:s": storedGroup(["stream.example.com"]),
      });
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(
        makeSettings({
          scopeMode: "allowlist",
          allowlist: ["geosite:t", "twitch.tv"],
          siteLocations: [entry("1", ["geosite:s", "twitch.tv"], { timezone: MEXICO_CITY_TZ })],
        })
      );

      expect(scripting.register).toHaveBeenCalledTimes(1);
      const [batch] = scripting.register.mock.calls[0] as [Registration[]];
      expect(batch.map((r) => r.id)).toEqual([
        "gs-seed-1.0.0-gs-tz-bootstrap",
        "gs-seed-1.0.0-gs-tz-bootstrap-groups",
        "gs-seed-1.0.0-gs-tz-bootstrap-site-0",
      ]);
      const [main, groupsScript, site] = batch;

      // The main script skips the site location's group.
      expect(main.excludeMatches).toContain("*://*.stream.example.com/*");
      expect(seeding([main], "https://www.twitch.tv/"), "the site location's host").toEqual([]);
      expect(groupsScript.matches).toEqual(["*://*.example.com/*"]);
      // Registered for every frame, but scoped to the top page and its opaque frames.
      expect(groupsScript.js[0]).toBe("content/seed/scope-top.js");
      expect(registeredValues(groupsScript).zone).toBe(TOKYO_TZ.identifier);
      expect(seeding([groupsScript], "https://www.example.com/")).toEqual([groupsScript]);
      expect(seeding([groupsScript], "https://stream.example.com/")).toEqual([]);
      expect(seeding([groupsScript], "https://other.org/")).toEqual([]);
      expect(registeredValues(site).zone).toBe(MEXICO_CITY_TZ.identifier);
    } finally {
      scripting.restore();
    }
  });

  const denySettings = () => makeSettings({ scopeMode: "denylist", denylist: ["geosite:t"] });
  const storedDenyGroup = () => ({
    siteGroupData: { v: 1, groups: { "geosite:t": storedGroup(["example.com"]) } },
  });

  test("an unloaded cache is read before planning, so a denied group is excluded", async () => {
    vi.resetModules();
    installLocalStore(storedDenyGroup());
    const scripting = installScriptingMock();
    try {
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(denySettings());

      expect(scripting.register).toHaveBeenCalledTimes(1);
      const [batch] = scripting.register.mock.calls[0] as [Registration[]];
      expect(seeding([batch[0]], "https://www.example.com/")).toEqual([]);
      expect(seeding([batch[0]], "https://other.org/")).toEqual([batch[0]]);
    } finally {
      scripting.restore();
    }
  });

  test("an unreadable cache registers nothing, and the next successful read registers the scripts", async () => {
    vi.resetModules();
    const local = installLocalStore(storedDenyGroup());
    // loadSettings' read failed earlier (the cache is unloaded), and so does registerNow's retry.
    local.get.mockImplementationOnce(() => Promise.reject(new Error("disk I/O")));
    const scripting = installScriptingMock();
    try {
      const store = await import("@/background/site-groups-store");
      const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
      await updateBootstrapRegistration(denySettings());

      // Absent, not wrong: planning with no data would seed the main zone on example.com.
      expect(scripting.registered).toEqual([]);
      expect(scripting.register).not.toHaveBeenCalled();
      expect(store.siteGroupCacheLoaded()).toBe(false);

      // A later loadSettings read succeeds and fills the cache.
      await store.loadSiteGroupCache();
      await flush();

      expect(scripting.register).toHaveBeenCalledTimes(1);
      const [batch] = scripting.register.mock.calls[0] as [Registration[]];
      expect(seeding([batch[0]], "https://www.example.com/")).toEqual([]);
      expect(seeding([batch[0]], "https://other.org/")).toEqual([batch[0]]);

      // Once registered, a further read is a no-op: the cache is already loaded.
      await store.loadSiteGroupCache();
      await flush();
      expect(scripting.register).toHaveBeenCalledTimes(1);
    } finally {
      scripting.restore();
    }
  });
});

describe("earlyGroupPatternCount", () => {
  afterEach(() => {
    __resetSiteGroupStoreForTest();
  });

  test("counts the group patterns even while the setting is off", async () => {
    __resetSiteGroupStoreForTest();
    installLocalStore();
    await writeSiteGroupData(GROUPS);
    const settings = makeSettings({
      earlyProtection: false,
      scopeMode: "denylist",
      denylist: ["geosite:a"],
    });
    expect(await earlyGroupPatternCount(settings)).toEqual({
      groupPatterns: 3,
      limit: MAX_GROUP_PATTERNS,
    });
    expect((await earlyGroupPatternCount(makeSettings())).groupPatterns).toBe(0);
  });

  test("counts past the cap, so the popup can say the lists are too large", async () => {
    __resetSiteGroupStoreForTest();
    installLocalStore();
    const domains = Array.from({ length: MAX_GROUP_PATTERNS + 1 }, (_, i) => `d${i}.example`);
    await writeSiteGroupData({ "geosite:big": storedGroup(domains) });
    const settings = makeSettings({ scopeMode: "denylist", denylist: ["geosite:big"] });
    expect((await earlyGroupPatternCount(settings)).groupPatterns).toBe(MAX_GROUP_PATTERNS + 1);
  });
});
