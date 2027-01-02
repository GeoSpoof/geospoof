/**
 * Property-Based Tests — Cross-Origin Worker Patch
 *
 * Property 1 (Fix Checking): For any cross-origin (workerUrl, tabPageUrl) pair,
 * classifyRequest' returns "pass".
 *
 * Property 2 (Preservation): For any same-origin (workerUrl, tabPageUrl) pair
 * with a worker Sec-Fetch-Dest, classifyRequest' returns "patch".
 *
 * Property 3 (eTLD+1 symmetry): For any two URLs with the same hostname,
 * getRegistrableDomain returns the same value.
 */

import * as fc from "fast-check";
import {
  getRegistrableDomain,
  tabPageUrlCache,
  updateWorkerFilterSettings,
  _classifyRequestForTest,
} from "@/background/worker-request-filter";
import { DEFAULT_SETTINGS, type Settings } from "@/shared/types/settings";

// ── Shared settings seeding ───────────────────────────────────────────

/**
 * Build a Settings snapshot for seeding `cachedSettings` via
 * `updateWorkerFilterSettings`. Defaults to master-on + scopeMode "all"
 * (in-scope everywhere) so the scope gate passes through to the existing
 * same-origin gate, isolating whichever scope dimension a test exercises.
 */
function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    enabled: true,
    scopeMode: "all",
    allowlist: [],
    denylist: [],
    ...overrides,
  };
}

// ── Arbitraries ───────────────────────────────────────────────────────

/** A realistic-looking hostname: 1–3 labels of lowercase letters. */
const labelArb = fc.stringMatching(/^[a-z]{2,8}$/);

const hostnameArb = fc.oneof(
  // standard: label.tld
  fc.tuple(labelArb, labelArb).map(([a, b]) => `${a}.${b}`),
  // subdomain: sub.label.tld
  fc.tuple(labelArb, labelArb, labelArb).map(([a, b, c]) => `${a}.${b}.${c}`)
);

/** Pair of URLs that share the same registrable domain. */
const sameOriginPairArb = hostnameArb.chain((hostname) => {
  // Build a second URL on the same registrable domain (possibly a subdomain).
  const subArb = fc.oneof(
    fc.constant(hostname),
    labelArb.map((sub) => `${sub}.${hostname}`)
  );
  return fc.tuple(
    fc.constant(`https://${hostname}/worker.js`),
    subArb.map((h) => `https://${h}/`)
  );
});

/** Pair of URLs with different registrable domains. */
const crossOriginPairArb = fc
  .tuple(hostnameArb, hostnameArb)
  .filter(([a, b]) => {
    const da = getRegistrableDomain(`https://${a}/`);
    const db = getRegistrableDomain(`https://${b}/`);
    return da !== null && db !== null && da !== db;
  })
  .map(([a, b]) => [`https://${a}/worker.js`, `https://${b}/`] as [string, string]);

const workerDestArb = fc.constantFrom("worker", "sharedworker", "serviceworker");

// Worker destinations that are eligible for patching. ServiceWorker is
// deliberately excluded — the filter never patches SW scripts (browser caches
// the modified bytes and the SW persists after the extension is disabled), so
// it always classifies as "pass" regardless of origin/scope.
const patchableDestArb = fc.constantFrom("worker", "sharedworker");

// ── Property 1: Fix Checking ──────────────────────────────────────────

describe("Property 1 — Fix Checking: cross-origin workers always classified as pass", () => {
  beforeEach(() => {
    tabPageUrlCache.clear();
    updateWorkerFilterSettings(makeSettings());
  });

  test("for all cross-origin (workerUrl, tabPageUrl) pairs with worker Sec-Fetch-Dest → pass", async () => {
    await fc.assert(
      fc.property(crossOriginPairArb, workerDestArb, ([workerUrl, tabPageUrl], dest) => {
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-r1",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 200 }
    );
  });
});

// ── Property 2: Preservation ──────────────────────────────────────────

describe("Property 2 — Preservation: same-origin workers with worker dest still classified as patch", () => {
  beforeEach(() => {
    tabPageUrlCache.clear();
    updateWorkerFilterSettings(makeSettings());
  });

  test("for all same-origin (workerUrl, tabPageUrl) pairs with worker Sec-Fetch-Dest → patch", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, patchableDestArb, ([workerUrl, tabPageUrl], dest) => {
        // Only proceed when both URLs resolve to the same non-null domain.
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(tabPageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-r2",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "patch";
      }),
      { numRuns: 200 }
    );
  });

  test("non-worker Sec-Fetch-Dest (script) always returns pass regardless of origin", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, ([workerUrl, tabPageUrl]) => {
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-r3",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: "script" }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 100 }
    );
  });
});

