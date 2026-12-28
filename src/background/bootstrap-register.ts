/**
 * Early-seed registration: "Instant timezone protection".
 *
 * The injected content script runs at document_start but receives the spoofing
 * settings asynchronously, which leaves a window where the *synchronous*
 * surfaces (`Intl.DateTimeFormat().resolvedOptions().timeZone`,
 * `Date.prototype.getTimezoneOffset`, `navigator.language`) answer with the
 * user's real values if a page reads them in its very first `<script>`, and in
 * every script of a `data:` or sandboxed frame (issue #295).
 *
 * To close it the background registers packaged files
 * (`shared/seed/catalog.ts`) with `scripting.registerContentScripts`, in the
 * content script's isolated world. They run at document_start, right after the
 * manifest's `content.js` and `injected.js` and before any page script, and
 * hand the saved values to the injected script over the document's private
 * channel (`content/injected/seed.ts`). Which files are registered for which
 * pages is what carries the settings; there is no generated code, so it needs
 * no permission beyond `scripting` and `<all_urls>`, which the extension
 * already holds. It is on unless the user turns it off (`earlyProtection`,
 * Firefox's popup toggle). They reach opaque frames through
 * `matchOriginAsFallback`.
 *
 * Why not `userScripts` (the previous Firefox opt-in, which inlined the
 * settings as code): Mozilla's add-on policy allows that API only for user
 * script managers, and Chrome needs a manual per-extension switch for it.
 *
 * Per-site plan. The async path decides per tab, from the top-level URL, whether
 * GeoSpoof is on (Filters) and which location applies (site locations). The
 * seeds have to agree with it, but they can only use match patterns, which
 * can't express ports, paths, "subdomains but not the apex", or
 * most-specific-wins. `planBootstrapScripts` therefore emits one main script
 * (the main location) plus one script per site location, under one invariant:
 *
 *   THE BOOTSTRAP MAY BE ABSENT BUT MUST NEVER BE WRONG.
 *
 * A page with no seed just falls back to the async path a few ms later (the
 * pre-existing cold-start window). A page seeded with the wrong zone flips
 * after its first reads, which is a fingerprint. So `matches` always
 * under-approximate the URLs a script's settings are right for, and
 * `excludeMatches` always over-approximate the URLs they're wrong for. In
 * particular:
 *   - Seeds apply in the top frame only (plus opaque frames the page made)
 *     whenever any site location exists or Filters aren't "all": a
 *     registration matches each frame's OWN URL, but the async path decides
 *     from the top-level URL (scope `top`, `content/injected/frame-context.ts`).
 *   - Patterns with a port, or (allowlist) a path, get no seed: match patterns
 *     ignore ports and paths. Their hosts are excluded from broader scripts.
 *   - A denylist entry excludes its whole host on every scheme and port; a
 *     denylist that matches every host (`*`) means no scripts at all.
 *   - `file:` and other non-http(s) pages are never seeded.
 *   - Exact entries (`=host`) get exact-host match patterns.
 *   - Site groups and links (Firefox) become one match pattern per entry: a
 *     domain entry matches the host and its subdomains, a full entry the host
 *     alone, which is `hostInGroupStrings`. Allowed groups go in a script's
 *     `matches`; denied groups and the site locations' groups go in
 *     `excludeMatches`. An entry that can't be written as a pattern drops the
 *     script that had to exclude it, and is left out of one that had to match
 *     it. A plan registers at most MAX_GROUP_PATTERNS of them (see there for
 *     the memory each costs); a script that would pass the cap is dropped.
 *     Per-site-location scripts never get group data: they seed typed patterns
 *     only, which beat any group, and in denylist mode they leave out any typed
 *     pattern whose hosts a denied group touches (`groupsTouchHost`).
 *   - Chromium registers no site group patterns (their memory cost there is
 *     unmeasured), so a script that would need them is dropped, as before.
 *
 * Safari: the settings come from the containing app, which can change them
 * while the background isn't running. The seeds then hold the previous values
 * until the background next adopts the app's, so the first page loaded after a
 * change in the app can give its first script the previous zone (never the
 * real one while protection stays on). Adoption saves the settings, which
 * re-registers. Without seeds, every page's first script read the real zone.
 *
 * Everything here is best-effort and fully guarded: if a call throws, we log
 * and register nothing, which leaves the async path.
 */

import type { Settings, SiteLocation } from "@/shared/types/settings";
import { zoneThisEngineHas } from "./engine-zone";
import {
  hostInGroupStrings,
  unionGroupStrings,
  type SiteGroupStrings,
} from "@/shared/site-groups/matcher";
import { isSiteGroupToken } from "@/shared/site-groups/tokens";
import { createLogger } from "@/shared/utils/debug-logger";
import { EXACT_PREFIX, isTypedEntry } from "@/shared/utils/filter-entries";
import { hostToASCII } from "@/shared/utils/idn";
import { computeEffectiveSiteLocations, decomposePattern, isValidIpv4 } from "@/shared/utils/scope";
import { compareSpecificity, siteLocationSpecificity } from "@/shared/utils/site-locations";
import { isOlderRevision, readRevision } from "@/shared/settings-revision";
import { resolvePageLocale } from "@/shared/locale/resolver";
import {
  SEED_WEBRTC_PATH,
  seedLanguages,
  seedLocalePath,
  seedScopePath,
  seedZonePath,
} from "@/shared/seed/catalog";
import { RESTRICTED_DOMAINS } from "./restricted-url";
import {
  currentSiteGroupData,
  loadSiteGroupCache,
  onSiteGroupCacheLoaded,
  referencedSiteGroupTokens,
  siteGroupCacheLoaded,
} from "./site-groups-store";

