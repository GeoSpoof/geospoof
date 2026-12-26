/**
 * Early seeds: static files that hand a frame its time zone before its first
 * script runs (issue #295).
 *
 * The injected script installs its overrides at document_start, but the
 * settings arrive asynchronously, so a page's first `<script>` (and every
 * script in a `data:` or sandboxed frame, which TZP and the issue's snippet
 * read) used to see the real zone. The background registers MAIN-world
 * content scripts (`scripting.registerContentScripts`) whose files carry one
 * value each: a time zone, a Reported Language tag, or WebRTC Protection. The
 * browser runs them synchronously at document_start, after the manifest's
 * `injected.js`, without a network request, so page CSP, Permissions-Policy
 * and resource timing never see them. Each file dispatches one event on
 * `window`, named by the document's private channel (`shared/channel.ts`); the
 * injected script applies it synchronously and nothing stays behind on the page
 * (`content/injected/seed.ts`). Where there is no channel comment (Safari, a
 * frame GeoSpoof leaves alone), a file does nothing.
 *
 * Files are static, one per value, because registered content scripts can only
 * name files (Firefox's inline `code` is limited to `userScripts`, an optional
 * permission). The list of values is the committed catalog
 * (`catalog-data.ts`), so the build writes exactly the files the background
 * may name.
 *
 * Imports nothing outside this directory: `vite.config.ts` loads it directly
 * to write the files.
 */
import { SEED_LOCALES, SEED_ZONES } from "./catalog-data";
import { seedChannelMark } from "./event";

export { seedChannelMark } from "./event";

/**
 * Where a registration's seeds may apply, always the first file it names:
 *   - `any`: every frame (Filters on every site and no per-site location, so
 *     every page in every tab gets the same values).
 *   - `top`: top frames, and opaque frames (`data:`, `about:`, `blob:`) whose
 *     ancestors all have one origin. The registration matches a frame by its
 *     own URL, or an opaque frame by the origin that created it, but Filters
 *     and per-site locations follow the tab's top-level page.
 */
export type SeedScope = "any" | "top";

/** The scope file for `scope`. */
export function seedScopePath(scope: SeedScope): string {
  return scope === "any" ? "seed/scope-any.js" : "seed/scope-top.js";
}

/** The WebRTC Protection file. Named only when the protection is on. */
export const SEED_WEBRTC_PATH = "seed/webrtc.js";

let zoneSet: ReadonlySet<string> | null = null;

/** The file for a zone, or null when the catalog has none. `+` is written `~`. */
export function seedZonePath(identifier: string): string | null {
  zoneSet ??= new Set(SEED_ZONES);
  if (!zoneSet.has(identifier)) return null;
  return `seed/tz/${identifier.replace(/\+/g, "~")}.js`;
}

/** The file for a canonical Reported Language tag, or null when the catalog has none. */
export function seedLocalePath(tag: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(SEED_LOCALES, tag)) return null;
  return `seed/locale/${tag}.js`;
}

/**
 * `navigator.languages` for a catalog tag on Gecko and Blink: the tag and its
 * bare language, as `buildLanguageList` gives (a unit test keeps them equal).
 */
export function seedLanguages(tag: string): string[] {
  const primary = SEED_LOCALES[tag];
  return primary && primary !== tag ? [tag, primary] : [tag];
}

/**
 * The messages the files carry. One letter, a colon, a value:
 *   `s:a` / `s:t`  scope any / top
 *   `z:<zone>`     time zone
 *   `l:<tag>|<language,language>`  Reported Language
 *   `w:1`          WebRTC Protection on
 */
export const seedMessage = {
  scope: (scope: SeedScope): string => (scope === "any" ? "s:a" : "s:t"),
  zone: (identifier: string): string => `z:${identifier}`,
  locale: (tag: string, languages: readonly string[]): string => `l:${tag}|${languages.join(",")}`,
  webrtc: (): string => "w:1",
};

/**
 * A file's source: find the document's channel comment (marked with the
 * build's `eventName`) on the root element, and dispatch `message` on `window`
 * on its seed name. Block-scoped, so nothing is left on `window`.
 */
export function seedFileSource(eventName: string, message: string): string {
  const mark = JSON.stringify(seedChannelMark(eventName));
  return (
    `try{for(let n=document.documentElement.firstChild;n;n=n.nextSibling){` +
    `if(n.nodeType!==8||n.data.indexOf(${mark})!==0)continue;` +
    `const s=n.data.slice(${mark}.length).split(" ")[2];` +
    `if(s)window.dispatchEvent(new CustomEvent(s,{detail:${JSON.stringify(message)}}));break}}catch(e){}\n`
  );
}

/** Every seed file a Firefox or Chromium build writes, as `[path, source]` pairs. */
export function buildSeedFiles(eventName: string): Array<[string, string]> {
  const files: Array<[string, string]> = [
    [seedScopePath("any"), seedFileSource(eventName, seedMessage.scope("any"))],
    [seedScopePath("top"), seedFileSource(eventName, seedMessage.scope("top"))],
    [SEED_WEBRTC_PATH, seedFileSource(eventName, seedMessage.webrtc())],
  ];
  for (const zone of SEED_ZONES) {
    files.push([seedZonePath(zone)!, seedFileSource(eventName, seedMessage.zone(zone))]);
  }
  for (const tag of Object.keys(SEED_LOCALES)) {
    files.push([
      seedLocalePath(tag)!,
      seedFileSource(eventName, seedMessage.locale(tag, seedLanguages(tag))),
    ]);
  }
  return files;
}