// ── Property 3: eTLD+1 symmetry ───────────────────────────────────────

describe("Property 3 — eTLD+1 symmetry: same hostname always yields same registrable domain", () => {
  test("two URLs with the same hostname return the same getRegistrableDomain value", async () => {
    await fc.assert(
      fc.property(hostnameArb, fc.string(), fc.string(), (hostname, pathA, pathB) => {
        const urlA = `https://${hostname}/${pathA}`;
        const urlB = `https://${hostname}/${pathB}`;
        return getRegistrableDomain(urlA) === getRegistrableDomain(urlB);
      }),
      { numRuns: 200 }
    );
  });
});

// ── Property 4: Scope gating (Req 11) ─────────────────────────────────
//
// A candidate "patch" (worker Sec-Fetch-Dest, same-origin page) is gated on
// the shared `computeEffectiveEnabled` decision. Out-of-scope tabs (allowlist
// miss, denylist hit, restricted URL, master off) and unknown tabs
// (`tabId === -1`, no cached URL) classify as "pass"; in-scope same-origin
// workers classify as "patch".
//
// **Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8**

describe("Property 4 — Scope gating: out-of-scope tabs are never patched", () => {
  beforeEach(() => {
    tabPageUrlCache.clear();
    updateWorkerFilterSettings(makeSettings());
  });

  test("allowlist miss (mode=allowlist, host not listed) → pass", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, workerDestArb, ([workerUrl, tabPageUrl], dest) => {
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(tabPageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        // allowlist contains an unrelated domain → the page host is not in scope
        updateWorkerFilterSettings(
          makeSettings({ scopeMode: "allowlist", allowlist: ["unrelated-domain.example"] })
        );
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-scope-allow-miss",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 200 }
    );
  });

  test("denylist hit (mode=denylist, page host listed) → pass", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, workerDestArb, ([workerUrl, tabPageUrl], dest) => {
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(tabPageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        const pageHost = new URL(tabPageUrl).hostname;
        // denylist the exact page host → out of scope
        updateWorkerFilterSettings(makeSettings({ scopeMode: "denylist", denylist: [pageHost] }));
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-scope-deny-hit",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 200 }
    );
  });

  test("restricted top-level URL → pass", async () => {
    await fc.assert(
      fc.property(workerDestArb, (dest) => {
        // addons.mozilla.org is a Restricted_URL per isRestrictedUrl.
        const tabPageUrl = "https://addons.mozilla.org/";
        updateWorkerFilterSettings(makeSettings({ scopeMode: "all" }));
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-scope-restricted",
          url: "https://addons.mozilla.org/worker.js",
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 50 }
    );
  });

  test("master switch off → pass", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, workerDestArb, ([workerUrl, tabPageUrl], dest) => {
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(tabPageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        updateWorkerFilterSettings(makeSettings({ enabled: false, scopeMode: "all" }));
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-scope-master-off",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 200 }
    );
  });

  test("in-scope same-origin worker → patch", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, patchableDestArb, ([workerUrl, tabPageUrl], dest) => {
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(tabPageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        const pageHost = new URL(tabPageUrl).hostname;
        // mode=allowlist with the page host listed → in scope
        updateWorkerFilterSettings(makeSettings({ scopeMode: "allowlist", allowlist: [pageHost] }));
        tabPageUrlCache.set(99, tabPageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-scope-in-scope",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        tabPageUrlCache.clear();
        return result === "patch";
      }),
      { numRuns: 200 }
    );
  });

  test("tabId === -1 (no cached page URL) → pass", async () => {
    await fc.assert(
      fc.property(hostnameArb, workerDestArb, (hostname, dest) => {
        updateWorkerFilterSettings(makeSettings({ scopeMode: "all" }));
        // No tabPageUrlCache entry for tabId -1.
        const result = _classifyRequestForTest({
          requestId: "prop-scope-no-tab",
          url: `https://${hostname}/worker.js`,
          type: "script",
          method: "GET",
          tabId: -1,
          frameId: 0,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: dest }],
        });
        return result === "pass";
      }),
      { numRuns: 100 }
    );
  });

  test("tab-less SharedWorker resolved via documentUrl (same-origin, in-scope) → patch", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, ([workerUrl, pageUrl]) => {
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(pageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        updateWorkerFilterSettings(makeSettings({ scopeMode: "all" }));
        // No tab URL cached (tabId -1), but Firefox supplies documentUrl — the
        // race-free origin signal for SharedWorkers.
        const result = _classifyRequestForTest({
          requestId: "prop-shared-docurl",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: -1,
          frameId: 0,
          documentUrl: pageUrl,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: "sharedworker" }],
        });
        return result === "patch";
      }),
      { numRuns: 200 }
    );
  });

  test("ServiceWorker is never patched, even same-origin and in-scope", async () => {
    await fc.assert(
      fc.property(sameOriginPairArb, ([workerUrl, pageUrl]) => {
        const wd = getRegistrableDomain(workerUrl);
        const pd = getRegistrableDomain(pageUrl);
        if (!wd || !pd || wd !== pd) return true; // skip degenerate cases

        updateWorkerFilterSettings(makeSettings({ scopeMode: "all" }));
        tabPageUrlCache.set(99, pageUrl);
        const result = _classifyRequestForTest({
          requestId: "prop-sw-never",
          url: workerUrl,
          type: "script",
          method: "GET",
          tabId: 99,
          frameId: 0,
          documentUrl: pageUrl,
          requestHeaders: [{ name: "Sec-Fetch-Dest", value: "serviceworker" }],
        });
        tabPageUrlCache.clear();
        return result === "pass";
      }),
      { numRuns: 200 }
    );
  });
});

