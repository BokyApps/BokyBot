/**
 * OB-49 (Sarel 2026-11-11: "hovering over Show trace should show that it is clickable"):
 * the stylesheet's base cursor rule. Tailwind 4's preflight leaves `<button>` on the browser
 * default cursor, and a render test never loads the CSS, so this is the only place the
 * pointer/not-allowed behaviour is checked.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

describe("the base cursor rule", () => {
  test("an enabled button shows the pointer cursor", () => {
    // The layer check matters: an unlayered rule would beat every layer, utilities included,
    // so a `cursor-*` class on one element could never override it.
    expect(css).toMatch(
      /@layer\s+base\s*\{[\s\S]*?button:not\(:disabled\)[\s\S]*?cursor:\s*pointer/,
    );
  });

  test("a button-like element that is not aria-disabled shows the pointer cursor", () => {
    expect(css).toMatch(
      /\[role="button"\]:not\(\[aria-disabled="true"\]\)[\s\S]*?cursor:\s*pointer/,
    );
  });

  test("a disabled button says it cannot be pressed instead of inviting a click", () => {
    expect(css).toMatch(/button:disabled[\s\S]*?cursor:\s*not-allowed/);
    expect(css).toMatch(
      /\[aria-disabled="true"\][\s\S]*?cursor:\s*not-allowed/,
    );
  });
});

describe("the pixel bubble's token overrides (live-testing fix 2)", () => {
  test("a white bubble pins --surface too, so a bg-surface card inside it stays light in the dark theme", () => {
    const open = css.indexOf(".pixel-bubble");
    const bubble = css.slice(open, css.indexOf("}", open));
    // Every token a card inside the bubble can paint with, --surface included: a
    // missing one leaves the dark theme's surface under the light theme's dark text.
    for (const token of [
      "--text",
      "--text-muted",
      "--bg",
      "--surface",
      "--surface-2",
      "--border",
      "--accent",
      "--ink",
      "--sky",
    ]) {
      expect(bubble.includes(`${token}:`)).toBe(true);
    }
    expect(bubble).toContain("--surface: #ffffff");
  });
});
