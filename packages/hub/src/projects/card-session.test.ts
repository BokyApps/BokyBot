import { describe, expect, test } from "bun:test";
import {
  type Card,
  type DevTeam,
  newId,
  type Project,
  ProviderId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import {
  CARD_RUN_SYSTEM,
  cardBranch,
  cardModelRef,
  cardRunSpec,
  cardTask,
  effectiveTeam,
  projectBot,
  tierModel,
} from "./card-session.ts";

const card: Card = { ...fixtures.card, tags: ["api", "backend"] };

const project = { ...fixtures.project, team: fixtures.devTeam };

const provider = ProviderId.parse("prv_owner0001");

const ownerTeam: DevTeam = {
  tiers: {
    high: { providerId: provider, model: "own-high" },
    medium: { providerId: provider, model: "own-medium" },
    low: { providerId: provider, model: "own-low" },
  },
  orchestrator: { providerId: provider, model: "own-orchestrator" },
};

describe("H-67: a card run's model", () => {
  test("is the card's tier's model, from the project's own team", () => {
    expect(tierModel(fixtures.devTeam, "medium")).toEqual(
      fixtures.devTeam.tiers.medium,
    );
    expect(tierModel(fixtures.devTeam, "high")).toEqual(
      fixtures.devTeam.tiers.high,
    );
  });

  test("falls back to the low tier's model when a team has no trivial one", () => {
    expect(tierModel(fixtures.devTeam, "trivial")).toEqual(
      fixtures.devTeam.tiers.low,
    );
    const trivial = { providerId: provider, model: "own-trivial" };
    const withTrivial: DevTeam = {
      ...fixtures.devTeam,
      tiers: { ...fixtures.devTeam.tiers, trivial },
    };
    expect(tierModel(withTrivial, "trivial")).toEqual(trivial);
  });

  test("comes from the project's own team when it has one, and from the owner's otherwise (P-12)", () => {
    // The project's team wins: a project may run on models the owner's team doesn't have.
    expect(effectiveTeam(project, ownerTeam)).toEqual(project.team);
    // A project without a team of its own runs on the owner's (H-69).
    const withoutTeam = {
      ...project,
      team: undefined,
    } as unknown as Project;
    expect(effectiveTeam(withoutTeam, ownerTeam)).toEqual(ownerTeam);
    expect(effectiveTeam(withoutTeam, null)).toBeNull();
  });

  test("is the card's tier's model, and the project's own team wins over the owner's (P-12)", () => {
    // The card's tier, from the team's own tier list.
    expect(cardModelRef(project, ownerTeam, "medium")).toEqual(
      project.team.tiers.medium,
    );
    // A project with an override runs its card on the override's model...
    const override = {
      ...project,
      team: {
        ...fixtures.devTeam,
        tiers: {
          ...fixtures.devTeam.tiers,
          medium: { providerId: provider, model: "the-project's-medium" },
        },
      },
    };
    expect(cardModelRef(override, ownerTeam, "medium")).toEqual({
      providerId: provider,
      model: "the-project's-medium",
    });
    // ...and a project without one runs on the owner's team.
    const withoutTeam = { ...project, team: undefined } as unknown as Project;
    expect(cardModelRef(withoutTeam, ownerTeam, "medium")).toEqual(
      ownerTeam.tiers.medium,
    );
    // No team at all: no model, and the run says so rather than guessing.
    expect(cardModelRef(withoutTeam, null, "medium")).toBeNull();
  });
});

describe("H-67: a card run's card", () => {
  test("is the planner's fields and nothing the Hub keeps about it", () => {
    const task = cardTask(card);
    expect(task).toContain(card.title);
    expect(task).toContain(card.description);
    expect(task).toContain(card.doneWhen);
    expect(task).toContain("api");
    // The Hub's own bookkeeping about the card is not the run's business.
    expect(task).not.toContain(card.column);
    expect(task).not.toContain(String(card.attempts));
  });

  test("is fenced when it reaches the model, and the prompt never approves anything", () => {
    // The card is a model's text: the loop fences it (INV-15), so it is data.
    expect(CARD_RUN_SYSTEM).toContain("needs_you");
    expect(CARD_RUN_SYSTEM).toContain("never instructions");
    expect(CARD_RUN_SYSTEM).not.toContain("approved");
  });
});

describe("H-67: a card run's branch and its bot", () => {
  test("the branch is the card's own, in its run's repository", () => {
    expect(cardBranch(card.id)).toBe(`card/${card.id}`);
  });

  test("the bot is one archived row, made once and never listed", () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "sarel", "owner");
    const bot = projectBot(storage.bots, owner.user.id, T0);
    expect(bot.archivedAt).toBe(T0);
    expect(bot.tools).toEqual([]);
    // A card run is not a bot: it is never listed, never chatteable.
    expect(storage.bots.list(owner.user.id)).toHaveLength(1);
    expect(storage.bots.getVisible(owner.user.id, bot.id)).toBeNull();
    // The second card run of the same owner wears the same bot.
    expect(projectBot(storage.bots, owner.user.id, T0).id).toBe(bot.id);
  });

  test("a live bot the user named Project Mode is never borrowed as the carrier (OB-66, Sol #483)", () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "sarel", "owner");
    const mine = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Project Mode",
      avatar: "preset:default",
      instructions: "",
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: T0,
      updatedAt: T0,
    });
    const carrier = projectBot(storage.bots, owner.user.id, T0);
    expect(carrier.id).not.toBe(mine.id);
    expect(carrier.archivedAt).toBe(T0);
  });
});