// ── Advanced Filtering — path & wildcard scope gating (Req 10) ────────
//
// The worker filter consults the same `computeEffectiveEnabled` the background
// uses, so it inherited path- and wildcard-pattern awareness with no code
// change. These cases confirm the integration end-to-end: a same-origin worker
// is patched only when the initiating page's FULL URL matches the active
// pattern list (not just its hostname).
//
// **Validates: Requirements 10.1, 10.2, 10.3, 10.5**

describe("Advanced Filtering — worker-filter path/wildcard scope", () => {
  beforeEach(() => {
    tabPageUrlCache.clear();
    updateWorkerFilterSettings(makeSettings());
  });

  /** Classify a same-origin worker request initiated by `pageUrl`. */
  function classify(pageUrl: string, workerUrl: string): string {
    tabPageUrlCache.set(77, pageUrl);
    const result = _classifyRequestForTest({
      requestId: "adv-scope",
      url: workerUrl,
      type: "script",
      method: "GET",
      tabId: 77,
      frameId: 0,
      requestHeaders: [{ name: "Sec-Fetch-Dest", value: "worker" }],
    });
    tabPageUrlCache.clear();
    return result;
  }

  test("path pattern: same-origin worker on an in-scope route → patch", () => {
    updateWorkerFilterSettings(
      makeSettings({ scopeMode: "allowlist", allowlist: ["example.com/app/*"] })
    );
    expect(classify("https://example.com/app/dashboard", "https://example.com/w.js")).toBe("patch");
  });

  test("path pattern: same-origin worker on an out-of-scope route → pass", () => {
    updateWorkerFilterSettings(
      makeSettings({ scopeMode: "allowlist", allowlist: ["example.com/app/*"] })
    );
    expect(classify("https://example.com/other", "https://example.com/w.js")).toBe("pass");
  });

  test("wildcard TLD: a page under the suffix patches; outside the suffix passes", () => {
    updateWorkerFilterSettings(makeSettings({ scopeMode: "allowlist", allowlist: ["*.ru"] }));
    expect(classify("https://shop.ru/", "https://shop.ru/w.js")).toBe("patch");
    expect(classify("https://shop.com/", "https://shop.com/w.js")).toBe("pass");
  });

  test("denylist path: a worker on a denied route passes; elsewhere it patches", () => {
    updateWorkerFilterSettings(
      makeSettings({ scopeMode: "denylist", denylist: ["example.com/tracking/*"] })
    );
    expect(classify("https://example.com/tracking/pixel", "https://example.com/w.js")).toBe("pass");
    expect(classify("https://example.com/home", "https://example.com/w.js")).toBe("patch");
  });
});
