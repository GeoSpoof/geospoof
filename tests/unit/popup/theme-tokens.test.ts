/**
 * Theme tokens in assets/popup.css.
 *
 * Dark theme: secondary text needs its own tier
 * (not --text) that stays readable on every dark surface it sits on, and count
 * chips need a fill that differs from the card behind them. The tokens are
 * defined twice, for the system preference and for the explicit Dark theme,
 * and the two blocks must agree.
 *
 * Contrast (WCAG 1.4.3 and 1.4.11, in both themes): brand text, fills under
 * white text, focus rings, secondary text, field edges, the toggle track and the
 * favorite star each meet their minimum on the surfaces they sit on.
 */
import { describe, test, expect } from "vitest";
import { readFileSync } from "node:fs";

const CSS = readFileSync("assets/popup.css", "utf8");

/** The custom properties declared in the rule whose selector `selector` ends with. */
function tokens(selector: RegExp): Record<string, string> {
  const match = selector.exec(CSS);
  if (!match) throw new Error(`${String(selector)} not found`);
  const open = CSS.indexOf("{", match.index + match[0].length);
  const body = CSS.slice(open + 1, CSS.indexOf("}", open)).replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

/** WCAG 2.x contrast ratio between two #rgb / #rrggbb colors. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    let h = hex.replace("#", "");
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    const [r, g, bl] = [0, 2, 4].map((i) => {
      const c = parseInt(h.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SYSTEM_DARK = tokens(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root/);
const EXPLICIT_DARK = tokens(/^body\.theme-dark/m);
/** Every dark background secondary text sits on: --surface, --bg/--surface-alt, chips and hover fills. */
const DARK_SURFACES = ["#23222b", "#2b2a33", "#3b3a41"];

describe("dark theme tokens", () => {
  test.each([
    ["system preference", SYSTEM_DARK],
    ["explicit Dark theme", EXPLICIT_DARK],
  ])("%s: muted text is its own tier and chips have a fill", (_label, t) => {
    expect(t["--text-muted"]).toBeDefined();
    expect(t["--text-muted"]).not.toBe(t["--text"]);
    expect(t["--badge-bg"]).toBeDefined();
    expect(t["--badge-bg"]).not.toBe(t["--surface"]);
    expect(t["--badge-bg"]).not.toBe(t["--bg"]);
  });

  test("both dark blocks define the same muted text and chip fill", () => {
    expect(EXPLICIT_DARK["--text-muted"]).toBe(SYSTEM_DARK["--text-muted"]);
    expect(EXPLICIT_DARK["--badge-bg"]).toBe(SYSTEM_DARK["--badge-bg"]);
  });

  test.each(DARK_SURFACES)("muted text keeps at least 4.5:1 on %s", (surface) => {
    expect(contrast(SYSTEM_DARK["--text-muted"], surface)).toBeGreaterThanOrEqual(4.5);
  });

  test("the surfaces checked are the dark tokens themselves", () => {
    expect(SYSTEM_DARK["--surface"]).toBe(DARK_SURFACES[0]);
    expect(SYSTEM_DARK["--bg"]).toBe(DARK_SURFACES[1]);
    expect(SYSTEM_DARK["--badge-bg"]).toBe(DARK_SURFACES[2]);
  });

  test("the contrast helper matches known WCAG values", () => {
    expect(contrast("#ffffff", "#000000")).toBeCloseTo(21, 5);
    expect(contrast("#666666", "#ffffff")).toBeCloseTo(5.74, 2);
  });
});

const LIGHT = tokens(/^:root/m);
const EXPLICIT_LIGHT = tokens(/^body\.theme-light/m);

/** A token's colour in a theme block, following var() through the block and then :root. */
function color(block: Record<string, string>, name: string): string {
  let value = block[name] ?? LIGHT[name];
  for (let i = 0; value?.startsWith("var("); i++) {
    if (i > 5) throw new Error(`${name}: var() chain too deep`);
    const ref = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    if (!ref) throw new Error(`${name}: unparsed ${value}`);
    value = block[ref] ?? LIGHT[ref];
  }
  if (!value) throw new Error(`${name} is not defined`);
  return value;
}

/** Light surfaces: --bg (also --surface-alt) and --surface. */
const LIGHT_SURFACES = ["#f5f5f5", "#ffffff"];
/** The dark surfaces cards and the page sit on (chips are checked separately above). */
const DARK_CARD_SURFACES = ["#23222b", "#2b2a33"];
const WHITE = "#ffffff";

describe("contrast tokens", () => {
  test("the surfaces checked are the light tokens themselves", () => {
    expect(LIGHT["--bg"]).toBe(LIGHT_SURFACES[0]);
    expect(LIGHT["--surface"]).toBe(LIGHT_SURFACES[1]);
    expect(LIGHT["--text-on-brand"]).toBe(WHITE);
  });

  test("light brand text is the AA green, not the logo green", () => {
    expect(color(LIGHT, "--brand-strong")).toBe("#2e7d32");
    expect(color(LIGHT, "--brand-text")).toBe("#2e7d32");
    expect(color(LIGHT, "--focus-ring")).toBe("#2e7d32");
    expect(color(SYSTEM_DARK, "--brand-text")).toBe("#4caf50");
    expect(color(SYSTEM_DARK, "--focus-ring")).toBe("#4caf50");
  });

  test.each(LIGHT_SURFACES)("light: brand text and secondary text keep 4.5:1 on %s", (bg) => {
    expect(contrast(color(LIGHT, "--brand-text"), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color(LIGHT, "--brand-text-hover"), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color(LIGHT, "--text-subtle"), bg)).toBeGreaterThanOrEqual(4.5);
  });

  test.each(DARK_CARD_SURFACES)("dark: brand text and secondary text keep 4.5:1 on %s", (bg) => {
    expect(contrast(color(SYSTEM_DARK, "--brand-text"), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color(SYSTEM_DARK, "--text-subtle"), bg)).toBeGreaterThanOrEqual(4.5);
  });

  test("white text keeps 4.5:1 on every brand fill, in both themes", () => {
    for (const block of [LIGHT, EXPLICIT_LIGHT, SYSTEM_DARK, EXPLICIT_DARK]) {
      expect(contrast(WHITE, color(block, "--brand-strong"))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(WHITE, color(block, "--brand-strong-hover"))).toBeGreaterThanOrEqual(4.5);
    }
  });

  test.each(LIGHT_SURFACES)(
    "light: rings, field edges, toggle tracks and the star keep 3:1 on %s",
    (bg) => {
      expect(contrast(color(LIGHT, "--focus-ring"), bg)).toBeGreaterThanOrEqual(3);
      expect(contrast(color(LIGHT, "--border-input"), bg)).toBeGreaterThanOrEqual(3);
      expect(contrast(color(LIGHT, "--toggle-off"), bg)).toBeGreaterThanOrEqual(3);
      expect(contrast(color(LIGHT, "--brand-strong"), bg)).toBeGreaterThanOrEqual(3);
      expect(contrast(color(LIGHT, "--accent"), bg)).toBeGreaterThanOrEqual(3);
    }
  );

  test("dark: rings, field edges, toggle tracks and the star keep 3:1 on --surface", () => {
    const bg = SYSTEM_DARK["--surface"];
    expect(contrast(color(SYSTEM_DARK, "--focus-ring"), bg)).toBeGreaterThanOrEqual(3);
    expect(contrast(color(SYSTEM_DARK, "--border-input"), bg)).toBeGreaterThanOrEqual(3);
    expect(contrast(color(SYSTEM_DARK, "--toggle-off"), bg)).toBeGreaterThanOrEqual(3);
    expect(contrast(color(SYSTEM_DARK, "--brand-strong"), bg)).toBeGreaterThanOrEqual(3);
    expect(contrast(color(SYSTEM_DARK, "--accent"), bg)).toBeGreaterThanOrEqual(3);
  });

  test("the toggle knob (white) keeps 3:1 on the track, on and off, in light mode", () => {
    expect(contrast(WHITE, color(LIGHT, "--toggle-off"))).toBeGreaterThanOrEqual(3);
    expect(contrast(WHITE, color(LIGHT, "--brand-strong"))).toBeGreaterThanOrEqual(3);
  });

  test.each([
    "--brand-text",
    "--brand-text-hover",
    "--focus-ring",
    "--accent",
    "--text-subtle",
    "--toggle-off",
    "--border-input",
  ])("%s agrees between :root and the explicit Light theme, and the two dark blocks", (name) => {
    expect(color(EXPLICIT_LIGHT, name)).toBe(color(LIGHT, name));
    expect(color(EXPLICIT_DARK, name)).toBe(color(SYSTEM_DARK, name));
  });

  test("no component rule uses the logo green directly", () => {
    // Only the token blocks may name --brand / --brand-hover; components use the
    // role tokens (--brand-text, --brand-strong, --focus-ring) so light mode can't
    // regress to 2.55:1 green text.
    const base = CSS.indexOf("\n   Base\n");
    expect(base).toBeGreaterThan(0);
    const rules = CSS.slice(base).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(rules).not.toMatch(/var\(--brand\)/);
    expect(rules).not.toMatch(/var\(--brand-hover\)/);
  });

  test("forced colors: rings take Highlight and the toggle draws its state in system colours", () => {
    const forced = [...CSS.matchAll(/@media \(forced-colors: active\)\s*\{([\s\S]*?)\n\}/g)]
      .map((m) => m[1])
      .join("\n");
    expect(forced).toMatch(/--focus-ring:\s*Highlight/);
    expect(forced).toMatch(/\.toggle-slider\s*\{[^}]*border:\s*1px solid CanvasText/);
    expect(forced).toMatch(/:checked \+ \.toggle-slider\s*\{[^}]*background-color:\s*Highlight/);
  });
});
