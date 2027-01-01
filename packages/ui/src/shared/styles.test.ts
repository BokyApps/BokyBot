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
      "--link",
      "--ink",
      "--sky",
    ]) {
      expect(bubble.includes(`${token}:`)).toBe(true);
    }
    expect(bubble).toContain("--surface: #ffffff");
  });
});

describe("bot chat font size tokens and rules", () => {
  test(":root defaults to a smaller 0.875rem chat font size and defines xs/sm/lg/xl scales", () => {
    const rootStart = css.indexOf(":root {");
    const rootBlock = css.slice(rootStart, css.indexOf("}", rootStart));
    expect(rootBlock).toContain("--chat-font-size: 0.875rem;");
    expect(rootBlock).toContain("--chat-line-height: 1.45;");
    expect(rootBlock).toContain("--link:");

    for (const [size, fontSize] of [
      ["xs", "0.75rem"],
      ["sm", "0.8125rem"],
      ["lg", "1rem"],
      ["xl", "1.125rem"],
    ] as const) {
      const selector = `:root[data-chat-font="${size}"]`;
      const at = css.indexOf(selector);
      expect(at).toBeGreaterThan(-1);
      const block = css.slice(at, css.indexOf("}", at));
      expect(block).toContain(`--chat-font-size: ${fontSize};`);
      expect(block).toContain("--chat-line-height:");
    }
  });

  test(".pixel-bubble, .chat-markdown, and .chat-composer-input scale from the chat font tokens", () => {
    const open = css.indexOf(".pixel-bubble {");
    const bubble = css.slice(open, css.indexOf("}", open));
    expect(bubble).toContain("font-size: var(--chat-font-size);");
    expect(bubble).toContain("line-height: var(--chat-line-height);");

    expect(css).toContain(".chat-markdown h1");
    expect(css).toContain(".chat-markdown :not(pre) > code");
    expect(css).toContain(".chat-markdown pre");
    expect(css).toContain(".chat-markdown table");
    expect(css).toContain(".chat-markdown a,");
    expect(css).toContain("color: var(--link);");
    expect(css).toContain("text-decoration: underline;");

    const composerAt = css.indexOf(".chat-composer-input {");
    expect(composerAt).toBeGreaterThan(-1);
    const composerBlock = css.slice(composerAt, css.indexOf("}", composerAt));
    expect(composerBlock).toContain("font-size: var(--chat-font-size);");
    expect(composerBlock).toContain("line-height: var(--chat-line-height);");
  });
});

describe("pixel-art home icon mask", () => {
  test(".icon-home uses crisp pixel-art SVG mask with pixelated rendering", () => {
    const at = css.indexOf(".icon-home {");
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf("}", at));
    expect(block).toContain("image-rendering: pixelated;");
    const match = block.match(/data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/);
    expect(match?.[1]).toBeTruthy();
    const decoded = Buffer.from(match?.[1] ?? "", "base64").toString("utf8");
    expect(decoded).toContain('shape-rendering="crispEdges"');
    expect(decoded).toContain('viewBox="0 0 13 13"');
  });
});

describe("composer send icon mask", () => {
  test(".icon-send defines both mask-image and -webkit-mask-image", () => {
    const at = css.indexOf(".icon-send {");
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf("}", at));
    expect(block).toContain("mask-image: url(");
    expect(block).toContain("-webkit-mask-image: url(");
  });
});

describe("chat message row containment for smooth keyboard resize", () => {
  test(".chat-message-row isolates layout/style without paint clipping and defers off-screen history", () => {
    const rowAt = css.indexOf(".chat-message-row {");
    expect(rowAt).toBeGreaterThan(-1);
    const rowBlock = css.slice(rowAt, css.indexOf("}", rowAt));
    expect(rowBlock).toContain("contain: layout style;");
    expect(rowBlock).toContain("padding-inline-end: 4px;");
    expect(rowBlock).toContain("margin-inline-end: -4px;");
    expect(rowBlock).not.toContain("paint");

    const historySelector = ".chat-message-row:not(:nth-last-child(-n + 12)) {";
    const historyAt = css.indexOf(historySelector);
    expect(historyAt).toBeGreaterThan(-1);
    const historyBlock = css.slice(historyAt, css.indexOf("}", historyAt));
    expect(historyBlock).toContain("content-visibility: auto;");
    expect(historyBlock).toContain("contain-intrinsic-block-size: auto 96px;");
  });
});

