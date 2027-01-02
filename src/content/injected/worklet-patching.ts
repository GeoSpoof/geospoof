/**
 * Worklet and inline module-worker payloads (issue #295 verification, P4).
 *
 * `audioWorklet.addModule(url)` runs a module in its own global scope, which
 * no content script reaches, so an AudioWorklet processor read the real zone
 * in every frame on every engine. Module workers from `blob:` and `data:` URLs
 * were passed through unpatched for the same reason.
 *
 * Worklets (`Worklet.prototype.addModule`, so AudioWorklet and Chromium's
 * paint worklet alike): a `blob:` or `data:` module is replaced by one of the
 * same scheme that first imports a payload module of that scheme, then runs
 * the page's code. Imports evaluate in order, so the payload runs before the
 * page's module and before anything it imports. Worklet module fetches are
 * governed by the page's `script-src`, which already allowed that scheme for
 * the page's own module. The payload is the worker core wrapped so it runs in
 * a scope with no `self` and can't stop the page's module if it throws. Called
 * before the settings are known, `addModule` waits for them (it returns a
 * promise anyway), as a held worker does; after the settings timeout it loads
 * the page's module as it is.
 *
 * Module workers: a `blob:` or `data:` module worker created once the zone or
 * language is known (the settings, or an early seed) gets the payload a
 * classic inline worker gets (the core, and the wrapper that patches the
 * workers it starts) prepended to its source, in a new URL of the same
 * scheme. Not through an import: a worker's imports are governed by
 * `script-src`, which a page that allows `blob:` workers in `worker-src` may
 * not allow, and a failed import would stop the worker. The cost is that modules the page's code imports
 * statically run before the payload (Known Limitations #1).
 *
 * Only a module that would load natively is patched: one whose `blob:` Blob
 * type or `data:` MIME type is a JavaScript MIME type. Browsers refuse a
 * module of any other type, so re-emitting it as JavaScript would make a load
 * succeed that fails without the extension. The composed `blob:` keeps the
 * page's Blob type.
 *
 * Left unpatched: worklet and module-worker modules from http(s) URLs (on
 * Firefox, the response filter patches module workers but not worklets),
 * revoked `blob:` URLs, `blob:` URLs this script didn't see made where the
 * page's `connect-src` refuses reading them, and module workers created before
 * the zone or language is known.
 */
import {
  engineTimezoneMode,
  localeData,
  nativeFractionalOffset,
  settingsReceived,
  spoofingEnabled,
  timezoneData,
} from "./state";
import { buildWorkerSpoofCore } from "@/shared/worker-payload";
import {
  JSONStringify,
  NativeBlob,
  NativePromise,
  blobTypeOf,
  nativeBind,
  nativeCreateObjectURL,
  promiseThen,
  sequenceOf,
  stringCharCodeAt,
  stringIndexOf,
  stringSlice,
  stringToLowerCase,
  argAt,
  bareObject,
} from "@/shared/intrinsics";
import { callNative, installOverride, stripExtensionFramesFromStack } from "./function-masking";
import { whenSettings } from "./settings-listener";
import {
  DATA_URL_LIMIT,
  UNLOADABLE_DATA_URL,
  copyOptions,
  documentBaseUrl,
  parseScriptUrl,
  withoutHashbang,
} from "./worker-data-url";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

// Captured at module load, before any page script and before our own
// `URL.createObjectURL` tracking wrapper (`src/shared/intrinsics.ts` for the
// rest), so composing a module hands nothing to a function a page could have
// replaced.
export const nativeRevokeObjectURL =
  typeof URL === "function" && typeof URL.revokeObjectURL === "function"
    ? // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here
      nativeBind(URL.revokeObjectURL, URL)
    : () => undefined;
const encode = encodeURIComponent;

/** A `blob:` URL's Blob, as tracked by `URL.createObjectURL` (`worker-patching.ts`). */
export type BlobLookup = (url: string) => Blob | null;
/** A `data:` URL's source text, or null when the browser can't load it either. */
export type DataDecoder = (url: string) => string | null;

/** The worker core for the current zone and language, or "" when there's nothing to apply. */
function currentCore(): string {
  if (!spoofingEnabled || (!timezoneData && !localeData)) return "";
  return buildWorkerSpoofCore(
    timezoneData?.identifier ?? null,
    localeData,
    nativeFractionalOffset,
    engineTimezoneMode
  );
}

/**
 * The core as a worklet module: a worklet scope has no `self`, and a throw
 * here must not stop the page's module from loading.
 */
export function workletPayloadSource(core: string): string {
  return `try{(function(self){"use strict";\n${core}\n})(globalThis);}catch(e){}\n`;
}

function schemeOf(url: string): "blob" | "data" | null {
  const head = stringToLowerCase(stringSlice(url, 0, 5));
  if (head === "blob:") return "blob";
  if (head === "data:") return "data";
  return null;
}

const MODULE_TYPE = "text/javascript";

// The WHATWG MIME Sniffing standard's JavaScript MIME type essences, the only
// types a browser runs as a module script. Also checked inside workers, by the
// nested-worker wrapper (`worker-patching.ts`).
export const JS_MIME_ESSENCES = [
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
];

