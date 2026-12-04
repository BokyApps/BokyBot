import { expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { CardRunSpec } from "../agent/loop.ts";
import { leadTools, startLeadAct } from "./lead.ts";

test("Lead receives only scoped tools and rejects another user's calls", async () => {
  const tools = leadTools({
    userId: fixtures.boss.userId,
    read: () => [fixtures.card],
    assign: () => fixtures.card,
    stage: () => fixtures.card,
    ask: () => fixtures.card,
  });
  expect(tools.map((tool) => tool.def.spec.name)).toEqual([
    "project_board_read",
    "project_assign_card",
    "project_create_card",
    "project_split_card",
    "project_ask_owner",
  ]);
  const context = {
    userId: fixtures.boss.userId,
    bot: fixtures.boss,
    tainted: true,
    signal: new AbortController().signal,
  };
  expect(await tools[0]?.run({}, context)).toMatchObject({ status: "ok" });
  expect(
    await tools[0]?.run(
      {},
      {
        ...context,
        userId: newId("user"),
      },
    ),
  ).toMatchObject({ status: "error" });
});

test("starting Lead returns the run ID while completion is pending", () => {
  let started: CardRunSpec | undefined;
  const result = startLeadAct(
    {
      runCard: (_userId, spec) => {
        started = spec;
        return {
          runId: spec.runId,
          conversationId: fixtures.conversation.id,
          cancel() {},
          done: new Promise(() => {}),
        };
      },
    },
    fixtures.boss.userId,
    {
      bot: fixtures.boss,
      model: null,
      tools: [],
      title: "Lead",
      task: "Inspect the board",
      system: "Scoped Lead",
    },
  );
  expect(started?.runId).toBe(result.runId);
  expect(started?.allowSubagent).toBeUndefined();
});
