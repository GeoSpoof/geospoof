import { describe, expect, it } from "vitest";
import { computeEffectiveEnabled, pageUrlForScope } from "@/shared/utils/scope";

describe("pageUrlForScope", () => {
  it("judges a site's blob: page by that site", () => {
    expect(pageUrlForScope("blob:https://a.example/0b1c")).toBe("https://a.example/");
    expect(pageUrlForScope("blob:http://127.0.0.1:8080/0b1c")).toBe("http://127.0.0.1:8080/");
  });

  it("leaves everything else alone", () => {
    for (const url of [
      "https://a.example/x",
      "blob:null/0b1c",
      "blob:moz-extension://abc/0b1c",
      "data:text/html,x",
      "about:blank",
    ]) {
      expect(pageUrlForScope(url)).toBe(url);
    }
  });

  it("applies the site's filters to its blob: page", () => {
    const enabled = (topLevelUrl: string) =>
      computeEffectiveEnabled({
        masterEnabled: true,
        scopeMode: "denylist",
        allowlist: [],
        denylist: ["a.example"],
        topLevelUrl,
        isRestricted: () => false,
      });
    expect(enabled("blob:https://a.example/0b1c")).toBe(false);
    expect(enabled("blob:https://b.example/0b1c")).toBe(true);
  });
});