const logger = createLogger("BG");

/** Stable id for the main-location script. */
const SCRIPT_ID = "gs-tz-bootstrap";

/** Id of the allowlist's site-group script (main location, on the allowed groups' hosts). */
const GROUPS_SCRIPT_ID = "gs-tz-bootstrap-groups";

/** Id prefix for the per-site-location scripts. */
const SITE_SCRIPT_ID_PREFIX = "gs-tz-bootstrap-site-";

/** The match pattern for every http(s) page; excluding it excludes everything. */
const ALL_HOSTS = "*://*/*";

/** Every http(s) page (not `<all_urls>`, so `file:` pages aren't seeded). */
const HTTP_HOSTS = ["http://*/*", "https://*/*"];

/**
 * The most site group match patterns one plan registers (Firefox).
 *
 * Firefox keeps every registered match pattern in every page process. Measured
 * on Firefox 162: about 0.5 KB per pattern per process (16 MB at 30,000, 118 MB
 * at 250,000, 232 MB at 500,000). Protection wins over memory (Anthony,
 * 2026-12-26): the popup says what large lists cost and the toggle turns it
 * off. Nothing above this size has been tested, so a script that would pass it
 * is dropped (absent, never wrong) and the popup says so.
 */
export const MAX_GROUP_PATTERNS = 500_000;

/** A hostname a match pattern can name. */
const PATTERN_HOST = /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/;

/** A bracketed IPv6 literal, which only an exact pattern can name. */
const PATTERN_IPV6 = /^\[[0-9a-f:.]+\]$/;

/** A group's match patterns, and whether every entry could be written as one. */
interface GroupPatterns {
  patterns: string[];
  complete: boolean;
}

const NO_PATTERNS: GroupPatterns = { patterns: [], complete: true };

/** Match patterns for exactly the hosts `hostInGroupStrings` accepts. */
function groupPatterns(g: SiteGroupStrings | null): GroupPatterns {
  if (g === null) return NO_PATTERNS;
  const patterns: string[] = [];
  let complete = true;
  for (const domain of g.d.split("\n")) {
    if (domain === "") continue;
    if (PATTERN_HOST.test(domain)) patterns.push(`*://*.${domain}/*`);
    else complete = false;
  }
  for (const host of g.f.split("\n")) {
    if (host === "") continue;
    if (PATTERN_HOST.test(host) || PATTERN_IPV6.test(host)) patterns.push(`*://${host}/*`);
    else complete = false;
  }
  return { patterns, complete };
}

// ─────────────────────────────── Planner ───────────────────────────────

/** One planned registration: where it runs, and the settings its files are chosen from. */
export interface BootstrapPlanItem {
  id: string;
  matches: string[];
  excludeMatches: string[];
  allFrames: boolean;
  /** The effective settings for this script's pages (main, or overlaid by a site location). */
  settings: Settings;
  /** How many of its patterns came from site groups. Absent when none did. */
  groupPatterns?: number;
}

/**
 * A canonical typed entry's host, in the A-label form URLs carry:
 *   - `any`: `*`
 *   - `subdomains`: `*.L` (GeoSpoof excludes the apex `L`)
 *   - `exact`: an IPv4 literal
 *   - `host`: the host of an exact entry `=L` (that hostname only)
 *   - `domain`: a bare `L` (GeoSpoof matches `L` and its subdomains; this
 *     includes `localhost`, which compiles to `{*.}?localhost` like any name)
 * Null when the host can't be converted to ASCII; such a pattern never matches
 * in GeoSpoof (the compiler yields a non-matching pattern), so it needs no seed
 * and no exclusion.
 */
interface PatternHost {
  kind: "any" | "subdomains" | "exact" | "host" | "domain";
  ascii: string;
}

/** `host` is from an exact entry (`=` stripped) when `exact` is true. */
function patternHost(host: string, exact = false): PatternHost | null {
  if (exact) {
    // `=*` and `=*.L` never compile (`patternToInit`), so they never match.
    if (host === "*" || host.startsWith("*.")) return null;
    if (isValidIpv4(host)) return { kind: "exact", ascii: host };
    const ascii = hostToASCII(host);
    return ascii === null ? null : { kind: "host", ascii };
  }
  if (host === "*") return { kind: "any", ascii: "" };
  if (host.startsWith("*.")) {
    const ascii = hostToASCII(host.slice(2));
    return ascii === null ? null : { kind: "subdomains", ascii };
  }
  if (isValidIpv4(host)) return { kind: "exact", ascii: host };
  const ascii = hostToASCII(host);
  return ascii === null ? null : { kind: "domain", ascii };
}

/** The Firefox match-pattern host for a pattern host. `*.L` matches `L` and its subdomains. */
function matchHost(h: PatternHost): string {
  switch (h.kind) {
    case "any":
      return "*";
    case "exact":
    case "host":
      return h.ascii;
    case "subdomains":
    case "domain":
      return `*.${h.ascii}`;
  }
}

/** True when `host` is `base` or one of its subdomains (label-wise). */
function isSameOrSubdomain(host: string, base: string): boolean {
  return host === base || host.endsWith("." + base);
}

