/**
 * Early seeds on Safari: registered from the background spawn and every save,
 * in the shapes WebKit accepts and reports. A seed may be absent but must
 * never be wrong.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import type { Settings } from "@/shared/types/settings";
import { TOKYO, TOKYO_NAME, TOKYO_TZ } from "../helpers/site-locations";
import { flush } from "../helpers/cadence";
import { bootSafari, installNative, settingsWith } from "./helpers";

interface Registered {
  id: string;
  [key: string]: unknown;
}

const scripting = () => browser.scripting as unknown as Record<string, unknown>;
let saved: Record<string, unknown>;
let registered: Registered[];
let registrations: number;

/** `scripting` as WebKit answers it: `world` comes back in lower case. */
beforeEach(() => {
  saved = { ...scripting() };
  registered = [];
  registrations = 0;
  Object.assign(scripting(), {
    registerContentScripts: vi.fn((scripts: Registered[]) => {
      registrations += 1;
      registered.push(...scripts.map((s) => ({ ...s })));
      return Promise.resolve();
    }),
    updateContentScripts: vi.fn((changes: Registered[]) => {
      for (const change of changes) {
        Object.assign(
          registered.find((s) => s.id === change.id)!,
          change
        );
      }
      return Promise.resolve();
    }),
    unregisterContentScripts: vi.fn((filter: { ids: string[] }) => {
      registered = registered.filter((s) => !filter.ids.includes(s.id));
      return Promise.resolve();
    }),
    getRegisteredContentScripts: vi.fn(() =>
      Promise.resolve(
        registered.map((s) => ({ ...s, world: (s.world as string | undefined)?.toLowerCase() }))
      )
    ),
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const key of Object.keys(scripting())) delete scripting()[key];
  Object.assign(scripting(), saved);
});

const tokyo = (overrides: Partial<Settings> = {}): Settings =>
  settingsWith({
    location: TOKYO,
    timezone: TOKYO_TZ,
    locationName: TOKYO_NAME,
    locationPrecision: { mode: "exact" },
    ...overrides,
  });

const seeds = () => registered.filter((s) => s.id.startsWith("gs-seed-"));

describe("early seeds on Safari", () => {
  test("a background spawn registers them, with matchOriginAsFallback", async () => {
    installNative();
    await bootSafari(tokyo());
    await flush();
    expect(seeds()).toHaveLength(1);
    expect(seeds()[0]).toMatchObject({
      js: ["content/seed/scope-any.js", "content/seed/tz/Asia/Tokyo.js"],
      matches: ["http://*/*", "https://*/*"],
      allFrames: true,
      runAt: "document_start",
      world: "ISOLATED",
    });
    // So they run in srcdoc and opaque frames, as both manifest scripts do.
    expect(seeds()[0]).toHaveProperty("matchOriginAsFallback", true);
  });

  test("a later spawn leaves matching seeds alone", async () => {
    installNative();
    await bootSafari(tokyo());
    await flush();
    await bootSafari(tokyo());
    await flush();
    expect(registrations).toBe(1);
    expect(scripting().unregisterContentScripts).not.toHaveBeenCalled();
  });

  test("before 18.4, which ignores the key and doesn't report it, a later spawn leaves them alone", async () => {
    const report = scripting().getRegisteredContentScripts as () => Promise<Registered[]>;
    scripting().getRegisteredContentScripts = vi.fn(async () =>
      (await report()).map(({ matchOriginAsFallback: _ignored, ...rest }) => rest)
    );
    installNative();
    await bootSafari(tokyo());
    await flush();
    await bootSafari(tokyo());
    await flush();
    expect(registrations).toBe(1);
    expect(scripting().unregisterContentScripts).not.toHaveBeenCalled();
  });

  test("with a Reported Language, the zone is still seeded", async () => {
    installNative();
    await bootSafari(tokyo({ localeSpoofing: { mode: "match" } }));
    await flush();
    expect(seeds()[0]?.js).toEqual([
      "content/seed/scope-any.js",
      "content/seed/tz/Asia/Tokyo.js",
      "content/seed/locale/ja-JP.js",
    ]);
  });

  test("without Pro, Filters are ignored, as on the async path", async () => {
    installNative();
    await bootSafari(
      tokyo({ scopeMode: "allowlist", allowlist: ["example.com"], proFeaturesBlocked: true })
    );
    await flush();
    expect(seeds()[0]).toMatchObject({
      js: ["content/seed/scope-any.js", "content/seed/tz/Asia/Tokyo.js"],
      matches: ["http://*/*", "https://*/*"],
    });
  });

  test("protection turned off in the app removes them", async () => {
    let pending: Record<string, unknown> | null = null;
    installNative((m) => (m.type === "GET_PENDING_SETTINGS" ? { pending } : undefined));
    await bootSafari(tokyo());
    await flush();
    expect(seeds()).toHaveLength(1);

    pending = { updatedAt: Date.now() / 1000 + 60, enabled: false };
    await bootSafari(tokyo());
    await flush();
    expect(seeds()).toEqual([]);
  });
});
