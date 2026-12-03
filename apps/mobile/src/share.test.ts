import { describe, expect, test } from "bun:test";
import {
  buildShareDraft,
  resolveShareTarget,
  sanitizeSharedText,
} from "./share.ts";

describe("sanitizeSharedText", () => {
  test("keeps newlines and tabs but drops controls and zero-width characters", () => {
    expect(sanitizeSharedText("a\u0000b\u0007c\nd\te")).toBe("abc\nd\te");
    expect(sanitizeSharedText("safe\u202eevil\u200b")).toBe("safeevil");
  });
});

describe("buildShareDraft", () => {
  test("joins the title, text and url, each cleaned, as plain text", () => {
    expect(
      buildShareDraft({
        title: "Title",
        text: "hello\u0000 world",
        url: "https://example.com/x",
      }),
    ).toBe("Title\nhello world\nhttps://example.com/x");
  });

  test("returns empty for a payload with nothing to share", () => {
    expect(buildShareDraft({})).toBe("");
  });

  test("caps an oversized share instead of sending it whole", () => {
    const draft = buildShareDraft({ text: "a".repeat(100) }, 10);
    expect(draft).toBe("aaaaaaaaaa");
  });

  test("keeps markup as literal text, never interpreting it", () => {
    // The app renders shared text as text; this only proves nothing strips it into markup
    // or executes it, which is the UI's rule (INV-21).
    expect(buildShareDraft({ text: "<b>not bold</b>" })).toBe(
      "<b>not bold</b>",
    );
  });
});

describe("resolveShareTarget", () => {
  const conversations = [{ id: "conv_new" }, { id: "conv_old" }];

  test("prefers the requested conversation when it exists", () => {
    expect(resolveShareTarget("conv_old", conversations)).toBe("conv_old");
  });

  test("falls back to the newest when the requested one is gone", () => {
    expect(resolveShareTarget("conv_gone", conversations)).toBe("conv_new");
  });

  test("returns undefined with nowhere to put the share", () => {
    expect(resolveShareTarget(undefined, [])).toBeUndefined();
  });
});
