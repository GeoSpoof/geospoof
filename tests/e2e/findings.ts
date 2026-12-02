/**
 * Differences from native Chromium that this suite found and that aren't
 * documented Known Limitations. Each is a real detection vector, recorded here
 * so the suite stays green while it's open and turns red the moment it's fixed
 * (the check asserts the difference is still there), at which point the entry
 * should be deleted.
 *
 * Keys are `"<realm>: <probe key>"`, as printed in a failing run. A shape key
 * not listed here must match native exactly.
 */

export interface Finding {
  summary: string;
  /** `"<realm label>": [probe keys]` that differ from native because of this finding. */
  shapeKeys: Record<string, string[]>;
}

const iframeOverrides = [
  "fn Function.prototype.toString",
  "fn Date",
  "fn Date.parse",
  "fn Date.prototype.getTimezoneOffset",
  "fn Date.prototype.getHours",
  "fn Date.prototype.setHours",
  "fn Date.prototype.toString",
  "fn Date.prototype.toTimeString",
  "fn Date.prototype.toLocaleString",
  "fn Date.prototype.toLocaleDateString",
  "fn Date.prototype.toLocaleTimeString",
  "fn Intl.DateTimeFormat",
  "fn Intl.DateTimeFormat.prototype.resolvedOptions",
  "fn Geolocation.prototype.getCurrentPosition",
  "fn Geolocation.prototype.watchPosition",
  "fn Geolocation.prototype.clearWatch",
  "fn GeolocationCoordinates.prototype.toJSON",
  "fn GeolocationPosition.prototype.toJSON",
  "fn Permissions.prototype.query",
  "fn RTCPeerConnection",
  "fn RTCPeerConnection.prototype.getStats",
  "fn Node.prototype.appendChild",
  "fn Node.prototype.insertBefore",
  "fn Node.prototype.replaceChild",
  "fn Element.prototype.append",
  "fn Element.prototype.prepend",
  "fn Element.prototype.replaceWith",
  "fn Element.prototype.insertAdjacentElement",
  "fn Element.prototype.insertAdjacentHTML",
  "fn Temporal.Now.timeZoneId",
  "fn Temporal.Now.plainDateTimeISO",
  "fn Temporal.Now.zonedDateTimeISO",
  "get HTMLIFrameElement.prototype.contentWindow",
  "get HTMLIFrameElement.prototype.contentDocument",
  "get Document.prototype.lastModified",
  "get GeolocationCoordinates.prototype.latitude",
  "get GeolocationCoordinates.prototype.accuracy",
];

const windowRealms = ["top", "sameOriginIframe", "cross-origin iframe"];
const inEveryWindow = (keys: string[]) =>
  Object.fromEntries(windowRealms.map((realm) => [realm, keys]));

export const FINDINGS: Record<string, Finding> = {
  F1: {
    summary:
      "Date constructor: `Date.prototype` is writable (native: non-writable), and the own keys are in a different order (`UTC` moves; in workers `parse` moves after `UTC`).",
    shapeKeys: {
      ...inEveryWindow(["fn Date", "own Date"]),
      "blob worker": ["Date"],
      "data worker": ["Date"],
    },
  },
  F2: {
    summary:
      "Intl.DateTimeFormat: `supportedLocalesOf` is enumerable (native: not), and `Intl.DateTimeFormat.prototype.constructor` is still the native constructor, so it isn't `Intl.DateTimeFormat`.",
    shapeKeys: inEveryWindow(["fn Intl.DateTimeFormat", "own Intl.DateTimeFormat", "brand"]),
  },
  F3: {
    summary:
      "RTCPeerConnection: the `class extends` wrapper has none of the native own statics (`generateCertificate`, …) and its `prototype` has only `constructor`, so `Object.getOwnPropertyNames(RTCPeerConnection.prototype)` returns one name instead of 46; its [[Prototype]] is the native class.",
    shapeKeys: inEveryWindow([
      "fn RTCPeerConnection",
      "own RTCPeerConnection",
      "own RTCPeerConnection.prototype",
    ]),
  },
  F4: {
    summary:
      "RTCPeerConnection.prototype.getStats is an async function: `Object.getPrototypeOf(getStats)` is AsyncFunction.prototype, not Function.prototype.",
    shapeKeys: inEveryWindow(["fn RTCPeerConnection.prototype.getStats"]),
  },
  F5: {
    summary:
      "Worker and SharedWorker wrappers have Function.prototype as [[Prototype]]; native constructors inherit from EventTarget.",
    shapeKeys: { top: ["fn Worker", "fn SharedWorker"] },
  },
  F6: {
    summary:
      'HTMLIFrameElement.prototype.contentWindow/contentDocument getters: `name` is "contentWindow" and toString is "function contentWindow() { [native code] }"; native is "get contentWindow".',
    shapeKeys: {
      top: [
        "get HTMLIFrameElement.prototype.contentWindow",
        "get HTMLIFrameElement.prototype.contentDocument",
      ],
    },
  },
  F7: {
    summary:
      "Same-origin iframe: every override installed in the iframe is a function from the top realm, so `Object.getPrototypeOf(f) !== iframe.contentWindow.Function.prototype` and `f.toString !== iframe.contentWindow.Function.prototype.toString`.",
    shapeKeys: { sameOriginIframe: iframeOverrides },
  },
  F8: {
    summary:
      "Same-origin iframe: `iframe.contentWindow.Worker` isn't wrapped, so an inline (blob: or data:) worker started from the iframe's realm reports the real time zone: the iframe patcher doesn't wrap `iframe.contentWindow.Worker`. Recorded as a finding in docs/API.md (Known Limitations #1).",
    shapeKeys: {},
  },
};

/** The finding ids whose shape keys include `"<realm>: <key>"`. */
export function findingsFor(realm: string, key: string): string[] {
  return Object.entries(FINDINGS)
    .filter(([, f]) => f.shapeKeys[realm]?.includes(key))
    .map(([id]) => id);
}
