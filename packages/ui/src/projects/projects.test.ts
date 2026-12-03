/**
 * Project Mode's view model, pure half. U-39's board half pins the counting and the folder note
 * the board's progress and its untrusted-folder warning depend on; U-42's team half pins how a
 * project's `DevTeam` reads slot by slot, when a slot still matches the owner's team, how a row
 * labels its model, and each tier's share of the work. A
 * wrong answer in either is a card silently running on the model the owner never chose, or a
 * board that lies about its progress.
 */
import { describe, expect, test } from "bun:test";
import type { ModelRef } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { boardCards, htmlCard } from "../../testing/project-board.ts";
import {
  overridingProject,
  ownerTeam,
  projectTurns,
  providers,
  tierBoard,
} from "../../testing/project-team.ts";
import {
  COLUMNS,
  columnCounts,
  columnProgress,
  modelLabel,
  overallProgress,
  type ProjectTeam,
  projectFolder,
  SLOT_LABEL,
  sameModel,
  TEAM_SLOTS,
  TIER_LABEL,
  TIERS_HIGH_FIRST,
  type TierUsage,
  teamSlots,
  tierCards,
  tierShares,
  tierTurnShares,
} from "./projects.ts";

const model = (provider: string, name: string): ModelRef => ({
  providerId: `prv_${provider}0000001` as ModelRef["providerId"],
  model: name,
});

describe("the board's progress", () => {
  test("counts each column, and Complete out of the whole board", () => {
    expect(columnCounts(boardCards)).toEqual({
      blocked: 1,
      ready: 1,
      in_progress: 1,
      for_review: 1,
      complete: 2,
    });
    expect(overallProgress(boardCards)).toEqual({
      done: 2,
      total: 6,
      percent: 33,
    });
  });

  test("an empty board reads as 0%, not a division by zero", () => {
    expect(overallProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
    expect(columnProgress(0, 0)).toEqual({
      count: 0,
      done: 0,
      total: 0,
      percent: 0,
    });
  });

  test("the five columns are P-11's fixed set, in order", () => {
    expect(COLUMNS.map((c) => c.id)).toEqual([
      "blocked",
      "ready",
      "in_progress",
      "for_review",
      "complete",
    ]);
  });

  test("a card's HTML title is just text to the counts", () => {
    expect(columnCounts([htmlCard]).ready).toBe(1);
  });
});

describe("the folder path", () => {
  test("is made from the project's id, never a model-proposed name (H-72)", () => {
    expect(projectFolder(f.project.id)).toBe(
      `~/bokybot-projects/${f.project.id}`,
    );
  });

  test("an id that isn't a bare segment fails closed, so it can't read as elsewhere (H-72)", () => {
    // A separator or `..` means the Hub did not mint this id, so no path is invented from it.
    expect(projectFolder("../x")).toBe("~/bokybot-projects/<unknown>");
    expect(projectFolder("../x")).not.toContain("..");
    expect(projectFolder("a/b")).toBe("~/bokybot-projects/<unknown>");
  });
});

describe("a project's team, slot by slot", () => {
  test("a project's slots are the Settings tiers in the same order and words, then the orchestrator", () => {
    // One list for both screens (U-35, U-42), so a renamed or reordered tier cannot drift.
    expect(TEAM_SLOTS).toEqual([...TIERS_HIGH_FIRST, "orchestrator"]);
    for (const tier of TIERS_HIGH_FIRST)
      expect(SLOT_LABEL[tier]).toBe(TIER_LABEL[tier]);
    expect(SLOT_LABEL.orchestrator).toBe("Orchestrator");
  });

  test("every slot of a project's team reads as the model it runs on", () => {
    expect(teamSlots(overridingProject.team)).toEqual({
      high: model("openrouter", "claude-opus"),
      medium: model("anthropic", "claude-sonnet-4-5"),
      low: model("openrouter", "deepseek-chat"),
      orchestrator: model("anthropic", "claude-opus-4-1"),
    });
  });

  test("a project's slot matches the owner's only on the same model and the same provider", () => {
    const own = teamSlots(ownerTeam);
    const project = teamSlots(overridingProject.team);
    expect(sameModel(project.high, own.high)).toBe(true);
    expect(sameModel(project.medium, own.medium)).toBe(false);
    // The same model id behind another provider is a different route, so it is the project's.
    expect(sameModel(model("anthropic", "claude-opus"), own.high)).toBe(false);
    // The trivial tier is optional (P-11): empty on both sides is a match, not a choice.
    expect(sameModel(project.trivial, own.trivial)).toBe(true);
  });
});

describe("how a row names its model", () => {
  const project: ProjectTeam = overridingProject;

  test("a model is named with the provider it came from", () => {
    expect(modelLabel(providers, project.team.tiers.medium)).toBe(
      "Anthropic API · claude-sonnet-4-5",
    );
  });

  test("a provider the caller cannot see leaves the model id, never a guess", () => {
    expect(modelLabel([], project.team.tiers.medium)).toBe("claude-sonnet-4-5");
  });

  test("a slot with no model says so rather than showing nothing", () => {
    expect(modelLabel(providers, undefined)).toBe("not set");
  });
});

describe("each tier's share of the work", () => {
  test("each tier's card count comes from the cards, highest tier first, with no row for an empty tier", () => {
    expect(tierCards(tierBoard)).toEqual([
      { tier: "high", cards: 2 },
      { tier: "medium", cards: 5 },
      { tier: "low", cards: 3 },
    ]);
    expect(tierCards([])).toEqual([]);
  });

  test("the shares are each tier's cards over the project's total", () => {
    const usage: readonly TierUsage[] = [
      { tier: "high", cards: 2 },
      { tier: "medium", cards: 5 },
      { tier: "low", cards: 3 },
    ];
    expect(tierShares(usage)).toEqual([
      { tier: "high", cards: 2, cardShare: 20 },
      { tier: "medium", cards: 5, cardShare: 50 },
      { tier: "low", cards: 3, cardShare: 30 },
    ]);
  });

  test("shares are each rounded on their own, so the total may be 99", () => {
    const thirds: readonly TierUsage[] = [
      { tier: "high", cards: 1 },
      { tier: "medium", cards: 1 },
      { tier: "low", cards: 1 },
    ];
    const shares = tierShares(thirds);
    expect(shares.map((s) => s.cardShare)).toEqual([33, 33, 33]);
    expect(shares.reduce((n, s) => n + s.cardShare, 0)).toBe(99);
  });

  test("a project with no cards yet has no shares, and no division by zero", () => {
    expect(
      tierShares([
        { tier: "high", cards: 0 },
        { tier: "medium", cards: 0 },
      ]),
    ).toEqual([
      { tier: "high", cards: 0, cardShare: 0 },
      { tier: "medium", cards: 0, cardShare: 0 },
    ]);
  });
});

describe("each tier's share of the model's turns", () => {
  test("each tier's turns come from the Hub's count, with its share of the project's turns", () => {
    // H-91: the Hub counts a run's turns under its card's tier.
    expect(tierTurnShares(projectTurns)).toEqual([
      { tier: "high", turns: 2, turnShare: 20 },
      { tier: "medium", turns: 6, turnShare: 60 },
      { tier: "low", turns: 2, turnShare: 20 },
    ]);
  });

  test("a tier that ran nothing has no row, and never a guess", () => {
    expect(tierTurnShares({ trivial: 0, high: 0, medium: 0, low: 0 })).toEqual(
      [],
    );
  });

  test("turns nobody tracked show nothing, rather than zeros", () => {
    expect(tierTurnShares(undefined)).toEqual([]);
  });
});
