/**
 * U-42's fixtures: the owner's dev team, a project whose team differs from it in two slots, a
 * project whose team still matches it, and a board whose cards are spread over the tiers.
 *
 * Shared by the panel's tests and the visual proof, so "the bars match the fixture counts"
 * means one set of numbers in one place rather than two that can drift apart.
 */
import {
  type Card,
  CardId,
  type DevTeam,
  type DevTier,
  type ModelRef,
  type ProjectId,
  type ProjectTurnsByTier,
  type ProviderView,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import type { ProjectTeam } from "../src/projects/projects.ts";

const T0 = 1_791_000_000_000;

const providerId = (id: string) => `prv_${id}0000001` as ModelRef["providerId"];
const model = (provider: string, name: string): ModelRef => ({
  providerId: providerId(provider),
  model: name,
});

/** Two providers, so a row that names a model without its provider can be caught. */
export const providers: readonly ProviderView[] = [
  {
    id: providerId("openrouter"),
    scope: "user",
    kind: "openai-compatible",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    auth: "api_key",
    models: ["claude-opus", "glm-5.3", "deepseek-chat", "jev"],
    enabled: true,
    createdAt: T0,
    mine: true,
    hasKey: true,
  },
  {
    id: providerId("anthropic"),
    scope: "user",
    kind: "anthropic",
    name: "Anthropic API",
    baseUrl: "https://api.anthropic.com",
    auth: "api_key",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    enabled: true,
    createdAt: T0,
    mine: true,
    hasKey: true,
  },
];

/** The owner's dev team, as U-35's Settings screen leaves it. */
export const ownerTeam: DevTeam = {
  tiers: {
    high: model("openrouter", "claude-opus"),
    medium: model("openrouter", "glm-5.3"),
    low: model("openrouter", "deepseek-chat"),
  },
  orchestrator: model("openrouter", "jev"),
};

/** A project whose team differs from the owner's in two slots: medium, and the orchestrator. */
export const overridingProject: ProjectTeam = {
  id: "prj_todoist0001" as ProjectId,
  goal: "A Todoist clone: lists, tasks with due dates, and a today view",
  team: {
    tiers: {
      ...ownerTeam.tiers,
      medium: model("anthropic", "claude-sonnet-4-5"),
    },
    orchestrator: model("anthropic", "claude-opus-4-1"),
  },
};

/** Another project on the same Hub, created with the owner's team and never changed. */
export const inheritedProject: ProjectTeam = {
  ...overridingProject,
  id: "prj_notes000001" as ProjectId,
  team: ownerTeam,
};

/** `n` cards routed to `tier`, everything else from the fixture card. */
const cardsOn = (tier: DevTier, n: number): Card[] =>
  Array.from({ length: n }, (_, i) => ({
    ...f.card,
    id: CardId.parse(`crd_${tier}0000${i}`),
    tier,
  }));

/** A board of ten cards: two on the high tier, five on medium, three on low. */
export const tierBoard: readonly Card[] = [
  ...cardsOn("medium", 5),
  ...cardsOn("high", 2),
  ...cardsOn("low", 3),
];

/**
 * The project's model turns per tier (H-91), as the Hub counted them: two on the high tier,
 * six on medium, two on low. The trivial tier ran nothing and reads zero.
 */
export const projectTurns: ProjectTurnsByTier = {
  trivial: 0,
  high: 2,
  medium: 6,
  low: 2,
};
