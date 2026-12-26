/**
 * Firefox with `geo.enabled=false` has no `navigator.geolocation` (issue #312).
 *
 * Reading through it at module load threw, so the whole injected script never
 * ran and no timezone or WebRTC protection was installed. jsdom has no
 * geolocation either, which is that browser; the other tests polyfill it.
 *
 * With the API absent, nothing geolocation-related may be overridden: not the
 * methods, and not `permissions.query`, which must not claim "granted" for an
 * API that isn't there.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

const nativeQuery = vi.fn(() => Promise.resolve({ state: "prompt" } as PermissionStatus));
let nativeGetCurrentPosition: () => void;

class FakePermissions {}
class FakeGeolocation {}

beforeEach(() => {
  vi.resetModules();
  nativeQuery.mockClear();
  nativeGetCurrentPosition = () => undefined;
  Object.assign(FakePermissions.prototype, { query: nativeQuery });
  Object.assign(FakeGeolocation.prototype, { getCurrentPosition: nativeGetCurrentPosition });
  // Firefox keeps the `Geolocation` interface when the pref is off.
  vi.stubGlobal("Geolocation", FakeGeolocation);
  vi.stubGlobal("Permissions", FakePermissions);
  Object.defineProperty(navigator, "permissions", {
    value: new FakePermissions(),
    configurable: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "permissions");
});

describe("no geolocation API", () => {
  test("the injected state module loads", async () => {
    expect("geolocation" in navigator).toBe(false);
    const state = await import("@/content/injected/state");
    expect(state.geolocationOriginals).toBeNull();
  });

  test("the geolocation override installs nothing and adds no API", async () => {
    const { installGeolocationOverrides } = await import("@/content/injected/geolocation");
    expect(() => installGeolocationOverrides()).not.toThrow();
    expect(
      Object.getOwnPropertyDescriptor(FakeGeolocation.prototype, "getCurrentPosition")?.value
    ).toBe(nativeGetCurrentPosition);
    expect("geolocation" in navigator).toBe(false);
  });

  test("permissions.query keeps the browser's own answer", async () => {
    const { installPermissionsOverride } = await import("@/content/injected/permissions");
    installPermissionsOverride();
    expect(Object.getOwnPropertyDescriptor(FakePermissions.prototype, "query")?.value).toBe(
      nativeQuery
    );
  });

  test("the whole injected script runs", async () => {
    await expect(import("@/content/injected/index")).resolves.toBeDefined();
  });
});
