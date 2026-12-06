import { expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { CardRunSpec } from "../agent/loop.ts";
import { leadTools, startLeadAct } from "./lead.ts";

test("Lead receives only scoped tools and rejects another user's calls", async () => {
  const seen: string[] = [];
  const tools = leadTools({
    userId: fixtures.boss.userId,
    read: () => [fixtures.card],
    assign: () => fixtures.card,
    comment: (_id, comment) => {
      seen.push(`comment:${comment}`);
      return { ok: true };
    },
    update: (_id, fields) => {
      seen.push(`update:${fields.title ?? ""}`);
      return fixtures.card;
    },
    park: (_id, column) => {
      seen.push(`park:${column}`);
      return fixtures.card;
    },
    stage: () => fixtures.card,
    ask: () => fixtures.card,
  });
  expect(tools.map((tool) => tool.def.spec.name)).toEqual([
    "project_board_read",
    "project_assign_card",
    "project_comment_card",
    "project_update_card",
    "project_park_card",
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
    await tools[2]?.run(
      { cardId: fixtures.card.id, comment: "Keep it simple" },
      context,
    ),
  ).toMatchObject({ status: "ok" });
  expect(
    await tools[3]?.run(
      { cardId: fixtures.card.id, title: "Updated title" },
      context,
    ),
  ).toMatchObject({ status: "ok" });
  expect(
    await tools[4]?.run(
      { cardId: fixtures.card.id, column: "blocked" },
      context,
    ),
  ).toMatchObject({ status: "ok" });
  expect(seen).toEqual([
    "comment:Keep it simple",
    "update:Updated title",
    "park:blocked",
  ]);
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

test("starting Lead returns the run ID and invokes onDone when settled", async () => {
  let started: CardRunSpec | undefined;
  let completed:
    | { answer?: string | undefined; conv?: string | undefined }
    | undefined;
  const done = Promise.resolve({
    run: { ...fixtures.run, status: "succeeded" as const },
    turns: 1,
    answer: "Replied in room",
  });
  const result = startLeadAct(
    {
      runCard: (_userId, spec) => {
        started = spec;
        return {
          runId: spec.runId,
          conversationId: fixtures.conversation.id,
          cancel() {},
          done,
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
    (ended, conversationId) => {
      completed = { answer: ended.answer, conv: conversationId };
    },
  );
  expect(started?.runId).toBe(result.runId);
  expect(started?.allowSubagent).toBeUndefined();
  await done;
  await Promise.resolve();
  expect(completed).toEqual({
    answer: "Replied in room",
    conv: fixtures.conversation.id,
  });
});