/** A canonical typed entry's pieces: a pattern, or an exact entry with its `=` stripped. */
function typedParts(entry: string): {
  scheme: string;
  host: string;
  port: string;
  path: string;
  exact: boolean;
} {
  const exact = entry.startsWith(EXACT_PREFIX);
  return { ...decomposePattern(exact ? entry.slice(EXACT_PREFIX.length) : entry), exact };
}

/** A canonical typed entry's host. */
function entryHost(entry: string): PatternHost | null {
  const { host, exact } = typedParts(entry);
  return patternHost(host, exact);
}

/**
 * Match patterns covering a SUBSET of the URLs `p` matches. Empty for a port
 * or path (match patterns can't express either) or an unconvertible host. An
 * unset scheme means http and https. A `*.L` result also matches the apex `L`,
 * which the caller must exclude (`apexExcludes`).
 */
function toMatchUnder(p: string): string[] {
  const { scheme, host, port, path, exact } = typedParts(p);
  if (port !== "" || path !== "") return [];
  const h = patternHost(host, exact);
  if (h === null) return [];
  const schemes = scheme === "" ? ["http", "https"] : [scheme];
  return schemes.map((s) => `${s}://${matchHost(h)}/*`);
}

/**
 * Match patterns covering a SUPERSET of the http(s) URLs `p` matches: any
 * scheme, port, and path on its host. A `*` host gives `ALL_HOSTS`.
 */
function toMatchOver(p: string): string[] {
  const h = entryHost(p);
  return h === null ? [] : [`*://${matchHost(h)}/*`];
}

/** Necessary for two patterns to match one URL: one host literal is a label-suffix of the other. */
function hostsMayOverlap(p: string, q: string): boolean {
  const a = entryHost(p);
  const b = entryHost(q);
  if (a === null || b === null) return false;
  if (a.kind === "any" || b.kind === "any") return true;
  return isSameOrSubdomain(a.ascii, b.ascii) || isSameOrSubdomain(b.ascii, a.ascii);
}

/** True when every scheme `p` matches is one `a` matches. */
function schemeCovers(a: string, p: string): boolean {
  if (a === "*") return true;
  if (a === "") return p === "" || p === "http" || p === "https";
  return a === p;
}

/**
 * True when every URL `p` matches is also matched by `a` (conservative: false
 * when unsure). `a` must be path-free and port-free; `p`'s port is irrelevant
 * because it only narrows `p`.
 */
function covers(a: string, p: string): boolean {
  const A = typedParts(a);
  const P = typedParts(p);
  if (A.path !== "" || A.port !== "" || P.path !== "") return false;
  if (!schemeCovers(A.scheme, P.scheme)) return false;
  const ha = patternHost(A.host, A.exact);
  const hp = patternHost(P.host, P.exact);
  if (ha === null || hp === null) return false;
  if (ha.kind === "any") return true;
  if (hp.kind === "any") return false;
  if (ha.kind === "exact" || hp.kind === "exact") {
    return ha.kind === hp.kind && ha.ascii === hp.ascii;
  }
  if (ha.kind === "host") return hp.kind === "host" && hp.ascii === ha.ascii;
  if (ha.kind === "domain") return isSameOrSubdomain(hp.ascii, ha.ascii);
  // `a` is `*.L_a`: a `*.L_p` must sit at or below `L_a`, any other `p`
  // strictly below it.
  if (hp.kind === "subdomains") return isSameOrSubdomain(hp.ascii, ha.ascii);
  return hp.ascii.endsWith("." + ha.ascii);
}

/**
 * Excludes for the apex `L` of every `*.L` pattern in `seeded`, since the
 * match pattern `*.L` also matches `L`. Skipped when one of `covering` covers
 * the host `L` on http and https, i.e. the apex is right for the script anyway.
 */
function apexExcludes(seeded: readonly string[], covering: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of seeded) {
    const h = entryHost(p);
    if (h === null || h.kind !== "subdomains") continue;
    // `=L` is the apex alone, so an exact entry for it covers it too.
    const apex = `${EXACT_PREFIX}${h.ascii}`;
    if (covering.some((c) => covers(c, apex))) continue;
    out.push(`*://${h.ascii}/*`);
  }
  return out;
}

/**
 * True when some group in `g` may contain a host that the typed entry `p`
 * matches, so a script seeding `p` could seed a host the groups decide
 * differently. Plan-time substring searches over the framed strings:
 *   - the host or one of its label suffixes is a `domain` entry;
 *   - for a bare `L` or an exact entry: the host is a `full` entry;
 *   - for a bare `L` or `*.L`: some entry sits below the host (`"." + host + "\n"`).
 */
function groupsTouchHost(g: SiteGroupStrings, p: string): boolean {
  const h = entryHost(p);
  if (h === null) return false; // never matches, so it's never seeded
  if (h.kind === "any") return true;
  if (hostInGroupStrings(g.d, "\n", h.ascii)) return true;
  const full = `\n${h.ascii}\n`;
  const below = `.${h.ascii}\n`;
  switch (h.kind) {
    case "exact":
    case "host":
      return g.f.includes(full);
    case "domain":
      return g.f.includes(full) || g.d.includes(below) || g.f.includes(below);
    case "subdomains":
      return g.d.includes(below) || g.f.includes(below);
  }
}

function dedupeSorted(list: readonly string[]): string[] {
  return [...new Set(list)].sort();
}

