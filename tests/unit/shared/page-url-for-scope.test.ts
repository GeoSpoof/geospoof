import { describe, expect, it } from "vitest";
import { computeEffectiveEnabled, pageUrlForScope } from "@/shared/utils/scope";

describe("pageUrlForScope", () => {
  it("judges a top-level about: window by the origin that made it", () => {
    expect(pageUrlForScope("about:blank", "https://a.example")).toBe("https://a.example/");
    expect(pageUrlForScope("about:blank?x", "http://127.0.0.1:8080")).toBe(
      "http://127.0.0.1:8080/"
    );
  });
  it("leaves an about: window alone without a site origin", () => {
    for (const origin of [
      undefined,
      "null",
      "moz-extension://abc",
      "https://a.example/path",
      "https://A.example",
    ]) {
      expect(pageUrlForScope("about:blank", origin), String(origin)).toBe("about:blank");
    }
  });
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
