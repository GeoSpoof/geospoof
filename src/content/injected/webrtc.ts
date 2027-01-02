/**
 * WebRTC IP-leak protection (content-script layer).
 *
 * The extension's background script sets
 * `browser.privacy.network.webRTCIPHandlingPolicy` to
 * `"disable_non_proxied_udp"` when WebRTC Protection is enabled.
 * That's the "official" path. But it has real gaps:
 *
 *   - Firefox only honours the policy when a proxy is actively
 *     configured. Without a proxy, srflx candidates still leak the
 *     real public IP (verified in the verification-dashboard WebRTC
 *     battery on a fresh Firefox 150 profile).
 *   - Safari doesn't expose `browser.privacy` at all, so the
 *     background-script call throws silently and no protection
 *     ever activates.
 *
 * This module closes both gaps by wrapping `RTCPeerConnection` at
 * the content-script level. When `webrtcProtectionEnabled` is true:
 *
 *   - The constructor builds a connection that can never gather
 *     any candidates. We do this by forcing `iceTransportPolicy:
 *     "relay"` AND dropping the `iceServers` list so there's no
 *     TURN server — the browser's ICE agent has no way to produce
 *     any candidate type (host, srflx, or relay) and gathering
 *     settles immediately with an empty candidate set.
 *   - `setConfiguration()` is wrapped to apply the same rules, or a
 *     page could undo them on a connection it already holds.
 *   - `getStats()` is wrapped to strip the `address` / `ip` /
 *     `relatedAddress` fields from every `local-candidate` report.
 *     The candidate-emission path is already neutered by the above
 *     but the stats surface is a separate reach that some detection
 *     scripts use as a backup; a belt-and-suspenders scrub here
 *     guarantees the leak is closed at every reported surface.
 *
 * When `webrtcProtectionEnabled` is false we pass through to the
 * real constructor with zero modifications — Chromium's strict
 * implementation of `disable_non_proxied_udp` still works at the
 * browser layer there, and a user with protection off expects
 * native WebRTC behaviour.
 *
 * ### Toggle semantics
 *
 * The flag is read lazily on every `new RTCPeerConnection(...)` and
 * on every `getStats()` call. Flipping the toggle in the popup
 * therefore takes effect for the NEXT peer connection a page
 * creates — existing live connections keep whatever behaviour they
 * started with. This matches how the browser-level policy flip
 * behaves too (existing connections are unaffected), so there's no
 * behaviour change at the boundary.
 *
 * ### Brand check preservation
 *
 * Pages commonly check `pc instanceof RTCPeerConnection` or
 * `Object.prototype.toString.call(pc) === "[object RTCPeerConnection]"`.
 * Our wrapper's `prototype` is the real `RTCPeerConnection.prototype`
 * object (see `mirrorConstructorShape`), and the wrapped instance is still
 * a true RTCPeerConnection underneath — we just pre-process the
 * config before forwarding to the native constructor and post-
 * process the stats on the way out. All brand checks continue to
 * return the right answer.
 *
 * ### Iframe patching
 *
 * Same-origin iframes have their own `window.RTCPeerConnection` —
 * a page can call `iframe.contentWindow.RTCPeerConnection(...)` to
 * bypass any override installed only on the top-level window. We
 * install the wrapper in each iframe realm via the existing
 * `iframe-patching.ts` cascade (new section added there so the
 * override travels with the cascade's usual coverage).
 */

import {
  NativeObject,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  arraySlice,
  weakMapHas,
  nativeApply,
  nativeConstruct,
  objectHasOwnProperty,
  promiseThen,
  rtcStatsForEach,
  argAt,
} from "@/shared/intrinsics";
import { OriginalRTCPeerConnection, webrtcProtectionEnabled, overrideRegistry } from "./state";
import {
  registerOverride,
  disguiseAsNative,
  installOverride,
  mirrorConstructorShape,
  stripExtensionFramesFromStack,
} from "./function-masking";
import { createLogger } from "@/shared/utils/debug-logger";

const logger = createLogger("INJ");

