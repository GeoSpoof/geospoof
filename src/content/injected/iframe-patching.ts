/**
 * Iframe geolocation + toString + timezone patching.
 *
 * Fingerprinting scripts bypass top-level overrides by reading from
 * inside a same-origin iframe's realm — the iframe gets its own fresh
 * globals that never passed through our injected script:
 *
 * 1. toString bypass — `iframeWindow.Function.prototype.toString` gives
 *    a clean reference for cross-checking our overrides.
 *
 * 2. Geolocation bypass — `iframe.contentWindow.navigator.geolocation`
 *    is a fresh instance with unpatched methods.
 *
 * 3. Timezone bypass — `iframe.contentWindow.Intl.DateTimeFormat` and
 *    `iframe.contentWindow.Date` see the real system timezone, because
 *    each iframe realm has its own Intl/Date globals.
 *
 * 4. Temporal bypass — `iframe.contentWindow.Temporal.Now.timeZoneId()`
 *    returns the real zone for the same reason.
 *
 * We fix all four by patching the iframe window synchronously on every
 * access path:
 * - contentWindow getter override (catches direct property access)
 * - DOM insertion wrappers (catches appendChild/innerHTML patterns)
 * - window[n] / frames[n] numeric indexing (caught via the same DOM
 *   insertion hooks — the iframe is in the DOM before the index is
 *   valid)
 *
 * Per-method `Date.prototype` overrides (getTimezoneOffset, the six
 * formatters, the seven getters, the six setters) install into each
 * iframe realm via the parameterized helpers exported from
 * `date-getters.ts`, `date-setters.ts`, `date-formatting.ts`, and
 * `timezone-overrides.ts`. Each realm captures its own native method
 * references for fallback paths, so cross-realm errors or disabled
 * spoofing still land inside the correct realm's native
 * implementation. This closes the "iframe-realm Date.prototype
 * methods" bypass that an earlier version of this module documented
 * as a gap.
 */

import {
  NativeQueueMicrotask,
  NativeWeakMap,
  NativeWeakRef,
  NativeWeakSet,
  weakSetAdd,
  weakSetDelete,
  weakSetHas,
  weakRefDeref,
  NativeError,
  NativeString,
  ObjectGetOwnPropertyDescriptor,
  ObjectGetPrototypeOf,
  addedNodesOf,
  bareObject,
  contentWindowOf,
  eventTargetAddEventListener,
  eventTargetOf,
  mutationObserverObserve,
  nativeBind,
  nativeCall,
  nodeTypeOf,
  queryAll,
  rememberPromiseRealm,
  rootNodeOf,
  shadowHostOf,
  stringSplit,
  stringToLowerCase,
  tagNameOf,
  weakMapGet,
  weakMapHas,
  weakMapSet,
  documentElementOf,
  SymbolToPrimitive,
} from "@/shared/intrinsics";
import type { AnyFunction } from "./types";
import { overrideRegistry, spoofedLocation } from "./state";
import {
  adoptOverridesInto,
  installFramePass,
  installOverride,
  installScrubbedAccessor,
  registerOverride,
  stripExtensionFramesFromStack,
} from "./function-masking";
import { installErrorReportSanitizerOn } from "./error-report-sanitizer";
import { buildPermissionsQueryOverride } from "./permissions";
import { geolocationBlockedByPolicy } from "./frame-context";
import {
  createGeolocationPosition,
  installGeolocationObjectModel,
  buildGeolocationOverrides,
  installGeolocationMethodsOn,
  type NativeGeoMethod,
  type GeolocationRealm,
} from "./geolocation";
import { closureLastModifiedGetter, installLastModifiedOverride } from "./document-overrides";
import { installXsltOverridesOn } from "./xslt-overrides";
import { installLocaleOverridesOn } from "./locale-overrides";
import {
  buildRTCPeerConnectionWrapper,
  installRTCPrototypeOverrides,
  installRTCPeerConnectionGlobal,
} from "./webrtc";
import { installDateGetterOverridesOn, type DateGetterOriginals } from "./date-getters";
import { installDateSetterOverridesOn, type DateSetterOriginals } from "./date-setters";
import { installDateFormattingOverridesOn, type DateFormattingOriginals } from "./date-formatting";
import {
  installGetTimezoneOffsetOverrideOn,
  installDateTimeFormatOverridesOn,
} from "./timezone-overrides";
import { installDateConstructorOn, isOtherLayersDate } from "./date-constructor";
import { installTemporalOverridesOn } from "./temporal";
import { installWorkerPatchingOn } from "./worker-patching";
import { createLogger } from "@/shared/utils/debug-logger";

import { installWindowOpenOn } from "./window-open";
import { afterDocumentOpen } from "@/shared/document-open";
import { installInsertionWrappers } from "./insertion-wrappers";
import { claimDocument, realmKey } from "./realm-guard";
import { request } from "./channel";

const logger = createLogger("INJ");

/**
 * Patch a frame's (or an opened window's) realm with this closure's overrides.
 *
 * Once per document (`realm-guard.ts`): a document seen before is left as it
 * is, unless another GeoSpoof layer patched over this one since (see below).
 * The patch is single over whatever the realm holds, its own GeoSpoof layer
 * included, because every override here computes local time from this
 * closure's own view. A frame whose document is replaced is patched again.
 */
export function patchIframeWindow(iframeWindow: Window): void {
  const doc = realmKey(iframeWindow);
  if (doc === null) return;
  if (claimDocument(doc)) {
    // A realm with no GeoSpoof layer of its own runs no content script of its
    // own either (a frame whose first address is `javascript:`), so this
    // closure's content script watches its document (`content/shadow-frames.ts`).
    const ownLayer = isOtherLayersDate(ownDate(iframeWindow));
    patchRealm(iframeWindow);
    if (!ownLayer) request(iframeWindow, "w");
  } else if (repatchesOtherLayers) repatchOverOtherLayer(iframeWindow, doc);
}
/**
 * Another GeoSpoof layer can install over this script's patch of a realm (on
 * Safari, WebKit runs the extension's scripts again in a document the parser
 * gives a new root element). So in the top window, a realm whose `Date` is
 * another layer's (`isOtherLayersDate`) is patched again when this script
 * reaches it, and its functions are this script's again.
 * A `Date` the page put there stays the page's. Frames' own layers never
 * patch over another layer a second time, so two layers don't take turns, and
 * a document is patched again at most once per root element, which bounds the
 * wrappers a realm can collect. (A frame's own layer can patch a document
 * after its parent did: the first time it reaches that document, which
 * `claimDocument` decides per closure. Its patch is then the realm's one
 * layer.)
 */
