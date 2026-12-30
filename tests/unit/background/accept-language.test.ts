/**
 * Accept-Language header alignment.
 * Feature: locale-spoofing (Task 13.5) — Requirements 5.1, 5.4, 10.1, 10.5, 10.6, 15.4
 *
 * The invariant under test is the one that makes this feature safe rather than
 * harmful: the header value and the JS-reported locale must be two projections
 * of ONE decision. A browser claiming `fr-FR` from `navigator.language` while
 * sending `Accept-Language: en-US` is visibly tampered with — a stronger
 * fingerprinting signal than not spoofing at all — so "header agrees with
 * payload" is the property that matters most here.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import type { Settings } from "@/shared/types/settings";
import { MAX_SITE_LOCATIONS } from "@/shared/types/settings";
import {
  ACCEPT_LANGUAGE_RULE_IDS,
  DNR_RESOURCE_TYPES,
  _resetAcceptLanguageStateForTest,
  installAcceptLanguageRewriter,
  uninstallAcceptLanguageRewriter,
  planAcceptLanguageRules,
  refreshDnrRule,
  resolveAcceptLanguageFor,
  updateAcceptLanguageSettings,
  usesPerTabRules,
} from "@/background/accept-language";
import { resolveLocale, resolvePageLocale } from "@/shared/locale/resolver";
import { ENTRY_DUBLIN, ENTRY_MEXICO_CITY, makeSiteLocation } from "../../helpers/site-locations";

function makeSettings(overrides?: Partial<Settings>): Settings {
  return {
    enabled: true,
    location: { latitude: 48.8566, longitude: 2.3522, accuracy: 42 },
    timezone: { identifier: "Europe/Paris", offset: -60, dstOffset: 60 },
    locationName: { city: "Paris", country: "France", displayName: "Paris, France" },
    webrtcProtection: false,
    preserveGeolocationPrompt: false,
    earlyProtection: true,
    onboardingCompleted: true,
    version: "1.2",
    lastUpdated: Date.now(),
    vpnSyncEnabled: false,
    debuggerModeEnabled: false,
    autoSyncBlocked: false,
    proFeaturesBlocked: false,
    debugLogging: false,
    verbosityLevel: "INFO",
    theme: "system",
    uiLanguage: "",
    favorites: [],
    scopeMode: "all",
    allowlist: [],
    denylist: [],
    accuracySetting: { mode: "auto" },
    accuracySeed: 777,
    locationPrecision: { mode: "exact" },
    precisionSeed: 123456789,
    precisionCadence: "never" as const,
    localeSpoofing: { mode: "off" as const },
    siteLocations: [],
    ...overrides,
  };
}

const PAGE = "https://example.com/page";

describe("header agrees with the page payload (Req 5.1)", () => {
  test("the header leads with the same tag the page world is told to report", () => {
    for (const setting of [
      { mode: "custom" as const, locale: "fr-FR" },
      { mode: "custom" as const, locale: "ja" },
      { mode: "match" as const },
    ]) {
      const s = makeSettings({ localeSpoofing: setting });

      const header = resolveAcceptLanguageFor(s, PAGE);
      const payload = resolvePageLocale(
        s.localeSpoofing,
        s.timezone?.identifier ?? null,
        s.proFeaturesBlocked
      );

      expect(header).not.toBeNull();
      expect(payload).not.toBeNull();
      // The header must begin with exactly the tag navigator.language reports.
      expect(header!.startsWith(payload!.tag)).toBe(true);
      // And advertise the same list, in the same order.
      const headerTags = header!.split(",").map((p) => p.split(";")[0]);
      expect(headerTags).toEqual(payload!.languages);
    }
  });

  test("both are null together, so neither can spoof without the other", () => {
    const cases: Partial<Settings>[] = [
      { localeSpoofing: { mode: "off" } },
      { localeSpoofing: { mode: "match" }, timezone: null },
      { localeSpoofing: { mode: "custom", locale: "xx-ZZ" } },
    ];
    for (const overrides of cases) {
      const s = makeSettings(overrides);
      expect(resolveAcceptLanguageFor(s, PAGE)).toBeNull();
      expect(
        resolvePageLocale(s.localeSpoofing, s.timezone?.identifier ?? null, s.proFeaturesBlocked)
      ).toBeNull();
    }
  });

  test("the real language never appears in the header", () => {
    const s = makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });
    expect(resolveAcceptLanguageFor(s, PAGE)).not.toMatch(/en/i);
  });
});

describe("off by default (Req 10.5)", () => {
  test("default settings leave the header alone", () => {
    expect(resolveAcceptLanguageFor(makeSettings(), PAGE)).toBeNull();
  });

  test("master spoofing disabled leaves the header alone", () => {
    const s = makeSettings({
      enabled: false,
      localeSpoofing: { mode: "custom", locale: "fr-FR" },
    });
    expect(resolveAcceptLanguageFor(s, PAGE)).toBeNull();
  });
});

describe("site scoping (Req 10.6)", () => {
  test("allowlist mode: only in-scope sites get a rewritten header", () => {
    const s = makeSettings({
      localeSpoofing: { mode: "custom", locale: "fr-FR" },
      scopeMode: "allowlist",
      allowlist: ["example.com"],
    });
    expect(resolveAcceptLanguageFor(s, "https://example.com/page")).not.toBeNull();
    expect(resolveAcceptLanguageFor(s, "https://other.test/page")).toBeNull();
  });

  test("denylist mode: excluded sites keep their real header", () => {
    const s = makeSettings({
      localeSpoofing: { mode: "custom", locale: "fr-FR" },
      scopeMode: "denylist",
      denylist: ["blocked.test"],
    });
    expect(resolveAcceptLanguageFor(s, "https://example.com/page")).not.toBeNull();
    expect(resolveAcceptLanguageFor(s, "https://blocked.test/page")).toBeNull();
  });

  test("an undeterminable or restricted URL is never rewritten", () => {
    const s = makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });
    expect(resolveAcceptLanguageFor(s, undefined)).toBeNull();
    expect(resolveAcceptLanguageFor(s, "about:blank")).toBeNull();
  });
});

describe("Pro gate (Req 15.4)", () => {
  test("a gated user's header is never rewritten", () => {
    const s = makeSettings({
      localeSpoofing: { mode: "custom", locale: "fr-FR" },
      proFeaturesBlocked: true,
    });
    // __SAFARI__ is false in the test build, so the gate compiles to a
    // passthrough here; on Safari it forces `off`. Assert the two stay in step
    // rather than hardcoding one engine's outcome.
    const header = resolveAcceptLanguageFor(s, PAGE);
    const payload = resolvePageLocale(
      s.localeSpoofing,
      s.timezone?.identifier ?? null,
      s.proFeaturesBlocked
    );
    if (__SAFARI__) {
      expect(header).toBeNull();
      expect(payload).toBeNull();
    } else {
      expect(header).not.toBeNull();
      expect(payload).not.toBeNull();
    }
  });
});

describe("header format", () => {
  test("a region-qualified tag advertises the bare language as fallback", () => {
    const s = makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });
    const header = resolveAcceptLanguageFor(s, PAGE)!;
    expect(header.split(",")[0]).toBe("fr-FR");
    expect(header).toContain("fr;q=");
  });

  test("the leading entry carries no explicit q", () => {
    const s = makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });
    expect(resolveAcceptLanguageFor(s, PAGE)!.split(",")[0]).not.toContain("q=");
  });

  test("a language-only tag advertises a single entry", () => {
    const s = makeSettings({ localeSpoofing: { mode: "custom", locale: "ja" } });
    expect(resolveAcceptLanguageFor(s, PAGE)).toBe("ja");
  });
});

describe("site locations", () => {
  const acceptFor = (zone: string): string =>
    resolveLocale({ mode: "match" }, zone)!.acceptLanguage;
  const withSites = (overrides?: Partial<Settings>): Settings =>
    makeSettings({
      localeSpoofing: { mode: "match" },
      siteLocations: [ENTRY_DUBLIN, ENTRY_MEXICO_CITY],
      ...overrides,
    });
  const TABS = [
    { id: 1, url: "https://chatgpt.com/" }, // Dublin
    { id: 2, url: "https://www.twitch.tv/x" }, // Mexico City
    { id: 3, url: "https://example.com/" }, // main (Paris)
    { id: 4, url: "https://openai.com/c" }, // Dublin
    { id: 5, url: "about:blank" }, // restricted: no rule
    { url: "https://example.com/no-id" }, // no id: skipped
  ];

  test("a matched URL gets the site location's value", () => {
    const s = withSites();
    expect(resolveAcceptLanguageFor(s, "https://chatgpt.com/")).toBe(acceptFor("Europe/Dublin"));
    expect(resolveAcceptLanguageFor(s, "https://example.com/")).toBe(acceptFor("Europe/Paris"));
  });

  test("the rule ids cover one global rule plus one per site location", () => {
    expect(ACCEPT_LANGUAGE_RULE_IDS).toHaveLength(MAX_SITE_LOCATIONS + 1);
    expect(ACCEPT_LANGUAGE_RULE_IDS[0]).toBe(8801);
    expect(ACCEPT_LANGUAGE_RULE_IDS.at(-1)).toBe(8801 + MAX_SITE_LOCATIONS);
  });

  /**
   * The value Chromium sends for a tab: the highest-priority matching `set`
   * wins, and a tab in `excludedTabIds` doesn't match the global rule.
   */
  const headerForTab = (
    plan: ReturnType<typeof planAcceptLanguageRules>,
    tabId: number
  ): string | null => {
    const matching = plan.filter((rule) =>
      "tabIds" in rule.condition
        ? rule.condition.tabIds.includes(tabId)
        : !(rule.condition.excludedTabIds ?? []).includes(tabId)
    );
    matching.sort((a, b) => b.priority - a.priority);
    return matching[0]?.value ?? null;
  };

  test("with no site locations, 'all' mode keeps the single global rule", () => {
    const s = makeSettings({ localeSpoofing: { mode: "match" } });
    expect(usesPerTabRules(s)).toBe(false);
    expect(planAcceptLanguageRules(s, TABS)).toEqual([
      { id: 8801, priority: 1, value: acceptFor("Europe/Paris"), condition: { urlFilter: "*" } },
    ]);
  });

  test("Match mode with site locations keeps the global rule and layers the differing groups over it", () => {
    const s = withSites();
    expect(usesPerTabRules(s)).toBe(true);
    // Tab 3 (main location) needs no rule of its own: the global one covers it.
    const groups = [
      { value: acceptFor("Europe/Dublin"), tabIds: [1, 4] },
      { value: acceptFor("America/Mexico_City"), tabIds: [2] },
    ].sort((a, b) => (a.value < b.value ? -1 : 1));
    expect(planAcceptLanguageRules(s, TABS)).toEqual([
      { id: 8801, priority: 1, value: acceptFor("Europe/Paris"), condition: { urlFilter: "*" } },
      ...groups.map((g, i) => ({
        id: 8802 + i,
        priority: 2,
        value: g.value,
        condition: { tabIds: g.tabIds },
      })),
    ]);
  });

  test("a new tab, not yet in any rule, gets the main value from its first request", () => {
    const plan = planAcceptLanguageRules(withSites(), TABS);
    expect(headerForTab(plan, 99)).toBe(acceptFor("Europe/Paris"));
    expect(headerForTab(plan, 3)).toBe(acceptFor("Europe/Paris"));
    expect(headerForTab(plan, 5)).toBe(acceptFor("Europe/Paris")); // blank page, about to navigate
    expect(headerForTab(plan, 1)).toBe(acceptFor("Europe/Dublin"));
    expect(headerForTab(plan, 2)).toBe(acceptFor("America/Mexico_City"));
  });

  test("a site location whose zone yields no locale is excluded from the global rule", () => {
    const atSea = makeSiteLocation({
      id: "1700000000009",
      patterns: ["sea.example"],
      timezone: { identifier: "Etc/GMT+5", offset: -300, dstOffset: 0 },
    });
    const s = withSites({ siteLocations: [ENTRY_DUBLIN, atSea] });
    expect(resolveAcceptLanguageFor(s, "https://sea.example/")).toBeNull();
    const plan = planAcceptLanguageRules(s, [...TABS, { id: 6, url: "https://sea.example/" }]);
    expect(plan[0]).toEqual({
      id: 8801,
      priority: 1,
      value: acceptFor("Europe/Paris"),
      condition: { urlFilter: "*", excludedTabIds: [6] },
    });
    expect(headerForTab(plan, 6)).toBeNull();
    expect(headerForTab(plan, 99)).toBe(acceptFor("Europe/Paris"));
  });

  test("with no main zone, only the site-location groups get rules", () => {
    const s = withSites({ timezone: null });
    expect(planAcceptLanguageRules(s, TABS).map((r) => [r.priority, r.condition])).toEqual(
      expect.arrayContaining([
        [2, { tabIds: [1, 4] }],
        [2, { tabIds: [2] }],
      ])
    );
    expect(planAcceptLanguageRules(s, TABS)).toHaveLength(2);
  });

  test("Safari (no layering) keeps main's single global rule in 'all' mode, site locations or not", () => {
    const safari = { layered: false };
    const s = withSites();
    expect(usesPerTabRules(s, safari)).toBe(false);
    const plan = planAcceptLanguageRules(s, TABS, safari);
    expect(plan).toEqual([
      { id: 8801, priority: 1, value: acceptFor("Europe/Paris"), condition: { urlFilter: "*" } },
    ]);
    // A site-location tab sends the main location's language there.
    expect(headerForTab(plan, 1)).toBe(acceptFor("Europe/Paris"));
    expect(headerForTab(plan, 99)).toBe(acceptFor("Europe/Paris"));
    // No main zone: no rule at all, as on main.
    expect(planAcceptLanguageRules(withSites({ timezone: null }), TABS, safari)).toEqual([]);
  });

  test("Safari (no layering) leaves allowlist mode on per-tab rules", () => {
    const safari = { layered: false };
    const s = withSites({ scopeMode: "allowlist", allowlist: ["twitch.tv"] });
    expect(usesPerTabRules(s, safari)).toBe(true);
    expect(planAcceptLanguageRules(s, TABS, safari)).toEqual(planAcceptLanguageRules(s, TABS));
  });

  test("custom mode stays global: the locale doesn't follow the zone", () => {
    const s = withSites({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });
    expect(usesPerTabRules(s)).toBe(false);
    const plan = planAcceptLanguageRules(s, TABS);
    expect(plan).toHaveLength(1);
    expect(plan[0].condition).toEqual({ urlFilter: "*" });
  });

  test("Filters still decide: an out-of-scope tab gets no rule", () => {
    const s = withSites({ scopeMode: "allowlist", allowlist: ["twitch.tv"] });
    expect(planAcceptLanguageRules(s, TABS)).toEqual([
      {
        id: 8801,
        priority: 1,
        value: acceptFor("America/Mexico_City"),
        condition: { tabIds: [2] },
      },
    ]);
  });

  test("allowlist mode stays per-tab only, one group per value", () => {
    const s = withSites({
      scopeMode: "allowlist",
      allowlist: ["chatgpt.com", "twitch.tv", "example.com"],
    });
    const plan = planAcceptLanguageRules(s, TABS);
    expect(plan.every((r) => r.priority === 1 && "tabIds" in r.condition)).toBe(true);
    expect(plan.map((r) => r.id)).toEqual([8801, 8802, 8803]);
    expect(headerForTab(plan, 99)).toBeNull();
  });

  test("master off plans no rules", () => {
    expect(planAcceptLanguageRules(withSites({ enabled: false }), TABS)).toEqual([]);
    expect(
      planAcceptLanguageRules(
        makeSettings({ enabled: false, localeSpoofing: { mode: "match" } }),
        TABS
      )
    ).toEqual([]);
  });

  test("no locale at all plans no rules", () => {
    expect(planAcceptLanguageRules(makeSettings(), TABS)).toEqual([]);
  });
});
describe("DNR refresh (Chromium, Safari)", () => {
  // Chrome flushes every tab's back/forward cache on each updateSessionRules
  // call, even one that changes nothing, so an unchanged plan must not call it.
  const dnr = (): { updateSessionRules: ReturnType<typeof vi.fn> } =>
    (
      browser as unknown as {
        declarativeNetRequest: { updateSessionRules: ReturnType<typeof vi.fn> };
      }
    ).declarativeNetRequest;
  beforeEach(() => {
    _resetAcceptLanguageStateForTest();
    (browser as unknown as { declarativeNetRequest: unknown }).declarativeNetRequest = {
      updateSessionRules: vi.fn().mockResolvedValue(undefined),
    };
    browser.tabs.query = vi.fn().mockResolvedValue([{ id: 1, url: "https://example.com/" }]);
  });
  afterEach(() => {
    delete (browser as unknown as { declarativeNetRequest?: unknown }).declarativeNetRequest;
  });

  test("an unchanged plan is not re-applied", async () => {
    await refreshDnrRule(makeSettings());
    await refreshDnrRule(makeSettings({ siteLocations: [ENTRY_DUBLIN] }));
    await refreshDnrRule(makeSettings({ scopeMode: "allowlist", allowlist: ["example.org"] }));
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(1);
  });

  test("a changed plan is applied", async () => {
    await refreshDnrRule(makeSettings());
    await refreshDnrRule(makeSettings({ localeSpoofing: { mode: "match" } }));
    await refreshDnrRule(makeSettings());
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(3);
    const second = dnr().updateSessionRules.mock.calls[1][0] as { addRules: unknown[] };
    expect(second.addRules).toHaveLength(1);
    expect(dnr().updateSessionRules.mock.calls[2][0]).toEqual({
      removeRuleIds: [...ACCEPT_LANGUAGE_RULE_IDS],
      addRules: [],
    });
  });

  const typesOf = (call: number): string[][] =>
    (
      dnr().updateSessionRules.mock.calls[call][0] as {
        addRules: { condition: { resourceTypes: string[] } }[];
      }
    ).addRules.map((rule) => rule.condition.resourceTypes);
  const LOCALE = { localeSpoofing: { mode: "custom" as const, locale: "de-DE" } };

  test("the rule covers every request type a page can cause", async () => {
    await refreshDnrRule(makeSettings(LOCALE));
    const [types] = typesOf(0);
    for (const type of [
      "main_frame",
      "sub_frame",
      "xmlhttprequest",
      "script",
      "stylesheet",
      "image",
      "font",
      "media",
      "websocket",
      "other",
      "ping",
      "csp_report",
      "object",
      "webtransport",
      "webbundle",
    ]) {
      expect(types).toContain(type);
    }
    expect(DNR_RESOURCE_TYPES).toEqual(types);
  });

  test("an engine that refuses the added types keeps the rule it took before", async () => {
    dnr().updateSessionRules.mockRejectedValueOnce(new Error("invalid resourceTypes"));
    await refreshDnrRule(makeSettings(LOCALE));
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(2);
    const [fallback] = typesOf(1);
    expect(fallback).toEqual([
      "main_frame",
      "sub_frame",
      "xmlhttprequest",
      "script",
      "stylesheet",
      "image",
      "font",
      "media",
      "websocket",
      "other",
    ]);
    // Applied: the same plan isn't sent again, and a new plan uses the list that worked.
    await refreshDnrRule(makeSettings(LOCALE));
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(2);
    await refreshDnrRule(makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } }));
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(3);
    expect(typesOf(2)[0]).toEqual(fallback);
  });

  test("a failed update is retried by the next refresh", async () => {
    // Both the full list and the fallback fail: nothing was applied.
    dnr()
      .updateSessionRules.mockRejectedValueOnce(new Error("quota"))
      .mockRejectedValueOnce(new Error("quota"));
    await refreshDnrRule(makeSettings({ localeSpoofing: { mode: "match" } }));
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(2);
    await refreshDnrRule(makeSettings({ localeSpoofing: { mode: "match" } }));
    expect(dnr().updateSessionRules).toHaveBeenCalledTimes(3);
    // The retry asks for the full list again: a failure that isn't a refused type changes nothing.
    expect(typesOf(2)[0]).toEqual(typesOf(0)[0]);
  });
});

