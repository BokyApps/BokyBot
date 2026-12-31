import { describe, expect, test } from "bun:test";
import { newId, type RunId, type UserId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import {
  type BrainShareInput,
  type BrainSpendEntry,
  brainSpendWindows,
} from "./brain-shares.ts";

const NOON = Date.UTC(2026, 9, 15, 12);
const DAY = 86_400_000;
const BRAIN = "api:prv_0123456789abcdefghjkmnpq";

function setup() {
  const s = memoryStorage();
  const owner = seedTenant(s, "owner", "owner").user.id;
  const kim = seedTenant(s, "kim").user.id;
  const alex = seedTenant(s, "alex").user.id;
  const share = (over: Partial<BrainShareInput> = {}) =>
    s.brainShares.upsert(owner, {
      brainId: BRAIN,
      targetKind: "user",
      targetUserId: kim,
      allowedModels: null,
      dailyLimitUsd: null,
      monthlyLimitUsd: null,
      at: NOON,
      ...over,
    });
  const spend = (over: Partial<BrainSpendEntry> = {}) =>
    s.brainShares.addSpend({
      brainId: BRAIN,
      ownerUserId: owner,
      consumerUserId: kim,
      model: "m1",
      inputTokens: 100,
      outputTokens: 10,
      cachedInputTokens: 5,
      costUsd: 1,
      at: NOON,
      ...over,
    });
  const spent = (userId: UserId, now = NOON) =>
    s.brainShares.spent(userId, BRAIN, brainSpendWindows(now));
  return { s, owner, kim, alex, share, spend, spent };
}

describe("brain shares", () => {
  test("sharing again with the same person changes that grant and keeps the risk confirmation", () => {
    const h = setup();
    const first = h.share({ tosRiskAckAt: NOON, allowedModels: ["m1", "m2"] });
    const second = h.share({ dailyLimitUsd: 2.5, at: NOON + 1 });
    expect(second).toEqual({
      ...first,
      allowedModels: null,
      dailyLimitUsd: 2.5,
      updatedAt: NOON + 1,
    });
    expect(h.s.brainShares.list(h.owner)).toEqual([second]);
  });

  test("a personal grant beats the one for all members, and the owner receives nothing", () => {
    const h = setup();
    const all = h.share({ targetKind: "all_members", targetUserId: undefined });
    const mine = h.share({ allowedModels: ["m1"] });
    expect(h.s.brainShares.grantFor(h.kim, BRAIN)?.id).toBe(mine.id);
    expect(h.s.brainShares.grantFor(h.alex, BRAIN)?.id).toBe(all.id);
    expect(h.s.brainShares.grantFor(h.owner, BRAIN)).toBeNull();
    expect(h.s.brainShares.received(h.kim).map((x) => x.id)).toEqual([mine.id]);
    expect(h.s.brainShares.received(h.owner)).toEqual([]);
  });

  test("only the owner reads or removes a grant by id", () => {
    const h = setup();
    const share = h.share();
    expect(h.s.brainShares.get(h.kim, share.id)).toBeNull();
    expect(h.s.brainShares.remove(h.kim, share.id)).toBe(false);
    expect(h.s.brainShares.removeForBrain(h.kim, BRAIN)).toBe(0);
    expect(h.s.brainShares.remove(h.owner, share.id)).toBe(true);
    expect(h.s.brainShares.grantFor(h.kim, BRAIN)).toBeNull();
  });
});

describe("the spend ledger", () => {
  test("a run's calls add up in one row; calls without a run each keep their own", () => {
    const h = setup();
    const runId = newId("run") as RunId;
    h.spend({ runId });
    h.spend({ runId, model: "m2", costUsd: 0.5 });
    h.spend();
    h.spend();
    const [row, ...rest] = h.s.brainShares.ownerSpend(
      h.owner,
      brainSpendWindows(NOON),
    );
    expect(rest).toEqual([]);
    expect(row).toEqual({
      brainId: BRAIN,
      consumerUserId: h.kim,
      dailyUsd: 3.5,
      monthlyUsd: 3.5,
      totalUsd: 3.5,
      inputTokens: 400,
      outputTokens: 40,
      cachedInputTokens: 20,
      runCount: 1,
    });
  });

  test("a run that moves to a second shared brain is billed to each", () => {
    const h = setup();
    const runId = newId("run") as RunId;
    const second = `${BRAIN}2`;
    h.spend({ runId });
    h.spend({ runId, brainId: second, costUsd: 4 });
    h.spend({ runId, brainId: second, costUsd: 4 });
    expect(h.spent(h.kim).dailyUsd).toBe(1);
    const rows = h.s.brainShares.ownerSpend(h.owner, brainSpendWindows(NOON));
    expect(rows.map((r) => [r.brainId, r.totalUsd])).toEqual([
      [BRAIN, 1],
      [second, 8],
    ]);
  });

  test("days and months are UTC, and each person's spend is their own", () => {
    const h = setup();
    expect(brainSpendWindows(NOON)).toEqual({
      dayStart: Date.UTC(2026, 9, 15),
      monthStart: Date.UTC(2026, 9, 1),
    });
    h.spend({ at: Date.UTC(2026, 8, 30, 23, 59), costUsd: 100 });
    h.spend({ at: NOON - DAY, costUsd: 10 });
    h.spend();
    h.spend({ consumerUserId: h.alex, costUsd: 7 });
    expect(h.spent(h.kim)).toEqual({ dailyUsd: 1, monthlyUsd: 11 });
    expect(h.spent(h.alex)).toEqual({ dailyUsd: 7, monthlyUsd: 7 });
    expect(h.spent(h.kim, Date.UTC(2026, 10, 1))).toEqual({
      dailyUsd: 0,
      monthlyUsd: 0,
    });
  });
});
