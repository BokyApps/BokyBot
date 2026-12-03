/**
 * `visible`: what untrusted text shows as, on any card (U-14, U-36).
 *
 * The card-level tests cover the escaping through rendered markup; these pin down the
 * function itself, so the plain-text and non-Latin cases stay covered now that it lives
 * in `text.ts` rather than in `ApprovalCard.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { visible } from "./text.ts";

describe("visible", () => {
  test("hidden characters become escapes, so they cannot reorder or hide text", () => {
    expect(visible("~/\u202Egpj.sh")).toBe("~/\\u{202e}gpj.sh");
    expect(visible("rm\u200B -rf\u2066 /\u2069\u00A0\u3164")).toBe(
      "rm\\u{200b} -rf\\u{2066} /\\u{2069}\\u{00a0}\\u{3164}",
    );
  });

  test("plain text, ordinary spaces and non-Latin script are left alone", () => {
    expect(visible("Write ~/notes.md — 日本語 עברית")).toBe(
      "Write ~/notes.md — 日本語 עברית",
    );
  });
});