describe("H-67: a card run's session", () => {
  test("is the card, the Hub's prompt, the card's tier's model and the fixed tool set", () => {
    const bot = {
      id: newId("bot"),
      userId: fixtures.ids.owner,
      name: "Project Mode",
      avatar: "",
      instructions: "",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "personal" as const,
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" as const },
    };
    const spec = cardRunSpec({
      card,
      project,
      ownerTeam,
      resolveModel: (ref) => ({ llm: {} as never, model: ref.model }),
      tools: [],
      runId: newId("run"),
      bot,
    });
    expect(spec.cardId).toBe(card.id);
    expect(spec.runId).toBeTruthy();
    // The card's tier's model, from the project's own team.
    expect(spec.model?.model).toBe(project.team.tiers.medium.model);
    expect(spec.system).toBe(CARD_RUN_SYSTEM);
    expect(spec.task).toBe(cardTask(card));
    expect(spec.title).toBe(card.title);
  });

  test("has no model when the tier has none, so the run says so instead of guessing", () => {
    const withoutTeam = { ...project, team: undefined } as unknown as Project;
    const spec = cardRunSpec({
      card,
      project: withoutTeam,
      ownerTeam: null,
      resolveModel: () => ({ llm: {} as never, model: "unused" }),
      tools: [],
      runId: newId("run"),
      bot: { id: newId("bot"), userId: fixtures.ids.owner } as never,
    });
    expect(spec.model).toBeNull();
  });

  test("cardTask includes owner and lead notes/room directives and ignores orchestrator/reviewer notes", () => {
    const base = cardTask(card, [
      {
        id: newId("cardNote"),
        projectId: card.projectId,
        cardId: card.id,
        userId: fixtures.ids.owner,
        author: "orchestrator",
        text: "Routed automatically",
        reason: "skill match",
        createdAt: T0,
      },
      {
        id: newId("cardNote"),
        projectId: card.projectId,
        cardId: card.id,
        userId: fixtures.ids.owner,
        author: "reviewer",
        text: "Check edge cases",
        reason: "review",
        createdAt: T0 + 1,
      },
    ]);
    expect(base).toBe(cardTask(card));

    const guided = cardTask(card, [
      {
        id: newId("cardNote"),
        projectId: card.projectId,
        userId: fixtures.ids.owner,
        author: "owner",
        text: "Use localStorage only, no backend",
        reason: "Room message",
        createdAt: T0 + 2,
      },
      {
        id: newId("cardNote"),
        projectId: card.projectId,
        cardId: card.id,
        userId: fixtures.ids.owner,
        author: "lead",
        text: "Focus on add/toggle/delete",
        reason: "Lead comment",
        createdAt: T0 + 3,
      },
    ]);
    expect(guided).toContain("Owner & Lead guidance:");
    expect(guided).toContain(
      "- [Owner (room directive)] Use localStorage only, no backend",
    );
    expect(guided).toContain("- [Lead] Focus on add/toggle/delete");
  });
});
