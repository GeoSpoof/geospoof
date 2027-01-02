/* eslint-disable prefer-rest-params -- overrides pass the page's own `arguments` to the native (`callNative`), so a missing argument fails as it does natively. */
/**
 * Worker constructor interception for timezone spoofing inside Workers.
 *
 * Web Workers run in a separate global scope where content-script overrides
 * don't apply. This module wraps `window.Worker`, `window.SharedWorker`, and
 * `navigator.serviceWorker.register` so every worker the page spawns gets
 * our timezone-spoofing payload prepended before its real code executes.
 *
 * ## Strategy: do nothing at the URL layer that the site didn't already commit to
 *
 * Our top priority is NOT breaking pages. Blob-URL wrapping is the only way
 * to inject into a Worker whose source we can't reach as bytes, but it
 * carries real cost: on strict-CSP origins `blob:` is refused in
 * `worker-src`, and even when allowed, `self.location` inside the worker
 * shifts from the real URL to `blob:...` — which can break relative
 * `fetch`, relative `import`, and any code that reads its own URL. So:
 *
 *   - **URL-based workers** (`new Worker("/path/worker.js")`,
 *     `new Worker(new URL(...))`, module workers, SharedWorker with a URL,
 *     `navigator.serviceWorker.register(url)`) — we do NOT rewrite to a
 *     blob. We announce the URL to the background script's
 *     `webRequest.filterResponseData` listener (Firefox only) and pass the
 *     original URL through to the real constructor. On Firefox the filter
 *     prepends our payload to the response bytes; on Chromium/Safari the
 *     announce is a no-op (no listener) and the worker runs unpatched —
 *     a documented engine limit, not a site-break risk.
 *
 *   - **Inline workers** (`new Worker(URL.createObjectURL(blob))` or
 *     `new Worker("data:application/javascript,...")`) — the site itself
 *     already chose blob/data URLs, and we wrap these. A `blob:` worker's
 *     replacement is also `blob:`, so a CSP that allowed the site's worker
 *     allows ours. A `data:` worker becomes `blob:`, which a CSP that
 *     allows `data:` workers but not `blob:` ones refuses (a known gap).
 *
 * This split is strictly better than the prior "always blob-wrap" design:
 * URL-based workers stop triggering CSP violations on strict-CSP origins
 * entirely, and inline workers stay covered on every engine.
 *
 * ## Supported construction patterns (inline blob-wrap):
 *
 *   - `new Worker(URL.createObjectURL(new Blob([...])))`
 *   - `new Worker("data:application/javascript,...")`
 *   - Same for `new SharedWorker(...)`
 *
 * ## Coverage by engine:
 *
 *   | Pattern               | Firefox | Chromium | Safari |
 *   |-----------------------|---------|----------|--------|
 *   | URL classic Worker    | ✓ (filter) | –     | –      |
 *   | URL module Worker     | ✓ (filter) | –     | –      |
 *   | URL SharedWorker      | ✓ (filter) | –     | –      |
 *   | ServiceWorker register| ✓ (filter) | –     | –      |
 *   | blob URL Worker       | ✓ (wrap)   | ✓ (wrap) | ✓ (wrap) |
 *   | data URL Worker       | ✓ (wrap)   | ✓ (wrap) | ✓ (wrap) |
 *
 *   "–" means the worker runs unpatched — we do nothing that could break
 *   the site. The leak is documented as an engine-level limitation.
 *
 * ## Settings delivery
 *
 * The payload bakes in the current timezone at construction time, and
 * settings arrive asynchronously after `document_start`. A dedicated inline
 * classic worker created before they arrive is held: the page gets a native
 * `Worker` running a small relay (`worker-relay.ts`) from the same scheme it
 * passed, and the relay starts the page's code with the payload once the
 * settings event lands, forwarding messages both ways. If settings don't
 * arrive within `SETTINGS_WAIT_TIMEOUT`, held workers start unpatched and
 * later ones take the direct path. Pages that use Trusted Types or have
 * shared memory, untracked blob URLs, module workers, and SharedWorker keep
 * the direct path, so their early workers still see the real zone.
 *
 * If the user changes timezone mid-session, already-running workers keep the
 * old timezone (inherent to worker process isolation — we can't reach them).
 */

import {
  JSONStringify,
  functionToString,
  NativeBlob,
  NativeMap,
  NativeObject,
  NativeString,
  NativeURL,
  NativeWeakMap,
  nativeApply,
  weakMapGet,
  weakMapSet,
  readBlobUrl,
  sequenceOf,
  NativeWeakRef,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ObjectGetPrototypeOf,
  ObjectSetPrototypeOf,
  mapDelete,
  mapGet,
  mapSet,
  nativeBind,
  nativeCreateObjectURL,
  stringCharCodeAt,
  stringReplace,
  stringStartsWith,
  nativeCall,
  urlHref,
  weakRefDeref,
  bareObject,
  NativeMessageEvent,
  eventStopImmediatePropagation,
  objectHasOwnProperty,
  arrayFilter,
  arrayPush,
  blobTypeOf,
  stringIndexOf,
} from "@/shared/intrinsics";
import {
  timezoneData,
  localeData,
  spoofingEnabled,
  nativeFractionalOffset,
  engineTimezoneMode,
} from "./state";
import {
  callNative,
  registerOverride,
  disguiseAsNative,
  mirrorConstructorShape,
  stripConstruct,
  stripExtensionFramesFromStack,
  installOverride,
} from "./function-masking";
import type { AnyFunction } from "./types";
import {
  createRelayedWorker,
  installWorkerRelay,
  relayApplies,
  relayTerminated,
  type RelaySource,
} from "./worker-relay";
import {
  COMPOSE_DATA_SOURCE,
  UNLOADABLE_DATA_URL,
  copyOptions,
  decodeDataUrl,
  documentBaseUrl,
  parseScriptUrl,
  withoutHashbang,
  type ParsedScriptUrl,
} from "./worker-data-url";
import { usesStrict } from "@/shared/use-strict";
import { buildWorkerSpoofCore } from "@/shared/worker-payload";
import { isJavaScriptMimeType as isJavaScriptMimeTypeIn } from "@/shared/js-mime";
import { announceFetch } from "./channel";
import {
  installWorkletPatchingOn,
  nativeRevokeObjectURL,
  patchedModuleWorkerUrl,
} from "./worklet-patching";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * Announce an imminent worker-script fetch to the content script, which
 * forwards it to the background. The background adds `url` to a short-
 * lived allowlist so its webRequest.filterResponseData listener knows
 * to modify the next HTTP response for that URL.
 *
 * On Chromium/Safari nothing is listening on the background side, so
 * this is a harmless no-op there. We send it unconditionally rather
 * than gating on engine detection because (a) it's cheap and (b) it
 * keeps the code-paths symmetric across engines.
 *
 * The dispatch is a CustomEvent on window (synchronous) which the
 * content script catches and forwards via `browser.runtime.sendMessage`.
 * That sendMessage is async, so there's a tiny window where the worker
 * fetch can race ahead of the allowlist being populated — the background
 * listener short-circuits cleanly on a miss, so the failure mode is
 * "worker runs unpatched" (site works, leak on that one load) rather
 * than "site broken."
 */
function announceWorkerFetch(url: string): void {
  try {
    announceFetch(url);
  } catch (err) {
    logger.debug("[worker-patching] announceWorkerFetch failed:", err);
  }
}

/**
 * Resolve a scriptURL argument to an absolute http(s) URL against the
 * current document, or return null if the argument is a blob/data URL
 * (which never hits the network and therefore can't be announced to the
 * webRequest filter).
 */
function resolveAnnounceableUrl(scriptURL: string | URL, baseUrl: string): string | null {
  const raw = scriptURL instanceof NativeURL ? urlHref(scriptURL) : NativeString(scriptURL);
  if (stringStartsWith(raw, "blob:") || stringStartsWith(raw, "data:")) return null;
  try {
    return urlHref(new NativeURL(raw, baseUrl));
  } catch {
    return null;
  }
}

// ── Original constructors ────────────────────────────────────────────

const OriginalWorker: typeof Worker | undefined =
  typeof Worker !== "undefined" ? Worker : undefined;

const OriginalSharedWorker: typeof SharedWorker | undefined =
  typeof SharedWorker !== "undefined" ? SharedWorker : undefined;

// ── Native construction ──────────────────────────────────────────────

// Captured before page scripts can replace them.
const reflectConstruct = Reflect.construct;
const reflectApply = Reflect.apply;

type NativeConstructible<T> = new (...args: unknown[]) => T;

/**
 * For a call without `new` or with no arguments: hand it to the native
 * constructor, which throws its own `TypeError`.
 */
function rejectLikeNative(
  native: unknown,
  thisArg: unknown,
  newTarget: NativeConstructible<unknown> | undefined
): unknown {
  return newTarget
    ? reflectConstruct(native as NativeConstructible<unknown>, [], newTarget)
    : reflectApply(native as (...args: unknown[]) => unknown, thisArg, []);
}

/** `WorkerOptions`' members, in the order the native reads a dictionary. */
const WORKER_OPTION_KEYS = ["credentials", "name", "type"] as const;

/**
 * The page's worker options, with `credentials`, `name` and `type` read once,
 * in the native's order ({@link copyOptions}).
 */
function copyWorkerOptions(options: unknown): unknown {
  return copyOptions(options, WORKER_OPTION_KEYS);
}

/** The `type` a copied options value asks for. */
function copiedWorkerType(copy: unknown): string | undefined {
  return typeof copy === "object" && copy !== null
    ? (copy as Record<string, string | undefined>).type
    : undefined;
}

/** The top window's `Object.prototype`. */
const topObjectPrototype = NativeObject.prototype as object;

/**
 * Whether this engine gives an interface's instance an `Object.prototype` when
 * `new.target.prototype` isn't an object (Chromium), rather than the
 * interface's own prototype (Firefox, WebKit, as WebIDL says). Measured once
 * with `EventTarget`, whose constructor starts nothing.
 */
const nonObjectPrototypeGivesObjectPrototype = ((): boolean => {
  try {
    const probe = function () {} as unknown as NativeConstructible<object>;
    (probe as unknown as { prototype: unknown }).prototype = 0;
    return ObjectGetPrototypeOf(reflectConstruct(EventTarget, [], probe)) === topObjectPrototype;
  } catch {
    return false;
  }
})();

/** The end of `object`'s prototype chain: its realm's `Object.prototype`. */
function rootPrototypeOf(object: object): object {
  let current = object;
  for (;;) {
    const next = ObjectGetPrototypeOf(current) as object | null;
    if (next === null) return current;
    current = next;
  }
}

/**
 * Construct with the native constructor as `new.target`, then give the result
 * the prototype of `created`, the object the engine made for this call: the
 * engine read `new.target.prototype` for it once, before the wrapper ran, as
 * the native does. So `class X extends Worker` keeps its class (#311), and the
 * page's `new.target` is read once in all, as natively, never again during a
 * construction. Where `new.target.prototype` wasn't an object, the engine gave
 * `created` an `Object.prototype`, which is what Chromium's native gives too;
 * elsewhere the native gives its own prototype, so an `Object.prototype` (the
 * realm's or the top window's) keeps that. Any other prototype is kept, one
 * without a prototype of its own included.
 */
function constructorFor<T extends object>(
  native: NativeConstructible<T>,
  wrapper: unknown,
  newTarget: unknown,
  created: unknown,
  options: unknown,
  realmObjectPrototype: object
): (url: unknown) => T {
  let proto: object | null = null;
  if (newTarget !== wrapper && typeof created === "object" && created !== null) {
    const engineProto = ObjectGetPrototypeOf(created) as object | null;
    const isObjectPrototype =
      engineProto === realmObjectPrototype || engineProto === topObjectPrototype;
    if (engineProto !== null && (nonObjectPrototypeGivesObjectPrototype || !isObjectPrototype)) {
      proto = engineProto;
    }
  }
  return (url) => {
    const instance = reflectConstruct(native, [url, options], native);
    if (proto !== null) ObjectSetPrototypeOf(instance, proto);
    return instance;
  };
}

