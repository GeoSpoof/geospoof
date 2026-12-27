/** A `blob:` page with an opaque origin names no site. */
import { describe, expect, test } from "vitest";
import { computeEffectiveEnabled } from "@/shared/utils/scope";
import type { ScopeMode } from "@/shared/types/settings";

describe("a blob: page with an opaque origin", () => {
  const enabled = (scopeMode: ScopeMode, masterEnabled = true): boolean =>
    computeEffectiveEnabled({
      masterEnabled,
      scopeMode,
      allowlist: ["example.com"],
      denylist: ["example.com"],
      topLevelUrl: "blob:null/0b6f1a3e",
      isRestricted: () => false,
    });

  test("is protected unless only listed sites are", () => {
    expect(enabled("all")).toBe(true);
    expect(enabled("denylist")).toBe(true);
    expect(enabled("allowlist")).toBe(false);
  });

  test("follows the master switch", () => {
    expect(enabled("all", false)).toBe(false);
  });
});
