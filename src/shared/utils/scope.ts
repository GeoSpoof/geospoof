import type { ScopeMode, SiteLocation } from "@/shared/types/settings";
import { NO_SITE_GROUPS, type SiteGroupLookup } from "@/shared/site-groups/matcher";
import { isSiteGroupToken } from "@/shared/site-groups/tokens";
import { getURLPattern } from "./url-pattern-provider";
import { hostToASCII } from "./idn";

/** Maximum accepted raw input length before any trimming (Req 4.6). */
const MAX_INPUT_LENGTH = 2048;
/** Maximum total length of a normalized DNS hostname (Req 4.3/4.4). */
const MAX_HOSTNAME_LENGTH = 253;
/** Maximum length of a single DNS label (Req 4.3/4.4). */
const MAX_LABEL_LENGTH = 63;

/**
 * True when `cp` is allowed in a host label: an ASCII letter/digit/hyphen, or
 * any non-ASCII code point — a U-label character of an Internationalized Domain
 * Name (IDN 1.1, 3.2). Every ASCII code point must be `[a-z0-9-]`, which keeps
 * every URLPattern/regex metacharacter rejected (they are all ASCII and not in
 * that set), while any code point above U+007F is admitted structurally. This is
 * a coarse, IDNA-library-free rule shared byte-for-byte with the Swift parser
 * (`isPatternLabelSequence` in geospoof-ios:app/Shared (App)/SpoofController.swift), whose check is
 * `scalar.value > 0x7F`; authoritative IDNA validity is deferred to the
 * compile-time `toASCII` conversion (see `idn.ts` / Pattern_Compiler). The host
 * reaching this check is already NFC-normalized and lowercased, so only
 * lowercase ASCII is accepted.
 *
 * Written as a code-point predicate rather than a regex so "any non-ASCII" can
 * be expressed without a control-character range (which `no-control-regex`
 * forbids) while still matching the Swift rule exactly.
 */
function isAllowedLabelChar(cp: number): boolean {
  if (cp > 0x7f) {
    return true;
  }
  return (
    (cp >= 0x61 && cp <= 0x7a) || // a–z
    (cp >= 0x30 && cp <= 0x39) || // 0–9
    cp === 0x2d // hyphen-minus
  );
}

// ───────────────────── Advanced Filtering: Pattern_Parser (Req 2, 3) ─────────────────────
//
// `parsePattern` is the Advanced Filtering entry point (it replaced the earlier
// hostname-only domain normalizer). It parses a glob-style URL pattern —
// `[scheme://]host[:port][/path]` — into a canonical stored string, or returns
// `null` when the input does not conform to the grammar (Req 2.1). `*` is the
// only wildcard; every other character is literal, and regex/URLPattern group
// metacharacters are rejected (Req 2.2, 2.6) so no user input can inject a group
// into the compiled matcher. Pure: same input → same output, with no external
// state.

/** A numeric port token is 1–5 digits; the value range is checked separately. */
const PORT_DIGITS_PATTERN = /^[0-9]{1,5}$/;

/**
 * A pattern path may contain only URL-path characters and the `*` wildcard
 * (Req 2.5, 2.6). This deliberately excludes `:` (reserved for the host/port
 * separator), `?`/`#` (query/fragment, already stripped), and every URLPattern
 * group metacharacter, so a stored path can never introduce a named group or
 * regexp into the compiled matcher.
 */