/**
 * Construct from a URL GeoSpoof composed. The options are a copy and the
 * prototype was read before, so no page code runs in this construction except
 * a Trusted Types default policy and the getters of option members GeoSpoof
 * leaves to the browser ({@link copyOptions}). A page that enforces Trusted Types, or runs
 * a default policy under a report-only one, can refuse our string. Where the
 * page passed a TrustedScriptURL, the composed URL then goes through GeoSpoof's
 * own policy ({@link privateScriptUrl}). Where it passed a string, the realm's
 * default policy is asked for it once, as the browser would ask
 * ({@link defaultPolicyAnswer}), and its answer is used as the browser would
 * use it: its error is thrown, a TrustedScriptURL for the same string leads to
 * GeoSpoof's policy, and one for another URL starts as if the page had passed
 * it (`restart`). Otherwise, or when GeoSpoof's policy is refused too, the
 * page's own URL is constructed instead, as `docs/API.md` records.
 */
function constructComposed<T extends object>(
  construct: (url: unknown) => T,
  composed: string,
  pageUrl: unknown,
  sink: TrustedTypesSink,
  restart: (url: unknown) => T,
  keep?: (instance: T, url: string) => T
): T {
  // Once GeoSpoof's policy exists, a TrustedScriptURL the page passed is
  // replaced by one for the composed URL straight away.
  const direct = privatePolicy ? privateScriptUrl(composed, pageUrl) : null;
  let instance: T;
  try {
    instance = construct(direct ?? composed);
  } catch (err) {
    const trusted = direct === null ? privateScriptUrl(composed, pageUrl) : null;
    // The default policy's answer for the page's string. The browser isn't
    // asked again for a string the policy answered, except an empty one.
    let answer: unknown = null;
    if (trusted === null && direct === null) {
      try {
        answer = defaultPolicyAnswer(sink, pageUrl);
      } catch (ruleError) {
        // The policy's own error, which the constructor throws natively.
        dropComposed(composed);
        throw ruleError;
      }
    }
    const answerUrl =
      answer === null || scriptUrlToString === undefined
        ? null
        : nativeCall(scriptUrlToString, answer as never);
    if (answerUrl !== null && answerUrl !== pageUrl) {
      dropComposed(composed);
      // A rule's null, undefined and "" all come back as "", and the browser
      // treats them differently, so only it can answer for these.
      return answerUrl === "" ? construct(pageUrl) : restart(answer);
    }
    const viaPolicy = trusted ?? (answer !== null ? ownPolicyScriptUrl(composed) : null);
    if (viaPolicy !== null) {
      try {
        instance = construct(viaPolicy);
        return keep ? keep(instance, composed) : instance;
      } catch {
        /* the page's own URL, below */
      }
    }
    logger.debug("[worker-patching] composed worker URL refused, using the page's:", err);
    dropComposed(composed);
    return construct(answer ?? pageUrl);
  }
  return keep ? keep(instance, composed) : instance;
}

/** Revoke a composed `blob:` URL no worker was started from. */
function dropComposed(composed: string): void {
  if (stringStartsWith(composed, "blob:")) nativeRevokeObjectURL(composed);
}

// ── Blob-URL tracking ────────────────────────────────────────────────
//
// Strict-CSP origins (like geospoof.com) may allow `worker-src blob:`
// but forbid `blob:` under `connect-src`, `script-src`, and
// `script-src-elem`. Every technique for reading a blob URL's bytes
// at runtime hits one of those directives:
//
//   - `fetch(blobUrl)` / `XMLHttpRequest` → `connect-src`
//   - `importScripts(blobUrl)` inside a worker → `script-src-elem`
//   - `<script src="blob:...">` → `script-src-elem`
//
// The one path CSP does NOT gate is holding a reference to the `Blob`
// object itself. `URL.createObjectURL(blob)` runs synchronously in the
// page context and merely mints an opaque URL handle — by shimming it
// we can capture each Blob before it's anonymized, keyed by the
// returned URL string. When the page later calls `new Worker(blobUrl)`
// we look up the original Blob, compose `new Blob([payload, origBlob])`
// (an in-memory operation, no CSP involvement), and hand the resulting
// URL to the real Worker constructor.
//
// `new Blob([string, Blob])` is well-specified and works in every
// browser we support — the Blob spec accepts both BlobPart types and
// concatenates them in order.
//
// We use a WeakRef-based map to avoid preventing the page's Blobs from
// being garbage-collected — `URL.revokeObjectURL` is the page's signal
// that it's done with the URL, at which point we drop our reference.

interface BlobTrackingEntry {
  ref: WeakRef<Blob>;
}

const trackedBlobs = new NativeMap<string, BlobTrackingEntry>();

/**
 * Install overrides on `URL.createObjectURL` / `URL.revokeObjectURL`
 * so we can intercept inline Worker construction without going through
 * any CSP-gated fetch path.
 *
 * Called at `document_start` before any page script runs. Safe to call
 * more than once (idempotent) but there's no reason to.
 */