/**
 * Plan the seed registrations for `settings`: the main script first, then the
 * allowlist's site-group script, then one per site location (sorted by id).
 * `groups` is the site group data by token (the background passes
 * `currentSiteGroupData()`); a token without data matches nothing, as on the
 * async path. `groupPatternLimit` caps the site group patterns of the whole
 * plan: MAX_GROUP_PATTERNS on Firefox, 0 on Chromium, where a script that
 * would need any is dropped. Pure. See the module doc for the invariant every
 * item satisfies.
 */
export function planBootstrapScripts(
  settings: Settings,
  groups: Readonly<Record<string, SiteGroupStrings>> = {},
  groupPatternLimit: number = __FIREFOX__ ? MAX_GROUP_PATTERNS : 0
): BootstrapPlanItem[] {
  if (!settings.enabled || settings.earlyProtection === false) return [];

  const entries: SiteLocation[] = [
    ...computeEffectiveSiteLocations(settings.siteLocations, settings.proFeaturesBlocked),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // As `computeEffectiveEnabled`: without Pro, Safari ignores Filters.
  const mode = __SAFARI__ && settings.proFeaturesBlocked === true ? "all" : settings.scopeMode;
  // Content scripts match each frame's own URL, but the async path follows the
  // top-level page, so subframes are only safe when every page gets one value.
  const allFrames = mode === "all" && entries.length === 0;

  // The async path says `enabled: false` on restricted hosts.
  const restricted = RESTRICTED_DOMAINS.map((d) => `*://*.${d}/*`);

  // Site group and link tokens match by hostname; `groupPatterns` turns their
  // data into match patterns.
  const allow =
    mode === "allowlist"
      ? unionGroupStrings(groups, settings.allowlist.filter(isSiteGroupToken))
      : null;
  const deny =
    mode === "denylist"
      ? unionGroupStrings(groups, settings.denylist.filter(isSiteGroupToken))
      : null;
  const skip = unionGroupStrings(
    groups,
    entries.flatMap((e) => e.patterns.filter(isSiteGroupToken))
  );
  const typedAllowlist = settings.allowlist.filter(isTypedEntry);

  const filterExcludes: string[] = [];
  if (mode === "denylist") {
    for (const d of settings.denylist.filter(isTypedEntry)) filterExcludes.push(...toMatchOver(d));
    if (filterExcludes.includes(ALL_HOSTS)) return [];
  }

  // Every host a typed site-location pattern could match.
  const siteExcludes: string[] = [];
  for (const entry of entries) {
    for (const p of entry.patterns.filter(isTypedEntry)) siteExcludes.push(...toMatchOver(p));
  }

  const plan: BootstrapPlanItem[] = [];
  const denied = groupPatterns(deny);
  const skipped = groupPatterns(skip);
  // Group lists are large and already free of duplicates, so they're appended
  // as they are rather than sorted with the rest.
  const withGroups = (item: BootstrapPlanItem, count: number): BootstrapPlanItem =>
    count === 0 ? item : { ...item, groupPatterns: count };

  // Main script: the main location, wherever no site location could apply.
  if (settings.timezone) {
    let matches: string[];
    const excludes = [...restricted, ...filterExcludes];
    if (mode === "allowlist") {
      // Only path-free, port-free entries have an under-approximation.
      const seeded = typedAllowlist.filter((a) => toMatchUnder(a).length > 0);
      matches = seeded.flatMap(toMatchUnder);
      excludes.push(...apexExcludes(seeded, seeded));
    } else {
      // Not <all_urls>, so file: (restricted) pages aren't seeded.
      matches = [...HTTP_HOSTS];
    }
    excludes.push(...siteExcludes);
    // Missing even one excluded host would give that page the wrong value.
    if (matches.length > 0 && denied.complete && skipped.complete) {
      plan.push(
        withGroups(
          {
            id: SCRIPT_ID,
            matches: dedupeSorted(matches),
            excludeMatches: dedupeSorted(excludes).concat(denied.patterns, skipped.patterns),
            allFrames,
            settings,
          },
          denied.patterns.length + skipped.patterns.length
        )
      );
    }

    // Allowlist groups: the allowed groups' hosts, minus every site location's.
    const allowed = groupPatterns(allow);
    if (allowed.patterns.length > 0 && skipped.complete) {
      plan.push(
        withGroups(
          {
            id: GROUPS_SCRIPT_ID,
            matches: allowed.patterns,
            excludeMatches: dedupeSorted([...restricted, ...siteExcludes]).concat(skipped.patterns),
            allFrames: false,
            settings,
          },
          allowed.patterns.length + skipped.patterns.length
        )
      );
    }
  }

  // Entry scripts: a site location's pages that it certainly wins. Typed
  // patterns only: they beat any group, so other entries' groups can't take
  // these pages, and the entry's own groups get no seed.
  entries.forEach((entry, n) => {
    const typed = entry.patterns.filter(isTypedEntry);
    let seeded = typed.filter((p) => typedParts(p).port === "");
    if (mode === "allowlist") {
      seeded = seeded.filter((p) => typedAllowlist.some((a) => covers(a, p)));
    }
    const matches = seeded.flatMap(toMatchUnder);
    if (matches.length === 0) return;

    const excludes = [...restricted, ...filterExcludes, ...apexExcludes(seeded, seeded)];
    // A denied group turns GeoSpoof off on its hosts: leave out every pattern
    // whose hosts it may touch.
    if (deny !== null) {
      for (const p of seeded) {
        if (groupsTouchHost(deny, p)) excludes.push(...toMatchOver(p));
      }
    }
    // Wherever another entry's pattern could match with at least equal
    // specificity, that entry might win, so leave its whole host unseeded.
    for (const p of typed) {
      const sp = siteLocationSpecificity(p);
      for (const other of entries) {
        if (other === entry) continue;
        for (const q of other.patterns.filter(isTypedEntry)) {
          if (hostsMayOverlap(p, q) && compareSpecificity(siteLocationSpecificity(q), sp) >= 0) {
            excludes.push(...toMatchOver(q));
          }
        }
      }
    }

    plan.push({
      id: `${SITE_SCRIPT_ID_PREFIX}${n}`,
      matches: dedupeSorted(matches),
      excludeMatches: dedupeSorted(excludes),
      allFrames: false,
      settings: {
        ...settings,
        location: entry.location,
        timezone: entry.timezone,
        locationName: entry.locationName,
      },
    });
  });

  let total = 0;
  return plan.filter((item) => {
    const count = item.groupPatterns ?? 0;
    if (total + count > groupPatternLimit) return false;
    total += count;
    return true;
  });
}

/**
 * The site group patterns early protection needs for `settings`, whether or
 * not it's on, and the cap a plan registers. The popup tells the user when the
 * lists are over the cap, so the pages they decide don't silently lose the
 * early values. Firefox only; 0 needed elsewhere.
 */
export async function earlyGroupPatternCount(
  settings: Settings
): Promise<{ groupPatterns: number; limit: number }> {
  if (!__FIREFOX__) return { groupPatterns: 0, limit: 0 };
  if (!siteGroupCacheLoaded() && referencedSiteGroupTokens(settings).length > 0) {
    await loadSiteGroupCache();
  }
  const groupPatterns = planBootstrapScripts(
    { ...settings, enabled: true, earlyProtection: true },
    currentSiteGroupData(),
    Number.POSITIVE_INFINITY
  ).reduce((total, item) => total + (item.groupPatterns ?? 0), 0);
  return { groupPatterns, limit: MAX_GROUP_PATTERNS };
}

// ─────────────────────────────── Registration ───────────────────────────────

/**
 * How long a write (settings, or site group data that changes a referenced
 * token) waits for the old seeds to be removed.
 */
export const BOOTSTRAP_INVALIDATION_TIMEOUT_MS = 1000;

/**
 * Serializes registrations and write-window removals so two jobs can't
 * interleave their unregister/register pairs.
 */
let queue: Promise<void> = Promise.resolve();

/** Counts calls and write windows; only the latest call may register. */
let generation = 0;

/** The newest settings revision a call has been made with since the background started. */
let newestRevision: number | undefined;

/**
 * Write windows open now. Two queues open them: settings writes
 * (`saveSettings`) and site group data writes (`site-groups.ts`). Each queue
 * is serialized, but the two run independently, so one window from each can
 * be open at the same time. Keep this a counter: only the last window to
 * close may register, and a boolean would let the first one to close do it.
 */
let openWrites = 0;

/** An earlier window's removal timed out and hasn't settled yet. */
let removalStalled = false;

/** The settings of the newest call that wasn't skipped as older; see `waitingForSiteGroups`. */
let latestSettings: Settings | null = null;

/**
 * The last registration registered nothing because its settings reference
 * site groups whose data couldn't be read. Planning with `{}` would treat
 * every group as matching nothing, so a denied group's hosts (or a per-site
 * group's) would get the main zone: wrong, not absent. The next read that
 * fills the cache redoes the registration with `latestSettings`.
 */
let waitingForSiteGroups = false;

onSiteGroupCacheLoaded(() => {
  if (!waitingForSiteGroups || latestSettings === null) return;
  waitingForSiteGroups = false;
  logger.debug("[bootstrap] site group data loaded; registering the seeds skipped earlier");
  void updateBootstrapRegistration(latestSettings);
});

/**
 * The seed side of one write, of settings or of site group data; see
 * {@link openBootstrapWriteWindow}.
 */
export interface BootstrapWriteWindow {
  /**
   * Settles once the seeds registered before this write are gone (or found
   * safe to keep, see `next`), or after the timeout. Null when there's
   * nothing to wait for (no `scripting`, or an earlier wait is still stuck).
   * Never rejects.
   */
  readonly removed: Promise<void> | null;
  /**
   * The write succeeded: close the window and register `settings` (for a site
   * group data write, the stored settings, planned with the new data).
   * Synchronous; the registration runs queued.
   */
  stored(settings: Settings): void;
  /** The write failed: close the window and re-register what's still stored, read with `load`. Never rejects. */
  failed(load: () => Promise<Settings>): Promise<void>;
}

/**
 * Open a write window. Call once per write that changes
 * what the seeds carry, before the storage write: every `saveSettings`, and
 * every site group data write that changes what a referenced token matches
 * (`writeSiteGroupDataReplacingBootstrap` in `site-groups.ts`). A settings
 * window and a site group window can be open at the same time.
 *
 * Until the window closes, no registration built from older settings or data
 * is installed, and the window queues the removal of the registered seeds so
 * a page that loads in between gets no seed rather than one for pages its
 * settings no longer cover.
 *
 * Except when `next`, the settings about to be written, keeps every
 * registration's id, matches, frames and scope and changes only the files it
 * names (a new zone, Reported Language or WebRTC flag): then the seeds stay
 * registered through the write, and the registration after it swaps the files
 * in place (`updateContentScripts`). A page that loads in between gets the
 * previous values, which every open page also shows until its push arrives.
 * Removing them instead meant an opaque frame made in that moment read the
 * real zone (issue #295 verification, P5). A write that changes nothing the
 * seeds carry leaves them alone.
 *
 * The loader for `failed` is passed in, so this module never imports
 * `./settings`: the bootstrap queue must never wait on the settings-write
 * queue.
 */
export function openBootstrapWriteWindow(next?: Settings): BootstrapWriteWindow {
  // From here no queued or building older registerNow registers. Counted
  // whether or not `scripting` exists.
  openWrites += 1;
  generation += 1;

  let removed: Promise<void> | null = null;
  const seeds = getSeedApi();
  if (seeds) {
    // Queued, so it runs after any in-flight register has settled. Never rejects.
    const job = queue.then(async () => {
      try {
        if (next && (await seedsKeepTheirShape(seeds, next))) {
          logger.debug("[bootstrap] the write changes only seed files; swapping them after it");
          return;
        }
        await removeSeeds(seeds);
      } catch (error) {
        logger.warn("[bootstrap] couldn't remove the seeds before a write (continuing):", error);
      }
    });
    queue = job;
    if (removalStalled) {
      logger.debug("[bootstrap] an earlier removal is still stuck; storing without waiting");
    } else {
      removed = boundedWait(job);
    }
  }

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    openWrites -= 1;
  };
  const stored = (settings: Settings): void => {
    if (closed) return;
    close();
    void updateBootstrapRegistration(settings);
  };

  return {
    removed,
    stored,
    async failed(load: () => Promise<Settings>): Promise<void> {
      if (closed) return;
      try {
        if (!getSeedApi()) return;
        const s = await load();
        logger.debug("[bootstrap] write failed; re-registering what's still stored");
        stored(s); // closes, then registers
      } finally {
        close(); // no-op when stored() already closed
      }
    },
  };
}

