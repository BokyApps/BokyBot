import { expect, test } from "bun:test";
import { fixtures } from "@bokybot/protocol/testing";
import { botRoster } from "./bot-planner.ts";
import { parsePlannerAnswer } from "./planner.ts";

test("bot planner understands descriptive fields and validated bot hints alongside legacy fields", () => {
  const answer = parsePlannerAnswer(
    [
      "CARD",
      "TITLE: Research",
      "DESCRIPTION: Collect evidence",
      "DONE_WHEN: Findings are linked",
      `PREFERRED_BOT: ${fixtures.boss.id}`,
      "END",
      "CARD",
      "TITLE: Draft",
      "DESC: Write a summary",
      "WHEN: Summary is ready",
      "BOT: invalid",
      "DEPS: 1",
      "END",
    ].join("\n"),
  );
  expect(answer.cards[0]).toMatchObject({
    description: "Collect evidence",
    doneWhen: "Findings are linked",
    preferredBotId: fixtures.boss.id,
  });
  expect(answer.cards[1]?.deps[0]).toBe(answer.cards[0]?.id);
  expect(answer.cards[1]?.preferredBotId).toBeUndefined();
});

test("the roster contains suitability hints and excludes private execution configuration", () => {
  const roster = botRoster([
    {
      ...fixtures.boss,
      description: "Collects evidence",
      specialties: ["research"],
      projectRole: "planner",
    },
  ]);
  expect(roster).toContain("Collects evidence");
  expect(roster).toContain('"projectRole":"planner"');
  expect(roster).not.toContain(fixtures.boss.instructions);
  expect(roster).not.toContain("files_write");
});

test("planWithBots plans using a harness planner and matches cards onto harness workers", async () => {
  const { newId } = await import("@bokybot/protocol");
  const { mockLlm } = await import("@bokybot/protocol/testing");
  const { planWithBots } = await import("./bot-planner.ts");
  const plannerBot = {
    ...fixtures.boss,
    id: newId("bot"),
    projectRole: "planner" as const,
    brain: {
      kind: "harness" as const,
      runtimeId: "claude-code",
      accountId: "default" as const,
    },
    model: undefined,
  };
  const workerBot = {
    ...fixtures.boss,
    id: newId("bot"),
    projectRole: "worker" as const,
    specialties: ["api"],
    brain: {
      kind: "harness" as const,
      runtimeId: "codex",
      accountId: "default" as const,
    },
    model: undefined,
  };
  const llm = new mockLlm.MockLlm([
    mockLlm.reply({
      text: "CARD\nTITLE: Build API\nDESC: Create endpoints\nWHEN: Tests pass\nTAGS: api\nEND",
    }),
  ]);
  const planned = await planWithBots({
    project: {
      ...fixtures.project,
      mode: "bots",
      workspace: { kind: "board" },
      botTeam: {
        plannerBotId: plannerBot.id,
        workerBotIds: [workerBot.id],
        autoMatch: true,
      },
    },
    board: [],
    bots: [plannerBot, workerBot],
    resolve: () => null,
    resolveHarnessBot: (b) =>
      b.brain?.kind === "harness" ? { llm, model: b.brain.runtimeId } : null,
  });
  expect(planned?.cards).toHaveLength(1);
  expect(planned?.cards[0]?.assigneeBotId).toBe(workerBot.id);
});
