/**
 * Automated WCAG 2.1 AA contrast guard and CSS parity check for every BokyBot color scheme.
 * Fails CI if any scheme's text, muted text, button, link, or status token drops below 4.5:1
 * or drifts out of sync with `packages/ui/src/styles.css`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  resolveTheme,
  THEME_CATALOG,
  THEME_SCHEME_IDS,
  type ThemeTokens,
} from "./catalog.ts";

function linearChannel(hexByte: number): number {
  const s = hexByte / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m || !m[1] || !m[2] || !m[3]) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const r = linearChannel(Number.parseInt(m[1], 16));
  const g = linearChannel(Number.parseInt(m[2], 16));
  const b = linearChannel(Number.parseInt(m[3], 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const themeBootJs = readFileSync(
  new URL("../../public/theme-boot.js", import.meta.url),
  "utf8",
);

describe("theme catalog completeness", () => {
  test("defines BokyBot Default + 10 GNU/Linux themes (7 dual-polarity, 4 dark-only)", () => {
    expect(THEME_CATALOG.map((s) => s.id)).toEqual([...THEME_SCHEME_IDS]);
    expect(THEME_CATALOG.length).toBe(11);
    const dual = THEME_CATALOG.filter((s) => !s.darkOnly);
    const darkOnly = THEME_CATALOG.filter((s) => s.darkOnly);
    expect(dual.length).toBe(7);
    expect(darkOnly.length).toBe(4);
    for (const s of dual) expect(s.light).toBeDefined();
    for (const s of darkOnly) expect(s.light).toBeUndefined();
  });

  test("resolveTheme handles dual-polarity and dark-only schemes cleanly", () => {
    expect(resolveTheme("catppuccin", "light", true).polarity).toBe("light");
    expect(resolveTheme("catppuccin", "dark", false).polarity).toBe("dark");
    expect(resolveTheme("catppuccin", "system", true).polarity).toBe("dark");
    expect(resolveTheme("catppuccin", "system", false).polarity).toBe("light");
    // Dark-only always resolves dark regardless of mode or OS preference
    expect(resolveTheme("dracula", "light", false).polarity).toBe("dark");
    expect(resolveTheme("nord", "system", false).isDark).toBe(true);
  });
});

describe("WCAG 2.1 AA contrast (>= 4.5:1) across all 11 schemes", () => {
  const AA = 4.5;

  function checkVariant(label: string, t: ThemeTokens) {
    const pairs: readonly [string, string, string][] = [
      ["text on bg", t.text, t.bg],
      ["text on surface", t.text, t.surface],
      ["text on surface2", t.text, t.surface2],
      ["text on codeBg", t.text, t.codeBg],
      ["textMuted on bg", t.textMuted, t.bg],
      ["textMuted on surface", t.textMuted, t.surface],
      ["accentFg on accent", t.accentFg, t.accent],
      ["warningFg on warning", t.warningFg, t.warning],
      ["link on surface", t.link, t.surface],
      ["danger on surface", t.danger, t.surface],
      ["ok on surface", t.ok, t.surface],
      ["warning on surface", t.warning, t.surface],
    ];
    for (const [name, fg, bg] of pairs) {
      const ratio = contrastRatio(fg, bg);
      expect(
        ratio,
        `${label}: ${name} (${fg} on ${bg}) = ${ratio.toFixed(2)}:1 < ${AA}:1`,
      ).toBeGreaterThanOrEqual(AA);
    }
  }

  for (const scheme of THEME_CATALOG) {
    if (scheme.light) {
      const lightTokens = scheme.light;
      test(`${scheme.name} (light) passes WCAG AA on every token pair`, () => {
        checkVariant(`${scheme.name} light`, lightTokens);
      });
    }
    test(`${scheme.name} (dark) passes WCAG AA on every token pair`, () => {
      checkVariant(`${scheme.name} dark`, scheme.dark);
    });
  }
});

describe("styles.css parity with catalog.ts", () => {
  const TOKEN_MAP: readonly [keyof ThemeTokens, string][] = [
    ["bg", "--bg"],
    ["surface", "--surface"],
    ["surface2", "--surface-2"],
    ["border", "--border"],
    ["text", "--text"],
    ["textMuted", "--text-muted"],
    ["accent", "--accent"],
    ["accentFg", "--accent-fg"],
    ["link", "--link"],
    ["danger", "--danger"],
    ["ok", "--ok"],
    ["warning", "--warning"],
    ["warningFg", "--warning-fg"],
    ["codeBg", "--code-bg"],
    ["bubbleShadow", "--bubble-shadow"],
  ];

  function blockAfter(marker: string): string {
    const start = css.indexOf(marker);
    expect(start, `missing CSS marker: ${marker}`).toBeGreaterThan(-1);
    const brace = css.indexOf("{", start);
    expect(brace).toBeGreaterThan(-1);
    const end = css.indexOf("}", brace);
    expect(end).toBeGreaterThan(-1);
    return css.slice(brace, end + 1);
  }

  for (const scheme of THEME_CATALOG) {
    if (scheme.light) {
      const lightTokens = scheme.light;
      test(`styles.css defines exact light tokens for ${scheme.id}`, () => {
        const marker =
          scheme.id === "default"
            ? "/* scheme:default:light */"
            : `/* scheme:${scheme.id}:light */`;
        const block = blockAfter(marker);
        for (const [key, cssVar] of TOKEN_MAP) {
          expect(block).toContain(`${cssVar}: ${lightTokens[key]};`);
        }
      });
    }
    test(`styles.css defines exact dark tokens for ${scheme.id}`, () => {
      const marker = `/* scheme:${scheme.id}:dark */`;
      const block = blockAfter(marker);
      for (const [key, cssVar] of TOKEN_MAP) {
        expect(block).toContain(`${cssVar}: ${scheme.dark[key]};`);
      }
    });
  }

  test("public/theme-boot.js matches every scheme's exact light/dark bg hex for zero-FOUC paint", () => {
    for (const scheme of THEME_CATALOG) {
      const key = scheme.id.includes("-") ? `"${scheme.id}"` : scheme.id;
      const lightVal = scheme.light ? `"${scheme.light.bg}"` : "null";
      expect(themeBootJs).toContain(
        `${key}: [${lightVal}, "${scheme.dark.bg}"]`,
      );
    }
  });
});
