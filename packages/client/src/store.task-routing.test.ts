import { describe, expect, test } from "bun:test";
import type {
  Approval,
  BotId,
  BrowserHelp,
  Conversation,
  ConversationId,
  DesktopHelp,
  Event,
  Run,
  SecretQuarantine,
  SecretRequest,
  Task,
  TaskId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import {
  applyEvents,
  type HubState,
  initialState,
  NO_TASKS,
  reduce,
  selectBotMainConversationId,
  selectChatApprovals,
  selectChatBrowserHelps,
  selectChatDesktopHelps,
  selectChatQuarantines,
  selectChatScreenSessions,
  selectChatSecretRequests,
  selectConversationApprovals,
  selectMirrorBotId,
  selectRoutedTasks,
  selectTaskTargetConversationId,
  selectUnattachedBotTasks,
  selectWaitingApprovals,
} from "./store.ts";

const { ids } = fixtures;
const T0 = 1_791_000_000_000;

function ev<E extends Event>(seq: number, e: Omit<E, "seq" | "ts">): Event {
  return { seq, ts: T0 + seq, ...e } as Event;
}

function apply(...events: Event[]): HubState {
  return applyEvents(initialState, events);
}

const HELPER_BOT_ID = "bot_helper01" as BotId;
const MAIN_BOSS_ID = "cnv_main_boss01" as ConversationId;
const MAIN_HELPER_ID = "cnv_main_help01" as ConversationId;
const TOPIC_SOURCE_ID = "cnv_topic_src1" as ConversationId;

const mainBoss: Conversation = {
  ...fixtures.conversation,
  id: MAIN_BOSS_ID,
  botId: ids.boss,
  title: "Boss",
  kind: "main",
  createdAt: T0 + 1,
  updatedAt: T0 + 1,
};

const mainHelper: Conversation = {
  ...fixtures.conversation,
  id: MAIN_HELPER_ID,
  botId: HELPER_BOT_ID,
  title: "Helper",
  kind: "main",
  createdAt: T0 + 2,
  updatedAt: T0 + 2,
};

const topicSource: Conversation = {
  ...fixtures.conversation,
  id: TOPIC_SOURCE_ID,
  botId: ids.boss,
  title: "Topic source",
  kind: "topic",
  createdAt: T0 + 3,
  updatedAt: T0 + 3,
};

const taskConv1: Conversation = {
  ...fixtures.conversation,
  id: ids.taskConversation1,
  botId: ids.boss,
  title: fixtures.taskWorking.title,
  kind: "topic",
  expiryDays: null,
  createdAt: T0 + 10,
  updatedAt: T0 + 10,
};

const taskConv2: Conversation = {
  ...fixtures.conversation,
  id: ids.taskConversation2,
  botId: HELPER_BOT_ID,
  title: "Helper task",
  kind: "topic",
  expiryDays: null,
  createdAt: T0 + 11,
  updatedAt: T0 + 11,
};

describe("background task target-chat routing & merged interactive card selectors", () => {
  test("resolves sourceConversationId when live/unarchived/non-task, otherwise falls back to assigned bot main chat", () => {
    const taskFromTopic: Task = {
      ...fixtures.taskWorking,
      id: ids.task1,
      botId: HELPER_BOT_ID,
      conversationId: ids.taskConversation1,
      sourceConversationId: TOPIC_SOURCE_ID,
    };
    const taskWithoutSource: Task = {
      ...fixtures.taskWorking,
      id: ids.task2,
      botId: HELPER_BOT_ID,
      conversationId: ids.taskConversation2,
    };
    const nestedTask: Task = {
      ...fixtures.taskWorking,
      id: "tsk_nested01" as TaskId,
      botId: ids.boss,
      conversationId: "cnv_task_nest1" as ConversationId,
      sourceConversationId: ids.taskConversation1,
    };

    let s = apply(
      ev(1, { type: "conversation.created", data: { conversation: mainBoss } }),
      ev(2, {
        type: "conversation.created",
        data: { conversation: mainHelper },
      }),
      ev(3, {
        type: "conversation.created",
        data: { conversation: topicSource },
      }),
      ev(4, {
        type: "conversation.created",
        data: { conversation: taskConv1 },
      }),
      ev(5, {
        type: "conversation.created",
        data: { conversation: taskConv2 },
      }),
      ev(6, { type: "task.updated", data: { task: taskFromTopic } }),
      ev(7, { type: "task.updated", data: { task: taskWithoutSource } }),
      ev(8, { type: "task.updated", data: { task: nestedTask } }),
    );

    expect(selectTaskTargetConversationId(s, taskFromTopic.id)).toBe(
      TOPIC_SOURCE_ID,
    );
    expect(selectTaskTargetConversationId(s, taskWithoutSource.id)).toBe(
      MAIN_HELPER_ID,
    );
    // Source conversation belonging to another task must NOT be targeted; falls back to Boss's main chat.
    expect(selectTaskTargetConversationId(s, nestedTask.id)).toBe(MAIN_BOSS_ID);

    // Archiving sourceConversationId switches routing to assigned bot's active main chat.
    s = reduce(
      s,
      ev(9, {
        type: "conversation.updated",
        data: { conversation: { ...topicSource, archivedAt: T0 + 20 } },
      }),
    );
    expect(selectTaskTargetConversationId(s, taskFromTopic.id)).toBe(
      MAIN_HELPER_ID,
    );

    // Deleting a sourceConversationId also falls back cleanly.
    const taskFromDeletedSource: Task = {
      ...taskFromTopic,
      sourceConversationId: "cnv_deleted01" as ConversationId,
    };
    s = reduce(
      s,
      ev(10, { type: "task.updated", data: { task: taskFromDeletedSource } }),
    );
    expect(selectTaskTargetConversationId(s, taskFromTopic.id)).toBe(
      MAIN_HELPER_ID,
    );
  });

  test("handles task handoff routing and unattached bot draft fallback until main chat arrives", () => {
    const task: Task = {
      ...fixtures.taskWorking,
      id: ids.task1,
      botId: HELPER_BOT_ID,
      conversationId: ids.taskConversation1,
    };
    const taskApproval: Approval = {
      ...fixtures.approval,
      id: "apr_unattached1" as Approval["id"],
      conversationId: ids.taskConversation1,
      status: "pending",
      createdAt: T0 + 100,
    };

    let s = apply(
      ev(1, { type: "conversation.created", data: { conversation: mainBoss } }),
      ev(2, {
        type: "conversation.created",
        data: { conversation: taskConv1 },
      }),
      ev(3, { type: "task.updated", data: { task } }),
      ev(4, { type: "approval.requested", data: { approval: taskApproval } }),
    );

    // Helper bot has no main chat yet -> task sits in unattachedTasksByBot and surfaces under fallbackBotId.
    expect(selectTaskTargetConversationId(s, task.id)).toBeUndefined();
    expect(selectUnattachedBotTasks(s, HELPER_BOT_ID)).toEqual([task]);
    expect(selectChatApprovals(s, undefined, HELPER_BOT_ID)).toEqual([
      taskApproval,
    ]);
    expect(selectChatApprovals(s, MAIN_BOSS_ID)).toEqual([]);

    // When helper's main chat is created, routing seamlessly attaches to it.
    s = reduce(
      s,
      ev(5, {
        type: "conversation.created",
        data: { conversation: mainHelper },
      }),
    );
    expect(selectTaskTargetConversationId(s, task.id)).toBe(MAIN_HELPER_ID);
    expect(selectUnattachedBotTasks(s, HELPER_BOT_ID)).toBe(NO_TASKS);
    expect(selectRoutedTasks(s, MAIN_HELPER_ID)).toEqual([task]);
    expect(selectChatApprovals(s, MAIN_HELPER_ID)).toEqual([taskApproval]);

    // Handoff without sourceConversationId transfers target chat to Boss's main chat.
    s = reduce(
      s,
      ev(6, {
        type: "task.updated",
        data: {
          task: {
            ...task,
            botId: ids.boss,
            handedOffFromBotId: HELPER_BOT_ID,
          },
        },
      }),
    );
    expect(selectTaskTargetConversationId(s, task.id)).toBe(MAIN_BOSS_ID);
    expect(selectChatApprovals(s, MAIN_HELPER_ID)).toEqual([]);
    expect(selectChatApprovals(s, MAIN_BOSS_ID)).toEqual([taskApproval]);
  });

  test("merges all 6 interactive card types chronologically and excludes resolved task items and OQ-01 cross-user approvals", () => {
    const task1: Task = {
      ...fixtures.taskWorking,
      id: ids.task1,
      botId: ids.boss,
      conversationId: ids.taskConversation1,
      sourceConversationId: MAIN_BOSS_ID,
    };
    const task2: Task = {
      ...fixtures.taskWorking,
      id: ids.task2,
      botId: HELPER_BOT_ID,
      conversationId: ids.taskConversation2,
      sourceConversationId: MAIN_BOSS_ID,
    };
    const taskRun2: Run = {
      ...fixtures.run,
      id: "run_task2_01" as Run["id"],
      conversationId: ids.taskConversation2,
      botId: HELPER_BOT_ID,
      trigger: "task",
      status: "running",
    };

    const directAppr: Approval = {
      ...fixtures.approval,
      id: "apr_direct01" as Approval["id"],
      conversationId: MAIN_BOSS_ID,
      createdAt: T0 + 20,
      status: "pending",
    };
    const task1Appr: Approval = {
      ...fixtures.approval,
      id: "apr_task1_01" as Approval["id"],
      conversationId: ids.taskConversation1,
      createdAt: T0 + 10,
      status: "pending",
    };
    const task2Appr: Approval = {
      ...fixtures.approval,
      id: "apr_task2_01" as Approval["id"],
      conversationId: ids.taskConversation2,
      createdAt: T0 + 30,
      status: "pending",
    };
    const resolvedTaskAppr: Approval = {
      ...fixtures.approval,
      id: "apr_task1_done" as Approval["id"],
      conversationId: ids.taskConversation1,
      createdAt: T0 + 5,
      status: "approved",
      decidedAt: T0 + 6,
    };
    // OQ-01 cross-user approval on a shared device: MUST NEVER mirror into chat!
    const crossUserTaskAppr: Approval = {
      ...fixtures.approval,
      id: "apr_oq01_task" as Approval["id"],
      userId: ids.member,
      deciderId: ids.owner,
      conversationId: "cnv_member_task" as ConversationId,
      createdAt: T0 + 15,
      status: "pending",
    };

    const taskSecretPending: SecretRequest = {
      ...fixtures.secretRequest,
      id: "srq_task_pend1" as SecretRequest["id"],
      conversationId: ids.taskConversation1,
      createdAt: T0 + 12,
      status: "pending",
    };
    const taskSecretDone: SecretRequest = {
      ...fixtures.secretRequest,
      id: "srq_task_done1" as SecretRequest["id"],
      conversationId: ids.taskConversation1,
      createdAt: T0 + 8,
      status: "submitted",
      resolvedAt: T0 + 9,
    };
    const directSecret: SecretRequest = {
      ...fixtures.secretRequest,
      id: "srq_direct01" as SecretRequest["id"],
      conversationId: MAIN_BOSS_ID,
      createdAt: T0 + 25,
      status: "pending",
    };

    const taskBrowserHelp: BrowserHelp = {
      ...fixtures.browserHelp,
      id: "bhp_task1_01" as BrowserHelp["id"],
      conversationId: ids.taskConversation1,
      createdAt: T0 + 14,
      status: "waiting",
    };
    const taskDesktopHelp: DesktopHelp = {
      ...fixtures.desktopHelp,
      id: "dhf_task2_01" as DesktopHelp["id"],
      conversationId: ids.taskConversation2,
      createdAt: T0 + 18,
      status: "waiting",
    };
    const taskQuarantinePending: SecretQuarantine = {
      ...fixtures.quarantine,
      id: "q_task2_01" as SecretQuarantine["id"],
      runId: taskRun2.id,
      createdAt: T0 + 16,
      status: "pending",
    };
    const taskQuarantineResolved: SecretQuarantine = {
      ...fixtures.quarantine,
      id: "q_task2_done" as SecretQuarantine["id"],
      runId: taskRun2.id,
      createdAt: T0 + 4,
      status: "kept",
      resolvedAt: T0 + 7,
    };

    let s = apply(
      ev(1, { type: "conversation.created", data: { conversation: mainBoss } }),
      ev(2, {
        type: "conversation.created",
        data: { conversation: taskConv1 },
      }),
      ev(3, {
        type: "conversation.created",
        data: { conversation: taskConv2 },
      }),
      ev(4, { type: "task.updated", data: { task: task1 } }),
      ev(5, { type: "task.updated", data: { task: task2 } }),
      ev(6, { type: "run.started", data: { run: taskRun2 } }),
      ev(7, { type: "approval.requested", data: { approval: directAppr } }),
      ev(8, { type: "approval.requested", data: { approval: task1Appr } }),
      ev(9, { type: "approval.requested", data: { approval: task2Appr } }),
      ev(10, {
        type: "approval.resolved",
        data: { approval: resolvedTaskAppr },
      }),
      ev(11, {
        type: "approval.requested",
        data: { approval: crossUserTaskAppr },
      }),
      ev(12, {
        type: "secret.requested",
        data: { request: taskSecretPending },
      }),
      ev(13, { type: "secret.resolved", data: { request: taskSecretDone } }),
      ev(14, { type: "secret.requested", data: { request: directSecret } }),
      ev(15, { type: "browser.help", data: { help: taskBrowserHelp } }),
      ev(16, { type: "desktop.help", data: { help: taskDesktopHelp } }),
      ev(17, {
        type: "secret.quarantined",
        data: { quarantine: taskQuarantinePending },
      }),
      ev(18, {
        type: "secret.quarantineResolved",
        data: { quarantine: taskQuarantineResolved },
      }),
      ev(19, {
        type: "screen_session.changed",
        data: {
          deviceId: ids.pc,
          botId: ids.boss,
          conversationId: MAIN_BOSS_ID,
          expiresAt: T0 + 500_000,
        },
      }),
      ev(20, {
        type: "screen_session.changed",
        data: {
          deviceId: ids.vm,
          botId: HELPER_BOT_ID,
          conversationId: ids.taskConversation2,
          expiresAt: T0 + 100_000,
        },
      }),
    );

    expect(selectChatApprovals(s, MAIN_BOSS_ID).map((a) => a.id)).toEqual([
      task1Appr.id,
      directAppr.id,
      task2Appr.id,
    ]);
    expect(selectWaitingApprovals(s).map((a) => a.id)).toEqual([
      crossUserTaskAppr.id,
    ]);
    expect(selectChatSecretRequests(s, MAIN_BOSS_ID).map((r) => r.id)).toEqual([
      taskSecretPending.id,
      directSecret.id,
    ]);
    expect(selectChatBrowserHelps(s, MAIN_BOSS_ID).map((h) => h.id)).toEqual([
      taskBrowserHelp.id,
    ]);
    expect(selectChatDesktopHelps(s, MAIN_BOSS_ID).map((h) => h.id)).toEqual([
      taskDesktopHelp.id,
    ]);
    expect(selectChatQuarantines(s, MAIN_BOSS_ID).map((q) => q.id)).toEqual([
      taskQuarantinePending.id,
    ]);
    expect(
      selectChatScreenSessions(s, MAIN_BOSS_ID).map((g) => g.conversationId),
    ).toEqual([ids.taskConversation2, MAIN_BOSS_ID]);

    // Single source of truth: resolving task1's approval removes it from bot chat and updates task store.
    s = reduce(
      s,
      ev(21, {
        type: "approval.resolved",
        data: {
          approval: { ...task1Appr, status: "approved", decidedAt: T0 + 50 },
        },
      }),
    );
    expect(selectChatApprovals(s, MAIN_BOSS_ID).map((a) => a.id)).toEqual([
      directAppr.id,
      task2Appr.id,
    ]);
  });

  test("preserves referential stability and ignores Object.prototype keys", () => {
    const task: Task = {
      ...fixtures.taskWorking,
      id: ids.task1,
      botId: ids.boss,
      conversationId: ids.taskConversation1,
      sourceConversationId: MAIN_BOSS_ID,
    };
    const taskAppr: Approval = {
      ...fixtures.approval,
      id: "apr_stable1" as Approval["id"],
      conversationId: ids.taskConversation1,
      status: "pending",
    };

    const s1 = apply(
      ev(1, { type: "conversation.created", data: { conversation: mainBoss } }),
      ev(2, {
        type: "conversation.created",
        data: { conversation: taskConv1 },
      }),
      ev(3, { type: "task.updated", data: { task } }),
      ev(4, { type: "approval.requested", data: { approval: taskAppr } }),
    );
    const a1 = selectChatApprovals(s1, MAIN_BOSS_ID);
    const r1 = selectRoutedTasks(s1, MAIN_BOSS_ID);
    expect(selectChatApprovals(s1, MAIN_BOSS_ID)).toBe(a1);
    expect(selectRoutedTasks(s1, MAIN_BOSS_ID)).toBe(r1);

    // Unrelated event (device.updated) must preserve exact selector references.
    const s2 = reduce(
      s1,
      ev(5, { type: "device.updated", data: { device: fixtures.pc } }),
    );
    expect(selectChatApprovals(s2, MAIN_BOSS_ID)).toBe(a1);
    expect(selectRoutedTasks(s2, MAIN_BOSS_ID)).toBe(r1);

    for (const key of ["__proto__", "constructor", "toString", "valueOf"]) {
      expect(selectTaskTargetConversationId(s2, key)).toBeUndefined();
      expect(selectRoutedTasks(s2, key)).toBe(NO_TASKS);
      expect(selectUnattachedBotTasks(s2, key)).toBe(NO_TASKS);
      expect(selectChatApprovals(s2, key)).toEqual([]);
      expect(selectChatSecretRequests(s2, key)).toEqual([]);
      expect(selectChatBrowserHelps(s2, key)).toEqual([]);
      expect(selectChatDesktopHelps(s2, key)).toEqual([]);
      expect(selectChatQuarantines(s2, key)).toEqual([]);
      expect(selectChatScreenSessions(s2, key)).toEqual([]);
    }
  });

  test("mirrors a bot's task approvals into its main chat wherever the task came from, follows handoff, and never leaks into another bot's main chat", () => {
    // Task spawned from Boss's topic, then handed off to Helper. The task thread still
    // carries Boss's botId (stale), but the task is Helper's now.
    const handedOff: Task = {
      ...fixtures.taskWorking,
      id: ids.task1,
      botId: HELPER_BOT_ID,
      handedOffFromBotId: ids.boss,
      conversationId: ids.taskConversation1,
      sourceConversationId: TOPIC_SOURCE_ID,
    };
    const appr: Approval = {
      ...fixtures.approval,
      id: "apr_handoff01" as Approval["id"],
      conversationId: ids.taskConversation1,
      status: "pending",
      createdAt: T0 + 40,
    };
    const otherTaskAppr: Approval = {
      ...fixtures.approval,
      id: "apr_other_task" as Approval["id"],
      conversationId: ids.taskConversation2,
      status: "pending",
      createdAt: T0 + 41,
    };
    const otherTask: Task = {
      ...fixtures.taskWorking,
      id: ids.task2,
      botId: HELPER_BOT_ID,
      conversationId: ids.taskConversation2,
    };

    let s = apply(
      ev(1, { type: "conversation.created", data: { conversation: mainBoss } }),
      ev(2, {
        type: "conversation.created",
        data: { conversation: mainHelper },
      }),
      ev(3, {
        type: "conversation.created",
        data: { conversation: topicSource },
      }),
      ev(4, {
        type: "conversation.created",
        data: { conversation: taskConv1 },
      }),
      ev(5, {
        type: "conversation.created",
        data: { conversation: taskConv2 },
      }),
      ev(6, { type: "task.updated", data: { task: handedOff } }),
      ev(7, { type: "task.updated", data: { task: otherTask } }),
      ev(8, { type: "approval.requested", data: { approval: appr } }),
      ev(9, { type: "approval.requested", data: { approval: otherTaskAppr } }),
    );

    // The primary target stays the live source chat (notifications are unchanged).
    expect(selectTaskTargetConversationId(s, handedOff.id)).toBe(
      TOPIC_SOURCE_ID,
    );
    // The task thread shows only its own approval, once.
    expect(selectChatApprovals(s, ids.taskConversation1)).toEqual([appr]);
    expect(selectChatApprovals(s, ids.taskConversation2)).toEqual([
      otherTaskAppr,
    ]);
    // The source topic and the assigned bot's main chat (and draft) mirror it.
    expect(selectChatApprovals(s, TOPIC_SOURCE_ID)).toEqual([appr]);
    expect(selectChatApprovals(s, MAIN_HELPER_ID).map((a) => a.id)).toEqual([
      appr.id,
      otherTaskAppr.id,
    ]);
    expect(
      selectChatApprovals(s, undefined, HELPER_BOT_ID).map((a) => a.id),
    ).toEqual([appr.id, otherTaskAppr.id]);
    // Boss's main chat does NOT get it back through the stale task thread botId.
    expect(selectChatApprovals(s, MAIN_BOSS_ID)).toEqual([]);
    expect(selectChatApprovals(s, undefined, ids.boss)).toEqual([]);
    expect(selectMirrorBotId(s, ids.taskConversation1)).toBe(HELPER_BOT_ID);

    // Handed off without a source: the source topic drops it, Boss's main chat still never gets it.
    s = reduce(
      s,
      ev(10, {
        type: "task.updated",
        data: { task: { ...handedOff, sourceConversationId: undefined } },
      }),
    );
    expect(selectChatApprovals(s, TOPIC_SOURCE_ID)).toEqual([]);
    expect(selectChatApprovals(s, MAIN_BOSS_ID)).toEqual([]);
    expect(selectChatApprovals(s, MAIN_HELPER_ID).map((a) => a.id)).toEqual([
      appr.id,
      otherTaskAppr.id,
    ]);

    // Resolving it removes it from the main chat at once; the task thread keeps only the outcome.
    s = reduce(
      s,
      ev(11, {
        type: "approval.resolved",
        data: {
          approval: { ...appr, status: "denied", decidedAt: T0 + 50 },
        },
      }),
    );
    expect(selectChatApprovals(s, MAIN_HELPER_ID).map((a) => a.id)).toEqual([
      otherTaskAppr.id,
    ]);
    expect(
      selectChatApprovals(s, ids.taskConversation1).filter(
        (a) => a.status === "pending",
      ),
    ).toEqual([]);
  });

  test("mirrors topic, not-yet-synced task thread, and unknown-conversation run approvals into the bot's main chat only", () => {
    const helperUnsynced = "cnv_unsynced01" as ConversationId;
    const archivedTopic: Conversation = {
      ...topicSource,
      id: "cnv_archived01" as ConversationId,
      archivedAt: T0 + 4,
    };
    const topicAppr: Approval = {
      ...fixtures.approval,
      id: "apr_topic01" as Approval["id"],
      conversationId: TOPIC_SOURCE_ID,
      status: "pending",
      createdAt: T0 + 30,
    };
    const crossUserTopicAppr: Approval = {
      ...fixtures.approval,
      id: "apr_topic_oq01" as Approval["id"],
      conversationId: TOPIC_SOURCE_ID,
      userId: ids.member,
      deciderId: ids.owner,
      status: "pending",
      createdAt: T0 + 31,
    };
    const archivedAppr: Approval = {
      ...fixtures.approval,
      id: "apr_archived01" as Approval["id"],
      conversationId: archivedTopic.id,
      status: "pending",
      createdAt: T0 + 32,
    };
    // Helper's task thread arrived, its Task record has not.
    const unsyncedTaskAppr: Approval = {
      ...fixtures.approval,
      id: "apr_task_nosync" as Approval["id"],
      conversationId: ids.taskConversation2,
      status: "pending",
      createdAt: T0 + 33,
    };
    const helperRun: Run = {
      ...fixtures.run,
      id: "run_unsynced01" as Run["id"],
      conversationId: helperUnsynced,
      botId: HELPER_BOT_ID,
      trigger: "task",
      status: "awaiting_approval",
    };
    const orphanAppr: Approval = {
      ...fixtures.approval,
      id: "apr_orphan01" as Approval["id"],
      runId: helperRun.id,
      conversationId: helperUnsynced,
      status: "pending",
      createdAt: T0 + 34,
    };

    let s = apply(
      ev(1, { type: "conversation.created", data: { conversation: mainBoss } }),
      ev(2, {
        type: "conversation.created",
        data: { conversation: mainHelper },
      }),
      ev(3, {
        type: "conversation.created",
        data: { conversation: topicSource },
      }),
      ev(4, {
        type: "conversation.created",
        data: { conversation: archivedTopic },
      }),
      ev(5, {
        type: "conversation.created",
        data: { conversation: taskConv2 },
      }),
      ev(6, { type: "run.started", data: { run: helperRun } }),
      ev(7, { type: "approval.requested", data: { approval: topicAppr } }),
      ev(8, {
        type: "approval.requested",
        data: { approval: crossUserTopicAppr },
      }),
      ev(9, { type: "approval.requested", data: { approval: archivedAppr } }),
      ev(10, {
        type: "approval.requested",
        data: { approval: unsyncedTaskAppr },
      }),
      ev(11, { type: "approval.requested", data: { approval: orphanAppr } }),
    );

    expect(selectBotMainConversationId(s, ids.boss)).toBe(MAIN_BOSS_ID);
    expect(selectBotMainConversationId(s, HELPER_BOT_ID)).toBe(MAIN_HELPER_ID);
    // Topic approval mirrors into Boss's main chat; the OQ-01 one and the archived topic's don't.
    expect(selectChatApprovals(s, MAIN_BOSS_ID)).toEqual([topicAppr]);
    // The topic itself still shows its direct approvals (any status), unchanged.
    expect(selectChatApprovals(s, TOPIC_SOURCE_ID)).toBe(
      selectConversationApprovals(s, TOPIC_SOURCE_ID),
    );
    // Helper's unsynced task thread and its unknown-conversation run mirror into Helper's main chat.
    const helperMain = selectChatApprovals(s, MAIN_HELPER_ID);
    expect(helperMain.map((a) => a.id)).toEqual([
      unsyncedTaskAppr.id,
      orphanAppr.id,
    ]);
    expect(selectMirrorBotId(s, helperUnsynced, helperRun.id)).toBe(
      HELPER_BOT_ID,
    );
    expect(selectMirrorBotId(s, MAIN_BOSS_ID)).toBeUndefined();
    expect(selectMirrorBotId(s, archivedTopic.id)).toBeUndefined();

    // An unrelated run change keeps the exact list reference.
    s = reduce(
      s,
      ev(12, {
        type: "run.updated",
        data: { run: { ...fixtures.run, id: "run_other01" as Run["id"] } },
      }),
    );
    expect(selectChatApprovals(s, MAIN_HELPER_ID)).toBe(helperMain);

    // Once the Task record syncs, the thread stops mirroring anything but its own approvals.
    s = reduce(
      s,
      ev(13, {
        type: "task.updated",
        data: {
          task: {
            ...fixtures.taskWorking,
            id: ids.task2,
            botId: HELPER_BOT_ID,
            conversationId: ids.taskConversation2,
          },
        },
      }),
    );
    expect(selectChatApprovals(s, ids.taskConversation2)).toEqual([
      unsyncedTaskAppr,
    ]);
    expect(selectChatApprovals(s, MAIN_HELPER_ID).map((a) => a.id)).toEqual([
      unsyncedTaskAppr.id,
      orphanAppr.id,
    ]);
    expect(selectChatApprovals(s, MAIN_BOSS_ID)).toEqual([topicAppr]);
  });
});