const PATH_ALLOWED_PATTERN = /^\/[A-Za-z0-9._~%/*-]*$/;

/** Scheme prefix: `http`, `https`, or `*`, followed by `://` (case-insensitive). */
const SCHEME_PREFIX_PATTERN = /^(https?|\*):\/\//i;

/**
 * True when `host` is a sequence of one or more valid DNS labels within the
 * total hostname length cap. A label is 1–63 code units long (measured in
 * UTF-16 code units via `String#length`, matching the Swift parser's
 * `utf16.count` so the two agree on IDN length), has no leading/trailing hyphen,
 * and every code point satisfies `isAllowedLabelChar` (ASCII `[a-z0-9-]` or a
 * non-ASCII U-label character). Used for both the bare-host and `*.`-prefixed
 * forms.
 */
function isValidLabelSequence(host: string): boolean {
  if (host.length === 0 || host.length > MAX_HOSTNAME_LENGTH) {
    return false;
  }
  for (const label of host.split(".")) {
    if (label.length === 0 || label.length > MAX_LABEL_LENGTH) {
      return false;
    }
    if (label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
    for (const ch of label) {
      const cp = ch.codePointAt(0);
      if (cp === undefined || !isAllowedLabelChar(cp)) {
        return false;
      }
    }
  }
  return true;
}

/** True when `host` is a dotted IPv4 literal with four octets, each 0–255. */
export function isValidIpv4(host: string): boolean {
  const octets = host.split(".");
  if (octets.length !== 4) {
    return false;
  }
  for (const octet of octets) {
    if (!/^[0-9]{1,3}$/.test(octet) || Number(octet) > 255) {
      return false;
    }
  }
  return true;
}

/**
 * Validate the (already-lowercased) host component of a pattern (Req 2.1, 3.3,
 * 3.4). Accepts:
 *   - `*`                      — any host
 *   - `*.` + valid labels      — subdomains/suffix (e.g. `*.example.com`, `*.ru`)
 *   - a valid IPv4 literal     — e.g. `127.0.0.1`
 *   - `localhost`              — the one accepted dotless name (dev servers)
 *   - valid labels with ≥1 dot — apex + subdomains (e.g. `example.com`)
 *
 * A single-label bare host other than `localhost` is rejected so a bare TLD
 * (e.g. `com`) cannot silently match an entire suffix; use `*.com` for that.
 * `*` is accepted only as the whole host or a leading `*.`, never mid-host.
 */
function isValidHost(host: string): boolean {
  if (host === "*") {
    return true;
  }
  if (host.startsWith("*.")) {
    const rest = host.slice(2);
    return !rest.includes("*") && isValidLabelSequence(rest);
  }
  if (host.includes("*")) {
    return false;
  }
  if (host === "localhost") {
    return true;
  }
  if (/^[0-9.]+$/.test(host)) {
    return isValidIpv4(host);
  }
  if (!host.includes(".")) {
    return false;
  }
  return isValidLabelSequence(host);
}

/**
 * Pattern_Parser (Req 2, 3). Parse and canonicalize a user-entered glob-style
 * URL pattern, or return `null` when it does not conform to the grammar. Pure
 * and idempotent: for any `x` where `parsePattern(x)` is non-null,
 * `parsePattern(parsePattern(x)) === parsePattern(x)` (Req 3.6).
 */
export function parsePattern(input: string): string | null {
  // Req 3.5 / 15.2: reject over-length input before any other work.
  if (input.length > MAX_INPUT_LENGTH) {
    return null;
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Req 3.2: split an optional scheme (`http` / `https` / `*`), matched
  // case-insensitively and lowercased in the canonical form.
  let scheme = "";
  let remainder = trimmed;
  const schemeMatch = SCHEME_PREFIX_PATTERN.exec(trimmed);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    remainder = trimmed.slice(schemeMatch[0].length);
  }

  // Req 2.7 / 8.5: the query and fragment are never matched — drop everything
  // from the first `?` or `#`.
  const queryIndex = remainder.search(/[?#]/);
  if (queryIndex !== -1) {
    remainder = remainder.slice(0, queryIndex);
  }

  // Split the authority (`host[:port]`) from the path at the first `/`.
  const slashIndex = remainder.indexOf("/");
  const authority = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  let path = slashIndex === -1 ? "" : remainder.slice(slashIndex);

  // Split the host from an optional port at the first `:`.
  const colonIndex = authority.indexOf(":");
  const hasPort = colonIndex !== -1;
  // Req 3.1 / IDN 2.2: Unicode-normalize (NFC) then locale-independent lowercase
  // the host. Doing NFC *before* lowercasing mirrors the Swift parser's
  // `.precomposedStringWithCanonicalMapping.lowercased()` exactly, so both
  // parsers canonicalize an IDN host to the identical Unicode form (stored, not
  // Punycode). The scheme, port, and path are handled separately and are never
  // NFC-normalized; the path also keeps its case.
  const host = (hasPort ? authority.slice(0, colonIndex) : authority)
    .normalize("NFC")
    .toLowerCase();
  const port = hasPort ? authority.slice(colonIndex + 1) : "";

  // Req 2.1 / 3.3 / 3.4: validate the host.
  if (!isValidHost(host)) {
    return null;
  }

  // Req 2.4 / 3.4: validate + normalize the port into a canonical suffix. `*`
  // (any port) collapses to no suffix — identical in meaning to omitting the
  // port — and a numeric port is range-checked and stripped of leading zeros.
  let portPart = "";
  if (hasPort && port !== "*") {
    if (!PORT_DIGITS_PATTERN.test(port) || Number(port) > 65535) {
      return null;
    }
    portPart = `:${Number(port)}`;
  }

  // A bare "/" path means "the whole site" — treat it as no path so
  // `example.com/` matches every path and stays idempotent (Req 2.5).
  if (path === "/") {
    path = "";
  }
  // Req 2.5 / 2.6: a present path may contain only URL-path characters and `*`.
  if (path.length > 0 && !PATH_ALLOWED_PATTERN.test(path)) {
    return null;
  }

  // Req 3.6 / 3.7 / 3.8: emit the canonical form. The scheme is kept only when
  // explicitly given, a leading `*.` is preserved, `www.` is NOT stripped, and
  // the path keeps its original case.
  const schemePart = scheme ? `${scheme}://` : "";
  return `${schemePart}${host}${portPart}${path}`;
}

// ─────────────────── Advanced Filtering: Pattern_Compiler (Req 4, 5) ───────────────────
//
// Compile a canonical Pattern (from `parsePattern`) into a `URLPattern`. The
// mapping (`patternToInit`) is a pure, dependency-free transform so it is
// directly testable; `compilePattern` wraps it with the engine constructor and
// a fail-safe `try/catch`.

/**
 * The explicit `URLPattern` component init GeoSpoof builds. All four components
 * are always set (never defaulted) so matching is unambiguous and identical
 * across the native and polyfilled engines.
 */
interface CompiledPatternInit {
  protocol: string;
  hostname: string;
  port: string;
  pathname: string;
}

/** The instance type produced by the resolved `URLPattern` constructor. */
type CompiledURLPattern = InstanceType<ReturnType<typeof getURLPattern>>;

/**
 * Decompose a canonical Pattern (already validated + normalized by
 * `parsePattern`) into its scheme/host/port/path pieces. No validation — the
 * input is trusted to be canonical.
 */
export function decomposePattern(pattern: string): {
  scheme: string;
  host: string;
  port: string;
  path: string;
} {
  let scheme = "";
  let remainder = pattern;
  const schemeMatch = SCHEME_PREFIX_PATTERN.exec(pattern);
  if (schemeMatch) {
    scheme = schemeMatch[1];
    remainder = pattern.slice(schemeMatch[0].length);
  }
  const slashIndex = remainder.indexOf("/");
  const authority = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  const path = slashIndex === -1 ? "" : remainder.slice(slashIndex);
  const colonIndex = authority.indexOf(":");
  const host = colonIndex === -1 ? authority : authority.slice(0, colonIndex);
  const port = colonIndex === -1 ? "" : authority.slice(colonIndex + 1);
  return { scheme, host, port, path };
}

/**
 * Pattern_Compiler mapping (Req 4.2–4.7 + IDN 4.1/4.2/4.4). Convert a canonical
 * Pattern into an explicit `URLPattern` component init, applying GeoSpoof's host
 * semantics, or return `null` when the host cannot be represented (invalid IDN).
 * It constructs no `URLPattern`, so it is directly assertable: every emitted
 * component contains only literal characters plus GeoSpoof's own `{*.}?` /
 * `http{s}?` / `*` tokens — never any group syntax derived from user input
 * (Req 5.3, 5.4, 15.1).
 *
 * The literal (non-wildcard) portion of the host is converted to its A-label
 * (Punycode) form via `hostToASCII` (see `idn.ts`) before it is placed in the
 * `hostname` component. GeoSpoof stores a Pattern's host in Unicode form, but
 * the compiled `URLPattern` hostname is therefore always pure ASCII — which
 * keeps the no-group-injection invariant (a stored Unicode character can never
 * reach the engine) and makes matching identical across the native and
 * polyfilled engines (both receive an ASCII hostname). A conversion failure — an
 * invalid IDN that passed the parser's coarse structural rule but is rejected by
 * UTS #46 — returns `null` so `compilePattern` yields a non-matching Pattern
 * (Req 4.4), never a poison value whose match behavior varies by engine.
 *
 * Also accepts an exact-address entry (`=` + a canonical Pattern, see
 * `filter-entries.ts`), whose hostname is the plain A-label (or IPv4 literal)
 * with no `{*.}?`, and returns `null` for site group and link tokens.
 */
export function patternToInit(pattern: string): CompiledPatternInit | null {
  // Site group and link tokens aren't URL patterns: they match by hostname
  // through a `SiteGroupLookup`, never through a compiled `URLPattern`.
  if (isSiteGroupToken(pattern)) {
    return null;
  }
  // An exact-address entry (`=` + a typed pattern, see filter-entries.ts)
  // matches its host only: no `{*.}?` group.
  const exact = pattern.startsWith("=");
  const { scheme, host, port, path } = decomposePattern(exact ? pattern.slice(1) : pattern);

  // protocol (Req 4.7): unset ⇒ http + https only; explicit ⇒ that scheme; `*` ⇒ any.
  const protocol = scheme === "" ? "http{s}?" : scheme;

  // hostname (Req 4.2/4.3/4.4 + IDN 4.1/4.2): `=host` ⇒ that host only;
  // `*` ⇒ any host; `*.labels` ⇒
  // subdomains only; an IPv4 literal ⇒ exact; any other bare host ⇒ apex +
  // subdomains via the optional `{*.}?` group (which URLPattern treats as
  // "zero-or-one <label>."). The literal label portion is first converted to its
  // A-label form; a failure ⇒ `null` (Req 4.4). `*` and IPv4 need no conversion.
  let hostname: string;
  if (exact) {
    if (host === "*" || host.startsWith("*.")) {
      return null;
    }
    const ascii = isValidIpv4(host) ? host : hostToASCII(host);
    if (ascii === null) {
      return null;
    }
    hostname = ascii;
  } else if (host === "*") {
    hostname = "*";
  } else if (host.startsWith("*.")) {
    const ascii = hostToASCII(host.slice(2));
    if (ascii === null) {
      return null;
    }
    hostname = `*.${ascii}`;
  } else if (isValidIpv4(host)) {
    hostname = host;
  } else {
    const ascii = hostToASCII(host);
    if (ascii === null) {
      return null;
    }
    hostname = `{*.}?${ascii}`;
  }

  // port (Req 4.5): unset ⇒ any port.
  const portComponent = port === "" ? "*" : port;

  // pathname (Req 4.6): unset ⇒ any path; otherwise the path with `*` wildcards.
  const pathname = path === "" ? "/*" : path;

  return { protocol, hostname, port: portComponent, pathname };
}

/**
 * The WHATWG URL Standard's special schemes that have a default port. The URL
 * parser drops a URL's port when it is its scheme's default, so
 * `http://example.com:80/` parses with port "".
 */
const SPECIAL_SCHEME_DEFAULT_PORTS: readonly (readonly [scheme: string, port: string])[] = [
  ["ftp", "21"],
  ["http", "80"],
  ["https", "443"],
  ["ws", "80"],
  ["wss", "443"],
];

/**
 * Every `URLPattern` init a canonical Pattern compiles to: `patternToInit`'s,
 * then one more for each scheme the Pattern allows whose default port is the
 * Pattern's port. A written port means the port the page is served on, but the
 * parsed URL carries no port when it's the scheme's default, so `example.com:80`
 * also needs `http` with port "" to match `http://example.com/`, and
 * `example.com:443` needs `https` with port "". URLPattern already drops the
 * default port of a literal special scheme (`http://example.com:80`), so that
 * case adds nothing. Empty when the Pattern doesn't compile.
 */
export function patternToInits(pattern: string): CompiledPatternInit[] {
  const init = patternToInit(pattern);
  if (init === null) {
    return [];
  }
  if (init.port === "*") {
    return [init];
  }
  const { scheme } = decomposePattern(pattern.startsWith("=") ? pattern.slice(1) : pattern);
  const allows = (s: string): boolean =>
    scheme === "*" || (scheme === "" ? s === "http" || s === "https" : s === scheme);
  const defaults = SPECIAL_SCHEME_DEFAULT_PORTS.filter(
    ([s, port]) => port === init.port && allows(s) && s !== init.protocol
  ).map(([s]): CompiledPatternInit => ({ ...init, protocol: s, port: "" }));
  return [init, ...defaults];
}

/**
 * Pattern_Compiler (Req 5). Compile a canonical Pattern into a `URLPattern`, or
 * return `null` when the Pattern cannot be compiled — either because
 * `patternToInit` could not represent the host (invalid IDN, IDN 4.4) or because
 * construction throws (Req 5.6) — so one malformed entry can never break
 * matching for the rest of the list. The `URLPattern` is always built from the
 * explicit component init (`patternToInit`), never from the raw single-string
 * constructor, so no user character can inject a group (Req 5.3, 5.4).
 */
export function compilePattern(pattern: string): CompiledURLPattern | null {
  const init = patternToInit(pattern);
  return init === null ? null : compileInit(init);
}

/** Construct a `URLPattern` from an init, or `null` when construction throws (Req 5.6). */
function compileInit(init: CompiledPatternInit): CompiledURLPattern | null {
  try {
    const URLPatternCtor = getURLPattern();
    return new URLPatternCtor(init);
  } catch {
    return null;
  }
}

// ─────────────────── Advanced Filtering: Pattern_Matcher (Req 4, 5, 15) ───────────────────

/**
 * Compiled-`URLPattern` cache, keyed by canonical Pattern string (Req 5.5,
 * 15.3): the `URLPattern`s of `patternToInits`, any of which matching is a
 * match. A cached empty list records a Pattern that failed to compile so it is
 * not retried. The cache affects only cost, never the match result, so
 * `matchesPatternList` stays a pure function of `(url, patterns)` (Req 4.1).
 */
const compiledPatternCache = new Map<string, CompiledURLPattern[]>();

/** Return the compiled `URLPattern`s for a canonical Pattern, memoized (Req 5.5). */
function getCompiledPatterns(pattern: string): CompiledURLPattern[] {
  const cached = compiledPatternCache.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  const inits = patternToInits(pattern);
  const compiled = inits.map(compileInit);
  // One init that fails to construct makes the whole Pattern non-matching, as
  // `compilePattern` does for the first.
  const patterns = compiled.every((c) => c !== null) ? compiled : [];
  compiledPatternCache.set(pattern, patterns);
  return patterns;
}

/** Run `URLPattern.test`, treating any throw as a non-match (Req 5.6). */
function safeTest(compiled: CompiledURLPattern, url: string): boolean {
  try {
    return compiled.test(url);
  } catch {
    return false;
  }
}

/**
 * Pattern_Matcher (Req 4, 5, 15). Return `true` when `url` matches any Pattern
 * in `patterns` under the compiled `URLPattern` semantics. Pure with respect to
 * its inputs — the compile cache never changes the result (Req 4.1); returns
 * `false` for an empty URL or empty list (Req 4.8); short-circuits on the first
 * match (Req 15.4). Supersedes `matchesDomainList`, taking the full URL rather
 * than a bare hostname. Site group and link tokens in the list are skipped:
 * they match by hostname (`matchesFilterList` in `computeEffectiveEnabled`).
 */
export function matchesPatternList(url: string, patterns: string[]): boolean {
  if (url.length === 0 || patterns.length === 0) {
    return false;
  }
  for (const pattern of patterns) {
    if (isSiteGroupToken(pattern)) {
      continue;
    }
    if (matchesPattern(url, pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * Single-pattern form of `matchesPatternList`: `true` when `url` matches the
 * canonical `pattern`, through the same compile cache and fail-safe test. Site
 * locations need to know WHICH pattern matched, so they match one at a time.
 */
export function matchesPattern(url: string, pattern: string): boolean {
  if (url.length === 0) {
    return false;
  }
  return getCompiledPatterns(pattern).some((compiled) => safeTest(compiled, url));
}

/**
 * Test-only: clear the compiled-pattern cache so tests stay isolated. Not
 * referenced by production code.
 */
export function __resetPatternCacheForTest(): void {
  compiledPatternCache.clear();
}

/**
 * Domain_Matcher (Req 5). Pure, case-insensitive ASCII subdomain-inclusive
 * literal match. No wildcard/regex interpretation, and the input list is never
 * mutated.
 */
export function matchesDomainList(hostname: string, list: string[]): boolean {
  const host = hostname.toLowerCase();
  if (host.length === 0 || list.length === 0) {
    return false;
  }

  for (const rawEntry of list) {
    const entry = rawEntry.toLowerCase();
    if (entry.length === 0) {
      continue;
    }
    if (host === entry || host.endsWith("." + entry)) {
      return true;
    }
  }

  return false;
}

/**
 * Preserve-geolocation-prompt Pro gate. "Preserve location prompts" is a
 * Pro-only config feature on iOS Safari (parity with per-site filtering and
 * custom accuracy). When the iOS app signals `proFeaturesBlocked` (non-Pro),
 * force the flag off so a free user always gets the prompt-free, auto-granted
 * spoofed location — the free behavior — regardless of how it was set (app,
 * popup, or a stale value after a lapsed subscription). Optional + fail-open:
 * undefined/false passes the value through, and the `__SAFARI__` guard compiles
 * out on other engines, so macOS Safari / Chrome / Firefox are unaffected.
 *
 * Applied in the background at every point that builds a tab-bound payload, so
 * the value the content script receives is always the safe default for a free
 * user. Mirrors `computeEffectiveEnabled`'s scope gate and
 * `computeEffectiveAccuracySetting` so all three Pro-only config features share
 * one flag and the same enforcement shape.
 */
export function computeEffectivePreserveGeoPrompt(
  preserveGeolocationPrompt: boolean,
  proFeaturesBlocked?: boolean
): boolean {
  if (__SAFARI__ && proFeaturesBlocked === true) {
    return false;
  }
  return preserveGeolocationPrompt;
}

/**
 * Site-locations Pro gate. Site locations are a Pro-only config feature on iOS
 * Safari (parity with per-site filtering, custom accuracy, and preserved
 * prompts). When the iOS app signals `proFeaturesBlocked` (non-Pro), the
 * effective list is empty, so a free user gets the main location everywhere
 * regardless of how the list was set (app, popup, or a stale value after a
 * lapsed subscription). The stored list is untouched, so re-subscribing brings
 * it back. Optional + fail-open: undefined/false passes the list through, and
 * the `__SAFARI__` guard compiles out on other engines, so macOS Safari /
 * Chrome / Firefox are unaffected. A non-array (unvalidated) value is treated
 * as empty.
 *
 * Lives here rather than in `site-locations.ts` so tests can `vi.mock` it: an
 * ESM-internal call can't be intercepted.
 */
export function computeEffectiveSiteLocations(
  list: unknown,
  proFeaturesBlocked?: boolean
): SiteLocation[] {
  if (__SAFARI__ && proFeaturesBlocked === true) {
    return [];
  }
  if (!Array.isArray(list)) {
    return [];
  }
  return list as SiteLocation[];
}

/**
 * True when a Filters list matches the page: any typed or exact entry matches
 * the full URL, or any site group or link token's data contains the host. A
 * token whose data is absent from `groups` matches nothing.
 */
function matchesFilterList(
  url: string,
  host: string,
  list: string[],
  groups: SiteGroupLookup
): boolean {
  return (
    matchesPatternList(url, list) ||
    list.some((entry) => isSiteGroupToken(entry) && groups.has(entry, host))
  );
}

/**
 * The URL a page is judged by. A `blob:` page is one a site made, and runs with
 * that site's origin, so it follows the site's settings. Without this a page
 * could send itself to a `blob:` URL and read the real location. A `blob:` URL
 * from an opaque or extension origin is left alone.
 *
 * A top-level `about:` window (a pop-up from `window.open()`, or one sent to
 * `about:blank`) has the same property: it runs with the origin of the page
 * that made it, which its content script reports as `origin`. With an http(s)
 * origin it follows that site's settings; otherwise it is left alone.
 */
export function pageUrlForScope(url: string, origin?: string): string {
  if (url.startsWith("about:")) {
    return origin !== undefined && isSiteOrigin(origin) ? `${origin}/` : url;
  }
  if (!url.startsWith("blob:")) return url;
  try {
    const blobOrigin = new URL(url).origin;
    return isSiteOrigin(blobOrigin) ? `${blobOrigin}/` : url;
  } catch {
    return url;
  }
}

/** An http(s) origin, written exactly as `URL.origin` writes it. */
function isSiteOrigin(origin: string): boolean {
  if (!origin.startsWith("http:") && !origin.startsWith("https:")) return false;
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Effective_Enabled resolver (Req 6). The single source of truth for the
 * per-tab spoofing decision. Pure: it matches the tab's top-level URL against
 * the active list via `matchesFilterList` and combines the master switch, scope
 * mode, and lists into one boolean. Typed entries match against the full
 * top-level URL (scheme, host, port, and path), which is what enables wildcard,
 * port, and sub-route filtering; site group and link tokens match the URL's
 * hostname through `siteGroups`, so the list is the union of both. The
 * hostname also guards against an unparseable or host-less URL. The
 * allowlist/denylist arrays never leave the background, so this function is the
 * only place that consults them for a given tab.
 */
export function computeEffectiveEnabled(args: {
  masterEnabled: boolean;
  scopeMode: ScopeMode;
  allowlist: string[];
  denylist: string[];
  topLevelUrl: string | undefined;
  isRestricted: (url: string) => boolean;
  /**
   * Safari/iOS Pro gate. When true (set by the iOS app for non-Pro users), the
   * scope mode is forced to "all" so a free user spoofs everywhere and can't
   * use the Pro-only allowlist/denylist — regardless of how scope was set (app,
   * popup, or a stale value after a lapsed subscription). Optional + fail-open:
   * undefined/false leaves scoping untouched, and the `__SAFARI__` guard
   * compiles out on other engines, so macOS Safari / Chrome / Firefox / Android
   * Firefox are unaffected.
   */
  proFeaturesBlocked?: boolean;
  /**
   * Group data for the site group and link tokens in the lists. Omitted ⇒
   * `NO_SITE_GROUPS`, so every token matches nothing. Production callers pass
   * the background's current lookup.
   */
  siteGroups?: SiteGroupLookup;
}): boolean {
  const { masterEnabled, scopeMode, allowlist, denylist, isRestricted } = args;
  const topLevelUrl =
    args.topLevelUrl === undefined ? undefined : pageUrlForScope(args.topLevelUrl);
  const siteGroups = args.siteGroups ?? NO_SITE_GROUPS;

  // Req 6.2: master switch off ⇒ never spoof, regardless of mode or lists.
  if (!masterEnabled) {
    return false;
  }

  // Req 6.9 / 8.6: no top-level URL ⇒ cannot scope, so do not spoof.
  if (!topLevelUrl) {
    return false;
  }

  // Per-site filtering (allowlist/denylist) is Pro-gated on iOS Safari. When
  // the app signals proFeaturesBlocked, force "all" so a free user always
  // spoofs everywhere and can't narrow scope. Fail-open + Safari-only.
  const effectiveMode: ScopeMode =
    __SAFARI__ && args.proFeaturesBlocked === true ? "all" : scopeMode;

  // A `blob:` page with an opaque origin, such as a sandboxed frame's pop-up,
  // names no site. Scripts run in it, so it's spoofed wherever that needs no
  // site: not in allowlist mode, which spoofs only the sites listed. In
  // denylist mode too when its opener is denylisted, on purpose: which site
  // made it is unknowable without tracking openers, and real values given to
  // a pop-up no site can be named for would reach every site that isn't
  // denylisted (docs/API.md).
  if (topLevelUrl.startsWith("blob:null/")) {
    return effectiveMode !== "allowlist";
  }

  // Req 6.9: an unparseable URL or a URL with no derivable hostname means we
  // cannot make a scoping decision ⇒ do not spoof. (Typed patterns match the
  // full URL below; only site group tokens match this hostname.)
  let host: string;
  try {
    host = new URL(topLevelUrl).hostname;
  } catch {
    return false;
  }
  if (host.length === 0) {
    return false;
  }

  // Req 6.8: restricted URLs (browser-internal pages, etc.) are never spoofed.
  if (isRestricted(topLevelUrl)) {
    return false;
  }

  // Req 6.3/6.4/6.5: resolve against the active scope mode, matching the full
  // top-level URL (typed entries) and its host (group tokens) against the
  // active list (Req 6.1, 6.4, 6.5).
  switch (effectiveMode) {
    case "all":
      return true;
    case "allowlist":
      return matchesFilterList(topLevelUrl, host, allowlist, siteGroups);
    case "denylist":
      return !matchesFilterList(topLevelUrl, host, denylist, siteGroups);
  }
}