/**
 * Sanitize an `RTCConfiguration` so the resulting connection cannot
 * gather any candidate type.
 *
 * - `iceServers` absent (its default is an empty list) — no STUN means
 *   no srflx, no TURN means no relay.
 * - `iceTransportPolicy: "relay"` — forces the browser to only
 *   consider relay candidates; combined with no TURN server, nothing
 *   to relay through → zero candidates emitted.
 *
 * Both are own data properties of a fresh object whose prototype is the
 * page's dictionary (or null when there is none), so the browser reads
 * every other member (bundlePolicy, rtcpMuxPolicy, certificates, …) from
 * the page's object as it would natively, inherited members included,
 * while the two protection members never reach the page's object or any
 * prototype it can change. `iceServers: undefined` is an absent member,
 * so no page iterator runs for it either.
 *
 * The browser reads the inherited members with the copy as `this`, so a
 * page getter receives the copy. The two protection members are therefore
 * non-writable and non-configurable: nothing the page runs during the
 * conversion can assign or redefine them.
 */
function buildBlockingConfig(original: unknown): RTCConfiguration {
  // `== null` on purpose: it also matches `document.all`, whose typeof is
  // "undefined" but which isn't `=== undefined`. Treated as absent, it adds
  // no page object to the copy's prototype chain.
  const prototype: object | null = original == null ? null : (NativeObject(original) as object);
  const blocked = ObjectCreate(prototype) as RTCConfiguration;
  // The captured ObjectDefineProperty reads only the descriptor's own fields,
  // so a `get` or `set` the page puts on Object.prototype isn't part of it.
  ObjectDefineProperty(blocked, "iceServers", {
    value: undefined,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  ObjectDefineProperty(blocked, "iceTransportPolicy", {
    value: "relay",
    writable: false,
    enumerable: true,
    configurable: false,
  });
  return blocked;
}

/**
 * Whether WebIDL converts `value` to a dictionary: `undefined`, `null`,
 * an object or a function. Anything else goes to the native unchanged,
 * which throws its own TypeError for it.
 */
function isDictionary(value: unknown): boolean {
  // `== null` covers `document.all` too (see buildBlockingConfig), so it is
  // protected whatever minifies this file.
  return value == null || typeof value === "object" || typeof value === "function";
}

/**
 * Strip the address fields from `local-candidate` reports returned
 * by `pc.getStats()`. The underlying stats report comes back as a
 * `Map`-like object; we copy every entry through, rewriting only
 * the local-candidate entries. Everything else is returned verbatim.
 *
 * The returned value is the original `RTCStatsReport` with mutated
 * entries — we mutate in place rather than synthesising a new
 * `RTCStatsReport` because its constructor is not exposed to
 * content contexts and a plain `Map` would fail any instanceof
 * check the page performs.
 */
function scrubLocalCandidateAddresses(report: RTCStatsReport): RTCStatsReport {
  rtcStatsForEach(report, (entry) => {
    if (!entry || typeof entry !== "object") return;
    const e = entry as unknown as {
      type?: string;
      address?: unknown;
      ip?: unknown;
      relatedAddress?: unknown;
      port?: unknown;
    };
    if (e.type !== "local-candidate") return;
    try {
      // Clear both the current-spec field (`address`) and the legacy
      // Chromium/Firefox field (`ip`). `relatedAddress` can also
      // carry the raw address for reflexive candidates, so strip
      // that too. Leave port alone — port is fingerprint noise but
      // not a geolocation signal.
      // Own fields only: an absent one would be looked up, and written, on
      // the prototype chain.
      if (objectHasOwnProperty(e, "address")) e.address = undefined;
      if (objectHasOwnProperty(e, "ip")) e.ip = undefined;
      if (objectHasOwnProperty(e, "relatedAddress")) e.relatedAddress = undefined;
    } catch {
      // Some engines freeze stat entries — if the write throws,
      // fall through. The outer candidate emission was already
      // blocked by `buildBlockingConfig`, so this is just
      // defence-in-depth.
    }
  });
  return report;
}

/**
 * Build a wrapped `RTCPeerConnection` constructor.
 *
 * The wrapper:
 *   1. Reads `webrtcProtectionEnabled` lazily on each `new` call.
 *      Protection off → behaves identically to native.
 *   2. Passes through `setLocalDescription` / `createOffer` /
 *      `createAnswer` / `addIceCandidate` etc. — the native
 *      methods live on the native prototype the wrapper shares,
 *      so we don't need to re-declare them.
 *   3. Wraps `getStats` on the prototype so the scrubbing applies
 *      to every protected instance without needing to shim each
 *      instance at construction time.
 *
 * Exported as a factory because `iframe-patching.ts` needs to
 * build a version that points at an iframe realm's own
 * `RTCPeerConnection`, not the top-level one.
 */
export function buildRTCPeerConnectionWrapper(
  NativeCtor: typeof RTCPeerConnection
): typeof RTCPeerConnection {
  // A plain `function` constructor rather than `class X extends NativeCtor`.
  // A subclass has none of the native statics (`generateCertificate`, …), a
  // `prototype` object of its own holding only `constructor`, and the native
  // class as its [[Prototype]]; a class also can't be called without `new`
  // the way the native throws for it. Finding F3 of the real-browser suite.
  // This function instead shares the native's `prototype` object, statics and
  // [[Prototype]] (mirrorConstructorShape below) and constructs through
  // `Reflect.construct(NativeCtor, …, new.target)`, so instances (and
  // instances of a page's own subclass) are true RTCPeerConnections.
  const NativeFn = NativeCtor as unknown as new (...a: unknown[]) => RTCPeerConnection;
  const WrappedRTCPeerConnection = function RTCPeerConnection(
    this: unknown,
    ...args: unknown[]
  ): RTCPeerConnection {
    try {
      if (new.target === undefined) {
        // Called without `new`: let the native throw its own TypeError.
        return nativeApply(
          NativeCtor as unknown as (...a: unknown[]) => RTCPeerConnection,
          this,
          args
        );
      }
      let ctorArgs = args;
      const first = argAt(args, 0);
      if (webrtcProtectionEnabled && isDictionary(first)) {
        const configuration = first;
        const blocked = buildBlockingConfig(configuration);
        logger.debug(
          "[webrtc] RTCPeerConnection constructed with protection active — ICE gathering will produce zero candidates",
          {
            originalConfig: configuration,
            blockedConfig: blocked,
          }
        );
        if (args.length > 1) {
          ctorArgs = arraySlice(args);
          ctorArgs[0] = blocked;
        } else {
          ctorArgs = [blocked];
        }
      }
      return nativeConstruct(NativeFn, ctorArgs, new.target as unknown as typeof NativeFn);
    } catch (err) {
      // A config the native constructor rejects (e.g. a non-object argument)
      // throws through this frame, which lives in the injected script. Scrub
      // our frames before the error reaches the page.
      stripExtensionFramesFromStack(err);
      throw err;
    }
  } as unknown as typeof RTCPeerConnection;

  // Disguise the wrapper as `function RTCPeerConnection() { [native code] }`.
  registerOverride(
    WrappedRTCPeerConnection as unknown as (...args: unknown[]) => unknown,
    "RTCPeerConnection"
  );
  disguiseAsNative(
    WrappedRTCPeerConnection as unknown as (...args: unknown[]) => unknown,
    "RTCPeerConnection",
    NativeCtor.length
  );
  mirrorConstructorShape(
    WrappedRTCPeerConnection as unknown as (...args: unknown[]) => unknown,
    NativeCtor as unknown as (...args: unknown[]) => unknown
  );

  return WrappedRTCPeerConnection;
}

function installRTCSetConfigurationOverride(proto: RTCPeerConnection): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-applied with the caller's `this` inside the wrapper
  const originalSetConfiguration = proto.setConfiguration;
  if (typeof originalSetConfiguration !== "function") return;
  installOverride(
    proto,
    "setConfiguration",
    function (this: RTCPeerConnection, ...args: unknown[]): unknown {
      const configuration = argAt(args, 0);
      // With no argument too: the default policy is "all". Anything else that
      // isn't a dictionary goes to the native, which throws for it.
      return nativeApply(
        originalSetConfiguration,
        this,
        webrtcProtectionEnabled && isDictionary(configuration)
          ? [buildBlockingConfig(configuration)]
          : (args as [])
      ) as unknown;
    }
  );
}

/**
 * Wrap `setConfiguration` and `getStats` on a given
 * `RTCPeerConnection.prototype`: the first so protection can't be undone, the
 * second so local-candidate addresses are scrubbed when protection is on.
 *
 * Installed as a prototype-level override: every instance (even
 * those constructed through an un-wrapped reference a page might
 * have cached before our wrapper was installed) picks this up
 * automatically. No `hasOwn` branching needed — `pc.getStats`
 * resolves to this override via the prototype chain.
 *
 * Exported so `iframe-patching.ts` can install it on each iframe
 * realm's prototype.
 */
export function installRTCPrototypeOverrides(proto: RTCPeerConnection): void {
  installRTCSetConfigurationOverride(proto);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- intentional: re-applied with the caller's `this` inside the wrapper
  const originalGetStats = proto.getStats;
  if (typeof originalGetStats !== "function") return;

  // A plain function returning the native promise, not an `async function`:
  // an async function's [[Prototype]] is AsyncFunction.prototype, which no
  // native method has (finding F4 of the real-browser suite). installOverride
  // routes it through stripConstruct, whose wrapper scrubs our frames from a
  // rejection (a foreign `this` rejects rather than throws), mirrors the
  // native descriptor flags and registers it for toString masking.
  installOverride(
    proto,
    "getStats",
    function (this: RTCPeerConnection, ...args: unknown[]): Promise<RTCStatsReport> {
      const pending = nativeApply(originalGetStats, this, args) as Promise<RTCStatsReport>;
      return promiseThen(pending, (report) =>
        webrtcProtectionEnabled ? scrubLocalCandidateAddresses(report) : report
      );
    }
  );
}

/**
 * Swap a realm's `RTCPeerConnection` global for the wrapper, and its
 * `webkitRTCPeerConnection` alias too when that is the same native function
 * (Chromium: `webkitRTCPeerConnection === RTCPeerConnection`). Leaving the alias
 * native would let `new webkitRTCPeerConnection()` gather candidates with
 * protection on, and would make the two names differ. Each global keeps its
 * own descriptor flags. Defensive try/catch in case a page has already frozen
 * `window`: if we can't install, behaviour is identical to not being installed.
 *
 * Exported so `iframe-patching.ts` installs it the same way in each realm.
 */
export function installRTCPeerConnectionGlobal(
  target: object,
  NativeCtor: typeof RTCPeerConnection,
  Wrapped: typeof RTCPeerConnection
): void {
  for (
    let index = 0, list = ["RTCPeerConnection", "webkitRTCPeerConnection"];
    index < list.length;
    index++
  ) {
    const name = list[index];

    try {
      const desc = ObjectGetOwnPropertyDescriptor(target, name);
      if (name !== "RTCPeerConnection" && desc?.value !== NativeCtor) continue;
      ObjectDefineProperty(target, name, {
        value: Wrapped,
        configurable: desc?.configurable ?? true,
        enumerable: desc?.enumerable ?? false,
        writable: desc?.writable ?? true,
      });
      logger.debug(`[webrtc] ${name} wrapper installed`);
    } catch (err) {
      logger.warn(`[webrtc] failed to swap ${name}, leaving native in place:`, err);
    }
  }
}

/**
 * Install the WebRTC overrides on the top-level window.
 *
 * Called from `src/content/injected/index.ts` during initialization.
 * Safely no-ops when `RTCPeerConnection` is not exposed in this
 * runtime (e.g. old mobile browsers).
 */
export function installWebRTCOverride(): void {
  if (!OriginalRTCPeerConnection) {
    logger.debug("[webrtc] RTCPeerConnection not available — skipping override");
    return;
  }

  // Install the prototype wrappers first. Any
  // instance created before or after the wrapper swap picks this
  // up via the prototype chain.
  installRTCPrototypeOverrides(OriginalRTCPeerConnection.prototype);

  const Wrapped = buildRTCPeerConnectionWrapper(OriginalRTCPeerConnection);

  installRTCPeerConnectionGlobal(globalThis, OriginalRTCPeerConnection, Wrapped);

  // Register the original class so toString on the original (if a
  // page cached a reference pre-install) still reports native-
  // looking text. The wrapped class is already registered in
  // `buildRTCPeerConnectionWrapper`.
  if (
    !weakMapHas(
      overrideRegistry,
      OriginalRTCPeerConnection as unknown as (...a: unknown[]) => unknown
    )
  ) {
    registerOverride(
      OriginalRTCPeerConnection as unknown as (...args: unknown[]) => unknown,
      "RTCPeerConnection"
    );
  }
}
