/**
 * Instant locale protection via the Firefox packaged early files.
 * Feature: locale-spoofing — Requirements 6.1, 5.2
 *
 * The locale surfaces have to ride the same mechanism as the timezone ones, or
 * they lag by a settings round-trip and a page reading early would catch a
 * spoofed timezone next to the user's real language. That is both a leak and an
 * internal inconsistency, so it's worse than either surface being unspoofed.
 *
 * This file covers which locale file the background registers;
 * `early-values.test.ts` covers the page applying it.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { validateLocaleData } from "@/content/injected/locale-helpers";
import { installScriptingMock, registeredValues } from "../../helpers/cadence";

describe("validateLocaleData (the real validator the bootstrap uses)", () => {
  test("accepts a well-formed payload", () => {
    expect(validateLocaleData({ tag: "fr-FR", languages: ["fr-FR", "fr"] })).toBe(true);
    expect(validateLocaleData({ tag: "ja", languages: ["ja"] })).toBe(true);
  });

  test("rejects a payload whose language list contradicts the tag", () => {
    // This is the invariant that matters most: every consumer assumes
    // languages[0] === tag, so navigator.language and navigator.languages can
    // never disagree. A payload violating it must be dropped, not applied.
    expect(validateLocaleData({ tag: "fr-FR", languages: ["en-US", "en"] })).toBe(false);
    expect(validateLocaleData({ tag: "fr-FR", languages: ["fr"] })).toBe(false);
  });

  test("rejects malformed or truncated payloads", () => {
    for (const bad of [
      undefined,
      null,
      {},
      "fr-FR",
      { tag: "fr-FR" },
      { languages: ["fr-FR"] },
      { tag: "", languages: [""] },
      { tag: "fr-FR", languages: [] },
      { tag: "fr-FR", languages: "fr-FR" },
      { tag: 42, languages: ["fr-FR"] },
      { tag: "fr-FR", languages: ["fr-FR", 7] },
    ]) {
      expect(validateLocaleData(bad), JSON.stringify(bad) ?? "undefined").toBe(false);
    }
  });
});

describe("the background registers the resolved locale's file", () => {
  let scripting: ReturnType<typeof installScriptingMock>;

  beforeEach(() => {
    vi.resetModules();
    scripting = installScriptingMock();
  });

  afterEach(() => {
    scripting.restore();
  });

  /** The locale tag of the file in the main script, if there is one. */
  function registeredLocale(): string | undefined {
    expect(scripting.register, "no bootstrap script was registered").toHaveBeenCalled();
    const [batch] = scripting.register.mock.calls[0] as [Array<{ js: string[] }>];
    return registeredValues(batch[0]).locale;
  }

  const BASE = {
    enabled: true,
    location: { latitude: 48.8566, longitude: 2.3522, accuracy: 42 },
    timezone: { identifier: "Europe/Paris", offset: -60, dstOffset: 60 },
    locationName: null,
    webrtcProtection: false,
    preserveGeolocationPrompt: false,
    earlyProtection: true,
    onboardingCompleted: true,
    version: "1.2",
    lastUpdated: Date.now(),
    vpnSyncEnabled: false,
    debuggerModeEnabled: false,
    autoSyncBlocked: false,
    proFeaturesBlocked: false,
    debugLogging: false,
    verbosityLevel: "INFO",
    theme: "system" as const,
    uiLanguage: "",
    favorites: [],
    scopeMode: "all" as const,
    allowlist: [],
    denylist: [],
    accuracySetting: { mode: "auto" as const },
    accuracySeed: 777,
    locationPrecision: { mode: "exact" as const },
    precisionSeed: 123456789,
    precisionCadence: "never" as const,
    siteLocations: [],
  };

  test("a custom locale has its file, so it applies before the page's first script", async () => {
    const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
    await updateBootstrapRegistration({
      ...BASE,
      localeSpoofing: { mode: "custom", locale: "fr-FR" },
    });
    expect(registeredLocale()).toBe("fr-FR");
  });

  test("match mode registers the locale derived from the spoofed timezone", async () => {
    const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
    await updateBootstrapRegistration({ ...BASE, localeSpoofing: { mode: "match" } });
    // Europe/Paris -> FR -> fr-FR
    expect(registeredLocale()).toBe("fr-FR");
  });

  test("off mode registers no locale file", async () => {
    const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
    await updateBootstrapRegistration({ ...BASE, localeSpoofing: { mode: "off" } });
    expect(registeredLocale()).toBeUndefined();
  });

  test("a typed tag with no packaged file is left to the async path", async () => {
    const { updateBootstrapRegistration } = await import("@/background/bootstrap-register");
    await updateBootstrapRegistration({
      ...BASE,
      localeSpoofing: { mode: "custom", locale: "cy-GB" },
    });
    expect(registeredLocale()).toBeUndefined();
  });
});

describe("page-side wiring guards", () => {
  // Structural guards on the page side of the locale value.
  test("bootstrap.ts consumes the inlined locale", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("src/content/injected/bootstrap.ts", "utf8");
    expect(src).toContain("validateLocaleData");
    expect(src).toContain("setLocaleData");
    // It must read the field off the payload, not just import the helpers.
    expect(src).toMatch(/locale\?:\s*unknown/);
  });

  test("validateLocaleData lives in a neutral module to avoid an import cycle", async () => {
    // bootstrap.ts needs the validator; it must not pull in the overrides.
    const fs = await import("node:fs");
    const helpers = fs.readFileSync("src/content/injected/locale-helpers.ts", "utf8");
    expect(helpers).toContain("export function validateLocaleData");
    // The helper module must not import the override module back.
    expect(helpers).not.toContain("./locale-overrides");
    expect(helpers).not.toContain("./bootstrap");
  });
});