/**
 * Resolve when `job` settles or after BOOTSTRAP_INVALIDATION_TIMEOUT_MS,
 * whichever comes first. On timeout, later windows skip their wait until `job`
 * settles, so a hung `scripting` call delays at most one save by the timeout.
 */
function boundedWait(job: Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      removalStalled = true;
      logger.warn(
        `[bootstrap] scripting didn't answer within ${BOOTSTRAP_INVALIDATION_TIMEOUT_MS} ms; writing without waiting`
      );
      void job.finally(() => {
        removalStalled = false;
      });
      resolve();
    }, BOOTSTRAP_INVALIDATION_TIMEOUT_MS);
    void job.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Register (or refresh) the document_start seeds to reflect the current
 * settings, or remove them when there's nothing to seed.
 *
 * Best-effort; safe to call on any settings change and on startup. Idempotent. Calls run one after another in call order, and the
 * last call wins: without that, two overlapping calls could unregister twice,
 * then register A, then fail to register B on the duplicate ids and leave A's
 * stale files in place. A call whose settings are older (by settings revision)
 * than a call already made is skipped without cancelling anything, so a caller
 * that loaded settings before a write can't replace the write's registration
 * with the older settings. While a write window is open, nothing registers. A
 * call overtaken by a newer call or a write stops before registering, or
 * removes what it registered, so seeds for settings that are no longer stored
 * don't stay installed.
 */