/** Tab, LF, FF, CR, space: what the MIME and data: URL parsers strip. */
function isStrippable(code: number): boolean {
  return code === 9 || code === 10 || code === 12 || code === 13 || code === 32;
}

/**
 * Whether a MIME type string (a Blob's `type`, or a `data:` URL's type
 * before the comma) names a JavaScript MIME type. Its essence is the part
 * before any `;`, without surrounding whitespace, compared case-insensitively.
 */
export function isJavaScriptMimeType(type: string): boolean {
  const semi = stringIndexOf(type, ";");
  let end = semi === -1 ? type.length : semi;
  let start = 0;
  while (start < end && isStrippable(stringCharCodeAt(type, start))) start++;
  while (end > start && isStrippable(stringCharCodeAt(type, end - 1))) end--;
  const essence = stringToLowerCase(stringSlice(type, start, end));
  for (let i = 0; i < JS_MIME_ESSENCES.length; i++) {
    if (JS_MIME_ESSENCES[i] === essence) return true;
  }
  return false;
}

/** The Blob's type when it names JavaScript, else null (leave the module alone). */
function javaScriptBlobType(blob: Blob): string | null {
  try {
    const type = blobTypeOf(blob);
    return typeof type === "string" && isJavaScriptMimeType(type) ? type : null;
  } catch {
    return null;
  }
}

/** Whether a `data:` URL's MIME type (before the comma) names JavaScript. */
function isJavaScriptDataUrl(url: string): boolean {
  const comma = stringIndexOf(url, ",");
  return comma !== -1 && isJavaScriptMimeType(stringSlice(url, 5, comma));
}

interface Composed {
  url: string;
  /** Release the URLs we minted, once the module has loaded (or failed). */
  release: () => void;
}
/** A module GeoSpoof can't compose: it fails to load and runs nothing. */
const UNLOADABLE: Composed = { url: UNLOADABLE_DATA_URL, release: () => {} };

/**
 * The page's worklet module behind an import of the payload module, in a URL
 * of the page's scheme (`url` is parsed, `parseScriptUrl`). Null when a `blob:`
 * URL's Blob can't be reached or the source isn't a JavaScript MIME type (the
 * browser then refuses it), {@link UNLOADABLE} for a `data:` URL the browser
 * can't decode either.
 */
function composeWorkletModule(
  url: string,
  payload: string,
  lookupBlob: BlobLookup,
  decodeData: DataDecoder
): Composed | null {
  const scheme = schemeOf(url);
  if (scheme === "blob") {
    const original = lookupBlob(url);
    if (!original) return null;
    const type = javaScriptBlobType(original);
    if (type === null) return null;
    const payloadUrl = nativeCreateObjectURL(
      new NativeBlob(sequenceOf<BlobPart>([payload]), bareObject({ type: MODULE_TYPE }))
    );
    const composedUrl = nativeCreateObjectURL(
      new NativeBlob(
        sequenceOf<BlobPart>([`import ${JSONStringify(payloadUrl)};\n`, original]),
        bareObject({ type })
      )
    );
    return {
      url: composedUrl,
      release: () => {
        nativeRevokeObjectURL(payloadUrl);
        nativeRevokeObjectURL(composedUrl);
      },
    };
  }
  if (scheme === "data") {
    if (!isJavaScriptDataUrl(url)) return null;
    const source = decodeData(url);
    if (source === null) return UNLOADABLE;
    const payloadUrl = `data:${MODULE_TYPE};charset=utf-8,${encode(payload)}`;
    return {
      url: `data:${MODULE_TYPE};charset=utf-8,${encode(`import ${JSONStringify(payloadUrl)};\n${withoutHashbang(source)}`)}`,
      release: () => {},
    };
  }
  return null;
}

/**
 * A module worker's source with `payload` (the inline-worker payload a classic
 * worker gets, `worker-patching.ts`) prepended, in a URL of the page's scheme
 * (`url` is parsed, `parseScriptUrl`; a `data:` URL too long once composed becomes
 * `blob:`), or null to leave the worker as it is (a `blob:` URL's Blob can't
 * be reached, or it isn't a JavaScript MIME type). A `data:` URL the browser
 * can't decode either, or a failure composing, gives
 * {@link UNLOADABLE_DATA_URL}, never the page's URL unpatched. The caller
 * constructs with it.
 */
