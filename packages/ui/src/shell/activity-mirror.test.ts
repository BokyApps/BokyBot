import { describe, expect, test } from "bun:test";
import type {
  Approval,
  BotId,
  Conversation,
  ConversationId,
  Run,
  Task,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  type ConversationActivityState,
  conversationActivity,
} from "./activity.ts";

const HELPER = "bot_helper_mir" as BotId;
const conv = (
  id: string,
  botId: BotId,
  kind: Conversation["kind"],
  extra: Partial<Conversation> = {},
): Conversation => ({
  ...f.conversation,
  id: id as ConversationId,
  botId,
  kind,
  ...extra,
});

const bossMain = conv("cnv_act_bossm", f.ids.boss, "main", { createdAt: 1 });
const bossTopic = conv("cnv_act_bosst", f.ids.boss, "topic", { createdAt: 2 });
const helperMain = conv("cnv_act_helpm", HELPER, "main", { createdAt: 3 });
const helperTopic = conv("cnv_act_helpt", HELPER, "topic", { createdAt: 4 });
const taskConv = conv("cnv_act_task1", f.ids.boss, "topic", { createdAt: 5 });
const task: Task = {
  ...f.taskWorking,
  botId: HELPER,
  handedOffFromBotId: f.ids.boss,
  conversationId: taskConv.id,
  sourceConversationId: bossTopic.id,
};

function state(
  approvals: readonly Approval[],
  runs: Readonly<Record<string, Run>> = {},
): ConversationActivityState {
  return {
    conversations: Object.fromEntries(
      [bossMain, bossTopic, helperMain, helperTopic, taskConv].map((c) => [
        c.id,
        c,
      ]),
    ),
    runIds: {},
    runs,
    messages: {},
    steps: {},
    secretRequests: {},
    approvals: Object.fromEntries(approvals.map((a) => [a.id, a])),
    tasks: { [task.id]: task },
  };
}

const asking = (s: ConversationActivityState): string[] =>
  Object.entries(conversationActivity(s, 0, {}))
    .filter(([, a]) => a.asking)
    .map(([id]) => id)
    .sort();

describe("conversationActivity: bot main chat attention for mirrored asks", () => {
  test("a handed-off task's approval lights its primary target and its assigned bot's main chat, never the old bot's", () => {
    const appr: Approval = {
      ...f.approval,
      conversationId: taskConv.id,
      status: "pending",
    };
    expect(asking(state([appr]))).toEqual(
      [bossTopic.id, helperMain.id, taskConv.id].sort(),
    );
    expect(asking(state([{ ...appr, status: "approved" }]))).toEqual([]);
  });

  test("a topic's approval lights the bot's main chat; an OQ-01 one lights nothing", () => {
    const appr: Approval = {
      ...f.approval,
      conversationId: helperTopic.id,
      status: "pending",
    };
    expect(asking(state([appr]))).toEqual(
      [helperMain.id, helperTopic.id].sort(),
    );
    expect(
      asking(
        state([{ ...appr, userId: f.ids.member, deciderId: f.ids.owner }]),
      ),
    ).toEqual([]);
  });

  test("an approval from a conversation not synced yet lights its run's bot main chat", () => {
    const run: Run = {
      ...f.run,
      id: "run_act_orphan" as Run["id"],
      botId: HELPER,
      conversationId: "cnv_act_unknown" as ConversationId,
    };
    const appr: Approval = {
      ...f.approval,
      runId: run.id,
      conversationId: run.conversationId,
      status: "pending",
    };
    expect(asking(state([appr], { [run.id]: run }))).toEqual([helperMain.id]);
  });
});
