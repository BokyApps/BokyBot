/**
 * SEC-30: the rule that a destructive approval needs a confirmed user (T3.09).
 *
 * The rule is the whole of the app's half of the fix, so it is pinned down here: what asks
 * and what does not. A denial must never ask — a broken confirmation may not hold a refusal
 * back, or the call would sit there until it expired.
 */
import { describe, expect, test } from "bun:test";
import type { Approval } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { needsUserConfirmation } from "./approval-confirm.ts";

const approval = (over: Partial<Approval> = {}): Approval => ({
  ...f.approval,
  ...over,
});

describe("the app's half of a destructive approval (SEC-30, T3.09)", () => {
  test("approving a destructive call needs the user to confirm", () => {
    expect(
      needsUserConfirmation(approval({ risk: "destructive" }), "approve"),
    ).toBe(true);
  });

  test("the other risks are decided with one click, as before", () => {
    for (const risk of ["read", "write", "exec"] as const) {
      expect(needsUserConfirmation(approval({ risk }), "approve")).toBe(false);
    }
  });

  test("a denial never asks: refusing must always be possible", () => {
    expect(
      needsUserConfirmation(approval({ risk: "destructive" }), "deny"),
    ).toBe(false);
  });
});