describe("a request that wakes a suspended Firefox background", () => {
  type Listener = (details: unknown) => unknown;
  let listener: Listener;
  const settings = makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });

  const request = (type: string, tabId: number) => ({
    requestId: "1",
    url: "https://example.com/data",
    tabId,
    type,
    requestHeaders: [{ name: "Accept-Language", value: "en-US" }],
  });
  const sent = async (result: unknown): Promise<string | undefined> =>
    ((await result) as { requestHeaders: { value: string }[] } | undefined)?.requestHeaders[0]
      .value;

  beforeEach(() => {
    _resetAcceptLanguageStateForTest();
    (browser as unknown as { webRequest?: unknown }).webRequest = {
      onBeforeSendHeaders: {
        addListener: (fn: Listener) => (listener = fn),
        removeListener: () => undefined,
      },
    };
    (browser.tabs as unknown as { get: unknown }).get = vi.fn(() =>
      Promise.resolve({ id: 7, url: "https://example.com/" })
    );
    installAcceptLanguageRewriter(() => Promise.resolve(settings));
  });
  afterEach(() => {
    uninstallAcceptLanguageRewriter();
    delete (browser as unknown as { webRequest?: unknown }).webRequest;
    _resetAcceptLanguageStateForTest();
  });

  test("a navigation waits for the settings and gets the spoofed language", async () => {
    expect(await sent(listener(request("main_frame", 7)))).toMatch(/^fr-FR/);
  });

  test("a page's fetch waits for its tab's URL too", async () => {
    expect(await sent(listener(request("xmlhttprequest", 7)))).toMatch(/^fr-FR/);
  });
});

