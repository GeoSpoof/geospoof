/**
 * Early seeds: static files that hand a frame its time zone before its first
 * script runs (issue #295).
 *
 * The injected script installs its overrides at document_start, but the
 * settings arrive asynchronously, so a page's first `<script>` (and every
 * script in a `data:` or sandboxed frame, which TZP and the issue's snippet
 * read) used to see the real zone. The background registers content scripts
 * (`scripting.registerContentScripts`) whose files carry one value each: a
 * time zone, a Reported Language tag, or WebRTC Protection. They run in the
 * content script's isolated world, synchronously at document_start, without a
 * network request, so page CSP, Permissions-Policy and resource timing never
 * see them. Each file hands one message to the injected script on `window`,
 * through the document's private seed name, which the content script keeps on
 * its isolated-world global (`event.ts`); the injected script applies it
 * synchronously and nothing stays behind on the page
 * (`content/injected/seed.ts`). In a frame GeoSpoof leaves alone, a file does
 * nothing a page can see.
 *
 * Files are static, one per value, because registered content scripts can only
 * name files (Firefox's inline `code` is limited to `userScripts`, an optional
 * permission). The list of values is the committed catalog
 * (`catalog-data.ts`), so the build writes exactly the files the background
 * may name.
 *
 * The files live under `content/` because the GeoSpoof app bundles `dist/`
 * folder by folder (`geospoof-ios` project.pbxproj), and `content/` is one of
 * its folders. A new top-level folder would be missing from the app, and
 * WebKit rejects a registration that names a missing file.
 *
 * Imports nothing outside this directory: `vite.config.ts` loads it directly
 * to write the files.
 */
import { SEED_LOCALES, SEED_ZONES } from "./catalog-data";
import { SEED_NAME_KEY, SEED_QUEUE_KEY } from "./event";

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

/** Where the files are written, relative to the package root. */
const SEED_DIR = "content/seed";

/** The scope file for `scope`. */
export function seedScopePath(scope: SeedScope): string {
  return `${SEED_DIR}/scope-${scope}.js`;
}

/** The WebRTC Protection file. Named only when the protection is on. */
export const SEED_WEBRTC_PATH = `${SEED_DIR}/webrtc.js`;

let zoneSet: ReadonlySet<string> | null = null;

/** The file for a zone, or null when the catalog has none. `+` is written `~`. */
export function seedZonePath(identifier: string): string | null {
  zoneSet ??= new Set(SEED_ZONES);
  if (!zoneSet.has(identifier)) return null;
  return `${SEED_DIR}/tz/${identifier.replace(/\+/g, "~")}.js`;
}

/** The file for a canonical Reported Language tag, or null when the catalog has none. */
export function seedLocalePath(tag: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(SEED_LOCALES, tag)) return null;
  return `${SEED_DIR}/locale/${tag}.js`;
}

/**
 * `navigator.languages` for a catalog tag, as `buildLanguageList` gives it (a
 * unit test keeps them equal): the tag alone on WebKit, the tag and its bare
 * language on Gecko and Blink.
 */
export function seedLanguages(tag: string, webkit: boolean): string[] {
  const primary = webkit ? undefined : SEED_LOCALES[tag];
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
 * A file's source, run in the content script's isolated world: keep `message`
 * on the isolated global, and dispatch it on `window` on the seed name if the
 * content script has kept one there (`event.ts`). Nothing of it is in the
 * page's world.
 */
export function seedFileSource(message: string): string {
  return (
    `try{const g=globalThis,m=${JSON.stringify(message)};` +
    `(g[${JSON.stringify(SEED_QUEUE_KEY)}]||(g[${JSON.stringify(SEED_QUEUE_KEY)}]=[])).push(m);` +
    `const s=g[${JSON.stringify(SEED_NAME_KEY)}];` +
    `if(typeof s==="string"&&s)window.dispatchEvent(new CustomEvent(s,{detail:m}))}catch(e){}\n`
  );
}

/** Every seed file a build writes, as `[path, source]` pairs. `webkit` for Safari. */
export function buildSeedFiles(webkit: boolean): Array<[string, string]> {
  const files: Array<[string, string]> = [
    [seedScopePath("any"), seedFileSource(seedMessage.scope("any"))],
    [seedScopePath("top"), seedFileSource(seedMessage.scope("top"))],
    [SEED_WEBRTC_PATH, seedFileSource(seedMessage.webrtc())],
  ];
  for (const zone of SEED_ZONES) {
    files.push([seedZonePath(zone)!, seedFileSource(seedMessage.zone(zone))]);
  }
  for (const tag of Object.keys(SEED_LOCALES)) {
    files.push([
      seedLocalePath(tag)!,
      seedFileSource(seedMessage.locale(tag, seedLanguages(tag, webkit))),
    ]);
  }
  return files;
}