const repatchesOtherLayers = window === window.top;
const repatched = new NativeWeakMap<object, Element | null>();
function ownDate(win: Window): unknown {
  try {
    return ObjectGetOwnPropertyDescriptor(win, "Date")?.value;
  } catch {
    return undefined;
  }
}
function repatchOverOtherLayer(win: Window, doc: object): void {
  if (!isOtherLayersDate(ownDate(win))) return;
  let root: Element | null = null;
  try {
    root = documentElementOf(doc);
  } catch {
    root = null;
  }
  if (weakMapHas(repatched, doc) && weakMapGet(repatched, doc) === root) return;
  weakMapSet(repatched, doc, root);
  patchRealm(win);
}
/** Install this closure's overrides in `iframeWindow` (claimed by `patchIframeWindow`). */
function patchRealm(iframeWindow: Window): void {
  // Saved now, while the frame's intrinsics are untouched: `promiseThen` needs
  // it to keep promises in the frame's realm.
  try {
    rememberPromiseRealm((iframeWindow as Window & typeof globalThis).Promise);
  } catch {
    // cross-origin
  }

  // Every override installed below is a function from THIS (the injected
  // script's) realm, so it inherits our Function.prototype rather than the
  // iframe's: `Object.getPrototypeOf(f) !== iframe.contentWindow.Function.prototype`
  // and `f.toString !== iframe.contentWindow.Function.prototype.toString`
  // (finding F7 of the real-browser suite). adoptOverridesInto moves each one
  // onto the iframe's Function.prototype once it's installed. A cross-origin
  // window throws on `.Function`; it gets no overrides worth adopting.
  let realmFunctionProto: object | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    realmFunctionProto = ((iframeWindow as any).Function?.prototype as object | undefined) ?? null;
  } catch {
    realmFunctionProto = null;
  }
  installFramePass(() => {
    if (realmFunctionProto) {
      adoptOverridesInto(realmFunctionProto, () => installIframeOverrides(iframeWindow));
    } else {
      installIframeOverrides(iframeWindow);
    }
  });
}