export function updateBootstrapRegistration(settings: Settings): Promise<void> {
  const r = readRevision(settings.revision);
  if (isOlderRevision(r, newestRevision)) {
    // No generation bump: the newer registration must not be cancelled.
    logger.debug(`[bootstrap] skipped settings revision ${r}, older than ${newestRevision}`);
    return Promise.resolve();
  }
  if (r !== undefined) newestRevision = r;
  latestSettings = settings;

  // registerNow catches everything, so the queue never wedges.
  const gen = ++generation;
  const run = queue.then(() => registerNow(settings, gen));
  queue = run.catch(() => undefined);
  return run;
}

async function registerNow(settings: Settings, gen: number): Promise<void> {
  const seeds = getSeedApi();
  if (!seeds) {
    logger.debug("[bootstrap] no scripting API; skipping registration");
    return;
  }
  const ready = await siteGroupsReadyFor(settings, gen);
  if (ready === "stale") return;
  if (ready === "ok") await syncSeeds(seeds, settings, gen);
  else await removeSeeds(seeds).catch(() => undefined);
}

/**
 * The plan needs these settings' group data. loadSettings() normally loaded
 * it, but if that read failed the cache is still unloaded, and planning with
 * `{}` would seed the main zone on a denied group's hosts. Try once more; if
 * storage still can't be read, register nothing (absent, never wrong) until a
 * later read fills the cache (`waitingForSiteGroups`). `stale` when a newer
 * call or a write overtook this one while it read.
 */
async function siteGroupsReadyFor(
  settings: Settings,
  gen: number
): Promise<"ok" | "unavailable" | "stale"> {
  if (!siteGroupCacheLoaded() && referencedSiteGroupTokens(settings).length > 0) {
    try {
      await loadSiteGroupCache();
    } catch (error) {
      waitingForSiteGroups = true;
      logger.warn("[bootstrap] couldn't read site group data; no seeds until it loads:", error);
      return "unavailable";
    }
    if (gen !== generation) return "stale";
  }
  waitingForSiteGroups = false;
  return "ok";
}

