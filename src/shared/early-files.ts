/**
 * The packaged early-value files (Firefox "Instant timezone protection").
 *
 * Settings reach a page asynchronously, so a page's first script could read the
 * real timezone. The background closes that gap by registering these files as
 * MAIN-world `document_start` content scripts. Each file carries one value in
 * its source, so which values a page gets is decided by which files are
 * registered for it. The build writes them (`vite.config.ts`), the background
 * registers them (`bootstrap-register.ts`), and the injected script receives
 * them (`content/injected/bootstrap.ts`).
 *
 * The timezone files hold only the zone's name. Offsets and daylight saving
 * dates come from the browser's `Intl` when the page runs, so a rule change
 * needs a browser update, not a release.
 *
 * Relative imports only: the Vite config loads this module.
 */
import zoneList from "./early-zones.json";
import { COUNTRY_LOCALE } from "./locale/country-locale";
import { LOCALE_SUGGESTIONS } from "../popup/locale-suggestions";

/** One value a file hands to the injected script. */
export type EarlyPart =
  | { timezone: string }
  | { locale: { tag: string; languages: string[] } }
  | { webrtcProtection: true };

const DIR = "content/early";

export const WEBRTC_FILE = `${DIR}/webrtc.js`;
export const timezoneFile = (zone: string): string => `${DIR}/tz/${zone}.js`;
export const localeFile = (tag: string): string => `${DIR}/locale/${tag}.js`;

/** Zones with a packaged file. Registering a path with no file fails the whole batch. */
export const EARLY_ZONES: ReadonlySet<string> = new Set(zoneList.zones);

/**
 * Reported Language tags with a packaged file: everything Match mode can
 * resolve to, and the popup's suggestions. A typed tag outside these gets the
 * timezone early and the language with the settings.
 */
export const EARLY_LOCALE_TAGS: ReadonlySet<string> = new Set(
  [...Object.values(COUNTRY_LOCALE), ...LOCALE_SUGGESTIONS.map((s) => s.tag)].map(
    (tag) => Intl.getCanonicalLocales(tag)[0]
  )
);

/** Firefox's `navigator.languages` shape for one tag; see `buildLanguageList`. */
function languagesFor(tag: string): string[] {
  const primary = new Intl.Locale(tag).language;
  return primary && primary !== tag ? [tag, primary] : [tag];
}

/**
 * A file's source. The file and the manifest's `injected.js` can run in either
 * order, and both run before any page script:
 *
 * - If `injected.js` is listening, it takes the value from a cancelable event
 *   and cancels it, and nothing is left on `window`.
 * - Otherwise the value waits in a non-enumerable global that `injected.js`
 *   reads and deletes as it loads.
 */
export function earlyFileSource(key: string, part: EarlyPart): string {
  return (
    `(()=>{const k=${JSON.stringify(key)},v=${JSON.stringify(part)};` +
    `if(!dispatchEvent(new CustomEvent(k,{detail:v,cancelable:true})))return;` +
    `if(!Object.prototype.hasOwnProperty.call(globalThis,k))` +
    `Object.defineProperty(globalThis,k,{value:[],configurable:true});` +
    `globalThis[k].push(v);})();\n`
  );
}

/** Every file the build writes, with paths relative to the extension root. */
export function earlyFiles(key: string): Array<{ path: string; source: string }> {
  const file = (path: string, part: EarlyPart) => ({ path, source: earlyFileSource(key, part) });
  return [
    ...[...EARLY_ZONES].map((zone) => file(timezoneFile(zone), { timezone: zone })),
    ...[...EARLY_LOCALE_TAGS].map((tag) =>
      file(localeFile(tag), { locale: { tag, languages: languagesFor(tag) } })
    ),
    file(WEBRTC_FILE, { webrtcProtection: true }),
  ];
}