describe("Firefox listener", () => {
  afterEach(() => {
    uninstallAcceptLanguageRewriter();
    delete (browser as unknown as { webRequest?: unknown }).webRequest;
    _resetAcceptLanguageStateForTest();
  });

  test("hears WebSocket handshakes as well as http(s) requests", () => {
    _resetAcceptLanguageStateForTest();
    let filter: { urls: string[] } | undefined;
    (browser as unknown as { webRequest?: unknown }).webRequest = {
      onBeforeSendHeaders: {
        addListener: (_fn: unknown, f: { urls: string[] }) => (filter = f),
        removeListener: () => undefined,
      },
    };
    installAcceptLanguageRewriter(() => Promise.resolve(makeSettings()));
    expect(filter?.urls).toEqual(
      expect.arrayContaining(["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"])
    );
  });
});

describe("a request with no tab (Firefox: service workers, SharedWorkers)", () => {
  type Listener = (details: unknown) => unknown;
  let listener: Listener;
  const custom = makeSettings({ localeSpoofing: { mode: "custom", locale: "fr-FR" } });

  const request = (fields: Record<string, unknown>) => ({
    requestId: "1",
    url: "https://example.com/data",
    tabId: -1,
    type: "xmlhttprequest",
    requestHeaders: [{ name: "Accept-Language", value: "en-US" }],
    ...fields,
  });
  const sent = async (result: unknown): Promise<string | undefined> =>
    ((await result) as { requestHeaders: { value: string }[] } | undefined)?.requestHeaders[0]
      .value;
  const install = (settings: Settings, warm: boolean) => {
    installAcceptLanguageRewriter(() => Promise.resolve(settings));
    if (warm) updateAcceptLanguageSettings(settings);
  };

  beforeEach(() => {
    _resetAcceptLanguageStateForTest();
    (browser as unknown as { webRequest?: unknown }).webRequest = {
      onBeforeSendHeaders: {
        addListener: (fn: Listener) => (listener = fn),
        removeListener: () => undefined,
      },
    };
  });
  afterEach(() => {
    uninstallAcceptLanguageRewriter();
    delete (browser as unknown as { webRequest?: unknown }).webRequest;
    _resetAcceptLanguageStateForTest();
  });

  test.each([true, false])(
    "is judged by the document that made it (settings in memory: %s)",
    async (warm) => {
      install(custom, warm);
      expect(await sent(listener(request({ originUrl: "https://example.com/sw.js" })))).toMatch(
        /^fr-FR/
      );
      expect(
        await sent(
          listener(request({ documentUrl: "https://example.com/", originUrl: "https://x.test/" }))
        )
      ).toMatch(/^fr-FR/);
    }
  );

  test("a site Filters exclude keeps the browser's header", async () => {
    install(makeSettings({ ...custom, scopeMode: "denylist", denylist: ["example.com"] }), true);
    expect(
      await sent(listener(request({ originUrl: "https://example.com/sw.js" })))
    ).toBeUndefined();
    expect(await sent(listener(request({ originUrl: "https://other.test/sw.js" })))).toMatch(
      /^fr-FR/
    );
  });

  test("the top-level page wins when Firefox reports frameAncestors", async () => {
    install(makeSettings({ ...custom, scopeMode: "denylist", denylist: ["top.test"] }), true);
    const fromFrame = request({
      documentUrl: "https://example.com/frame",
      frameAncestors: [{ url: "https://top.test/", frameId: 0 }],
    });
    expect(await sent(listener(fromFrame))).toBeUndefined();
  });

  test("a request from no page, or from an extension, is left alone", async () => {
    install(custom, true);
    expect(await sent(listener(request({})))).toBeUndefined();
    expect(
      await sent(listener(request({ originUrl: "moz-extension://abc/background.html" })))
    ).toBeUndefined();
  });

  test("a site location applies only where the request names its top-level page", async () => {
    const zoneAccept = (zone: string): string =>
      resolveLocale({ mode: "match" }, zone)!.acceptLanguage;
    install(
      makeSettings({ localeSpoofing: { mode: "match" }, siteLocations: [ENTRY_DUBLIN] }),
      true
    );
    // With frameAncestors the top-level page is known: Dublin's language.
    expect(
      await sent(
        listener(
          request({
            documentUrl: "https://chatgpt.com/",
            frameAncestors: [{ url: "https://chatgpt.com/", frameId: 0 }],
          })
        )
      )
    ).toBe(zoneAccept("Europe/Dublin"));
    // Without it, as the worker script filter decides for the same worker: the
    // main location's, until the open tabs pin the page down.
    expect(await sent(listener(request({ originUrl: "https://chatgpt.com/sw.js" })))).toBe(
      zoneAccept("Europe/Paris")
    );
  });
});
