import { describe, expect, test } from "bun:test";
import {
  type A11yNode,
  annotatePng,
  boundsCenter,
  decodePngRgba,
  encodePngRgba,
  matchLiveNode,
  RefStore,
  sanitizeNode,
} from "./index.ts";

describe("a11y/ref-store review invariants", () => {
  test("returns stale_ref immediately when exact backendHandle is disabled or mutated instead of falling through", () => {
    const store = new RefStore();
    const rec = store.putSnapshot({
      scopeKey: "s",
      nodes: [
        {
          role: "button",
          name: "Submit",
          bounds: { x: 100, y: 100, width: 80, height: 30 },
          backendHandle: { kind: "cdp", backendDOMNodeId: 10 },
          source: "ax",
        },
      ],
    });
    const entry = rec.entries[0];
    expect(entry).toBeDefined();
    if (!entry) return;

    // Exact handle 10 became disabled while another sibling button "Submit" exists nearby.
    const disabledRes = matchLiveNode(entry, [
      {
        role: "button",
        name: "Submit",
        disabled: true,
        bounds: { x: 100, y: 100, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 10 },
        source: "ax",
      },
      {
        role: "button",
        name: "Submit",
        bounds: { x: 110, y: 110, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 11 },
        source: "ax",
      },
    ]);
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) expect(disabledRes.code).toBe("stale_ref");

    // Exact handle 10 renamed to "Delete" while another sibling "Submit" exists.
    const renamedRes = matchLiveNode(entry, [
      {
        role: "button",
        name: "Delete",
        bounds: { x: 100, y: 100, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 10 },
        source: "ax",
      },
      {
        role: "button",
        name: "Submit",
        bounds: { x: 110, y: 110, width: 80, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 12 },
        source: "ax",
      },
    ]);
    expect(renamedRes.ok).toBe(false);
    if (!renamedRes.ok) expect(renamedRes.code).toBe("stale_ref");
  });

  test("filters semantic fallback by windowId when set, preventing wrong-window clicks", () => {
    const store = new RefStore();
    const rec = store.putSnapshot({
      scopeKey: "desk",
      nodes: [
        {
          role: "button",
          name: "Close",
          windowId: "w1",
          windowApp: "Editor",
          bounds: { x: 100, y: 100, width: 60, height: 24 },
          backendHandle: { kind: "box-atspi", appIndex: 0, path: [0, 1] },
          source: "atspi",
        },
        {
          role: "button",
          name: "Close",
          windowId: "w2",
          windowApp: "Editor",
          bounds: { x: 120, y: 100, width: 60, height: 24 },
          backendHandle: { kind: "box-atspi", appIndex: 0, path: [1, 1] },
          source: "atspi",
        },
      ],
    });
    const w1Close = rec.entries[0];
    expect(w1Close).toBeDefined();
    if (!w1Close) return;

    // Only w2's Close button remains (same windowApp, different windowId) -> MUST fail closed.
    const wrongWindow = matchLiveNode(w1Close, [
      {
        role: "button",
        name: "Close",
        windowId: "w2",
        windowApp: "Editor",
        bounds: { x: 120, y: 100, width: 60, height: 24 },
        backendHandle: { kind: "box-atspi", appIndex: 0, path: [1, 9] },
        source: "atspi",
      },
    ]);
    expect(wrongWindow.ok).toBe(false);
    if (!wrongWindow.ok) expect(wrongWindow.code).toBe("stale_ref");

    // Same windowId recovers cleanly.
    const sameWindow = matchLiveNode(w1Close, [
      {
        role: "button",
        name: "Close",
        windowId: "w1",
        windowApp: "Editor",
        bounds: { x: 105, y: 100, width: 60, height: 24 },
        backendHandle: { kind: "box-atspi", appIndex: 0, path: [0, 9] },
        source: "atspi",
      },
    ]);
    expect(sameWindow.ok).toBe(true);
    if (sameWindow.ok) expect(sameWindow.node.windowId).toBe("w1");
  });

  test("handles disabled sibling nthOfRoleName alignment and never picks ambiguous button", () => {
    const store = new RefStore();
    const rec = store.putSnapshot({
      scopeKey: "list",
      nodes: [
        {
          role: "button",
          name: "Save",
          disabled: true,
          bounds: { x: 20, y: 20, width: 60, height: 24 },
          backendHandle: { kind: "cdp", backendDOMNodeId: 1 },
          source: "ax",
        },
        {
          role: "button",
          name: "Save",
          bounds: { x: 20, y: 220, width: 60, height: 24 },
          backendHandle: { kind: "cdp", backendDOMNodeId: 2 },
          source: "ax",
        },
      ],
    });
    const secondSave = rec.entries[1];
    expect(secondSave).toBeDefined();
    if (!secondSave) return;
    expect(secondSave.nthOfRoleName).toBe(1);

    // 1. Disabled sibling still present (re-rendered handles) -> nthOfRoleName=1 aligns cleanly.
    const aligned = matchLiveNode(secondSave, [
      {
        role: "button",
        name: "Save",
        disabled: true,
        bounds: { x: 20, y: 20, width: 60, height: 24 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 101 },
        source: "ax",
      },
      {
        role: "button",
        name: "Save",
        bounds: { x: 20, y: 220, width: 60, height: 24 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 102 },
        source: "ax",
      },
    ]);
    expect(aligned.ok).toBe(true);
    if (aligned.ok) expect(aligned.node.bounds?.y).toBe(220);

    // 2. Disabled sibling removed -> shifts index from 1 to 0, unique enabled within drift recovers.
    const shifted = matchLiveNode(secondSave, [
      {
        role: "button",
        name: "Save",
        bounds: { x: 24, y: 224, width: 60, height: 24 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 202 },
        source: "ax",
      },
    ]);
    expect(shifted.ok).toBe(true);
    if (shifted.ok) expect(shifted.node.bounds?.y).toBe(224);

    // 3. Ambiguous: two enabled siblings both within drift when index is shifted -> fails closed.
    const ambiguous = matchLiveNode(secondSave, [
      {
        role: "button",
        name: "Save",
        bounds: { x: 20, y: 210, width: 60, height: 24 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 301 },
        source: "ax",
      },
      {
        role: "button",
        name: "Save",
        disabled: true,
        bounds: { x: 20, y: 20, width: 60, height: 24 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 302 },
        source: "ax",
      },
      {
        role: "button",
        name: "Save",
        bounds: { x: 20, y: 230, width: 60, height: 24 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 303 },
        source: "ax",
      },
    ]);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.code).toBe("stale_ref");
  });

  test("applies optional redact hook in matchLiveNode so redacted names match cleanly", () => {
    const secret = "tok_live_987654";
    const redact = (s: string) => s.replaceAll(secret, "[redacted]");
    const sanitized = sanitizeNode(
      {
        role: "button",
        name: `Revoke ${secret}`,
        bounds: { x: 10, y: 10, width: 100, height: 30 },
        backendHandle: { kind: "cdp", backendDOMNodeId: 7 },
        source: "ax",
      },
      { redact },
    ) as A11yNode;

    const store = new RefStore();
    const rec = store.putSnapshot({ scopeKey: "r", nodes: [sanitized] });
    const entry = rec.entries[0];
    expect(entry).toBeDefined();
    if (!entry) return;
    expect(entry.name).toBe("Revoke [redacted]");

    // Raw unredacted live candidate matches when redact option is passed (both exact & semantic).
    const rawExact: A11yNode = {
      role: "button",
      name: `Revoke ${secret}`,
      bounds: { x: 10, y: 10, width: 100, height: 30 },
      backendHandle: { kind: "cdp", backendDOMNodeId: 7 },
      source: "ax",
    };
    expect(matchLiveNode(entry, [rawExact], { redact }).ok).toBe(true);

    const rawRerender: A11yNode = {
      ...rawExact,
      backendHandle: { kind: "cdp", backendDOMNodeId: 88 },
    };
    expect(matchLiveNode(entry, [rawRerender], { redact }).ok).toBe(true);
  });

  test("boundsCenter returns rounded integer center coordinates", () => {
    expect(boundsCenter({ x: 10, y: 20, width: 81, height: 31 })).toEqual({
      x: 51,
      y: 36,
    });
  });

  test("overlay renders crisp glyphs for parentheses and comma in coordinate badges", () => {
    const w = 120;
    const h = 40;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 20;
      rgba[i * 4 + 1] = 20;
      rgba[i * 4 + 2] = 20;
      rgba[i * 4 + 3] = 255;
    }
    const base = encodePngRgba(w, h, rgba);
    const out = annotatePng(base, {
      mode: "guide",
      point: { x: 60, y: 25 },
      label: "(320,240)",
    });
    expect(out.annotated).toBe(true);
    const dec = decodePngRgba(out.png);
    expect(dec.ok).toBe(true);
    if (!dec.ok) return;
    // Count pure-white (255,255,255) glyph pixels: "(320,240)" has 9 chars including (, , and ).
    // Without glyphs for '(', ',', ')', only 6 digits would draw (~75 pixels); with them > 90.
    let whitePixels = 0;
    for (let i = 0; i < dec.rgba.length; i += 4) {
      if (
        dec.rgba[i] === 255 &&
        dec.rgba[i + 1] === 255 &&
        dec.rgba[i + 2] === 255
      ) {
        whitePixels++;
      }
    }
    expect(whitePixels).toBeGreaterThan(85);
  });
});