// ─────────────────────────────── Static seeds ───────────────────────────────
//
// Issue #295. The plan, registered through
// `scripting.registerContentScripts` as files from `shared/seed/catalog.ts`,
// so it needs no optional permission and reaches opaque frames
// (`matchOriginAsFallback`, not on Safari, whose manifest scripts don't run
// there). A file carries one value and no location; the
// injected script applies it in `content/injected/seed.ts`.

/** Id prefix of every seed registration. The extension version follows it. */
export const SEED_ID_PREFIX = "gs-seed-";

/** One planned seed registration. */
export interface SeedRegistration {
  id: string;
  matches: string[];
  excludeMatches: string[];
  /** Scope file first, then the zone, then the locale and WebRTC files when they apply. */
  js: string[];
  /** Every frame: the files' scope decides in the page. */
  allFrames: true;
  /** Reach opaque frames by the origin that created them. Only where every match has the path `*`. */
  matchOriginAsFallback: boolean;
}

/**
 * Map a bootstrap plan to seed registrations. Pure. Under the plan's
 * invariant (a seed may be absent but never wrong) an item gets no seed when:
 *   - it has no time zone, or the zone has no file;
 *   - its Reported Language resolves to a tag without a file, or one whose
 *     file lists other languages (seeding the zone without the language would
 *     pair a spoofed zone with the real language for a moment).
 * An item the plan limits to top frames gets scope `top`, which the page
 * widens only to opaque frames whose ancestors all share one origin.
 * `version` (the extension's) goes into the ids, so an update re-registers.
 */
export function planSeedRegistrations(
  plan: readonly BootstrapPlanItem[],
  version: string
): SeedRegistration[] {
  const out: SeedRegistration[] = [];
  for (const item of plan) {
    // A zone this browser doesn't have is seeded as the zone pages receive.
    const timezone = item.settings.timezone;
    const zone = timezone ? zoneThisEngineHas(timezone).identifier : undefined;
    if (!zone) continue;
    const zoneFile = seedZonePath(zone);
    if (zoneFile === null) continue;
    const js = [seedScopePath(item.allFrames ? "any" : "top"), zoneFile];
    const locale = resolvePageLocale(
      item.settings.localeSpoofing,
      zone,
      item.settings.proFeaturesBlocked
    );
    if (locale !== null) {
      const localeFile = seedLocalePath(locale.tag);
      if (localeFile === null) continue;
      if (seedLanguages(locale.tag, __SAFARI__).join(",") !== locale.languages.join(",")) continue;
      js.push(localeFile);
    }
    if (item.settings.webrtcProtection) js.push(SEED_WEBRTC_PATH);
    out.push({
      id: `${SEED_ID_PREFIX}${version}-${item.id}`,
      matches: item.matches,
      excludeMatches: item.excludeMatches,
      js,
      allFrames: true,
      // Safari's manifest scripts don't run in opaque frames, so no listener is there.
      matchOriginAsFallback: !__SAFARI__ && item.matches.every((m) => m.endsWith("/*")),
    });
  }
  return out;
}

/** The slice of `scripting` the seeds use. */
interface SeedScriptsApi {
  registerContentScripts: (scripts: Array<Record<string, unknown>>) => Promise<void>;
  unregisterContentScripts: (filter?: { ids?: string[] }) => Promise<void>;
  getRegisteredContentScripts: (filter?: {
    ids?: string[];
  }) => Promise<Array<Record<string, unknown>>>;
  /** Chrome 96+, Firefox 101+. Replaces the given fields of registered scripts. */
  updateContentScripts?: (scripts: Array<Record<string, unknown>>) => Promise<void>;
}

function getSeedApi(): SeedScriptsApi | null {
  try {
    const api = (browser as unknown as { scripting?: Partial<SeedScriptsApi> }).scripting;
    if (
      api &&
      typeof api.registerContentScripts === "function" &&
      typeof api.unregisterContentScripts === "function" &&
      typeof api.getRegisteredContentScripts === "function"
    ) {
      return api as SeedScriptsApi;
    }
  } catch {
    /* namespace not present */
  }
  return null;
}

function extensionVersion(): string {
  try {
    return browser.runtime.getManifest().version;
  } catch {
    return "0";
  }
}

/** The ids of the seed registrations currently registered. */
async function registeredSeeds(api: SeedScriptsApi): Promise<Array<Record<string, unknown>>> {
  const all = await api.getRegisteredContentScripts();
  return all.filter((s) => typeof s.id === "string" && s.id.startsWith(SEED_ID_PREFIX));
}

/** Remove every seed registration. Throws when the browser does. */
async function removeSeeds(api: SeedScriptsApi): Promise<void> {
  const ids = (await registeredSeeds(api)).map((s) => s.id as string);
  if (ids.length > 0) await api.unregisterContentScripts({ ids });
}

/** WebKit reports a registration's `world` in lower case. */
function worldKey(world: unknown): unknown {
  return typeof world === "string" ? world.toUpperCase() : world;
}

/** A registration in a comparable form. */
function seedKey(s: Record<string, unknown>): string {
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return JSON.stringify([
    s.id,
    list(s.js),
    list(s.matches).sort(),
    list(s.excludeMatches).sort(),
    s.allFrames === true,
    s.matchOriginAsFallback === true,
    worldKey(s.world),
    s.runAt,
  ]);
}