function installBlobUrlTracking(realm: Window & typeof globalThis = globalThis as never): void {
  const RealmURL = realm.URL;
  if (typeof RealmURL === "undefined" || typeof RealmURL.createObjectURL !== "function") return;
  // This realm's Blob, for the instanceof check: a Blob from a same-origin
  // iframe isn't an instance of ours. The top realm's is checked as well, for a
  // page that hands one realm's Blob to another realm's URL.
  const RealmBlob = realm.Blob;

  // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
  const OriginalCreateObjectURL = nativeBind(RealmURL.createObjectURL, RealmURL);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here, or called with an explicit receiver
  const OriginalRevokeObjectURL = nativeBind(RealmURL.revokeObjectURL, RealmURL);

  const spoofedCreateObjectURL = function createObjectURL(obj: Blob | MediaSource): string {
    const url = callNative<string>(OriginalCreateObjectURL, undefined, arguments);
    try {
      // Only track Blobs — MediaSource URLs aren't worker-eligible and
      // hoarding their references would leak memory for `<video>`
      // pages that churn through streams.
      if (
        (typeof RealmBlob === "function" && obj instanceof RealmBlob) ||
        (typeof Blob !== "undefined" && obj instanceof NativeBlob)
      ) {
        mapSet(trackedBlobs, url, { ref: new NativeWeakRef(obj as Blob) });
      }
    } catch {
      /* instanceof can throw in pathological cross-realm cases */
    }
    return url;
  };

  const spoofedRevokeObjectURL = function revokeObjectURL(url: unknown): void {
    if (arguments.length === 0 || typeof url === "symbol") {
      callNative<void>(OriginalRevokeObjectURL, undefined, arguments);
      return;
    }
    // Converted once, here, as the native converts it (a symbol is left for
    // the native to refuse), and the native is given that string, so both see
    // one URL whatever the argument's toString does.
    const text = `${url as string}`;
    callNative<void>(OriginalRevokeObjectURL, undefined, [text]);
    const key = revokedKey(text);
    if (key !== null) forgetRevoked(key, null);
  };

  // Wrap in method-shorthand (via stripConstruct) before disguising so the
  // installed functions have NO own `prototype` and NO `[[Construct]]` slot —
  // matching native static methods. `disguiseAsNative` alone can't achieve this
  // for a `function` expression, whose `prototype` is non-configurable and so
  // survives the delete; a page reading `hasOwnProperty(URL.createObjectURL,
  // "prototype")` would otherwise flag the override as non-native. This mirrors
  // the treatment `installOverride` gives every method override.
  const finalCreateObjectURL = stripConstruct(spoofedCreateObjectURL);
  registerOverride(finalCreateObjectURL, "createObjectURL");
  disguiseAsNative(finalCreateObjectURL, "createObjectURL", 1);
  const finalRevokeObjectURL = stripConstruct(spoofedRevokeObjectURL);
  registerOverride(finalRevokeObjectURL, "revokeObjectURL");
  disguiseAsNative(finalRevokeObjectURL, "revokeObjectURL", 1);

  try {
    ObjectDefineProperty(RealmURL, "createObjectURL", {
      value: finalCreateObjectURL,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    ObjectDefineProperty(RealmURL, "revokeObjectURL", {
      value: finalRevokeObjectURL,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  } catch (err) {
    logger.warn("[worker-patching] URL.createObjectURL override install failed:", err);
  }
}

/**
 * Return the Blob that was handed to `URL.createObjectURL` to mint the
 * given URL, or null if we don't have a live reference (URL not minted
 * through our override, revoked, or the blob was GC'd).
 */
function lookupTrackedBlob(url: string): Blob | null {
  const entry = mapGet(trackedBlobs, url);
  if (!entry) return null;
  const blob = weakRefDeref(entry.ref);
  if (!blob) {
    mapDelete(trackedBlobs, url);
    return null;
  }
  return blob;
}

/**
 * The Blob behind a `blob:` URL: the tracked one, or, for a URL made where
 * this script doesn't track (inside a worker), a copy read from the URL.
 */
function blobFor(url: string): Blob | null {
  const tracked = lookupTrackedBlob(url);
  if (tracked) return tracked;
  if (!stringStartsWith(url, "blob:")) return null;
  const announced = mapGet(announcedBlobs, url);
  if (announced) return announced.blob;
  const read = readBlobUrl(url);
  // The served type is the blob's own, which a module worker's check needs.
  return read
    ? // A leading hashbang stays a comment behind the payload it gets.
      new NativeBlob(
        sequenceOf<BlobPart>([withoutHashbang(read.text)]),
        bareObject({ type: read.type })
      )
    : null;
}

/**
 * The page's source for a held inline worker (`worker-relay.ts`): the tracked
 * Blob for a `blob:` URL, or null when it's untracked, revoked, or collected
 * (today's pass-through); the URL itself for a `data:` URL, which the relay
 * composes from without any decoding here.
 */
function resolveRelaySource(href: string): RelaySource | null {
  if (stringStartsWith(href, "blob:")) {
    const blob = blobFor(href);
    return blob ? { kind: "blob", blob } : null;
  }
  if (stringStartsWith(href, "data:")) return { kind: "data", url: href };
  return null;
}

// ── Inline worker payload (blob/data URL wrapping only) ──────────────

// The core spoofing payload is imported from `@/shared/worker-payload`
// so the content-script Worker wrapper and the Firefox-only
// `webRequest.filterResponseData` listener share exactly one source
// of truth. Any change to timezone overrides automatically applies
// to both paths.

/**
 * Wrapper that runs inside a blob-wrapped inline Worker to:
 *   1. Resolve `importScripts` relative paths against the original
 *      script URL (not the blob URL the Worker was instantiated from).
 *   2. Intercept `self.Worker` for nested Worker recursion — child
 *      workers spawned from within this Worker get the same spoofing
 *      core prepended if they are themselves inline.
 *
 * Only used when the original construction was inline (blob/data URL) —
 * URL-based workers are handled by the background network filter, which
 * leaves `self.location` intact and requires no wrapper.
 *
 * ## CSP note
 *
 * Strict-CSP origins can allow `worker-src blob:` while forbidding `blob:`
 * under `connect-src` and `script-src`, which blocks loading a blob URL's
 * bytes by `importScripts(blob:)` or `fetch(blob:)`; the wrapper does
 * neither. It shims `URL.createObjectURL` inside the worker realm, captures
 * each Blob this worker hands to the URL API, and composes a new
 * `Blob([payload, origBlob])` at nested-Worker construction time — pure
 * in-memory concatenation, no CSP gate. Only a `blob:` URL this worker didn't
 * make is read, with a synchronous `XMLHttpRequest` (`__gsReadBlob`), which
 * the worker's own `connect-src` governs (Known Limitations #1).
 */
/**
 * Per-document key that marks a worker's announcement of a `blob:` URL it
 * made (`__gsAnnounce` in WORKER_WRAPPER): generated before any page script,
 * like the relay's key. Null if `crypto.getRandomValues` is missing, which
 * turns announcements off.
 */
const ANNOUNCE_KEY: string | null = (() => {
  try {
    const c = globalThis.crypto;
    if (!c || typeof c.getRandomValues !== "function") return null;
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    const HEX = "0123456789abcdef";
    let key = "";
    for (let i = 0; i < bytes.length; i++) {
      key += HEX.charAt(bytes[i] >> 4) + HEX.charAt(bytes[i] & 15);
    }
    return key;
  } catch {
    return null;
  }
})();
/** This document's origin, read before any page script. */
const REALM_ORIGIN: string | null = (() => {
  try {
    const origin = (globalThis as { origin?: unknown }).origin;
    return typeof origin === "string" ? origin : null;
  } catch {
    return null;
  }
})();
/**
 * Whether `url` is a `blob:` URL of this document's origin (`blob:`, the
 * origin, `/`, an id), the only kind this document can use or revoke. Every
 * opaque origin is written `null`, so for an opaque document this alone
 * doesn't tell its own URLs from another's ({@link listenForAnnouncements}).
 */
function isOwnOriginBlobUrl(url: string): boolean {
  if (REALM_ORIGIN === null) return false;
  const prefix = "blob:" + REALM_ORIGIN + "/";
  return stringStartsWith(url, prefix) && stringIndexOf(url, "/", prefix.length) === -1;
}
/**
 * The record key a revoke of `text` ends, as the browser matches it: Firefox
 * revokes only the URL's exact string; Chromium and WebKit parse it first (so
 * a leading space or an upper-case scheme still revokes it), and a fragment
 * or query names no URL they made. Null when it doesn't parse.
 */
function revokedKey(text: string): string | null {
  if (__FIREFOX__) return text;
  try {
    return urlHref(new NativeURL(text));
  } catch {
    return null;
  }
}
/**
 * The `blob:` URLs the page's patched workers made and announced, with their
 * Blob (a structured clone, which shares the bytes) and the worker that
 * announced them. {@link blobFor} reads them before reading a URL with a
 * request, which a page's `connect-src` can refuse. An entry lives as long as
 * the URL does natively: until it is revoked, or the worker that made it
 * (or passed it on) closes itself or is terminated.
 */
interface Announced {
  blob: Blob;
  worker: Worker;
  /** Whether `worker` is told when the URL is revoked here. */
  tell: boolean;
}
const announcedBlobs = new NativeMap<string, Announced>();
/** The URLs each worker announced, some possibly revoked since. */
const announcedBy = new NativeWeakMap<Worker, string[]>();
/** Record `url`, made by `worker` (or one of its own workers). */
function rememberAnnounced(worker: Worker, url: string, blob: Blob, tell: boolean): void {
  mapSet(announcedBlobs, url, bareObject<Announced>({ blob, worker, tell }));
  let urls = weakMapGet(announcedBy, worker);
  if (!urls) {
    urls = [];
    weakMapSet(announcedBy, worker, urls);
  } else if (urls.length >= 64) {
    // Revoked URLs stay in the list until it grows, then are dropped from it.
    urls = arrayFilter(urls, (u) => mapGet(announcedBlobs, u)?.worker === worker);
    weakMapSet(announcedBy, worker, urls);
  }
  arrayPush(urls, url);
}
/** `Worker.prototype.postMessage`, captured before any page script. */
const workerPostMessage = ((): ((this: Worker, message: unknown) => void) | undefined => {
  const proto =
    typeof Worker === "function" ? (Worker.prototype as { postMessage?: unknown }) : null;
  return proto && typeof proto.postMessage === "function"
    ? (proto.postMessage as (this: Worker, message: unknown) => void)
    : undefined;
})();
/**
 * Forget every record of `url`: it was revoked, here or in a worker. Any
 * same-origin realm can revoke a `blob:` URL, not only the one that made it.
 * The worker that announced it is told, unless the revoke came from it or it
 * wasn't started from a `blob:` URL by the page's code, so it and its own
 * workers forget it too.
 */
function forgetRevoked(url: string, from: Worker | null): void {
  mapDelete(trackedBlobs, url);
  const announced = mapGet(announcedBlobs, url);
  if (!announced) return;
  mapDelete(announcedBlobs, url);
  if (!announced.tell || announced.worker === from || ANNOUNCE_KEY === null || !workerPostMessage) {
    return;
  }
  try {
    const message = bareObject<Record<string, unknown>>({});
    message[ANNOUNCE_KEY] = [url];
    nativeCall(workerPostMessage, announced.worker, message);
  } catch {
    /* the worker has gone */
  }
}
/**
 * Forget every URL `worker` announced: it has ended, and its URLs with it.
 * They are revoked here too, so none outlives its maker.
 */
function forgetWorkerAnnouncements(worker: Worker): void {
  const urls = weakMapGet(announcedBy, worker);
  if (!urls) return;
  weakMapSet(announcedBy, worker, []);
  for (let i = 0; i < urls.length; i++) {
    if (mapGet(announcedBlobs, urls[i])?.worker !== worker) continue;
    mapDelete(announcedBlobs, urls[i]);
    nativeRevokeObjectURL(urls[i]);
  }
}
/** `MessageEvent.prototype.data`'s getter, captured before any page script. */
const messageDataGetter: (() => unknown) | undefined =
  typeof NativeMessageEvent === "function"
    ? // eslint-disable-next-line @typescript-eslint/unbound-method -- called with an explicit receiver
      (ObjectGetOwnPropertyDescriptor(NativeMessageEvent.prototype, "data")?.get as
        (() => unknown) | undefined)
    : undefined;
type AddListener = (...args: unknown[]) => void;
/**
 * The `addEventListener` a realm's workers inherit, found on its `Worker`
 * prototype chain when the override is installed, before any page script.
 */
function workerAddListener(prototype: object): AddListener | null {
  let proto: object | null = prototype;
  while (proto && !objectHasOwnProperty(proto, "addEventListener")) {
    proto = ObjectGetPrototypeOf(proto) as object | null;
  }
  const add = proto ? (proto as { addEventListener?: unknown }).addEventListener : undefined;
  return typeof add === "function" ? (add as AddListener) : null;
}
/**
 * Consume `worker`'s announcements before any page listener sees them: a
 * capturing listener added with `add` before the page holds the worker, so
 * it runs first. Only a URL of this document's own origin is recorded or
 * revoked. `sameOrigin` says the worker runs with this document's origin (it
 * was started from a `blob:` URL this document made), which an opaque
 * document needs before it records a URL, since every opaque origin is
 * written `null`. `startedFromBlob` says the page's code started it from a
 * `blob:` URL: only such a worker's revokes are acted on, and only such a
 * worker is told of a revoke here.
 */
function listenForAnnouncements<T extends Worker>(
  worker: T,
  add: AddListener | null,
  sameOrigin: boolean,
  startedFromBlob: boolean
): T {
  const getData = messageDataGetter;
  if (ANNOUNCE_KEY === null || !getData || !add) return worker;
  try {
    const key = ANNOUNCE_KEY;
    const onMessage = (event: Event): void => {
      let data: unknown;
      try {
        data = nativeCall(getData, event);
      } catch {
        return;
      }
      if (data === null || typeof data !== "object" || !objectHasOwnProperty(data, key)) return;
      eventStopImmediatePropagation(event);
      const entry = (data as Record<string, unknown>)[key];
      try {
        if (entry === 0) {
          forgetWorkerAnnouncements(worker);
          return;
        }
        if (entry === null || typeof entry !== "object") return;
        const url = (entry as Record<number, unknown>)[0];
        if (typeof url !== "string" || !isOwnOriginBlobUrl(url)) return;
        if (!objectHasOwnProperty(entry, 1)) {
          if (!startedFromBlob) return;
          // Revoked in that worker (or one of its own), which shares this
          // document's origin: the URL has ended for every realm of it.
          // Revoking it here too keeps that true whatever the message says.
          nativeRevokeObjectURL(url);
          forgetRevoked(url, worker);
          return;
        }
        if (REALM_ORIGIN === "null" && !sameOrigin) return;
        const blob = (entry as Record<number, unknown>)[1] as Blob;
        blobTypeOf(blob); // throws unless it is a Blob
        rememberAnnounced(worker, url, blob, startedFromBlob);
      } catch {
        /* a malformed entry is dropped */
      }
    };
    nativeCall(add, worker, "message", onMessage, true);
  } catch (err) {
    logger.debug("[worker-patching] announcement listener not added:", err);
  }
  return worker;
}
/** The policy's name, made before any page script can replace `crypto`. */
const POLICY_NAME: string = ((): string => {
  try {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    const HEX = "0123456789abcdef";
    let name = "";
    for (let i = 0; i < bytes.length; i++) {
      name += HEX.charAt(bytes[i] >> 4) + HEX.charAt(bytes[i] & 15);
    }
    return name;
  } catch {
    return "";
  }
})();
const WORKER_WRAPPER = `
// --- Held data: worker detection ---
//
// Read before any page code runs, so a page that later patches
// WorkerLocation can't change the decision. True only inside a held data:
// worker (worker-relay.ts), a patched data: module worker, and the nested
// data: workers composed from them; patched classic data: workers created
// after settings run as blob:.
var __gsSelfIsData = false;
var __gsSelfHref = "";
try {
  __gsSelfHref = self.location.href;
  __gsSelfIsData = self.location.protocol === "data:";
} catch(e) { /* keep false */ }

// --- Script base: the page URL at construction time ---
//
// Used by importScripts resolution and by nested workers. This line must stay
// the base placeholder's first occurrence in this template: the payload
// builders substitute only the first match of each placeholder.
var __gsScriptBase = __ORIGINAL_SCRIPT_URL__;

// --- Inline URL parsing, data: decoding and composing (worker-data-url.ts) ---
${COMPOSE_DATA_SOURCE}
// --- Global-install helper (stealth) ---
//
// CreepJS's getClientCode() enumerates Object.getOwnPropertyNames(self)
// and flags any function-valued own property whose toString() doesn't
// match the native "[native code]" mould. We walk up self's prototype
// chain to find where the native lived, and install the replacement
// there — preserving native layout where self itself has no own
// property for the global.
var __installWorkerGlobal = function(name, value) {
  var target = self;
  var descriptor = __i_objectGetOwnPropertyDescriptor(target, name);
  while (!descriptor) {
    target = __i_objectGetPrototypeOf(target);
    if (!target) break;
    descriptor = __i_objectGetOwnPropertyDescriptor(target, name);
  }
  if (!target) {
    try {
      __define(self, name, {
        value: value, writable: true, configurable: true, enumerable: false
      });
    } catch(e) {
      try { self[name] = value; } catch(e2) { /* non-writable */ }
    }
    return;
  }
  try {
    __define(target, name, {
      value: value,
      writable: descriptor.writable !== false,
      configurable: descriptor.configurable !== false,
      enumerable: !!descriptor.enumerable
    });
  } catch(e) {
    try {
      __define(self, name, {
        value: value, writable: true, configurable: true, enumerable: false
      });
    } catch(e2) {
      try { self[name] = value; } catch(e3) { /* non-writable */ }
    }
  }
};

// --- importScripts relative-path resolution ---
(function() {
  if (typeof self.importScripts !== "function") return;
  var origImportScripts = self.importScripts;
  var scriptBase = __gsScriptBase;
  var trustedTypesFactory = self.trustedTypes;
  var isScriptURL = trustedTypesFactory && trustedTypesFactory.isScriptURL;
  var spoofedImportScripts = function importScripts() {
    var resolved = [];
    for (var i = 0; i < arguments.length; i++) {
      // Each argument is converted once, here, and a conversion error reaches
      // the page as it does natively. A symbol is left for the native to
      // refuse, and a TrustedScriptURL is kept. A template literal converts as
      // String() does, without String's own frame in the error's stack.
      var arg = arguments[i];
      if (typeof arg !== "symbol" && !(isScriptURL && __i_apply(isScriptURL, trustedTypesFactory, [arg]))) {
        arg = \`\${arg}\`;
      }
      var href = typeof arg === "string" ? __gsResolveUrl(arg, scriptBase) : null;
      __i_push(resolved, href === null ? arg : href);
    }
    return __i_apply(origImportScripts, self, resolved);
  };
  if (typeof __register === "function") __register(spoofedImportScripts, "importScripts");
  __installWorkerGlobal("importScripts", spoofedImportScripts);
})();

// --- Announcing the blob: URLs this worker makes ---
//
// A blob: URL this worker makes is announced to its parent (the page, or a
// worker) as it is made, with the Blob itself: a structured clone shares the
// bytes, so nothing is read or copied. The parent then starts a worker from
// that URL with the payload without reading it. An announcement is a message
// with an own property named by this document's key: [url, blob] when a URL
// is made, [url] when it is revoked, and 0 when this worker closes itself,
// so the parent forgets the URLs with the worker that made them. GeoSpoof's
// capturing listener on the parent's Worker consumes it before any page
// listener runs.
var __gsAnnounceKey = ${JSONStringify(ANNOUNCE_KEY)};
// Only a blob: URL of this worker's own origin (blob:, the origin, /, an id)
// is announced, recorded or revoked on a message, because only such a URL
// can be used or revoked here natively (isOwnOriginBlobUrl in
// worker-patching.ts). Every opaque origin is written "null", so an opaque
// worker takes its workers' announcements only from one that shares its
// origin (__gsListenForAnnouncements).
var __gsSelfOrigin = null;
try { if (typeof self.origin === "string") __gsSelfOrigin = self.origin; } catch(e) { /* none */ }
function __gsOwnOriginUrl(url) {
  if (__gsSelfOrigin === null || typeof url !== "string") return false;
  var prefix = "blob:" + __gsSelfOrigin + "/";
  return __i_stringSubstring(url, 0, prefix.length) === prefix &&
    __i_stringIndexOf(url, "/", prefix.length) === -1;
}
// The record key a revoke of text ends, as the browser matches it (revokedKey
// in worker-patching.ts): the exact string in Firefox, the parsed URL in
// Chromium and WebKit; null when it doesn't parse.
function __gsRevokedKey(text) {
  if (${__FIREFOX__ ? "true" : "false"}) return text;
  return __gsResolveUrl(text, undefined);
}
// The native revokeObjectURL, captured before the wrapper below replaces it.
var __gsRevoke = typeof URL === "function" && typeof URL.revokeObjectURL === "function"
  ? URL.revokeObjectURL : null;
var __gsAnnounce = (function() {
  var post = typeof self.postMessage === "function" && typeof self.close === "function"
    ? self.postMessage : null;
  if (!post || __gsAnnounceKey === null) return function() {};
  return function(entry) {
    try {
      var message = __i_create(null);
      message[__gsAnnounceKey] = entry;
      __i_apply(post, self, [message]);
    } catch(e) { /* nothing is announced */ }
  };
})();
(function() {
  var origClose = self.close;
  if (typeof origClose !== "function" || typeof self.postMessage !== "function" ||
      __gsAnnounceKey === null) return;
  var spoofedClose = function close() {
    if (this === self || this === undefined || this === null) __gsAnnounce(0);
    return __i_apply(origClose, this, arguments);
  };
  if (typeof __register === "function") __register(spoofedClose, "close");
  __installWorkerGlobal("close", spoofedClose);
})();
// --- URL.createObjectURL tracking (inside the worker) ---
//
// Workers can call URL.createObjectURL(blob) the same way windows can.
// To intercept a nested Worker spawned from inside this worker we need
// to capture the Blob before it's anonymized by the URL API — same
// strategy as the top-level content script. Without this, sites that
// do 'new Worker(URL.createObjectURL(childBlob))' inside a worker
// would leak the real timezone in the grandchild, because we'd have
// no bytes to read without hitting a CSP-gated fetch path.
var __nestedTrackedBlobs = new __i_globalMap();
(function() {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
  var OrigCreate = URL.createObjectURL.bind(URL);
  var OrigRevoke = URL.revokeObjectURL.bind(URL);
  var WeakRefCtor = typeof WeakRef === "function" ? WeakRef : null;
  var spoofedCreate = function createObjectURL(obj) {
    var url = OrigCreate(obj);
    try {
      if (typeof Blob !== "undefined" && obj instanceof Blob) {
        __i_mapSet(__nestedTrackedBlobs, url, WeakRefCtor
            ? new WeakRefCtor(obj)
            : { deref: (function(b){ return function(){ return b; }; })(obj) });
        __gsAnnounce([url, obj]);
      }
    } catch(e) { /* cross-realm instanceof edge cases */ }
    return url;
  };
  var spoofedRevoke = function revokeObjectURL(url) {
    if (arguments.length === 0 || typeof url === "symbol") return __i_apply(OrigRevoke, null, arguments);
    // Converted once, here, as the native converts it, and the native is
    // given that string, so both see one URL whatever its toString does.
    var text = \`\${url}\`;
    var result = OrigRevoke(text);
    // A URL of this worker's origin may be revoked here, whichever realm of
    // it made it: every record of it ends, here, above and in the worker
    // that made it.
    var key = __gsRevokedKey(text);
    if (key !== null) {
      __gsForgetUrl(key, null);
      if (__gsOwnOriginUrl(key)) __gsAnnounce([key]);
    }
    return result;
  };
  if (typeof __register === "function") {
    __register(spoofedCreate, "createObjectURL");
    __register(spoofedRevoke, "revokeObjectURL");
  }
  try {
    __define(URL, "createObjectURL", {
      value: spoofedCreate, writable: true, configurable: true, enumerable: true
    });
    __define(URL, "revokeObjectURL", {
      value: spoofedRevoke, writable: true, configurable: true, enumerable: true
    });
  } catch(e) { /* non-configurable host URL prototype — best-effort */ }
})();

function lookupNestedBlob(url) {
  var ref = __i_mapGet(__nestedTrackedBlobs, url);
  if (!ref) return null;
  var blob = __deref(ref);
  if (!blob) { __i_mapDelete(__nestedTrackedBlobs, url); return null; }
  return blob;
}

// --- Reading a blob: URL this worker didn't make ---
//
// A blob: URL the page or another worker made isn't tracked here, so it is
// read as the page reads one (blobFor in worker-patching.ts): a synchronous
// XMLHttpRequest, here for a Blob, so its bytes and type are the original's
// and nothing is decoded. Captured before the page's code runs. Null when it
// can't be read (revoked, another origin, or refused by the worker's CSP).
var __gsReadBlob = (function() {
  var XHR = typeof XMLHttpRequest === "function" ? XMLHttpRequest : null;
  if (!XHR) return function() { return null; };
  var proto = XHR.prototype;
  var open = proto.open, send = proto.send;
  var typeDescriptor = __i_objectGetOwnPropertyDescriptor(proto, "responseType");
  var responseDescriptor = __i_objectGetOwnPropertyDescriptor(proto, "response");
  var setType = typeDescriptor ? typeDescriptor.set : null;
  var getResponse = responseDescriptor ? responseDescriptor.get : null;
  if (!setType || !getResponse) return function() { return null; };
  return function(url) {
    try {
      var request = __i_construct(XHR, []);
      __i_apply(open, request, ["GET", url, false]);
      __i_apply(setType, request, ["blob"]);
      __i_apply(send, request, []);
      var blob = __i_apply(getResponse, request, []);
      return blob !== null && typeof blob === "object" ? blob : null;
    } catch(e) {
      return null;
    }
  };
})();

// The blob: URLs this worker's own workers announced (see __gsAnnounce), each
// with its Blob and the worker that announced it, passed on to this worker's
// parent as they arrive. An entry is forgotten, here and in the parent, when
// the URL is revoked in any realm GeoSpoof patches, or that worker closes
// itself or is terminated.
var __gsAnnouncedBlobs = new __i_globalMap();
var __gsAnnouncedBy = typeof __i_globalWeakMap === "function" ? new __i_globalWeakMap() : null;
var __gsTell = (function() {
  var post = typeof self.Worker === "function" ? self.Worker.prototype.postMessage : null;
  if (typeof post !== "function" || __gsAnnounceKey === null) return function() {};
  return function(worker, entry) {
    try {
      var message = __i_create(null);
      message[__gsAnnounceKey] = entry;
      __i_apply(post, worker, [message]);
    } catch(e) { /* the worker has gone */ }
  };
})();
// Forget every record of url, which was revoked: this worker's own, and one
// of its workers announced, telling that worker unless the revoke came from it
// or this worker's code didn't start it from a blob: URL.
function __gsForgetUrl(url, from) {
  __i_mapDelete(__nestedTrackedBlobs, url);
  var entry = __i_mapGet(__gsAnnouncedBlobs, url);
  if (!entry) return;
  __i_mapDelete(__gsAnnouncedBlobs, url);
  if (entry[1] !== from && entry[2]) __gsTell(entry[1], [url]);
}
// A revoke GeoSpoof was told about: revoking it here too keeps it true
// whatever the message says.
function __gsRevoked(url) {
  try { if (__gsRevoke) __i_apply(__gsRevoke, null, [url]); } catch(e) { /* already gone */ }
}
function __gsForgetWorker(worker) {
  if (!__gsAnnouncedBy) return;
  var urls;
  try { urls = __i_weakMapGet(__gsAnnouncedBy, worker); } catch(e) { return; }
  if (!urls) return;
  __i_weakMapSet(__gsAnnouncedBy, worker, []);
  for (var i = 0; i < urls.length; i++) {
    var entry = __i_mapGet(__gsAnnouncedBlobs, urls[i]);
    if (!entry || entry[1] !== worker) continue;
    __i_mapDelete(__gsAnnouncedBlobs, urls[i]);
    __gsRevoked(urls[i]);
    __gsAnnounce([urls[i]]);
  }
}
var __gsListenForAnnouncements = (function() {
  var target = typeof EventTarget === "function" ? EventTarget.prototype : null;
  var add = target && target.addEventListener;
  var stop = typeof Event === "function" ? Event.prototype.stopImmediatePropagation : null;
  var dataDescriptor = typeof MessageEvent === "function"
    ? __i_objectGetOwnPropertyDescriptor(MessageEvent.prototype, "data") : undefined;
  var dataOf = dataDescriptor && dataDescriptor.get;
  var typeDescriptor = typeof Blob === "function"
    ? __i_objectGetOwnPropertyDescriptor(Blob.prototype, "type") : undefined;
  var typeOf = typeDescriptor && typeDescriptor.get;
  if (!add || !stop || !dataOf || !typeOf || !__gsAnnouncedBy || __gsAnnounceKey === null) {
    return function() {};
  }
  function remember(worker, url, blob, tell) {
    __i_mapSet(__gsAnnouncedBlobs, url, [blob, worker, tell]);
    var urls = __i_weakMapGet(__gsAnnouncedBy, worker);
    if (!urls) {
      urls = [];
      __i_weakMapSet(__gsAnnouncedBy, worker, urls);
    } else if (urls.length >= 64) {
      // Revoked URLs stay in the list until it grows, then are dropped from it.
      var live = [];
      for (var i = 0; i < urls.length; i++) {
        var entry = __i_mapGet(__gsAnnouncedBlobs, urls[i]);
        if (entry && entry[1] === worker) __i_push(live, urls[i]);
      }
      urls = live;
      __i_weakMapSet(__gsAnnouncedBy, worker, urls);
    }
    __i_push(urls, url);
    __gsAnnounce([url, blob]);
  }
  // sameOrigin: it was started from a blob: URL this worker made, which an
  // opaque worker needs before it records a URL.
  // startedFromBlob: the page's code started it from a blob: URL; only such a
  // worker's revokes are acted on, and only such a worker is told of a revoke
  // here.
  return function(worker, sameOrigin, startedFromBlob) {
    function onMessage(event) {
      var data;
      try { data = __i_apply(dataOf, event, []); } catch(e) { return; }
      if (data === null || typeof data !== "object" || !__i_hasOwn(data, __gsAnnounceKey)) return;
      __i_apply(stop, event, []);
      try {
        var entry = data[__gsAnnounceKey];
        if (entry === 0) { __gsForgetWorker(worker); return; }
        if (entry === null || typeof entry !== "object" || !__gsOwnOriginUrl(entry[0])) return;
        if (!__i_hasOwn(entry, 1)) {
          if (!startedFromBlob) return;
          // Revoked in that worker or one of its own, which shares this
          // worker's origin: ended for every realm of it.
          __gsRevoked(entry[0]);
          __gsForgetUrl(entry[0], worker);
          __gsAnnounce([entry[0]]);
          return;
        }
        if (__gsSelfOrigin === "null" && !sameOrigin) return;
        __i_apply(typeOf, entry[1], []); // throws unless it is a Blob
        remember(worker, entry[0], entry[1], startedFromBlob);
      } catch(e) { /* a malformed entry is dropped */ }
    }
    try { __i_apply(add, worker, ["message", onMessage, true]); } catch(e) { /* not an EventTarget */ }
  };
})();
// A revoke the parent saw of a URL this worker, or one of its own, announced:
// forget it here and below. Consumed before any of the page's listeners runs.
(function() {
  var target = typeof EventTarget === "function" ? EventTarget.prototype : null;
  var add = target && target.addEventListener;
  var stop = typeof Event === "function" ? Event.prototype.stopImmediatePropagation : null;
  var dataDescriptor = typeof MessageEvent === "function"
    ? __i_objectGetOwnPropertyDescriptor(MessageEvent.prototype, "data") : undefined;
  var dataOf = dataDescriptor && dataDescriptor.get;
  if (!add || !stop || !dataOf || __gsAnnounceKey === null ||
      typeof self.postMessage !== "function" || typeof self.close !== "function") return;
  function onMessage(event) {
    var data;
    try { data = __i_apply(dataOf, event, []); } catch(e) { return; }
    if (data === null || typeof data !== "object" || !__i_hasOwn(data, __gsAnnounceKey)) return;
    __i_apply(stop, event, []);
    try {
      var entry = data[__gsAnnounceKey];
      if (entry === null || typeof entry !== "object" || !__gsOwnOriginUrl(entry[0])) return;
      __gsRevoked(entry[0]);
      __gsForgetUrl(entry[0], null);
    } catch(e) { /* a malformed entry is dropped */ }
  }
  try { __i_apply(add, self, ["message", onMessage, true]); } catch(e) { /* not an EventTarget */ }
})();
// A worker this worker terminates takes the URLs it announced with it.
(function() {
  var proto = typeof self.Worker === "function" ? self.Worker.prototype : null;
  var descriptor = proto ? __i_objectGetOwnPropertyDescriptor(proto, "terminate") : undefined;
  var origTerminate = descriptor && descriptor.value;
  if (typeof origTerminate !== "function" || !__gsAnnouncedBy) return;
  var spoofedTerminate = function terminate() {
    var result = __i_apply(origTerminate, this, arguments);
    __gsForgetWorker(this);
    return result;
  };
  if (typeof __register === "function") __register(spoofedTerminate, "terminate");
  try {
    __define(proto, "terminate", {
      value: spoofedTerminate,
      writable: descriptor.writable !== false,
      configurable: descriptor.configurable !== false,
      enumerable: !!descriptor.enumerable
    });
  } catch(e) { /* left native */ }
})();
function nestedBlobFor(url) {
  var announced = __i_mapGet(__gsAnnouncedBlobs, url);
  return lookupNestedBlob(url) || (announced ? announced[0] : null) || __gsReadBlob(url);
}

// --- Nested Worker interception (inline-only) ---
//
// A child worker spawned from inside this blob-wrapped worker is given
// the same treatment: if it's inline (blob/data URL) we wrap it; if it's
// a URL-based worker we can't easily announce it to the background
// (we're running in worker context, no access to CustomEvent on window)
// so it passes through unpatched. On Firefox the background filter
// won't see it either because nested worker fetches don't always fire
// webRequest. This is a documented edge case — nested URL-based workers
// inside blob-wrapped workers leak on all engines.
(function() {
  if (typeof self.Worker === "undefined") return;
  var OrigW = self.Worker;
  var reflectConstruct = Reflect.construct;
  var reflectApply = Reflect.apply;
  var trustedTypesFactory = self.trustedTypes;
  var isScriptURL = trustedTypesFactory && trustedTypesFactory.isScriptURL;
  // GeoSpoof's own Trusted Types policy for a composed URL this worker
  // refused as a string, tried at most once, as in the page (privateScriptUrl
  // and defaultPolicyAnswer in worker-patching.ts): for a TrustedScriptURL
  // the page's code passed, or a string this worker's default policy accepts.
  // Null once making it threw, undefined until tried.
  var ttCreatePolicy = trustedTypesFactory && trustedTypesFactory.createPolicy;
  var ttCreateScriptURL = typeof TrustedTypePolicy === "function"
    ? TrustedTypePolicy.prototype.createScriptURL : null;
  var ttDefaultDescriptor = typeof TrustedTypePolicyFactory === "function"
    ? __i_objectGetOwnPropertyDescriptor(TrustedTypePolicyFactory.prototype, "defaultPolicy") : undefined;
  var ttDefaultPolicy = ttDefaultDescriptor && ttDefaultDescriptor.get;
  var ttToString = typeof TrustedScriptURL === "function" ? TrustedScriptURL.prototype.toString : null;
  var ttPolicyName = ${JSONStringify(POLICY_NAME)};
  var ttPolicy;
  function ownPolicy() {
    if (typeof ttCreatePolicy !== "function" || typeof ttCreateScriptURL !== "function" || !ttPolicyName) return null;
    if (ttPolicy === undefined) {
      ttPolicy = null;
      var rules = __i_create(null);
      rules.createScriptURL = function(input) { return input; };
      try { ttPolicy = reflectApply(ttCreatePolicy, trustedTypesFactory, [ttPolicyName, rules]); }
      catch(e) { /* not tried again */ }
    }
    return ttPolicy;
  }
  function ownPolicyScriptUrl(composedUrl) {
    var policy = ownPolicy();
    if (!policy) return null;
    try { return reflectApply(ttCreateScriptURL, policy, [composedUrl]); } catch(e) { return null; }
  }
  function privateScriptUrl(composedUrl, url) {
    if (!(isScriptURL && reflectApply(isScriptURL, trustedTypesFactory, [url]))) return null;
    return ownPolicyScriptUrl(composedUrl);
  }
  // The default policy's TrustedScriptURL for a string the page's code
  // passed, called with the arguments the browser passes at this sink, when
  // that policy exists and GeoSpoof's policy can be made (made first);
  // otherwise null. What the policy throws is thrown.
  function defaultPolicyAnswer(url) {
    if (typeof url !== "string" || typeof ttDefaultPolicy !== "function" ||
        typeof ttCreateScriptURL !== "function" || typeof ttToString !== "function") return null;
    var policy;
    try { policy = reflectApply(ttDefaultPolicy, trustedTypesFactory, []); } catch(e) { return null; }
    if (policy === null || typeof policy !== "object" || !ownPolicy()) return null;
    return reflectApply(ttCreateScriptURL, policy, [url, "TrustedScriptURL", "Worker constructor"]);
  }
  var nestedCore = __SPOOF_CORE__;
  var nestedWrapperTemplate = __NESTED_WRAPPER_TEMPLATE__;
  var charCodeAt = __uncurry(String.prototype.charCodeAt);
  var blobTypeGetter = typeof Blob === "function"
    ? __i_objectGetOwnPropertyDescriptor(Blob.prototype, "type")
    : undefined;
  var blobTypeOf = blobTypeGetter && blobTypeGetter.get ? __uncurry(blobTypeGetter.get) : function() { return null; };
  // Whether a type names JavaScript as the browser decides it for a script
  // (src/shared/js-mime.ts, which the page's wrappers use too).
  var isJavaScriptMimeTypeIn = (${functionToString(isJavaScriptMimeTypeIn)});
  function isJavaScriptMimeType(type) {
    return isJavaScriptMimeTypeIn(type, charCodeAt);
  }

  function buildNestedPayload(originalUrl) {
    // Use callback form so $$, $&, etc. in the large code blobs
    // aren't interpreted as backreference sequences.
    var originalUrlJson = __i_jsonStringify(originalUrl);
    var coreJson = __i_jsonStringify(nestedCore);
    var wrapperJson = __i_jsonStringify(nestedWrapperTemplate);
    var wrapper = __i_stringReplace(__i_stringReplace(__i_stringReplace(nestedWrapperTemplate, "__ORIGINAL_SCRIPT_URL__", function() { return originalUrlJson; }), "__SPOOF_CORE__", function() { return coreJson; }), "__NESTED_WRAPPER_TEMPLATE__", function() { return wrapperJson; });
    return "(function(){" + nestedCore + wrapper + "})();";
  }

  // WorkerOptions' members, in the order the native reads a dictionary.
  var optionKeys = ["credentials", "name", "type"];
  var objectProto = __i_globalObject.prototype;
  // As in the page's wrapper: whether the engine gives an Object.prototype
  // when new.target.prototype isn't an object (Chromium), measured once.
  var nonObjectProtoGivesObjectProto = (function() {
    try {
      var probe = function() {};
      probe.prototype = 0;
      return __i_objectGetPrototypeOf(reflectConstruct(EventTarget, [], probe)) === objectProto;
    } catch(e) {
      return false;
    }
  })();

  // The page's options, as in the page's wrapper: the three members read once,
  // converted once, and held as own non-writable, non-configurable data
  // properties (undefined kept) of an object that inherits from the page's, so
  // a member GeoSpoof doesn't know is still read by the browser, once, after
  // type. A non-object options value is the native's and runs no page code.
  function copyOptions(opts) {
    if ((typeof opts !== "object" || opts === null) && typeof opts !== "function") return opts;
    var copy = __i_create(opts);
    for (var i = 0; i < 3; i++) {
      var value = opts[optionKeys[i]];
      var descriptor = __i_create(null);
      descriptor.value = value === undefined
        ? undefined
        : value !== null && (typeof value === "object" || typeof value === "function")
          ? \`\${value}\`
          : value;
      descriptor.enumerable = true;
      __i_nativeDefine(copy, optionKeys[i], descriptor);
    }
    return copy;
  }

  // The URL a nested classic inline worker starts from: the page's code with
  // the payload, or __gsUnloadableData when it can't be composed (the worker
  // then fails to load), or null for a blob: URL whose Blob can't be reached
  // (not made here, and __gsReadBlob can't read it: revoked, another origin,
  // or refused by the worker's CSP), which starts as it is.
  function composeClassic(href) {
    if (__i_stringIndexOf(href, "blob:") === 0) {
      // Compose a new Blob from [payload, originalBlob], the Blob tracked
      // when this worker made the URL, or else read from it.
      var origBlob = nestedBlobFor(href);
      if (!origBlob) return null;
      var blob = new __i_globalBlob(__i_sequence([__gsStrictPrologue(origBlob) + buildNestedPayload(href) + "\\n", __gsWithoutHashbang(origBlob)]), __bare({ type: "application/javascript" }));
      return __i_createObjectURL(blob);
    }
    if (__gsSelfIsData) {
      // Inside a data: worker the page's CSP may allow data: workers and
      // not blob: ones, so the nested worker stays on data:. Its base is the
      // page URL: self.location.href here is the whole composed URL. Only
      // one too long for a data: URL (Chromium only) runs from a blob: URL.
      var longSource = __gsDecodeData(href);
      var nestedPayload = __gsStrictPrologue(longSource) + buildNestedPayload(__gsScriptBase);
      var composed = __gsComposeData(href, nestedPayload);
      if (composed === null) return __gsUnloadableData;
      if (__gsDataUrlFits(composed)) return composed;
      if (longSource === null) return __gsUnloadableData;
      return __i_createObjectURL(new __i_globalBlob(__i_sequence([nestedPayload + "\\n" + __gsWithoutHashbang(longSource)]), __bare({ type: "application/javascript" })));
    }
    var decoded = __gsDecodeData(href);
    if (decoded === null) return __gsUnloadableData;
    var newBlob = new __i_globalBlob(__i_sequence([__gsStrictPrologue(decoded) + buildNestedPayload(__gsSelfHref) + "\\n" + __gsWithoutHashbang(decoded)]), __bare({ type: "application/javascript" }));
    return __i_createObjectURL(newBlob);
  }

  // The URL a nested module worker starts from, as for the page's module
  // workers: the payload prepended in a URL of the same scheme, and only a
  // module of a JavaScript MIME type composed; any other type is left for the
  // browser to refuse (null, as for a blob: URL we can't reach). A data:
  // module too long to compose (Chromium only) becomes blob:.
  // __gsUnloadableData when it can't be composed.
  function composeModule(href) {
    if (__i_stringIndexOf(href, "blob:") === 0) {
      var moduleBlob = nestedBlobFor(href);
      var moduleType = moduleBlob ? blobTypeOf(moduleBlob) : null;
      if (!moduleBlob || typeof moduleType !== "string" || !isJavaScriptMimeType(moduleType)) return null;
      return __i_createObjectURL(new __i_globalBlob(
        __i_sequence([buildNestedPayload(href) + "\\n", __gsWithoutHashbang(moduleBlob)]), __bare({ type: moduleType })));
    }
    var moduleComma = __i_stringIndexOf(href, ",");
    if (moduleComma === -1 || !isJavaScriptMimeType(__i_stringSubstring(href, 5, moduleComma))) return null;
    // A JavaScript type, decoded as UTF-8 as every module is. Its base is the
    // page URL: self.location.href in a data: worker is the whole URL.
    var modulePayload = buildNestedPayload(__gsScriptBase);
    var composed = __gsComposeData(href, modulePayload);
    if (composed === null) return __gsUnloadableData;
    if (__gsDataUrlFits(composed)) return composed;
    var moduleSource = __gsDecodeData(href);
    if (moduleSource === null) return __gsUnloadableData;
    return __i_createObjectURL(new __i_globalBlob(
      __i_sequence([modulePayload + "\\n" + __gsWithoutHashbang(moduleSource)]), __bare({ type: "text/javascript" })));
  }

  var spoofedNestedWorker = function Worker(url, opts) {
    // As in the page's wrapper: the native throws for misuse, and everything
    // else keeps new.target's prototype so subclasses work (#311).
    var newTarget = new.target;
    if (newTarget === undefined) return reflectApply(OrigW, this, []);
    if (arguments.length === 0) return reflectConstruct(OrigW, [], newTarget);
    // Each argument is read once, in the native's order: the URL, then the
    // options. Every construction below uses only these. The URL is converted
    // once, or an object whose toString changes could show us one URL and
    // load another. A TrustedScriptURL is kept.
    // A template literal converts as String() does, without String's own
    // frame in the stack of an error the page's toString throws.
    if (url !== null && (typeof url === "object" || typeof url === "function") && !(isScriptURL && reflectApply(isScriptURL, trustedTypesFactory, [url]))) {
      url = \`\${url}\`;
    }
    var copied = copyOptions(opts);
    // new.target.prototype as the engine read it, once, to make this: never
    // read again. Object.prototype means it wasn't an object: Chromium's
    // native gives that too, other engines their own prototype.
    var proto = null;
    if (newTarget !== spoofedNestedWorker) {
      proto = __i_objectGetPrototypeOf(this);
      if (proto === objectProto && !nonObjectProtoGivesObjectProto) proto = null;
    }
    function construct(u) {
      var worker = reflectConstruct(OrigW, [u, copied], OrigW);
      if (proto !== null) __i_objectSetPrototypeOf(worker, proto);
      return worker;
    }
    // The steps below, from the URL on: also run for the TrustedScriptURL a
    // default policy returns for another URL, as the browser would start it.
    function start(url) {
      // Decided from the URL as the browser parses it.
      var href = __gsInlineHref(__i_globalString(url));
      if (href === null) {
        // A URL-based nested worker passes through unpatched: we can't
        // announce from worker context to the background.
        return construct(url);
      }
      var isModule = copied !== null && typeof copied === "object" && copied.type === "module";
      var composedUrl;
      try {
        composedUrl = isModule ? composeModule(href) : composeClassic(href);
      } catch(e) {
        composedUrl = __gsUnloadableData;
      }
      if (composedUrl === null) return construct(url);
      if (composedUrl === __gsUnloadableData) return construct(composedUrl);
      // Once GeoSpoof's policy exists, a TrustedScriptURL is replaced by one
      // for the composed URL straight away.
      var direct = ttPolicy ? privateScriptUrl(composedUrl, url) : null;
      var composedBlob = __i_stringSubstring(composedUrl, 0, 5) === "blob:";
      var fromBlob = __i_stringSubstring(href, 0, 5) === "blob:";
      try {
        var nested = construct(direct !== null ? direct : composedUrl);
        __gsListenForAnnouncements(nested, composedBlob, fromBlob);
        return nested;
      } catch(e) {
        // A worker that enforces Trusted Types, or runs a default policy under
        // a report-only one, can refuse our string: GeoSpoof's policy, then
        // the page's own TrustedScriptURL, must still work. Nothing else the
        // page passed is read again, so this is the only retry with it.
        var trusted = direct === null ? privateScriptUrl(composedUrl, url) : null;
        // The default policy's answer for the page's string, used as the
        // browser would use it: its error is thrown, a TrustedScriptURL for
        // another URL starts as if the page's code had passed it, and only an
        // empty one (a rule's null, undefined and "" alike) leaves the string
        // to the browser again.
        var accepted = trusted === null && direct === null ? defaultPolicyAnswer(url) : null;
        if (accepted !== null) {
          var answerUrl = reflectApply(ttToString, accepted, []);
          if (answerUrl !== url) return answerUrl === "" ? construct(url) : start(accepted);
        }
        if (trusted === null && accepted !== null) trusted = ownPolicyScriptUrl(composedUrl);
        if (trusted !== null) {
          try {
            var viaPolicy = construct(trusted);
            __gsListenForAnnouncements(viaPolicy, composedBlob, fromBlob);
            return viaPolicy;
          } catch(e2) { /* the page's own URL, below */ }
        }
        return construct(accepted !== null ? accepted : url);
      }
    }
    return start(url);
  };
  spoofedNestedWorker.prototype = OrigW.prototype;
  // As natively, Worker.prototype.constructor is Worker.
  try {
    __define(OrigW.prototype, "constructor", { value: spoofedNestedWorker });
  } catch(e) { /* frozen prototype: leave the native constructor in place */ }
  if (typeof __register === "function") __register(spoofedNestedWorker, "Worker");
  __installWorkerGlobal("Worker", spoofedNestedWorker);
})();
`;

/**
 * Build the full inline-worker payload by composing the spoofing core
 * with the wrapper. `originalScriptUrl` is baked into the wrapper so
 * relative `importScripts` calls inside the worker resolve correctly.
 *
 * Returns an empty string when spoofing is disabled or no timezone data
 * is available — the caller then falls back to an unpatched worker.
 */
function generateInlineWorkerPayload(originalScriptUrl: string): string {
  // Either spoofed axis alone justifies patching the worker: a locale with no
  // spoofed location (hence no timezone) still has to reach worker scope, or the
  // worker would report the real language while the page realm reports the
  // spoofed one — an internal mismatch a page can read directly.
  if (!spoofingEnabled || (!timezoneData && !localeData)) {
    return "";
  }

  // `buildWorkerSpoofCore` handles placeholder substitution with the callback
  // form of .replace(), so backreference patterns ($&, $$, $', $1-$9) inside
  // these large code blobs — or inside a user-supplied timezone id / locale tag
  // — are passed through literally. WORKER_WRAPPER needs the same treatment
  // below for the same reason.
  //
  // The worker gets this realm's getTimezoneOffset precision as a literal
  // rather than probing its own, so it can't disagree with the page. Nested
  // workers reuse this core and carry the same value. In Engine-level
  // Spoofing the engine's zone can change under the worker (an override that
  // lands after it starts), so it re-checks the real zone it caches.
  const core = buildWorkerSpoofCore(
    timezoneData?.identifier ?? null,
    localeData,
    nativeFractionalOffset,
    engineTimezoneMode
  );
  const originalUrlJson = JSONStringify(originalScriptUrl);
  const coreJson = JSONStringify(core);
  const wrapperJson = JSONStringify(WORKER_WRAPPER);
  const wrapper = stringReplace(
    stringReplace(
      stringReplace(WORKER_WRAPPER, "__ORIGINAL_SCRIPT_URL__", () => originalUrlJson),
      "__SPOOF_CORE__",
      () => coreJson
    ),
    "__NESTED_WRAPPER_TEMPLATE__",
    () => wrapperJson
  );

  return `(function(){\n"use strict";\n${core}\n${wrapper}\n})();`;
}

// ── Inline URL helpers ───────────────────────────────────────────────

/**
 * Create a blob URL whose contents are the spoofing payload followed
 * by the original inline source text.
 */
function createPatchedBlobUrl(source: string, payload: string): string {
  // A page's strict code stays strict behind the payload (src/shared/use-strict.ts).
  const strict = usesStrict(source, stringCharCodeAt, true) ? '"use strict";\n' : "";
  // A leading hashbang stays a comment behind the payload.
  const combined = strict + payload + "\n" + withoutHashbang(source);
  const blob = new NativeBlob(
    sequenceOf<BlobPart>([combined]),
    bareObject({ type: "application/javascript" })
  );
  return nativeCreateObjectURL(blob);
}

/**
 * Compose a new Blob URL whose contents are the spoofing payload
 * followed by the bytes of the original Blob. No network/XHR/fetch
 * round-trip — `new Blob([string, Blob])` concatenates in-process,
 * so no CSP directive applies. Returns null when we don't hold a
 * live reference to the original Blob (URL minted before our
 * override loaded, or already revoked/GC'd), in which case the
 * caller must fall through to an unpatched construction.
 */
function createInlinedBlobWorkerUrl(originalBlobUrl: string, payload: string): string | null {
  const originalBlob = blobFor(originalBlobUrl);
  if (!originalBlob) return null;
  const patchedBlob = new NativeBlob(
    sequenceOf<BlobPart>([payload + "\n", originalBlob]),
    bareObject({ type: "application/javascript" })
  );
  return nativeCreateObjectURL(patchedBlob);
}

/**
 * The URL to start a classic inline worker from: `href` (a parsed `blob:` or
 * `data:` URL, {@link parseScriptUrl}) with the payload prepended, in a `blob:` URL.
 * Null only for a `blob:` URL whose Blob can't be reached (Known Limitations
 * #1), which the caller starts as it is. Anything else GeoSpoof can't compose,
 * a `data:` URL the browser can't decode included, is {@link UNLOADABLE_DATA_URL}:
 * the worker then fails to load, and never starts the page's code unpatched.
 */
function composeClassicInline(href: string, payload: string): string | null {
  try {
    if (stringStartsWith(href, "blob:")) return createInlinedBlobWorkerUrl(href, payload);
    const source = decodeDataUrl(href);
    return source === null ? UNLOADABLE_DATA_URL : createPatchedBlobUrl(source, payload);
  } catch (err) {
    logger.debug("[worker-patching] inline worker composition failed:", err);
    return UNLOADABLE_DATA_URL;
  }
}

/**
 * Construct a classic or module inline worker from what composition gave:
 * null starts the page's URL as it is (`asIs`, {@link startedAsIs}; a `blob:`
 * URL whose Blob can't be reached), {@link UNLOADABLE_DATA_URL} starts that (no
 * retry), and anything else is a composed URL ({@link constructComposed}, whose
 * Trusted Types retry uses `pageUrl`, what the page passed, and `restart`, the
 * constructor's own steps for another URL).
 */
function constructInline<T extends object>(
  construct: (url: unknown) => T,
  composed: string | null,
  asIs: unknown,
  pageUrl: unknown,
  sink: TrustedTypesSink,
  restart: (url: unknown) => T,
  keep?: (instance: T, url: string) => T
): T {
  if (composed === null) return construct(asIs);
  if (composed === UNLOADABLE_DATA_URL) return construct(composed);
  return constructComposed(construct, composed, pageUrl, sink, restart, keep);
}

// ── Composed URLs ────────────────────────────────────────────────────

/**
 * The `blob:` URL composed for each inline worker, revoked when the page
 * terminates it. Kept until then: the worker's code can start more workers from
 * its own URL (`self.location.href`), as thread pools do.
 */
const composedUrls = new NativeWeakMap<Worker, string>();

function keepComposedUrl<T extends Worker>(worker: T, url: string): T {
  if (stringStartsWith(url, "blob:")) weakMapSet(composedUrls, worker, url);
  return worker;
}

function installTerminateRelease(prototype: Worker): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with the caller's `this`
  const nativeTerminate = prototype.terminate;
  if (typeof nativeTerminate !== "function") return;
  installOverride(prototype, "terminate", function (this: Worker, ...args: unknown[]): void {
    nativeApply(nativeTerminate, this, args as []);
    forgetWorkerAnnouncements(this);
    const url = weakMapGet(composedUrls, this);
    if (url !== undefined) nativeRevokeObjectURL(url);
    if (__FIREFOX__) relayTerminated(this);
  });
}

// ── Worker constructor wrapper ───────────────────────────────────────

/**
 * Install the `Worker`, `SharedWorker`, and `navigator.serviceWorker
 * .register` interceptions.
 *
 * On Firefox the background script's `webRequest.filterResponseData`
 * listener is the primary spoofing path for URL-based workers — all we
 * do here is announce the URL so the listener knows to patch that
 * response. On Chromium/Safari nothing listens on the background side
 * and URL-based workers run unpatched (documented limit).
 *
 * Inline (blob/data URL) workers get blob-wrapped on every engine. A
 * `blob:` worker's replacement is also `blob:`, so the site's CSP allows
 * it; a `data:` worker becomes `blob:`, which a CSP that allows `data:`
 * workers but not `blob:` ones refuses. Dedicated inline workers created
 * before settings arrive are held in a relay (`worker-relay.ts`) first.
 */
export function installWorkerPatching(): void {
  installBlobUrlTracking();
  installWorkletPatchingOn(globalThis, blobFor, decodeDataUrl);
  if (OriginalWorker) {
    installWorkerRelay(generateInlineWorkerPayload);
    installWorkerOverride();
  }
  if (OriginalSharedWorker) installSharedWorkerOverride();
  installServiceWorkerAnnouncer();
  logger.debug("[worker-patching] Worker constructor interception installed");
}

/**
 * Wrap `navigator.serviceWorker.register` so the script URL is
 * announced to the background's webRequest listener just before the
 * browser fetches it. Service workers require a stable URL the browser
 * manages, so we can't swap in a blob — we just tell the filter "this
 * next request is a service worker script, please prepend the payload."
 */
function installServiceWorkerAnnouncer(): void {
  try {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) return;
    const container = navigator.serviceWorker;

    // Native `register` is a WebIDL operation that lives on
    // `ServiceWorkerContainer.prototype`, NOT as an own property of the
    // container instance. Installing our override on the instance (as this used
    // to) makes `Object.prototype.hasOwnProperty.call(navigator.serviceWorker,
    // "register")` return `true`, where a clean browser returns `false` — a
    // detectable tell on its own. Install on the prototype instead, mirroring
    // how the geolocation methods are installed on `Geolocation.prototype`.
    // Resolve the prototype via `getPrototypeOf` rather than the global
    // `ServiceWorkerContainer` so we don't depend on that name being exposed.
    const proto = ObjectGetPrototypeOf(container) as object | null;
    if (!proto) return;
    const originalDescriptor = ObjectGetOwnPropertyDescriptor(proto, "register");
    if (!originalDescriptor || typeof originalDescriptor.value !== "function") return;
    const originalRegister = originalDescriptor.value as ServiceWorkerContainer["register"];

    const wrappedRegister = function register(
      this: ServiceWorkerContainer,
      scriptURL: string | URL,
      _options?: RegistrationOptions
    ): Promise<ServiceWorkerRegistration> {
      try {
        const announceUrl = resolveAnnounceableUrl(scriptURL, window.location.href);
        if (announceUrl) announceWorkerFetch(announceUrl);
      } catch (err) {
        logger.debug("[worker-patching] SW announce failed:", err);
      }

      return callNative<Promise<ServiceWorkerRegistration>>(originalRegister, this, arguments);
    };

    // Method-shorthand wrap (see installBlobUrlTracking) so the installed
    // `register` has no own `prototype` / `[[Construct]]`, matching the native
    // WebIDL method shape. Descriptor flags are copied from the native
    // descriptor so the property shape on the prototype is unchanged.
    const finalRegister = stripConstruct(wrappedRegister);
    registerOverride(finalRegister, "register");
    disguiseAsNative(finalRegister, "register", 1);
    ObjectDefineProperty(proto, "register", {
      value: finalRegister,
      writable: originalDescriptor.writable ?? true,
      configurable: originalDescriptor.configurable ?? true,
      enumerable: originalDescriptor.enumerable ?? true,
    });
  } catch (err) {
    logger.warn("[worker-patching] installServiceWorkerAnnouncer failed:", err);
  }
}

type NativeWorkerCtor = typeof Worker;
type NativeSharedWorkerCtor = typeof SharedWorker;

/**
 * The realm a `Worker` / `SharedWorker` wrapper is installed in: the top
 * window, or a same-origin iframe's window (`installWorkerPatchingOn`).
 */
interface WorkerRealm {
  /** The global whose `Worker` / `SharedWorker` are replaced. */
  target: Window & typeof globalThis;
  /** That realm's native constructors, captured before the swap. */
  Worker: NativeWorkerCtor | undefined;
  SharedWorker: NativeSharedWorkerCtor | undefined;
  /**
   * The URL a patched inline worker resolves relative `importScripts` against,
   * and that a URL worker is resolved against before it's announced.
   */
  baseUrl: () => string;
  /**
   * Whether a dedicated inline worker created before settings arrive may be
   * held in the relay (`worker-relay.ts`). Top realm only: see
   * `installWorkerPatchingOn`.
   */
  useRelay: boolean;
  /** That realm's Trusted Types factory, read when it is patched. */
  trustedTypes: object | undefined;
}

/** The top window, as a {@link WorkerRealm}. */
const topWorkerRealm = (): WorkerRealm => ({
  target: window,
  Worker: OriginalWorker,
  SharedWorker: OriginalSharedWorker,
  baseUrl: () => window.location.href,
  useRelay: true,
  trustedTypes: trustedTypesFactory,
});

/**
 * Give a Worker / SharedWorker wrapper the native constructor's shape and
 * install it on the realm's global. `mirrorConstructorShape` supplies the
 * native `prototype` (non-writable), the native [[Prototype]] (`EventTarget`;
 * it was `Function.prototype`, finding F5 of the real-browser suite) and
 * `prototype.constructor === Worker`.
 */
function installWorkerConstructor(
  target: Window & typeof globalThis,
  name: "Worker" | "SharedWorker",
  wrapper: AnyFunction,
  native: AnyFunction
): void {
  registerOverride(wrapper, name);
  disguiseAsNative(wrapper, name, 1);
  mirrorConstructorShape(wrapper, native);
  const desc = ObjectGetOwnPropertyDescriptor(target, name);
  ObjectDefineProperty(target, name, {
    value: wrapper,
    writable: desc?.writable ?? true,
    configurable: desc?.configurable ?? true,
    enumerable: desc?.enumerable ?? false,
  });
}

// The page's Trusted Types factory and the native TrustedScriptURL conversion,
// taken before any page script can replace them.
const trustedTypesFactory = (globalThis as { trustedTypes?: { isScriptURL?: unknown } })
  .trustedTypes;
const isScriptURL = trustedTypesFactory?.isScriptURL as ((value: unknown) => boolean) | undefined;
const scriptUrlToString = (
  globalThis as { TrustedScriptURL?: { prototype: { toString: () => string } } }
).TrustedScriptURL?.prototype.toString;

function isTrustedScriptURL(value: unknown): boolean {
  return (
    isScriptURL !== undefined &&
    nativeCall(isScriptURL, trustedTypesFactory, value as never) === true
  );
}
type ScriptUrlPolicy = object;
/** The factory's `createPolicy`, and a policy's `createScriptURL`. */
const createPolicy = (trustedTypesFactory as { createPolicy?: unknown } | undefined)
  ?.createPolicy as ((name: string, rules: object) => ScriptUrlPolicy) | undefined;
const policyCreateScriptURL = (
  globalThis as { TrustedTypePolicy?: { prototype: { createScriptURL?: unknown } } }
).TrustedTypePolicy?.prototype.createScriptURL as
  ((this: ScriptUrlPolicy, input: string, ...args: string[]) => unknown) | undefined;
/**
 * GeoSpoof's own Trusted Types policy, tried at most once per document: null
 * when making it threw, and it isn't tried again; undefined until then. Tried
 * only after the page refused a composed string for a worker it started from
 * a TrustedScriptURL of its own. Its name is random, so it takes no name the
 * page may use.
 */
let privatePolicy: ScriptUrlPolicy | null | undefined;
/** GeoSpoof's policy, made on the first call; null when it can't be. */
function ownPolicy(): ScriptUrlPolicy | null {
  if (!createPolicy || !policyCreateScriptURL || !POLICY_NAME) return null;
  if (privatePolicy === undefined) {
    privatePolicy = null;
    try {
      privatePolicy = nativeCall(
        createPolicy,
        trustedTypesFactory,
        POLICY_NAME,
        bareObject({ createScriptURL: (input: string): string => input })
      );
    } catch {
      /* not tried again */
    }
  }
  return privatePolicy;
}
/** A TrustedScriptURL for `composed` from GeoSpoof's policy, or null. */
function ownPolicyScriptUrl(composed: string): unknown {
  const policy = ownPolicy();
  if (!policy || !policyCreateScriptURL) return null;
  try {
    return nativeCall(policyCreateScriptURL, policy, composed);
  } catch {
    return null;
  }
}
/** {@link ownPolicyScriptUrl}, for a worker the page started from a TrustedScriptURL. */
function privateScriptUrl(composed: string, pageUrl: unknown): unknown {
  return isTrustedScriptURL(pageUrl) ? ownPolicyScriptUrl(composed) : null;
}
/** A realm's Trusted Types factory, and the worker constructor being called. */
interface TrustedTypesSink {
  factory: object | undefined;
  /** The sink name a browser passes to a default policy there. */
  name: "Worker constructor" | "SharedWorker constructor";
}
/** The factory's `defaultPolicy` getter, taken before any page script. */
const defaultPolicyGetter: (() => unknown) | undefined = ((): (() => unknown) | undefined => {
  const Factory = (globalThis as { TrustedTypePolicyFactory?: { prototype: object } })
    .TrustedTypePolicyFactory;
  const get = Factory
    ? // eslint-disable-next-line @typescript-eslint/unbound-method -- called with an explicit receiver
      ObjectGetOwnPropertyDescriptor(Factory.prototype, "defaultPolicy")?.get
    : undefined;
  return typeof get === "function" ? (get as () => unknown) : undefined;
})();
/**
 * For a string the page passed: the TrustedScriptURL the realm's default
 * policy makes for it, called with the arguments the browser passes at this
 * sink, when that policy exists and GeoSpoof's policy exists or can be made
 * (made first, so the default policy still sees the page's string once where
 * GeoSpoof's can't be made); otherwise null, and the page's string is left to
 * the browser. What the policy throws is thrown.
 */
function defaultPolicyAnswer(sink: TrustedTypesSink, pageUrl: unknown): unknown {
  if (
    typeof pageUrl !== "string" ||
    !sink.factory ||
    !defaultPolicyGetter ||
    !policyCreateScriptURL ||
    scriptUrlToString === undefined
  ) {
    return null;
  }
  let policy: unknown;
  try {
    policy = nativeCall(defaultPolicyGetter, sink.factory);
  } catch {
    return null;
  }
  if (policy === null || typeof policy !== "object" || !ownPolicy()) return null;
  return nativeCall(policyCreateScriptURL, policy, pageUrl, "TrustedScriptURL", sink.name);
}

/**
 * The worker URL argument, converted once. The native constructor converts an
 * object itself, so one whose `toString` changes could show us one URL and load
 * another. A primitive is left to the native (a symbol must still throw), and
 * so is a TrustedScriptURL, which a string can't replace.
 */
function convertOnce<T>(url: T): T | string {
  const isObject = (typeof url === "object" && url !== null) || typeof url === "function";
  // A template literal converts as String() does, without String's own frame
  // in the stack of an error the page's toString throws.
  return isObject && !isTrustedScriptURL(url) ? `${url as unknown as string}` : url;
}

/** The URL a converted argument names. */
function scriptUrlString(url: unknown): string {
  return scriptUrlToString !== undefined && isTrustedScriptURL(url)
    ? nativeCall(scriptUrlToString, url as never)
    : NativeString(url);
}

/**
 * What to start the page's own URL with: the parsed URL when the page's URL
 * names the base URL itself (`""`, `"#x"`), whether the page passed a string or
 * a TrustedScriptURL, so the browser doesn't parse it again against a base that
 * page code running inside the native (an option member GeoSpoof leaves to it,
 * a Trusted Types default policy) may have changed; otherwise the page's value,
 * which no change of base can turn into a `blob:` URL
 * ({@link ParsedScriptUrl.sameAsBase}). No retry with the page's value follows
 * a refusal, because the retry would let the browser parse it again. Against a
 * base that isn't a `blob:` URL such a URL names the document itself, which
 * doesn't load as a worker script. A page that enforces Trusted Types sees the
 * string in its default policy, or refuses it without one (`docs/API.md`, Known
 * Limitations #1).
 */
function startedAsIs(scriptURL: unknown, parsed: ParsedScriptUrl): unknown {
  return parsed.sameAsBase ?? scriptURL;
}

function installWorkerOverride(realm: WorkerRealm = topWorkerRealm()): void {
  const RealWorker = realm.Worker;
  if (!RealWorker) return;
  installTerminateRelease(RealWorker.prototype);
  const objectPrototype = rootPrototypeOf(RealWorker.prototype);
  const addListener = workerAddListener(RealWorker.prototype);
  const workerSink: TrustedTypesSink = bareObject<TrustedTypesSink>({
    factory: realm.trustedTypes,
    name: "Worker constructor",
  });
  /**
   * A worker started with the payload from the page's `href`: keep its URL
   * and take its announcements, as from a worker started from a `blob:` URL
   * this document made when `url` is `blob:`, and as from one the page's code
   * started from a `blob:` URL when `href` is.
   */
  const keepPatchedWorker =
    (href: string) =>
    <T extends Worker>(worker: T, url: string): T =>
      listenForAnnouncements(
        keepComposedUrl(worker, url),
        addListener,
        stringStartsWith(url, "blob:"),
        stringStartsWith(href, "blob:")
      );
  const SpoofedWorker = function Worker(
    this: unknown,
    scriptURL: string | URL,
    options?: WorkerOptions
  ): Worker {
    // Scrub injected frames from any native throw (e.g. String(Symbol) coercion
    // on the scriptURL, or a native constructor rejection) so the extension id
    // can't be read off the stack. Raw constructor — bypasses stripConstruct.
    try {
      const newTarget = new.target as unknown as NativeConstructible<Worker> | undefined;
      if (!newTarget || arguments.length === 0) {
        return rejectLikeNative(RealWorker, this, newTarget) as Worker;
      }
      // Each argument is read once, in the native's order: the URL, then the
      // options (`new.target.prototype` was read by the engine for `this`).
      // Every construction below uses only these copies.
      scriptURL = convertOnce(scriptURL);
      const copiedOptions = copyWorkerOptions(options);
      const construct = constructorFor(
        RealWorker as unknown as NativeConstructible<Worker>,
        SpoofedWorker,
        newTarget,
        this,
        copiedOptions,
        objectPrototype
      );
      // The steps below, from the URL on: also run for the TrustedScriptURL a
      // Trusted Types default policy returns for another URL, as the browser
      // would start that one.
      const start = (scriptURL: unknown): Worker => {
        const urlStr = scriptUrlString(scriptURL);
        // Decided from the URL as the browser parses it: against the document's
        // base URL, read now, after the options, as the native reads it. A
        // leading space, an upper-case scheme or a fragment doesn't change what
        // loads, and a `<base href>` that is a page-made `blob:` URL makes "#x"
        // name that blob.
        const base = documentBaseUrl(realm.target.document);
        const parsed = parseScriptUrl(urlStr, base);
        const href = parsed.inline;
        const asIs = startedAsIs(scriptURL, parsed);

        // URL-based workers (http/https/relative): announce so Firefox's
        // webRequest filter patches the response, then pass through. Do
        // NOT rewrite to a blob — that would break `self.location` drift,
        // hit CSP worker-src restrictions, and make module imports fail.
        if (href === null) {
          const announceUrl = resolveAnnounceableUrl(urlStr, base ?? realm.baseUrl());
          if (announceUrl) announceWorkerFetch(announceUrl);
          return construct(asIs);
        }

        // Module workers with inline URLs: once the zone or language is known
        // (settings, or an early seed), the payload a classic worker gets is
        // prepended in a new URL of the same scheme (`worklet-patching.ts`). A
        // relative `import` can't resolve against a blob: or data: URL either
        // way. Before that, they pass through unpatched: a module worker can't
        // be held in the relay. Safari too: measured in WebKit, blob: and data:
        // module workers, one with an absolute import, start and read the zone.
        if (copiedWorkerType(copiedOptions) === "module") {
          const modulePayload = generateInlineWorkerPayload(realm.baseUrl());
          const patched = modulePayload
            ? patchedModuleWorkerUrl(href, blobFor, decodeDataUrl, modulePayload + "\n")
            : null;
          return constructInline(
            construct,
            patched,
            asIs,
            scriptURL,
            workerSink,
            start,
            keepPatchedWorker(href)
          );
        }

        // Inline classic workers created before settings are known: hold them
        // in a relay (worker-relay.ts) that starts the page's code with the
        // payload once settings arrive. A null, or a throw in our own setup,
        // falls through to today's path below.
        if (realm.useRelay && relayApplies()) {
          let relayed: Worker | null = null;
          try {
            const source = resolveRelaySource(href);
            if (source) relayed = createRelayedWorker(construct, scriptURL, source);
          } catch (err) {
            logger.debug("[worker-relay] relay path failed, falling back:", err);
          }
          // The relay's worker runs the page's code from a `blob:` URL the
          // relay makes for a `blob:` source, with this document's origin.
          if (relayed) {
            const fromBlob = stringStartsWith(href, "blob:");
            return listenForAnnouncements(relayed, addListener, fromBlob, fromBlob);
          }
        }

        // Inline classic workers: wrap. A blob: worker's replacement is also
        // blob:, so a CSP that allowed the page's worker allows it. A data:
        // worker becomes blob:, which a CSP that allows data: workers but not
        // blob: ones refuses (a known gap, not fixed here).
        const payload = generateInlineWorkerPayload(realm.baseUrl());
        if (!payload) return construct(asIs);
        return constructInline(
          construct,
          composeClassicInline(href, payload),
          asIs,
          scriptURL,
          workerSink,
          start,
          keepPatchedWorker(href)
        );
      };
      return start(scriptURL);
    } catch (err) {
      stripExtensionFramesFromStack(err);
      throw err;
    }
  } as unknown as typeof Worker;

  installWorkerConstructor(
    realm.target,
    "Worker",
    SpoofedWorker as unknown as AnyFunction,
    RealWorker as unknown as AnyFunction
  );
}

function installSharedWorkerOverride(realm: WorkerRealm = topWorkerRealm()): void {
  const RealSharedWorker = realm.SharedWorker;
  if (!RealSharedWorker) return;
  const objectPrototype = rootPrototypeOf(RealSharedWorker.prototype);
  const sharedSink: TrustedTypesSink = bareObject<TrustedTypesSink>({
    factory: realm.trustedTypes,
    name: "SharedWorker constructor",
  });

  const SpoofedSharedWorker = function SharedWorker(
    this: unknown,
    scriptURL: string | URL,
    options?: string | WorkerOptions
  ): SharedWorker {
    // Scrub injected frames from any native throw (see SpoofedWorker above).
    try {
      const newTarget = new.target as unknown as NativeConstructible<SharedWorker> | undefined;
      if (!newTarget || arguments.length === 0) {
        return rejectLikeNative(RealSharedWorker, this, newTarget) as SharedWorker;
      }
      // Read once, in the native's order, as for Worker above. A string
      // `options` is the worker's name and needs no copy.
      scriptURL = convertOnce(scriptURL);
      const copiedOptions = copyWorkerOptions(options);
      const construct = constructorFor(
        RealSharedWorker as unknown as NativeConstructible<SharedWorker>,
        SpoofedSharedWorker,
        newTarget,
        this,
        copiedOptions,
        objectPrototype
      );
      // The steps below, from the URL on, as for Worker above.
      const start = (scriptURL: unknown): SharedWorker => {
        const urlStr = scriptUrlString(scriptURL);
        // Parsed against the document's base URL, after the options, as for
        // Worker above.
        const base = documentBaseUrl(realm.target.document);
        const parsed = parseScriptUrl(urlStr, base);
        const href = parsed.inline;
        const asIs = startedAsIs(scriptURL, parsed);

        // URL-based: announce + pass through. Same rationale as Worker.
        if (href === null) {
          const announceUrl = resolveAnnounceableUrl(urlStr, base ?? realm.baseUrl());
          if (announceUrl) announceWorkerFetch(announceUrl);
          return construct(asIs);
        }

        // Inline module SharedWorkers: composed as dedicated module workers are
        // (see Worker above), every engine. A composed `blob:` URL is new on each
        // construction, as for a classic SharedWorker; a composed `data:` URL is
        // the same for the same page URL and payload.
        const payload = generateInlineWorkerPayload(realm.baseUrl());
        if (copiedWorkerType(copiedOptions) === "module") {
          const patched = payload
            ? patchedModuleWorkerUrl(href, blobFor, decodeDataUrl, payload + "\n")
            : null;
          return constructInline(construct, patched, asIs, scriptURL, sharedSink, start);
        }

        if (!payload) return construct(asIs);
        return constructInline(
          construct,
          composeClassicInline(href, payload),
          asIs,
          scriptURL,
          sharedSink,
          start
        );
      };
      return start(scriptURL);
    } catch (err) {
      stripExtensionFramesFromStack(err);
      throw err;
    }
  } as unknown as typeof SharedWorker;

  installWorkerConstructor(
    realm.target,
    "SharedWorker",
    SpoofedSharedWorker as unknown as AnyFunction,
    RealSharedWorker as unknown as AnyFunction
  );
}

/**
 * Wrap a same-origin iframe's own `Worker` and `SharedWorker`, and track its
 * `URL.createObjectURL`, so an inline worker a page starts through
 * `iframe.contentWindow.Worker` gets the payload like one started from the top
 * window (finding F8 of the real-browser suite). Called by the iframe patcher.
 *
 * The patched worker's Blob is composed and its `blob:` URL minted in the top
 * window, by the same helpers as for a top-window worker. A same-origin iframe
 * shares the top window's origin, so the iframe's native constructor accepts
 * that URL.
 *
 * Relative `importScripts` resolve against the iframe document's base URL,
 * which for an `about:blank` iframe is the parent's.
 *
 * Not held in the relay: a dedicated inline worker this realm starts before
 * settings reach the page starts without the payload (Known Limitations #1).
 * `navigator.serviceWorker.register` isn't wrapped here either; it only
 * announces URLs for Firefox's response filter, and a frame's service worker
 * registers for the same origin as the top window's.
 */
export function installWorkerPatchingOn(win: Window & typeof globalThis): void {
  const realm: WorkerRealm = {
    target: win,
    Worker: typeof win.Worker === "function" ? win.Worker : undefined,
    SharedWorker: typeof win.SharedWorker === "function" ? win.SharedWorker : undefined,
    baseUrl: () => documentBaseUrl(win.document) ?? window.location.href,
    useRelay: false,
    trustedTypes: (win as { trustedTypes?: object }).trustedTypes,
  };
  installBlobUrlTracking(win);
  installWorkerOverride(realm);
  installSharedWorkerOverride(realm);
  installWorkletPatchingOn(win, blobFor, decodeDataUrl);
}