export function patchedModuleWorkerUrl(
  url: string,
  lookupBlob: BlobLookup,
  decodeData: DataDecoder,
  payload: string
): string | null {
  const scheme = schemeOf(url);
  try {
    if (scheme === "blob") {
      const original = lookupBlob(url);
      if (!original) return null;
      const type = javaScriptBlobType(original);
      if (type === null) return null;
      return nativeCreateObjectURL(
        new NativeBlob(sequenceOf<BlobPart>([payload, original]), bareObject({ type }))
      );
    }
    if (scheme === "data") {
      if (!isJavaScriptDataUrl(url)) return null;
      const source = decodeData(url);
      if (source === null) return UNLOADABLE_DATA_URL;
      // A leading hashbang stays a comment behind the payload.
      const text = payload + withoutHashbang(source);
      const composed = `data:${MODULE_TYPE};charset=utf-8,${encode(text)}`;
      // Percent-encoded, so its parsed length is its length. Too long for a
      // worker URL: a blob: URL instead.
      if (composed.length <= DATA_URL_LIMIT) return composed;
      return nativeCreateObjectURL(
        new NativeBlob(sequenceOf<BlobPart>([text]), bareObject({ type: MODULE_TYPE }))
      );
    }
  } catch (err) {
    logger.debug("[worklet-patching] module worker compose failed:", err);
    return UNLOADABLE_DATA_URL;
  }
  return null;
}

/** `WorkletOptions`' members. */
const WORKLET_OPTION_KEYS = ["credentials"] as const;
/**
 * Wrap `realm`'s `Worklet.prototype.addModule`. No-op where the realm has no
 * `Worklet`.
 */
export function installWorkletPatchingOn(
  realm: typeof globalThis,
  lookupBlob: BlobLookup,
  decodeData: DataDecoder
): void {
  const WorkletCtor = (realm as unknown as { Worklet?: { prototype?: object } }).Worklet;
  const proto = WorkletCtor?.prototype as { addModule?: unknown } | undefined;
  if (!proto || typeof proto.addModule !== "function") return;
  const nativeAddModule = proto.addModule as (...args: unknown[]) => Promise<void>;
  const callAddModule = (worklet: unknown, args: IArguments | readonly unknown[]): Promise<void> =>
    callNative<Promise<void>>(nativeAddModule, worklet, args);
  const settle = (p: Promise<void>, onOk: () => void, onErr: (e: unknown) => void): void => {
    void promiseThen(p, onOk, onErr);
  };

  /** Load the page's module through the payload, or as it is when there's nothing to apply. */
  const load = (worklet: unknown, url: string, args: readonly unknown[]): Promise<void> => {
    const core = currentCore();
    let composed: Composed | null = null;
    if (core) {
      try {
        composed = composeWorkletModule(url, workletPayloadSource(core), lookupBlob, decodeData);
      } catch (err) {
        logger.debug("[worklet-patching] compose failed:", err);
        composed = UNLOADABLE;
      }
    }
    if (!composed) return callAddModule(worklet, args);
    const loaded = callAddModule(
      worklet,
      args.length > 1 ? [composed.url, args[1]] : [composed.url]
    );
    settle(loaded, composed.release, composed.release);
    return loaded;
  };

  /** Wait for the settings, then load; after the timeout, load the page's module as it is. */
  const loadWhenSettled = (
    worklet: unknown,
    url: string,
    args: readonly unknown[]
  ): Promise<void> =>
    new NativePromise<void>((resolve, reject) => {
      whenSettings((timedOut) => {
        try {
          settle(
            timedOut ? callAddModule(worklet, args) : load(worklet, url, args),
            resolve,
            reject
          );
        } catch (err) {
          // Rethrown as the native call threw it, whatever it is.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          reject(err);
        }
      });
    });

  installOverride(
    proto,
    "addModule",
    function addModule(this: unknown, ...args: unknown[]): Promise<void> {
      try {
        // An object (a URL, a String, anything with a toString) is converted
        // here, once, and the native method is handed that string: converting
        // it again could name a different module. The options are read next,
        // once ({@link copyOptions}). A missing or primitive argument goes
        // through as it is, and throws as it would.
        const moduleURL = argAt(args, 0);
        const isObject =
          (typeof moduleURL === "object" && moduleURL !== null) || typeof moduleURL === "function";
        if (typeof moduleURL !== "string" && !isObject) return callAddModule(this, args);
        let url: string;
        let options: unknown;
        try {
          // A template literal converts as String() does, without String's
          // own frame in the stack of an error the page's toString throws.
          url = isObject ? `${moduleURL as unknown as string}` : moduleURL;
          options = args.length > 1 ? copyOptions(args[1], WORKLET_OPTION_KEYS) : undefined;
        } catch (err) {
          // Natively a rejection, not a throw.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return new NativePromise<void>((_, reject) => reject(err));
        }
        // Decided from the URL as the browser parses it: against the
        // document's base URL, read after the options, as the native reads
        // it. A URL naming the base itself is handed over parsed, so it can't
        // name another module if the base changes later.
        const parsed = parseScriptUrl(
          url,
          documentBaseUrl((realm as { document?: unknown }).document)
        );
        const asIs = parsed.sameAsBase ?? url;
        const converted = args.length > 1 ? [asIs, options] : [asIs];
        const href = parsed.inline;
        if (href === null) return callAddModule(this, converted);
        if (settingsReceived || spoofingEnabled) return load(this, href, converted);
        // Settings not here yet, and no seed: wait, so the module doesn't start
        // with the real zone.
        return loadWhenSettled(this, href, converted);
      } catch (err) {
        stripExtensionFramesFromStack(err);
        throw err;
      }
    }
  );
}