/** A registration's key without the value files, which a swap in place may change. */
function seedShapeKey(s: Record<string, unknown>): string {
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return JSON.stringify([
    s.id,
    list(s.js)[0],
    list(s.matches).sort(),
    list(s.excludeMatches).sort(),
    s.allFrames === true,
    s.matchOriginAsFallback === true,
    worldKey(s.world),
    s.runAt,
  ]);
}

/**
 * Whether `wanted` can replace `current` by swapping files in place: the same
 * ids, each with the same matches, frames, world, timing and scope file.
 * `current` may have been registered without `matchOriginAsFallback` (an
 * older Chrome), so either form of `wanted` counts.
 */
function sameSeedShape(
  current: ReadonlyArray<Record<string, unknown>>,
  wanted: readonly SeedRegistration[]
): boolean {
  const have = JSON.stringify(current.map(seedShapeKey).sort());
  return [true, false].some(
    (withFallback) =>
      have === JSON.stringify(wanted.map((r) => seedShapeKey(seedScript(r, withFallback))).sort())
  );
}

/**
 * Whether writing `next` keeps every registered seed's shape (see
 * `openBootstrapWriteWindow`), so the seeds can stay registered through the
 * write and have their files swapped after it.
 */
async function seedsKeepTheirShape(api: SeedScriptsApi, next: Settings): Promise<boolean> {
  if (typeof api.updateContentScripts !== "function") return false;
  // Planning without the group data would be wrong, not absent.
  if (!siteGroupCacheLoaded() && referencedSiteGroupTokens(next).length > 0) return false;
  const wanted = planSeedRegistrations(
    planBootstrapScripts(next, currentSiteGroupData()),
    extensionVersion()
  );
  return sameSeedShape(await registeredSeeds(api), wanted);
}

/** What `registerContentScripts` gets for a planned seed. */
function seedScript(r: SeedRegistration, withFallback: boolean): Record<string, unknown> {
  const script: Record<string, unknown> = {
    id: r.id,
    matches: r.matches,
    js: r.js,
    allFrames: true,
    runAt: "document_start",
    // The content script's world, where it keeps the seed name (`shared/seed/event.ts`).
    world: "ISOLATED",
    persistAcrossSessions: true,
  };
  if (r.excludeMatches.length > 0) script.excludeMatches = r.excludeMatches;
  if (withFallback && r.matchOriginAsFallback) script.matchOriginAsFallback = true;
  return script;
}

/**
 * Register `wanted`. Chrome added `matchOriginAsFallback` to
 * `registerContentScripts` in 119 and rejects the key before that; then the
 * seeds register without it, so opaque frames go unseeded and the rest stay.
 */
async function registerSeeds(
  api: SeedScriptsApi,
  wanted: readonly SeedRegistration[]
): Promise<void> {
  try {
    await api.registerContentScripts(wanted.map((r) => seedScript(r, true)));
  } catch (error) {
    if (!String(error).includes("matchOriginAsFallback")) throw error;
    logger.debug("[bootstrap] matchOriginAsFallback unsupported; seeding without opaque frames");
    await api.registerContentScripts(wanted.map((r) => seedScript(r, false)));
  }
}

/**
 * Make the registered seeds match `settings`. Leaves them alone when they
 * already do, which is the usual case when the background restarts (a
 * Chromium service worker restarts many times a day), so a restart doesn't
 * open a window with no seeds. When only their files differ, swaps the files
 * in place, so there is never a moment without seeds (see
 * `openBootstrapWriteWindow`). Otherwise removes them and registers the new
 * ones. Never rejects.
 */
async function syncSeeds(api: SeedScriptsApi, settings: Settings, gen: number): Promise<void> {
  try {
    if (gen !== generation || openWrites > 0) return;
    const wanted = planSeedRegistrations(
      planBootstrapScripts(settings, currentSiteGroupData()),
      extensionVersion()
    );
    const current = await registeredSeeds(api);
    const have = current.map(seedKey).sort();
    const want = wanted.map((r) => seedKey({ ...seedScript(r, true) })).sort();
    const fallbackWant = wanted.map((r) => seedKey({ ...seedScript(r, false) })).sort();
    if (gen !== generation || openWrites > 0) return;
    if (
      JSON.stringify(have) === JSON.stringify(want) ||
      JSON.stringify(have) === JSON.stringify(fallbackWant)
    ) {
      return;
    }
    if (
      wanted.length > 0 &&
      typeof api.updateContentScripts === "function" &&
      sameSeedShape(current, wanted)
    ) {
      try {
        await api.updateContentScripts(wanted.map((r) => ({ id: r.id, js: r.js })));
        logger.debug(
          `[bootstrap] swapped seed files in place: ${wanted.map((r) => r.id).join(", ")}`
        );
        return;
      } catch (error) {
        logger.debug("[bootstrap] couldn't swap the seed files in place; re-registering:", error);
        if (gen !== generation || openWrites > 0) return;
      }
    }
    if (current.length > 0) {
      await api.unregisterContentScripts({ ids: current.map((s) => s.id as string) });
    }
    if (gen !== generation || openWrites > 0 || wanted.length === 0) return;
    await registerSeeds(api, wanted);
    if (gen !== generation || openWrites > 0) {
      // Overtaken while registering; the newer job registers its own.
      await api.unregisterContentScripts({ ids: wanted.map((r) => r.id) });
      return;
    }
    logger.debug(`[bootstrap] registered seeds ${wanted.map((r) => r.id).join(", ")}`);
  } catch (error) {
    logger.warn("[bootstrap] seed registration failed (continuing without it):", error);
  }
}