describe("swipe-to-reply touch-action and selection rules", () => {
  test(".message-row-wrap declares touch-action: pan-y and .message-swipe-dragging disables user-select", () => {
    const wrapAt = css.indexOf(".message-row-wrap {");
    expect(wrapAt).toBeGreaterThan(-1);
    const wrapBlock = css.slice(wrapAt, css.indexOf("}", wrapAt));
    expect(wrapBlock).toMatch(/touch-action:\s*pan-y\b/);

    const draggingAt = css.indexOf(".message-swipe-dragging {");
    expect(draggingAt).toBeGreaterThan(-1);
    const draggingBlock = css.slice(draggingAt, css.indexOf("}", draggingAt));
    expect(draggingBlock).toContain("user-select: none;");
    expect(draggingBlock).toContain("-webkit-user-select: none;");
  });
});

describe("responsive desktop and landscape-tablet density rules", () => {
  test("short desktop and landscape-tablet media query compacts sidebar, header, messages, and composer without pointer: fine gating", () => {
    const query = "@media (min-width: 768px) and (max-height: 860px) {";
    const at = css.indexOf(query);
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at);
    expect(query).not.toContain("pointer: fine");
    expect(block).toContain(".sidebar-bot-avatar {");
    expect(block).toContain(".sidebar-bot-row {");
    expect(block).toContain(".sidebar-footer {");
    expect(block).toContain(".sidebar-usage-btn {");
    expect(block).toContain(".sidebar-nav-btn {");
    expect(block).toContain(".chat-header-btn {");
    expect(block).toContain(".chat-composer-form {");
    expect(block).toContain(".chat-composer-input {");
    expect(block).toContain(".chat-composer-send {");
  });
});

describe("active background tasks popover animation and reduced-motion rules", () => {
  test(".active-tasks-popover uses bottom-origin GPU animation with RTL mirror and reduced-motion fallback", () => {
    const at = css.indexOf(".active-tasks-popover {");
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf("}", at));
    expect(block).toContain("transform-origin: bottom left;");
    expect(block).toContain("animation: active-tasks-popover-enter 160ms");
    expect(css).toContain('[dir="rtl"] .active-tasks-popover');
    expect(css).toContain("transform-origin: bottom right;");
    expect(css).toContain('.active-tasks-popover[data-placement="right"]');
    expect(css).toContain('.active-tasks-popover[data-placement="left"]');
    expect(css).toContain('.active-tasks-popover[data-placement="bottom"]');
    expect(css).toContain('.active-tasks-popover[data-placement="top"]');
    expect(css).toContain(".active-tasks-popover[data-placement]");
    expect(css).toContain("active-tasks-popover-enter-reduced");
  });

  test("the mobile 44px touch-target floor skips .touch-target-compact so the avatar task badge stays small", () => {
    // The floor is unlayered, so it beats every Tailwind utility (`h-[18px]`, `min-w-[18px]`,
    // even `min-h-0`). Only the selector opt-out keeps the yellow chip from ballooning to 44px.
    const at = css.indexOf("@media (max-width: 767px) {");
    expect(at).toBeGreaterThan(-1);
    const floor = css.slice(at, css.indexOf("min-width: 44px;", at));
    expect(floor).toContain("min-height: 44px;");
    expect(floor).toContain("):where(:not(.touch-target-compact)) {");
  });

  test(".sidebar-bot-task-badge uses center-origin GPU animation with reduced-motion fallback and compact desktop sizing", () => {
    const at = css.indexOf(".sidebar-bot-task-badge {");
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf("}", at));
    expect(block).toContain("transform-origin: center;");
    expect(block).toContain("animation: sidebar-bot-task-badge-enter 160ms");
    expect(css).toContain("sidebar-bot-task-badge-enter-reduced");
    expect(css).toContain(
      ".sidebar-bot-task-badge:not(.sidebar-bot-task-badge-rail)",
    );
  });
});