/** The sections of {@link patchIframeWindow}, run once per iframe window. */
function installIframeOverrides(iframeWindow: Window): void {
  logger.debug("[patchIframeWindow] entering", {
    hasDocument: (() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        return !!(iframeWindow as any).document;
      } catch (err) {
        return `threw: ${err instanceof NativeError ? err.message : NativeString(err)}`;
      }
    })(),
  });

  // Windows opened from this realm. First, so a failure below can't skip it.
  installWindowOpenOn(iframeWindow as Window & typeof globalThis, patchIframeWindow);

  // ── 0. Error-report sanitizer ─────────────────────────────────────────
  // Install first so an uncaught throw from any override below (in this iframe
  // realm) has its filename/onerror-source scrubbed too — the .stack scrubs
  // can't reach that channel. Same reasoning as the top-realm install.
  try {
    installErrorReportSanitizerOn(iframeWindow as Window & typeof globalThis);
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 0 (error sanitizer) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
  }

  // ── 1. toString masking ──────────────────────────────────────────────
  try {
    logger.trace("Patching iframe window toString");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeFnProto = (iframeWindow as any).Function.prototype as {
      toString: AnyFunction;
    };
    const iframeOrigToString = iframeFnProto.toString;

    // Derive the engine-specific "[native code]" surround format from
    // the iframe's own Number constructor. Same rationale as the main
    // window override: Firefox's native toString output is multi-line,
    // Chrome's is single-line, and CreepJS reconstructs expected
    // strings using this split.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeNumber = (iframeWindow as any).Number as unknown;
    const numSrc = nativeCall(iframeOrigToString, iframeNumber) as string;
    const iframeNativeParts = stringSplit(numSrc, "Number");
    const iframeNativeP1 = iframeNativeParts[0] ?? "function ";
    const iframeNativeP2 = iframeNativeParts[1] ?? "() { [native code] }";

    // Use method shorthand so the patched toString has no prototype/[[Construct]]
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: method shorthand destructuring for anti-fingerprint
    const iframeToString = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      toString(this: any): string {
        const nativeName = weakMapGet(overrideRegistry, this as AnyFunction);
        if (nativeName !== undefined) {
          return iframeNativeP1 + nativeName + iframeNativeP2;
        }
        // Delegate the reject case to the iframe realm's native toString so it
        // produces the genuine builtin frame + per-engine message, then scrub
        // our injected-script frame from the thrown error — same fix and same
        // reasoning as the main-realm toString override (a hand-thrown error
        // would be missing the native frame that a clean browser shows).
        try {
          return nativeCall(iframeOrigToString, this) as string;
        } catch (err) {
          stripExtensionFramesFromStack(err);
          throw err;
        }
      },
    }.toString;
    // The mask must also cover itself: without this,
    // `iframe.contentWindow.Function.prototype.toString.toString()` returned
    // this function's source (found by the real-browser suite, tests/e2e).
    registerOverride(iframeToString, "toString");
    iframeFnProto.toString = iframeToString;
    logger.debug("[patchIframeWindow] section 1 (toString) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 1 (toString) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin iframes throw SecurityError — silently ignore
  }

  // ── 2. Geolocation override ──────────────────────────────────────────
  // Install overrides on the iframe's own `Geolocation.prototype`, not
  // on the per-iframe `navigator.geolocation` instance. That matches
  // native layout (where `getCurrentPosition` is inherited from the
  // prototype, not an own property of the instance), so descriptor
  // checks like `Object.getOwnPropertyDescriptor(iframe.contentWindow.
  // navigator.geolocation, "getCurrentPosition")` correctly return
  // `undefined`.
  //
  // Each iframe has its own realm with its own `Geolocation.prototype`
  // object; we patch each one exactly once (guarded by
  // `patchedIframeWindows`) and use the iframe's own `navigator.
  // geolocation` instance only to capture pristine originals for
  // pass-through when spoofing is disabled.
  //
  // Wrapped in a labeled block so the early-bailout `break` statements
  // below skip only this section, not the rest of patchIframeWindow —
  // a bare `return` here would also skip sections 3..8, leaking every
  // downstream surface whenever the iframe lacks a Geolocation realm.
  geolocationSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeNav = (iframeWindow as any).navigator as Navigator;
    if (!iframeNav?.geolocation) break geolocationSection;

    const iframeGeo = iframeNav.geolocation;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeGeolocationCtor = (iframeWindow as any).Geolocation as
      { prototype: object } | undefined;
    if (!iframeGeolocationCtor?.prototype) break geolocationSection;

    // Capture the iframe's own originals before we install the override,
    // so pass-through mode (spoofing disabled) hits the real API.
    /* eslint-disable @typescript-eslint/unbound-method -- bound to their own object here */
    const iframeOrigGetCurrentPosition = nativeBind(iframeGeo.getCurrentPosition, iframeGeo);
    const iframeOrigWatchPosition = nativeBind(iframeGeo.watchPosition, iframeGeo);
    const iframeOrigClearWatch = nativeBind(iframeGeo.clearWatch, iframeGeo);
    /* eslint-enable @typescript-eslint/unbound-method */

    // Unbound native methods (captured before override) + the realm's
    // Geolocation constructor, so the shared guard (`geoArgsValid` +
    // `reproduceNativeGeoError`) can reject a foreign `this` exactly like the
    // top-level override — brand check + native-delegate + stack scrub — instead
    // of the old iframe arrows that ignored `this`.
    const iframeGeoProto = iframeGeolocationCtor.prototype as {
      getCurrentPosition: NativeGeoMethod;
      watchPosition: NativeGeoMethod;
      clearWatch: NativeGeoMethod;
    };

    const iframeNativeGetCurrentPosition = iframeGeoProto.getCurrentPosition;
    const iframeNativeWatchPosition = iframeGeoProto.watchPosition;
    const iframeNativeClearWatch = iframeGeoProto.clearWatch;

    const IframeGeolocation = iframeGeolocationCtor as unknown as new () => object;

    // Install the WeakMap-backed accessors + toJSON on THIS realm's
    // GeolocationCoordinates / GeolocationPosition prototypes, then build
    // spoofed positions with the shared builder. This makes iframe-realm
    // spoofed objects byte-identical to top-level ones: zero own properties
    // (`Object.keys(coords)` → []) and native per-engine `toJSON` key order —
    // closing the detection vector where the old `defineOwnFields` approach
    // left own data properties and a throwing native `toJSON`.
    const iframeGeoRealm: GeolocationRealm = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      GeolocationCoordinates: (iframeWindow as any).GeolocationCoordinates as
        { prototype: object } | undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      GeolocationPosition: (iframeWindow as any).GeolocationPosition as
        { prototype: object } | undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      HTMLGeolocationElement: (iframeWindow as any).HTMLGeolocationElement as
        { prototype: object } | undefined,
    };
    installGeolocationObjectModel(iframeGeoRealm);

    // Liveness check for the shared watch cadence: our re-fire timers run in
    // the parent context, but the success callback belongs to THIS iframe's
    // realm. Once the iframe is removed from the DOM, keep firing would leak
    // timers and throw on a dead realm — so the cadence stops when the frame
    // is no longer connected. (The top-level realm passes `() => true`.)
    const iframeIsAlive = (): boolean => {
      try {
        const el = iframeWindow.frameElement;
        return el ? el.isConnected : false;
      } catch {
        // Cross-realm access can throw once the browsing context is torn down.
        return false;
      }
    };

    // Build the geolocation overrides with the SAME shared factory the
    // top-level realm uses (see buildGeolocationOverrides in geolocation.ts).
    // The maximumAge cache, preserve-prompt native prompt, defer-until-settings,
    // and watchPosition re-fire cadence now live in one place — the iframe no
    // longer carries a fires-once, cacheless copy that drifts.
    const iframeOverrides = buildGeolocationOverrides({
      Geolocation: IframeGeolocation,
      origGetCurrentPosition: iframeOrigGetCurrentPosition,
      origWatchPosition: iframeOrigWatchPosition,
      origClearWatch: iframeOrigClearWatch,
      nativeGetCurrentPosition: iframeNativeGetCurrentPosition,
      nativeWatchPosition: iframeNativeWatchPosition,
      nativeClearWatch: iframeNativeClearWatch,
      buildPosition: () => createGeolocationPosition(spoofedLocation!, iframeGeoRealm),
      isAlive: iframeIsAlive,
      policyDenies: geolocationBlockedByPolicy(iframeWindow.document),
    });

    // Install on the iframe's own `Geolocation.prototype`. `installOverride`
    // reads the target's descriptor and preserves its flags, so the
    // spec-matching `{writable:true, configurable:true, enumerable:true}`
    // shape is kept without hardcoding here.
    installGeolocationMethodsOn(
      iframeGeolocationCtor.prototype,
      iframeOverrides,
      iframeNativeClearWatch
    );

    logger.debug("[patchIframeWindow] section 2 (geolocation) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 2 (geolocation) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or sandboxed iframes may throw — silently ignore
  }

  // ── 3. Permissions override ──────────────────────────────────────────
  // Also patch the iframe's `Permissions.prototype.query` so that
  // permission checks from within the iframe (or from the parent via
  // `iframe.contentWindow.navigator.permissions.query(...)`) return
  // "granted" for geolocation.
  //
  // Wrapped in a labeled block for the same reason as section 2 — a
  // bare `return` on missing Permissions realm would skip sections
  // 4..8 and leak Intl/Date/Temporal/DOM-insertion/lastModified.
  permissionsSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframePerms = (iframeWindow as any).navigator?.permissions as Permissions | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframePermsCtor = (iframeWindow as any).Permissions as { prototype: object } | undefined;
    if (!iframePerms?.query || !iframePermsCtor?.prototype) break permissionsSection;
    // No geolocation API: leave the native answer (see installPermissionsOverride).
    if (!iframeWindow.navigator.geolocation) break permissionsSection;

    // eslint-disable-next-line @typescript-eslint/unbound-method -- bound here
    const iframeOrigQuery = nativeBind(iframePerms.query, iframePerms);

    // Unbound native `query`, captured BEFORE we override the prototype.

    const iframeNativeQueryUnbound = (
      iframePermsCtor.prototype as {
        query?: (this: unknown, descriptor?: PermissionDescriptor) => Promise<PermissionStatus>;
      }
    ).query;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframePermissionStatusCtor = (iframeWindow as any).PermissionStatus as
      { prototype: object } | undefined;

    // Use the SAME builder as the top-level realm (see permissions.ts), so the
    // brand check, native-delegation-with-scrub, preserve-prompt gating, and
    // settings-wait behaviour can't drift between realms.
    const iframePermissionsQuery = buildPermissionsQueryOverride({
      Permissions: iframePermsCtor as unknown as new () => object,
      nativeQueryUnbound: iframeNativeQueryUnbound,
      boundQuery: iframeOrigQuery,
      PermissionStatusCtor: iframePermissionStatusCtor,
      policyDenies: geolocationBlockedByPolicy(iframeWindow.document),
    });

    installOverride(iframePermsCtor.prototype, "query", iframePermissionsQuery, 1);
    logger.debug("[patchIframeWindow] section 3 (permissions) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 3 (permissions) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Silently ignore
  }

  // ── 4. Intl.DateTimeFormat override ──────────────────────────────────
  // The iframe has its own Intl realm. Without patching, a page that
  // reads `iframe.contentWindow.Intl.DateTimeFormat().resolvedOptions()
  // .timeZone` gets the real system zone, trivially bypassing timezone
  // spoofing. Same rationale as the top-level override in
  // timezone-overrides.ts — we inject the spoofed identifier when the
  // caller doesn't supply an explicit timeZone, and leave explicit
  // zones untouched.
  //
  // Labeled block so a missing Intl realm skips only this section,
  // not the downstream Date / Temporal / cascade / lastModified
  // installs.
  intlSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeIntl = (iframeWindow as any).Intl as typeof Intl | undefined;
    if (!iframeIntl?.DateTimeFormat) break intlSection;

    // Same shared installer the top-level realm uses — the DTF spoof
    // logic, explicit-timezone tracking, and error-path stack scrub live
    // in one place and cannot drift between realms.
    installDateTimeFormatOverridesOn(iframeIntl);

    logger.debug("[patchIframeWindow] section 4 (Intl) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 4 (Intl) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing Intl — silently ignore
  }

  // ── 4b. Locale overrides ─────────────────────────────────────────────
  // Each iframe realm has its own `navigator`, `Intl` constructors, and
  // primitive prototypes. Without patching, reading
  // `iframe.contentWindow.navigator.language` — or constructing
  // `new iframe.contentWindow.Intl.NumberFormat()` — reports the REAL
  // locale, trivially bypassing the top-level override. Same shared
  // installer the top-level realm uses, so the logic cannot drift; it
  // captures this realm's own natives for its fallback paths.
  //
  // Labeled block so a cross-origin/missing realm skips only this
  // section, not the downstream Date / Temporal / cascade installs.
  localeSection: try {
    const localeWin = iframeWindow as unknown as (Window & typeof globalThis) | undefined;
    if (!localeWin) break localeSection;

    installLocaleOverridesOn(localeWin);

    logger.debug("[patchIframeWindow] section 4b (locale) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 4b (locale) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing globals — silently ignore
  }

  // ── 5. Date constructor override ─────────────────────────────────────
  // Each iframe realm has its own Date global. Without patching,
  // `new iframe.contentWindow.Date("2024-01-01T12:00:00")` (ambiguous
  // local-time string) parses in the REAL system zone rather than the
  // spoofed zone, leaking both. Same shared installer as the top level.
  //
  // What is read from which realm: local time is computed only from this
  // closure (its captured Date and Date.parse parse strings, its module state
  // gives the adjustment). The frame's Date only constructs the result from a
  // number (so the instance has the frame's prototype) and is the delegate
  // when spoofing is off; the frame's Date.UTC, Date.parse and
  // Date.prototype[Symbol.toPrimitive] only convert the page's values. So the
  // patch is single over whatever the frame holds: its own GeoSpoof layer,
  // settled or not, or anything the page did to it first.
  //
  // Labeled block so a missing Date realm skips only this section,
  // not the downstream Temporal / cascade / lastModified installs.
  dateSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const IframeOriginalDate = (iframeWindow as any).Date as DateConstructor | undefined;
    if (!IframeOriginalDate) break dateSection;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeFunctionProto = (iframeWindow as any).Function.prototype as object;

    // Same shared installer the top-level realm uses — the ambiguous-string
    // epoch adjustment, the no-`new` `Date()` spoofed-zone consistency fix,
    // static-method copying, and toString registration all live in one place
    // and cannot drift between realms.
    // The frame's own Date.UTC and Date.prototype[Symbol.toPrimitive],
    // captured now, convert the page's arguments, so a conversion error is
    // the frame's own. Neither knows a zone.
    installDateConstructorOn({
      target: iframeWindow,
      originalDate: IframeOriginalDate,
      functionProto: iframeFunctionProto,
      dateUTC: IframeOriginalDate.UTC as (...args: unknown[]) => number,
      dateToPrimitive: (
        IframeOriginalDate.prototype as unknown as Record<
          symbol,
          (this: object, hint: string) => unknown
        >
      )[SymbolToPrimitive],
    });

    logger.debug("[patchIframeWindow] section 5 (Date) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 5 (Date) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing Date — silently ignore
  }

  // ── 6. Date.prototype methods (getters, setters, formatters,
  //      getTimezoneOffset) ───────────────────────────────────────────
  //
  // Each iframe realm has its own `Date.prototype`, independent of the
  // top-level's. Top-level overrides installed on the top-level
  // Date.prototype don't apply to Dates produced by the iframe's
  // constructor. Without this section, a page can trivially bypass
  // the per-method overrides by going through the iframe:
  //
  //     new iframe.contentWindow.Date().getHours()
  //     // ^ falls through to the iframe's unpatched native getHours,
  //     //   which returns the hour in the real system zone
  //
  // The four `install*OverridesOn` helpers below are the parameterized
  // variants of the top-level installers — the same implementation is
  // shared across realms. They accept a target Date.prototype and a bag
  // of THAT realm's native methods, so fall-through paths stay inside
  // the correct realm (no cross-realm calls on error paths).
  //
  // Ordering within this section matches the top-level init order:
  // getTimezoneOffset → formatters → getters → setters. Setters must
  // come last because their multi-argument "preserve current component"
  // branch reads through the spoofed getters.
  //
  // Labeled block so a missing Date.prototype (cross-origin
  // SecurityError) skips only this section, not the downstream
  // Temporal / cascade / lastModified installs.
  dateProtoSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeDateProto = (iframeWindow as any).Date?.prototype as Date | undefined;
    if (!iframeDateProto) break dateProtoSection;

    // Capture the iframe realm's native Date.prototype method references
    // BEFORE we install any overrides on that prototype. These go into
    // the originals bags so each spoofed method's fall-through path
    // calls back into the iframe's native method rather than the
    // top-level's. Cross-realm fallbacks would work (the methods only
    // touch the instance's internal [[DateValue]] slot and that is
    // realm-agnostic) but keeping each realm self-contained is cleaner
    // and removes a class of potential realm-boundary bugs.
    //
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const origGetTzOffset = iframeDateProto.getTimezoneOffset;
    const getterOriginals: DateGetterOriginals = {
      getYear: (iframeDateProto as unknown as { getYear?: DateGetterOriginals["getYear"] }).getYear,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getHours: iframeDateProto.getHours,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getMinutes: iframeDateProto.getMinutes,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getSeconds: iframeDateProto.getSeconds,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getMilliseconds: iframeDateProto.getMilliseconds,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getDate: iframeDateProto.getDate,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getDay: iframeDateProto.getDay,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getMonth: iframeDateProto.getMonth,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getFullYear: iframeDateProto.getFullYear,
    };
    const setterOriginals: DateSetterOriginals = {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setHours: iframeDateProto.setHours as DateSetterOriginals["setHours"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setMinutes: iframeDateProto.setMinutes as DateSetterOriginals["setMinutes"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setSeconds: iframeDateProto.setSeconds as DateSetterOriginals["setSeconds"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setDate: iframeDateProto.setDate as DateSetterOriginals["setDate"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setMonth: iframeDateProto.setMonth as DateSetterOriginals["setMonth"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setFullYear: iframeDateProto.setFullYear as DateSetterOriginals["setFullYear"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setTime: iframeDateProto.setTime,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setUTCHours: iframeDateProto.setUTCHours as DateSetterOriginals["setUTCHours"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setUTCMinutes: iframeDateProto.setUTCMinutes as DateSetterOriginals["setUTCMinutes"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setUTCSeconds: iframeDateProto.setUTCSeconds as DateSetterOriginals["setUTCSeconds"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setUTCDate: iframeDateProto.setUTCDate as DateSetterOriginals["setUTCDate"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setUTCMonth: iframeDateProto.setUTCMonth as DateSetterOriginals["setUTCMonth"],
      // eslint-disable-next-line @typescript-eslint/unbound-method
      setUTCFullYear: iframeDateProto.setUTCFullYear as DateSetterOriginals["setUTCFullYear"],
      setYear: (iframeDateProto as unknown as { setYear?: DateSetterOriginals["setYear"] }).setYear,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      getUTCFullYear: iframeDateProto.getUTCFullYear,
    };
    const formattingOriginals: DateFormattingOriginals = {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      toString: iframeDateProto.toString,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      toDateString: iframeDateProto.toDateString,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      toTimeString: iframeDateProto.toTimeString,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      toLocaleString: iframeDateProto.toLocaleString,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      toLocaleDateString: iframeDateProto.toLocaleDateString,
      // eslint-disable-next-line @typescript-eslint/unbound-method
      toLocaleTimeString: iframeDateProto.toLocaleTimeString,
    };

    // Install in the same order as top-level index.ts: getTimezoneOffset,
    // formatters, getters, setters. Each call is defensive — individual
    // installers swallow per-method failures internally so a bad override
    // on one method doesn't prevent others from installing.
    installGetTimezoneOffsetOverrideOn(iframeDateProto, origGetTzOffset);
    installDateFormattingOverridesOn(iframeDateProto, formattingOriginals);
    installDateGetterOverridesOn(iframeDateProto, getterOriginals);
    installDateSetterOverridesOn(iframeDateProto, setterOriginals);

    logger.debug("[patchIframeWindow] section 6 (Date.prototype methods) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 6 (Date.prototype methods) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing Date.prototype — silently skip
  }

  // ── 7. Temporal.Now override ─────────────────────────────────────────
  // Temporal is feature-detected; skip when unavailable in the iframe's
  // realm. Same override pattern as the top-level temporal.ts:
  // `timeZoneId()` returns the spoofed identifier, and every
  // `plain*ISO` / `zonedDateTimeISO` method substitutes the spoofed zone
  // only when no explicit timezone argument was provided.
  //
  // Labeled block so a missing Temporal realm skips only this section,
  // not the downstream cascade / lastModified installs. This was the
  // root cause of a Safari-only `iframe.contentDocument.lastModified`
  // leak: Safari doesn't ship Temporal, so a bare `return` here
  // aborted patchIframeWindow before section 9 could run and patched
  // Document.prototype never got the spoofed getter.
  temporalSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeTemporal = (iframeWindow as any).Temporal as typeof Temporal | undefined;
    if (!iframeTemporal?.Now) break temporalSection;

    // Same shared installer the top-level realm uses — the Now spoofing
    // logic and the ZonedDateTime offset accessor scrub live in one place
    // and cannot drift between realms.
    installTemporalOverridesOn(iframeTemporal);

    logger.debug("[patchIframeWindow] section 7 (Temporal) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 7 (Temporal) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Temporal unavailable or cross-origin — silently ignore
  }

  // ── 8. Nested-iframe cascade ─────────────────────────────────────────
  // A same-origin iframe's document has its own HTMLIFrameElement
  // prototype, its own DOM prototypes, and its own document tree that the
  // top-level MutationObserver cannot see. So the frame gets the same
  // accessors, insertion wrappers and observer as the top window, and a
  // nested frame gets them too.
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeHTMLIFrameElementCtor = (iframeWindow as any).HTMLIFrameElement as
      { prototype: object } | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeMutationObserverCtor = (iframeWindow as any).MutationObserver as
      (new (cb: MutationCallback) => MutationObserver) | undefined;

    // ── 7a. HTMLIFrameElement.prototype accessors ──────────────────────
    // So `nested.contentWindow` (read from inside the outer iframe)
    // triggers patchIframeWindow on the nested window before the caller
    // sees it.
    if (iframeHTMLIFrameElementCtor?.prototype) {
      installFrameAccessors(iframeHTMLIFrameElementCtor.prototype, patchIframeWindow);
    }

    if (__SAFARI__) installPluginFramePatching(iframeWindow);
    if (__FIREFOX__) installFrameLoadPatching(iframeWindow);

    // ── 7b. Insertion wrappers on the iframe's own realm ───────────────
    installInsertionWrappers(
      iframeWindow as Window & typeof globalThis,
      scanAndPatchIframes,
      schedulePendingCheck,
      patchIframeWindow
    );

    // ── 7c. MutationObserver fallback on the iframe's document ─────────
    // Same fallback as the top level — catches anything the wrappers
    // miss (most notably iframes the HTML parser materializes via
    // `document.write`, which goes through neither our DOM wrappers
    // nor the contentWindow getter until something touches the node).
    if (iframeMutationObserverCtor) {
      const iframeObserver = new iframeMutationObserverCtor((mutations) => {
        for (let i = 0; i < mutations.length; i++) {
          const mutation = mutations[i];
          const items = addedNodesOf(mutation);
          for (let j = 0; j < items.length; j++) {
            const addedNode = items[j];
            scanAndPatchIframes(addedNode);
          }
        }
      });
      const iframeDoc = iframeWindow.document;
      if (iframeDoc.documentElement) {
        mutationObserverObserve(
          iframeObserver,
          iframeDoc.documentElement,
          bareObject({ childList: true, subtree: true })
        );
      } else {
        // documentElement isn't created yet (rare for about:blank; more
        // common when patching happens before DOMContentLoaded). Defer
        // until it exists.
        eventTargetAddEventListener(
          iframeDoc,
          "DOMContentLoaded",
          () => {
            if (iframeDoc.documentElement) {
              mutationObserverObserve(
                iframeObserver,
                iframeDoc.documentElement,
                bareObject({ childList: true, subtree: true })
              );
            }
          },
          bareObject({ once: true })
        );
      }
    }

    // Scan whatever iframes the outer iframe already contains at patch
    // time — the MutationObserver only fires for future insertions, so
    // without this we'd miss iframes that were materialized before the
    // outer iframe's contentWindow was first accessed.
    try {
      if (iframeWindow.document.documentElement) {
        scanAndPatchIframes(iframeWindow.document.documentElement);
      }
    } catch {
      // cross-origin or detached — silently skip
    }

    logger.debug("[patchIframeWindow] section 8 (nested-iframe cascade) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 8 (nested-iframe cascade) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing constructors — silently ignore
  }

  // ── 9. Document.prototype.lastModified ───────────────────────────────
  // Each iframe realm has its own `Document.prototype`, which means
  // `iframe.contentDocument.lastModified` reads through the iframe's
  // un-patched accessor and leaks the real system timezone. This is
  // one of TZP's primary ground-truth sources for detecting spoofing —
  // closing it removes the single highest-signal cross-surface leak.
  //
  // Safari quirk: WebKit treats about:blank iframes as cross-origin
  // relative to their parent, so `(iframeWindow as any).Document`
  // throws SecurityError. But `iframe.contentDocument.lastModified`
  // itself still succeeds when read from the parent — leaking the
  // real-zone string. To cover that case, we reach into the iframe's
  // `Document.prototype` through the Document *instance* rather than
  // through the iframe's window global, which sidesteps Safari's
  // realm-access gating.
  try {
    let iframeDocumentProto: object | null = null;
    let pathTaken: "window.Document" | "window.document" | "none" = "none";
    let windowDocErr: string | null = null;
    let windowDocumentErr: string | null = null;

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
      const iframeDocumentCtor = (iframeWindow as any).Document as
        { prototype: object } | undefined;
      if (iframeDocumentCtor?.prototype) {
        iframeDocumentProto = iframeDocumentCtor.prototype;
        pathTaken = "window.Document";
      }
    } catch (err) {
      windowDocErr = err instanceof NativeError ? err.message : NativeString(err);
      // Safari gates Document access on the iframe window global —
      // fall through to the instance-based path below.
    }
    if (iframeDocumentProto === null) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
        const doc = (iframeWindow as any).document as Document | null | undefined;
        if (doc) {
          iframeDocumentProto = ObjectGetPrototypeOf(doc) as object | null;
          pathTaken = "window.document";
        }
      } catch (err) {
        windowDocumentErr = err instanceof NativeError ? err.message : NativeString(err);
        // If even this access throws, the iframe is genuinely
        // inaccessible — nothing more we can do from the content script.
      }
    }

    logger.debug("[lastModified-patch] iframe realm access result", {
      pathTaken,
      windowDocErr,
      windowDocumentErr,
      hasProto: iframeDocumentProto !== null,
    });

    if (iframeDocumentProto) {
      // The override parses the string this closure's own getter returns for
      // the frame's document; the frame's getter is never read or called.
      installLastModifiedOverride(iframeDocumentProto, closureLastModifiedGetter());
      logger.debug("[lastModified-patch] installed on iframe Document.prototype", {
        pathTaken,
      });
    } else {
      logger.debug(
        "[lastModified-patch] could not reach iframe Document.prototype — iframe.contentDocument.lastModified will leak real zone"
      );
    }
  } catch (err) {
    logger.debug(
      "[lastModified-patch] outer try caught error (cross-origin or missing Document):",
      err instanceof NativeError ? err.message : NativeString(err)
    );
  }

  // ── 9b. XSLT / EXSLT date-time override ───────────────────────────────
  // The iframe realm has its own XSLTProcessor, so an EXSLT date:date-time()
  // read through `iframe.contentWindow.XSLTProcessor` would bypass the
  // top-level override. Patch the iframe realm's prototype too (Gecko-only
  // in effect; a no-op where EXSLT isn't shipped).
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeXsltCtor = (iframeWindow as any).XSLTProcessor as typeof XSLTProcessor | undefined;
    if (iframeXsltCtor) {
      installXsltOverridesOn(iframeXsltCtor);
      logger.debug("[patchIframeWindow] section 9b (XSLT) complete");
    }
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 9b (XSLT) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
  }

  // ── 10. RTCPeerConnection override ────────────────────────────────────
  // Each iframe realm has its own `RTCPeerConnection` global. A page
  // can bypass the top-level wrapper by calling
  // `iframe.contentWindow.RTCPeerConnection(...)` from the parent;
  // without an override here the iframe realm still leaks the public
  // IP via srflx candidates / getStats local-candidate addresses.
  //
  // We install the same wrapper pattern as the top-level webrtc.ts:
  // wrap the iframe realm's native constructor, sanitize the
  // config (no `iceServers`, `iceTransportPolicy: "relay"`) when
  // protection is active, and scrub `local-candidate` addresses
  // from the iframe realm's `RTCPeerConnection.prototype.getStats`.
  //
  // Labeled block so a missing RTCPeerConnection in this iframe
  // realm (unlikely but possible in sandboxed / minimal contexts)
  // doesn't prevent any later sections from running. This is the
  // last section today, but the pattern matches the rest of the
  // function for future-proofing.
  webrtcSection: try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access
    const iframeRTC = (iframeWindow as any).RTCPeerConnection as
      typeof RTCPeerConnection | undefined;
    if (!iframeRTC || typeof iframeRTC !== "function") break webrtcSection;

    // Install getStats scrubber on the iframe realm's prototype
    // first. Instances created before or after the constructor swap
    // inherit this via the prototype chain.
    try {
      installRTCPrototypeOverrides(iframeRTC.prototype as RTCPeerConnection);
    } catch (err) {
      logger.debug(
        "[patchIframeWindow] section 10 (webrtc) failed to install getStats override:",
        err instanceof NativeError ? err.message : NativeString(err)
      );
    }

    const Wrapped = buildRTCPeerConnectionWrapper(iframeRTC);
    installRTCPeerConnectionGlobal(iframeWindow, iframeRTC, Wrapped);

    logger.debug("[patchIframeWindow] section 10 (webrtc) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 10 (webrtc) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing RTCPeerConnection — silently ignore.
  }

  // ── 11. Worker / SharedWorker ────────────────────────────────────────
  // The iframe realm has its own `Worker`, so `new iframe.contentWindow.Worker(
  // blobUrl)` bypassed the top-level wrapper and an inline worker started that
  // way reported the real zone (finding F8 of the real-browser suite). Same
  // wrappers as the top window, bound to this realm's natives; see
  // installWorkerPatchingOn for what differs.
  try {
    installWorkerPatchingOn(iframeWindow as Window & typeof globalThis);
    logger.debug("[patchIframeWindow] section 11 (workers) complete");
  } catch (err) {
    logger.debug(
      "[patchIframeWindow] section 11 (workers) threw:",
      err instanceof NativeError ? err.message : NativeString(err)
    );
    // Cross-origin or missing Worker — silently ignore.
  }
}

/** Scan a node (and descendants) for iframes and patch their windows. */
export function scanAndPatchIframes(node: Node): void {
  // Native readers captured at load, not `instanceof` or the live getters: a
  // page that replaces those must not keep a frame from being patched.
  try {
    if (nodeTypeOf(node) === 1 && tagNameOf(node) === "IFRAME") patchFrameElement(node);
    const frames = queryAll(node, "iframe");
    for (let i = 0; i < frames.length; i++) patchFrameElement(frames[i]);
  } catch {
    // Not a Node.
  }
  schedulePendingCheck();
}
/**
 * Frames in shadow trees. `querySelectorAll` doesn't reach into shadow trees,
 * so an insertion that attaches a host, or an ancestor of one, can't find the
 * frames inside: one seen before it had a window (the host wasn't in the
 * document yet), or one that had a window and lost it when the host left the
 * document, gets a new window from that insertion that no scan sees. So every
 * frame a scan finds in a shadow tree, with a window or not, is kept and looked
 * at again a microtask after each insertion, once per microtask however many
 * insertions run, and its window is patched whenever it is a new one. A frame
 * outside a shadow tree isn't kept: the scan of the insertion that attaches it
 * finds it. Held weakly and dropped once collected or found with a new window
 * outside every shadow tree (an insertion that puts it back in one scans it
 * there), so the list only holds frames the page itself still holds, without a
 * cap that would drop the oldest.
 */
let pendingFrames: Array<WeakRef<Node>> = bareObject([]);
/**
 * Beside each kept frame, the window the check last saw it with, held weakly
 * so a frame doesn't keep a window it lost alive. A frame whose window is the
 * one seen last time, or that had none and still has none, costs the check a
 * few native reads and nothing more.
 */
let pendingWindows: Array<WeakRef<Window> | null> = bareObject([]);
/** The frames on the list, so a frame scanned again isn't added twice. */
const pendingSet = new NativeWeakSet<Node>();
let pendingCheckQueued = false;
/** Look at the kept frames a microtask from now; once per microtask, and nothing when none are kept. */
export function schedulePendingCheck(): void {
  if (pendingCheckQueued || pendingFrames.length === 0) return;
  pendingCheckQueued = true;
  NativeQueueMicrotask(patchPendingFrames);
}
function patchPendingFrames(): void {
  pendingCheckQueued = false;
  const frames = pendingFrames;
  const windows = pendingWindows;
  pendingFrames = bareObject([]);
  pendingWindows = bareObject([]);
  for (let i = 0; i < frames.length; i++) {
    const frame = weakRefDeref(frames[i]);
    if (!frame) continue;
    const win = contentWindowOf(frame);
    const last = windows[i];
    if (win ? last !== null && weakRefDeref(last) === win : last === null) {
      keep(frames[i], last);
      continue;
    }
    if (!inShadowTree(frame)) {
      weakSetDelete(pendingSet, frame);
      continue;
    }
    keep(frames[i], win ? new NativeWeakRef(win) : null);
    // Patched here even when a scan patched it already: `claimRealm` decides.
    if (win) patchWindowOf(win);
  }
}
// The two lists have no prototype, so a write past their end runs no inherited
// setter, and stays as cheap as a plain array's.
function keep(frame: WeakRef<Node>, win: WeakRef<Window> | null): void {
  pendingFrames[pendingFrames.length] = frame;
  pendingWindows[pendingWindows.length] = win;
}
/** Whether a frame sits in a shadow tree (its root is a shadow root). */
function inShadowTree(frame: Node): boolean {
  try {
    const root = rootNodeOf(frame);
    // Only a fragment can be a shadow root; a connected frame's root is its document.
    if (nodeTypeOf(root) !== 11) return false;
    shadowHostOf(root);
    return true;
  } catch {
    return false;
  }
}
function patchFrameElement(frame: Node): void {
  if (NativeWeakRef && !weakSetHas(pendingSet, frame) && inShadowTree(frame)) {
    weakSetAdd(pendingSet, frame);
    keep(new NativeWeakRef(frame), null);
  }
  const win = contentWindowOf(frame);
  if (win) patchWindowOf(win);
}
function patchWindowOf(win: Window): void {
  try {
    logger.trace("Iframe patching: scanning iframe");
    patchIframeWindow(win);
  } catch {
    /* cross-origin */
  }
}

/**
 * Safari: WebKit gives an `about:blank` `<object>` or `<embed>` a window only
 * when it loads, so it's patched then. Before 18.4 no content script of its
 * own runs there; from 18.4 its own scripts install too, and this patch is
 * single over them. Chromium and Firefox run the extension's own scripts in
 * these frames from their creation.
 */
export function installPluginFramePatching(win: Window): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with the window as `this`
  const lengthGet = ObjectGetOwnPropertyDescriptor(win, "length")?.get;
  if (!lengthGet) return;
  const onLoad = (event: Event): void => {
    try {
      const target = eventTargetOf(event) as Node;
      const tag = nodeTypeOf(target) === 1 ? tagNameOf(target) : "";
      if (tag !== "OBJECT" && tag !== "EMBED") return;
      const count = nativeCall(lengthGet, win) as number;
      for (let i = 0; i < count; i++) {
        const frame = win[i];
        try {
          // Frames with a URL of their own run the scripts themselves.
          if (frame.location.protocol === "about:") patchIframeWindow(frame);
        } catch {
          // cross-origin
        }
      }
    } catch {
      // Not an element's load.
    }
  };
  const listen = (): void =>
    eventTargetAddEventListener(win.document, "load", onLoad, bareObject({ capture: true }));
  listen();
  // `document.write` after load erases it; add it back (`shared/document-open.ts`).
  if (win === window) afterDocumentOpen(listen);
}

/**
 * Firefox: when a frame (or an `<object>` / `<embed>`) loads, each same-origin
 * child frame of `win` is patched from here, which covers the document Firefox
 * shows in a frame whose XSLT transform failed. A document seen before is left
 * as it is (`realm-guard.ts`). `load` doesn't reach the window, so this listens
 * on the document, first, from `document_start`.
 */
export function installFrameLoadPatching(win: Window): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied with the window as `this`
  const lengthGet = ObjectGetOwnPropertyDescriptor(win, "length")?.get;
  if (!lengthGet) return;
  const onLoad = (event: Event): void => {
    try {
      const target = eventTargetOf(event) as Node;
      if (nodeTypeOf(target) !== 1) return;
      const tag = stringToLowerCase(tagNameOf(target));
      if (tag !== "iframe" && tag !== "frame" && tag !== "object" && tag !== "embed") return;
      if (tag === "iframe") {
        const own = contentWindowOf(target);
        if (own) patchWindowOf(own);
      }
      const count = nativeCall(lengthGet, win) as number;
      for (let i = 0; i < count; i++) patchWindowOf(win[i]);
    } catch {
      // Not an element's load.
    }
  };
  const listen = (): void =>
    eventTargetAddEventListener(win.document, "load", onLoad, bareObject({ capture: true }));
  listen();
  // `document.write` after load erases it; add it back (`shared/document-open.ts`).
  if (win === window) afterDocumentOpen(listen);
}

/** Patch windows opened from the top window. Called by index.ts. */
export function installWindowOpenPatching(): void {
  installWindowOpenOn(window, patchIframeWindow);
}

/**
 * Install contentWindow/contentDocument getter overrides on HTMLIFrameElement.prototype.
 * Called by index.ts during initialization.
 */
export function installIframePatching(): void {
  // Override HTMLIFrameElement.prototype.contentWindow getter to patch
  // the iframe's toString synchronously on first access.
  installFrameAccessors(HTMLIFrameElement.prototype, patchIframeWindow);
}

/**
 * Wrap `contentWindow` and `contentDocument` on one realm's
 * `HTMLIFrameElement.prototype` so reading either patches the frame's window
 * before the caller sees it. `contentDocument` reads `contentWindow` through
 * the patched getter first, so a script that only touches the document (to
 * borrow its `Function.prototype.toString`) is covered too.
 *
 * Installed through `installScrubbedAccessor`, which gives each getter the
 * native accessor shape: `name` "get contentWindow" and the engine's own
 * accessor toString (`function get contentWindow() { [native code] }` on V8,
 * no prefix on SpiderMonkey). Registering them by the bare property name made
 * them differ from native on V8 (finding F6 of the real-browser suite).
 */
function installFrameAccessors(proto: object, patch: (win: Window) => void): void {
  const cwDesc = ObjectGetOwnPropertyDescriptor(proto, "contentWindow");
  if (cwDesc?.get) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-bound via .call(this) inside the wrapper
    const origCWGet = cwDesc.get;
    installScrubbedAccessor(proto, "contentWindow", {
      get: function (this: HTMLIFrameElement): WindowProxy | null {
        const win = nativeCall(origCWGet, this) as WindowProxy | null;
        if (win) {
          try {
            patch(win);
          } catch {
            // Ignore cross-origin errors
          }
        }
        return win;
      },
    });
  }

  const cdDesc = ObjectGetOwnPropertyDescriptor(proto, "contentDocument");
  if (cdDesc?.get) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-bound via .call(this) inside the wrapper
    const origCDGet = cdDesc.get;
    installScrubbedAccessor(proto, "contentDocument", {
      get: function (this: HTMLIFrameElement): Document | null {
        // The native getter first, so a bad receiver fails with its own
        // message. Then patch, before the page has the document, through the
        // native `contentWindow` getter: the property may be the page's.
        const doc = nativeCall(origCDGet, this) as Document | null;
        const win = contentWindowOf(this);
        if (win) {
          try {
            patch(win);
          } catch {
            // Ignore cross-origin errors
          }
        }
        return doc;
      },
    });
  }
}
