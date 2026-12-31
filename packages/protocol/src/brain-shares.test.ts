import { describe, expect, test } from "bun:test";
import {
  BRAIN_SHARE_LIMITS,
  BrainShareUpsertParams,
  BrainShareView,
  isBrainBudgetSpent,
  makeBrainBudget,
} from "./brain-shares.ts";
import { newId } from "./ids.ts";

const brain = { kind: "api", providerId: newId("provider") } as const;
const everyone = { brain, targetKind: "all_members" } as const;
const ok = (params: unknown) =>
  BrainShareUpsertParams.safeParse(params).success;

describe("brain.share.upsert", () => {
  test("defaults to every model and no limits", () => {
    expect(BrainShareUpsertParams.parse(everyone)).toEqual({
      ...everyone,
      allowedModels: null,
      dailyLimitUsd: null,
      monthlyLimitUsd: null,
    });
  });

  test("a user share names its user, and a share for all members names none", () => {
    const targetUserId = newId("user");
    expect(ok({ brain, targetKind: "user", targetUserId })).toBe(true);
    expect(ok({ brain, targetKind: "user" })).toBe(false);
    expect(ok({ ...everyone, targetUserId })).toBe(false);
  });

  test("an empty model list and an impossible limit are refused", () => {
    for (const bad of [
      { allowedModels: [] },
      { dailyLimitUsd: -1 },
      { monthlyLimitUsd: Number.NaN },
      { monthlyLimitUsd: Number.POSITIVE_INFINITY },
      { dailyLimitUsd: BRAIN_SHARE_LIMITS.maxUsd + 1 },
    ]) {
      expect(ok({ ...everyone, ...bad })).toBe(false);
    }
    expect(ok({ ...everyone, dailyLimitUsd: 0 })).toBe(true);
  });
});

test("a share's view has no field that could carry a credential", () => {
  const fields = Object.keys(BrainShareView.shape).join(" ");
  expect(fields).not.toMatch(/secret|key|token|baseUrl/i);
});

describe("budgets", () => {
  test("what is left never goes below zero, and no limit stays null", () => {
    const over = makeBrainBudget({
      dailyLimitUsd: 1,
      monthlyLimitUsd: null,
      dailySpentUsd: 1.2,
      monthlySpentUsd: 9,
    });
    expect([over.dailyRemainingUsd, over.monthlyRemainingUsd]).toEqual([
      0,
      null,
    ]);
    expect(isBrainBudgetSpent(over)).toBe(true);
    expect(
      isBrainBudgetSpent(
        makeBrainBudget({
          dailyLimitUsd: 2,
          monthlyLimitUsd: null,
          dailySpentUsd: 1.2,
          monthlySpentUsd: 9,
        }),
      ),
    ).toBe(false);
  });
});
