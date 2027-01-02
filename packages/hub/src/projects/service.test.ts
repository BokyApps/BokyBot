import { afterEach, describe, expect, test } from "bun:test";
import {
  type Approval,
  type Bot,
  type BotId,
  type BrowserHelp,
  type ConversationId,
  DesktopBoxId,
  type DesktopHelp,
  ErrorCode,
  type Event,
  MAX_TASK_CHECKINS,
  MAX_TASK_STALL_RECOVERIES,
  newId,
  quarantinePlaceholder,
  RpcError,
  type Run,
  type RunId,
  type SecretQuarantine,
  type SecretRequest,
  TASKS_MAX,
  type Task,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import type { ClientConnection } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { PushRequest } from "../push/sender.ts";
import { createPush } from "../push/service.ts";
import {
  ANTIGRAVITY_AUTH_TRANSIENT,
  ANTIGRAVITY_SIGN_IN_REQUIRED,
} from "../runtimes/antigravity.ts";
import {
  createEventStream,
  type EventInput,
  type EventStream,
} from "../stream/event-stream.ts";
import {
  CHECKIN_TRANSIENT_RETRY_DELAY_MS,
  CHECKIN_TRANSIENT_RETRY_PROMPT,
  createProjectService,
  inferAutoSettledOutcome,
  MAX_CHECKIN_TRANSIENT_RETRIES,
  type ProjectService,
  resolveBrainSwarm,
  SETTLED_TASK_SWEEP_MS,
  SETTLED_TASK_TTL_MS,
  STALL_RECOVERY_DELAY_MS,
  STALL_RECOVERY_PROMPT,
} from "./service.ts";

function must<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label}`);
  }
  return value;
}

interface SentCall {
  userId: UserId;
  params: SendParams;
  origin?: RunOrigin | undefined;
}

describe("resolveBrainSwarm", () => {
  test("resolves direct runtime accounts and model presets independently", () => {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "Owner", "owner");

    storage.runtimeAccounts.add("claude-code", "work", T0);
    const preset = storage.modelPresets.create(owner.user.id, {
      id: newId("modelPreset"),
      scope: "user",
      name: "SwarmPreset",
      providerId: owner.provider.id,
      model: "m1",
      createdAt: T0,
    });

    const botWork: Bot = {
      ...owner.bot,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "work",
      },
    };
    const botDirect: Bot = {
      ...owner.bot,
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    };
    const botPreset: Bot = {
      ...owner.bot,
      brain: undefined,
      modelPresetId: preset.id,
    };

    // Initially off everywhere.
    expect(resolveBrainSwarm(storage, botDirect)).toBe(false);
    expect(resolveBrainSwarm(storage, botWork)).toBe(false);
    expect(resolveBrainSwarm(storage, botPreset)).toBe(false);

    // Enabling a secondary runtime account applies only to that account.
    storage.runtimeSettings.setAllowSwarm(
      "harness:claude-code:work",
      true,
      T0 + 1,
    );
    expect(resolveBrainSwarm(storage, botWork)).toBe(true);
    expect(resolveBrainSwarm(storage, botDirect)).toBe(false);

    // Direct runtime + preset brain resolution.
    storage.runtimeSettings.setAllowSwarm(
      "harness:claude-code:default",
      true,
      T0 + 3,
    );
    storage.runtimeSettings.setAllowSwarm(
      `api:${owner.provider.id}`,
      true,
      T0 + 4,
    );
    expect(resolveBrainSwarm(storage, botDirect)).toBe(true);
    expect(resolveBrainSwarm(storage, botPreset)).toBe(true);
  });
});

describe("createProjectService", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function setup(opts?: {
    featureEnabled?: boolean;
    settledSweepMs?: number;
    logger?: Pick<Logger, "info" | "warn" | "error">;
    deleteConversationOverride?: (
      userId: UserId,
      conversationId: ConversationId,
      realDelete: (userId: UserId, conversationId: ConversationId) => boolean,
    ) => boolean;
    sendBehavior?: (
      userId: UserId,
      params: SendParams,
      origin?: RunOrigin,
    ) => Promise<{
      conversationId: ConversationId;
      messageId: ReturnType<typeof newId<"message">>;
      runId: RunId;
      done: Promise<Run>;
    }>;
  }) {
    let nowMs = T0 + 1_000;
    const storage = memoryStorage(() => nowMs);
    const owner = seedTenant(storage, "Owner", "owner");
    const member = seedTenant(storage, "Member", "member");
    const helperBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Helper",
      avatar: "preset:worker",
      instructions: "Help out.",
      allowedDevices: "all",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    const archivedBot = storage.bots.create(owner.user.id, {
      id: newId("bot"),
      name: "Archived",
      avatar: "preset:worker",
      instructions: "Old",
      allowedDevices: "all",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
    });
    storage.bots.update(owner.user.id, archivedBot.id, {
      archivedAt: T0 + 11,
    });

    const emitted: Array<{ userId: UserId; event: EventInput }> = [];
    const sent: SentCall[] = [];
    const stopped: Array<{
      userId: UserId;
      conversationId: ConversationId;
      dropWaiting?: boolean;
    }> = [];
    const cancelledApprovals: Array<{
      userId: UserId;
      conversationId: ConversationId;
    }> = [];
    let featureEnabled = opts?.featureEnabled ?? true;

    const realStream = createEventStream({ storage, logger: silentLogger });
    const stream: Pick<EventStream, "commit" | "deleteConversation"> = {
      commit(fn) {
        return realStream.commit((emit) =>
          fn((userId, event) => {
            emitted.push({ userId, event });
            emit(userId, event);
          }),
        );
      },
      deleteConversation(userId, conversationId) {
        const removed = opts?.deleteConversationOverride
          ? opts.deleteConversationOverride(userId, conversationId, (u, c) =>
              realStream.deleteConversation(u, c),
            )
          : realStream.deleteConversation(userId, conversationId);
        if (removed) {
          emitted.push({
            userId,
            event: { type: "conversation.deleted", data: { conversationId } },
          });
        }
        return removed;
      },
    };

    const service: ProjectService = createProjectService({
      db: storage.db,
      stream,
      bots: storage.bots,
      conversations: storage.conversations,
      messages: storage.messages,
      runs: storage.runs,
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      runtimeSettings: storage.runtimeSettings,
      modelPresets: storage.modelPresets,
      runtimeAccounts: storage.runtimeAccounts,
      isOwner: (userId) => storage.users.get(userId)?.role === "owner",
      isFeatureEnabled: () => featureEnabled,
      ...(opts?.settledSweepMs !== undefined
        ? { settledSweepMs: opts.settledSweepMs }
        : {}),
      ...(opts?.logger ? { logger: opts.logger } : {}),
      now: () => nowMs,
      cancelApprovalsForConversation: (userId, conversationId) => {
        cancelledApprovals.push({ userId, conversationId });
        return 0;
      },
      stopConversation: (userId, conversationId, stopOpts) => {
        stopped.push({
          userId,
          conversationId,
          ...(stopOpts?.dropWaiting ? { dropWaiting: true } : {}),
        });
        return 1;
      },
      send: async (userId, params, origin) => {
        sent.push({ userId, params, origin });
        if (opts?.sendBehavior) {
          return opts.sendBehavior(userId, params, origin);
        }
        const convId = params.conversationId ?? owner.conversation.id;
        const isTask = origin !== undefined && "task" in origin;
        const runId = newId("run");
        const messageId = newId("message");
        const run = storage.runs.create(userId, {
          id: runId,
          botId:
            storage.conversations.get(userId, convId)?.botId ?? owner.bot.id,
          conversationId: convId,
          trigger: isTask ? "task" : "user",
          status: "running",
          startedAt: nowMs,
        });
        return {
          conversationId: convId,
          messageId,
          runId,
          done: Promise.resolve(run),
        };
      },
    });
    cleanups.push(() => service.close());

    return {
      storage,
      owner,
      member,
      helperBot,
      archivedBot,
      emitted,
      sent,
      stopped,
      cancelledApprovals,
      service,
      now: () => nowMs,
      advance: (ms: number) => {
        nowMs += ms;
      },
      setFeatureEnabled: (v: boolean) => {
        featureEnabled = v;
      },
    };
  }

  test("createTask creates permanent topic conversation, emits events, and dispatches run immediately", async () => {
    const { storage, owner, helperBot, emitted, sent, service } = setup();
    const taintSources: TrustSource[] = ["web"];

    const task = await service.createTask(
      owner.user.id,
      { kind: "bot", botId: owner.bot.id },
      {
        prompt: "  Line one\twith   spaces  \nSecond line details  ",
        botId: helperBot.id,
        sourceConversationId: owner.conversation.id,
      },
      {
        sourceRunId: owner.run.id,
        tainted: true,
        taintSources,
        originDeviceId: owner.device.id,
      },
    );

    expect(task.title).toBe("Line one with spaces");
    expect(task.state).toBe("working");
    expect(task.botId).toBe(helperBot.id);
    expect(task.sourceConversationId).toBe(owner.conversation.id);
    expect(task.createdBy).toEqual({ kind: "bot", botId: owner.bot.id });
    expect(task.lastRunId).toBeDefined();
    expect(task.lastRunStatus).toBe("running");

    const conv = storage.conversations.get(owner.user.id, task.conversationId);
    expect(conv?.kind).toBe("topic");
    expect(conv?.expiryDays).toBeNull();
    expect(conv?.botId).toBe(helperBot.id);
    expect(conv?.title).toBe("Line one with spaces");

    await expect(
      service.createTask(
        owner.user.id,
        { kind: "user" },
        { prompt: "bad\u0007control", botId: owner.bot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.params.conversationId).toBe(task.conversationId);
    expect(sent[0]?.params.originDeviceId).toBe(owner.device.id);
    expect(sent[0]?.origin).toEqual({
      task: {
        taskId: task.id,
        sourceRunId: owner.run.id,
        tainted: true,
        taintSources,
        originDeviceId: owner.device.id,
      },
    });
    expect(emitted.map((e) => e.event.type)).toEqual([
      "conversation.created",
      "task.updated",
      "task.updated",
    ]);
  });

  test("createTask schedules future tasks without immediate send and marks immediate send failure cleanly", async () => {
    const futureSetup = setup();
    const future = await futureSetup.service.createTask(
      futureSetup.owner.user.id,
      { kind: "user" },
      {
        title: "Scheduled run",
        prompt: "Run later",
        botId: futureSetup.owner.bot.id,
        scheduledAt: T0 + 60_000,
      },
    );
    expect(future.scheduledAt).toBe(T0 + 60_000);
    expect(future.lastRunId).toBeUndefined();
    expect(futureSetup.sent).toHaveLength(0);

    const failSetup = setup({
      sendBehavior: async () => {
        throw new Error("boom");
      },
    });
    const failed = await failSetup.service.createTask(
      failSetup.owner.user.id,
      { kind: "user" },
      {
        title: "Broken immediate run",
        prompt: "Try running",
        botId: failSetup.owner.bot.id,
      },
    );
    expect(failed.lastRunStatus).toBe("failed");
    expect(failSetup.emitted.map((e) => e.event.type)).toEqual([
      "conversation.created",
      "task.updated",
      "task.updated",
    ]);
  });

  test("enforces owner-only access, projects feature toggle, active bot validation, and TASKS_MAX cap", async () => {
    const { storage, owner, member, archivedBot, service, setFeatureEnabled } =
      setup();

    await expect(
      service.createTask(
        member.user.id,
        { kind: "user" },
        { prompt: "Nope", botId: member.bot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    setFeatureEnabled(false);
    await expect(
      service.createTask(
        owner.user.id,
        { kind: "user" },
        { prompt: "Disabled", botId: owner.bot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
    setFeatureEnabled(true);

    await expect(
      service.createTask(
        owner.user.id,
        { kind: "user" },
        { prompt: "Archived bot", botId: archivedBot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    await expect(
      service.createTask(
        owner.user.id,
        { kind: "bot", botId: archivedBot.id },
        { prompt: "Archived actor", botId: owner.bot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });

    // Settled tasks must NOT count against TASKS_MAX: 200+ settled tasks still allow new tasks.
    let settledTaskId = newId("task");
    for (let i = 0; i < TASKS_MAX + 5; i++) {
      const conv = storage.conversations.create(owner.user.id, {
        id: newId("conversation"),
        botId: owner.bot.id,
        kind: "topic",
        expiryDays: null,
        title: `Settled ${i}`,
        createdAt: T0,
        updatedAt: T0,
      });
      const id = newId("task");
      if (i === 0) settledTaskId = id;
      service.repo.insert({
        id,
        userId: owner.user.id,
        botId: owner.bot.id,
        conversationId: conv.id,
        title: `Settled ${i}`,
        prompt: "p",
        state: "settled",
        createdBy: { kind: "user" },
        createdAt: T0,
        updatedAt: T0,
        settledAt: T0,
      });
    }
    const createdBeyondSettled = await service.createTask(
      owner.user.id,
      { kind: "user" },
      { prompt: "Allowed despite 205 settled tasks", botId: owner.bot.id },
    );
    expect(createdBeyondSettled.state).toBe("working");

    // Fill remaining active ("working") slots up to TASKS_MAX and verify Conflict on next insert or reopen.
    for (let i = 1; i < TASKS_MAX; i++) {
      const conv = storage.conversations.create(owner.user.id, {
        id: newId("conversation"),
        botId: owner.bot.id,
        kind: "topic",
        expiryDays: null,
        title: `T${i}`,
        createdAt: T0,
        updatedAt: T0,
      });
      service.repo.insert({
        id: newId("task"),
        userId: owner.user.id,
        botId: owner.bot.id,
        conversationId: conv.id,
        title: `T${i}`,
        prompt: "p",
        state: "working",
        createdBy: { kind: "user" },
        createdAt: T0,
        updatedAt: T0,
      });
    }
    await expect(
      service.createTask(
        owner.user.id,
        { kind: "user" },
        { prompt: "One too many", botId: owner.bot.id },
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.Conflict,
      message: `Maximum of ${TASKS_MAX} active tasks reached`,
    });
    expect(() =>
      service.updateTask(
        owner.user.id,
        { kind: "user" },
        { taskId: settledTaskId, state: "working" },
      ),
    ).toThrow(`Maximum of ${TASKS_MAX} active tasks reached`);
    await expect(
      service.runTaskNow(
        owner.user.id,
        { kind: "user" },
        { taskId: settledTaskId },
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.Conflict,
      message: `Maximum of ${TASKS_MAX} active tasks reached`,
    });
    await expect(
      service.steerTask(
        owner.user.id,
        { kind: "user" },
        { taskId: settledTaskId, message: "Reopen me", restart: true },
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.Conflict,
      message: `Maximum of ${TASKS_MAX} active tasks reached`,
    });
    expect(() =>
      service.scheduleCheckin(
        owner.user.id,
        { kind: "user" },
        { taskId: settledTaskId, delayMs: 60_000 },
      ),
    ).toThrow(`Maximum of ${TASKS_MAX} active tasks reached`);

    // Settling one active task immediately frees a slot for creating a new task.
    service.updateTask(
      owner.user.id,
      { kind: "user" },
      { taskId: createdBeyondSettled.id, state: "settled" },
    );
    const createdAfterSettle = await service.createTask(
      owner.user.id,
      { kind: "user" },
      { prompt: "Fits after settling one", botId: owner.bot.id },
    );
    expect(createdAfterSettle.state).toBe("working");
  });

  test("updateTask renames conversation, settles/reopens, and enforces scheduledAt mutation rules", async () => {
    const { storage, owner, emitted, service, advance } = setup();
    const scheduled = await service.createTask(
      owner.user.id,
      { kind: "user" },
      {
        title: "Before rename",
        prompt: "Check logs",
        botId: owner.bot.id,
        scheduledAt: T0 + 30_000,
      },
    );

    advance(1_000);
    const rescheduled = service.updateTask(
      owner.user.id,
      { kind: "user" },
      {
        taskId: scheduled.id,
        title: "After rename",
        scheduledAt: T0 + 40_000,
      },
    );
    expect(rescheduled.title).toBe("After rename");
    expect(rescheduled.scheduledAt).toBe(T0 + 40_000);
    expect(
      storage.conversations.get(owner.user.id, scheduled.conversationId)?.title,
    ).toBe("After rename");
    expect(emitted.some((e) => e.event.type === "conversation.updated")).toBe(
      true,
    );

    advance(1_000);
    const settled = service.updateTask(
      owner.user.id,
      { kind: "user" },
      { taskId: scheduled.id, state: "settled", scheduledAt: null },
    );
    expect(settled.state).toBe("settled");
    expect(settled.settledAt).toBeDefined();
    expect(settled.scheduledAt).toBeUndefined();

    // Now run the task and ensure non-null scheduledAt updates reject with Conflict.
    await service.runTaskNow(
      owner.user.id,
      { kind: "user" },
      { taskId: scheduled.id },
    );
    expect(() =>
      service.updateTask(
        owner.user.id,
        { kind: "user" },
        { taskId: scheduled.id, scheduledAt: T0 + 99_000 },
      ),
    ).toThrow(RpcError);
  });

  test("handoffTask reassigns lead bot, clears runtime session, inserts brain boundary, and guards in-thread self-handoff", async () => {
    const {
      storage,
      owner,
      helperBot,
      archivedBot,
      emitted,
      sent,
      stopped,
      service,
    } = setup();
    const task = await service.createTask(
      owner.user.id,
      { kind: "user" },
      {
        title: "Investigate incident",
        prompt: "Start investigating.",
        botId: owner.bot.id,
      },
    );
    const firstRunId = must(task.lastRunId, "firstRunId");
    storage.runtimeSessions.put(
      owner.user.id,
      task.conversationId,
      "claude-code",
      "session-1",
    );

    // Rejects same-bot or archived-bot handoffs.
    await expect(
      service.handoffTask(
        owner.user.id,
        { kind: "user" },
        { taskId: task.id, botId: owner.bot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(
      service.handoffTask(
        owner.user.id,
        { kind: "user" },
        { taskId: task.id, botId: archivedBot.id },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    // In-thread self-handoff: defer starting the target bot until run.finished + onRunSettled.
    const handed = await service.handoffTask(
      owner.user.id,
      { kind: "bot", botId: owner.bot.id },
      { taskId: task.id, botId: helperBot.id, note: "Focus on SQL queries." },
      {
        inTaskConversation: true,
        runId: firstRunId,
        originDeviceId: owner.device.id,
      },
    );
    expect(handed.botId).toBe(helperBot.id);
    expect(handed.handedOffFromBotId).toBe(owner.bot.id);
    expect(handed.state).toBe("working");
    expect(stopped).toHaveLength(0);
    expect(sent).toHaveLength(1); // Only the initial createTask send so far.
    expect(
      storage.runtimeSessions.get(
        owner.user.id,
        task.conversationId,
        "claude-code",
      ),
    ).toBeNull();
    expect(
      storage.conversations.get(owner.user.id, task.conversationId)?.botId,
    ).toBe(helperBot.id);

    const msgs = storage.messages.listByConversation(
      owner.user.id,
      task.conversationId,
    );
    expect(
      msgs.some(
        (m) =>
          m.boundary?.kind === "brain" &&
          m.boundary.label ===
            `Handed off from ${owner.bot.name} to ${helperBot.name}`,
      ),
    ).toBe(true);
    expect(emitted.some((e) => e.event.type === "message.created")).toBe(true);

    // Finish the old bot's run -> deferred handoff run launches cleanly.
    const finishedOldRun: Run = {
      id: firstRunId,
      userId: owner.user.id,
      botId: owner.bot.id,
      conversationId: task.conversationId,
      trigger: "task",
      status: "succeeded",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_000,
      finishedAt: T0 + 2_000,
    };
    service.onRunSettled(finishedOldRun);
    await new Promise((r) => setTimeout(r, 10));

    expect(sent).toHaveLength(2);
    expect(sent[1]?.params.text).toBe("Focus on SQL queries.");
    expect(sent[1]?.params.originDeviceId).toBe(owner.device.id);

    // External handoff back to owner's bot stops current conversation and starts immediately.
    await service.handoffTask(
      owner.user.id,
      { kind: "user" },
      { taskId: task.id, botId: owner.bot.id },
    );
    expect(stopped).toHaveLength(1);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.params.text).toBe(
      "Continue working on this task based on the conversation history above.",
    );
  });

  test("onRunEvent tracks task/user runs, ignores delegation runs, and reopens settled tasks only on run.started", async () => {
    const { owner, service } = setup();
    const task = await service.createTask(
      owner.user.id,
      { kind: "user" },
      { prompt: "Work", botId: owner.bot.id, scheduledAt: T0 + 90_000 },
    );
    service.updateTask(
      owner.user.id,
      { kind: "user" },
      { taskId: task.id, state: "settled" },
    );

    const delegationRun: Run = {
      id: newId("run"),
      userId: owner.user.id,
      botId: owner.bot.id,
      conversationId: task.conversationId,
      trigger: "delegation",
      status: "running",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_000,
    };
    service.onRunEvent({ type: "run.started", data: { run: delegationRun } });
    expect(
      service.getTask(owner.user.id, { kind: "user" }, task.id).state,
    ).toBe("settled");

    // Stale run.finished on settled task does not reopen it.
    const nextRunId = newId("run");
    service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: nextRunId,
          userId: owner.user.id,
          botId: owner.bot.id,
          conversationId: task.conversationId,
          trigger: "user",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 1_500,
          finishedAt: T0 + 1_600,
        },
      },
    });
    expect(
      service.getTask(owner.user.id, { kind: "user" }, task.id).state,
    ).toBe("settled");

    // New run.started reopens settled task and clears scheduledAt.
    service.onRunEvent({
      type: "run.started",
      data: {
        run: {
          id: newId("run"),
          userId: owner.user.id,
          botId: owner.bot.id,
          conversationId: task.conversationId,
          trigger: "user",
          status: "running",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 2_000,
        },
      },
    });
    const reopened = service.getTask(owner.user.id, { kind: "user" }, task.id);
    expect(reopened.state).toBe("working");
    expect(reopened.settledAt).toBeUndefined();
    expect(reopened.scheduledAt).toBeUndefined();
    expect(reopened.lastRunStatus).toBe("running");
  });

  test("onRunEvent reports finished tasks back into sourceConversationId with runId, attachments, and deduplication", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Boss main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });

    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      {
        title: "Audit Asus",
        prompt: "Inspect Asus",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const runId = must(task.lastRunId, "task.lastRunId");
    const attachmentId = newId("attachment");
    const manuallySettled = s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: task.id, state: "settled" },
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Audit found 0 blockers and fixed GRUB.",
      final: true,
      runId,
      attachments: [
        {
          id: attachmentId,
          mediaType: "image/png",
          size: 42,
          name: "audit.png",
        },
      ],
      createdAt: T0 + 2_000,
    });

    const finishedRun: Run = {
      id: runId,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: task.conversationId,
      trigger: "task",
      status: "succeeded",
      tainted: true,
      taintSources: ["shell"],
      startedAt: T0,
      finishedAt: T0 + 3_000,
    };

    s.advance(3_000);
    s.emitted.length = 0;
    s.service.onRunEvent({ type: "run.finished", data: { run: finishedRun } });

    const msgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.role).toBe("assistant");
    expect(msgs[0]?.final).toBe(true);
    expect(msgs[0]?.runId).toBe(runId);
    expect(msgs[0]?.attachments).toEqual([
      {
        id: attachmentId,
        mediaType: "image/png",
        size: 42,
        name: "audit.png",
      },
    ]);
    expect(msgs[0]?.text).toBe(
      "**Task completed:** Audit Asus\n\nAudit found 0 blockers and fixed GRUB.",
    );
    expect(
      s.storage.conversations.get(s.owner.user.id, sourceConv.id)?.updatedAt,
    ).toBe(T0 + 4_000);
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "message.created" &&
          e.event.data.message.conversationId === sourceConv.id,
      ),
    ).toBe(true);
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "conversation.updated" &&
          e.event.data.conversation.id === sourceConv.id,
      ),
    ).toBe(true);

    // Duplicate run.finished for the same runId must not post twice, and manual settledAt is preserved.
    const afterFinish = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterFinish.state).toBe("settled");
    expect(afterFinish.settledAt).toBe(manuallySettled.settledAt);
    s.service.onRunEvent({ type: "run.finished", data: { run: finishedRun } });
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(1);
  });

  test("carries final message desktops onto delivered background task completion reports", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Main chat",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Start desktop box on Hilda",
        prompt: "Spin up a desktop on Hilda",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const runId = must(task.lastRunId, "task.lastRunId");
    const desktops = [
      {
        deviceId: s.owner.device.id,
        boxId: DesktopBoxId.parse("dsb_hilda0001"),
        deviceName: s.owner.device.name,
      },
    ];
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "The desktop box on Hilda is ready.",
      final: true,
      runId,
      desktops,
      createdAt: T0 + 2_000,
    });

    const finishedRun: Run = {
      id: runId,
      userId: s.owner.user.id,
      conversationId: task.conversationId,
      botId: s.owner.bot.id,
      status: "succeeded",
      trigger: "task",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_000,
      finishedAt: T0 + 3_000,
    };

    s.advance(3_000);
    s.emitted.length = 0;
    s.service.onRunEvent({ type: "run.finished", data: { run: finishedRun } });

    const msgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toBe(
      "**Task completed:** Start desktop box on Hilda\n\nThe desktop box on Hilda is ready.",
    );
    expect(msgs[0]?.desktops).toEqual(desktops);
    const created = s.emitted.find(
      (e) =>
        e.event.type === "message.created" &&
        e.event.data.message.conversationId === sourceConv.id,
    );
    expect(created?.event.type).toBe("message.created");
    if (created?.event.type === "message.created") {
      expect(created.event.data.message.desktops).toEqual(desktops);
    }
  });

  test("a completed background task, its main-chat report included, wakes nobody while tasks notifications are off", async () => {
    const s = setup();
    const mainChat = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Boss main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Add first-class Wiki",
        prompt: "Build the wiki",
        botId: s.owner.bot.id,
        sourceConversationId: mainChat.id,
      },
    );
    const runId = must(task.lastRunId, "task.lastRunId");
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Wiki shipped.",
      final: true,
      runId,
      createdAt: T0 + 2_000,
    });
    const finishedRun: Run = {
      id: runId,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: task.conversationId,
      trigger: "task",
      status: "succeeded",
      tainted: false,
      taintSources: [],
      startedAt: T0,
      finishedAt: T0 + 3_000,
    };
    s.advance(3_000);
    s.emitted.length = 0;
    s.service.onRunEvent({ type: "run.finished", data: { run: finishedRun } });
    // The report really was posted to the main chat in this flow.
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "message.created" &&
          e.event.data.message.conversationId === mainChat.id,
      ),
    ).toBe(true);

    // Everything this completion committed for the user, as the stream hands it to push.
    let seq = 0;
    const committed: Event[] = [
      { type: "run.finished", data: { run: finishedRun } },
      ...s.emitted
        .filter((e) => e.userId === s.owner.user.id)
        .map((e) => e.event),
    ].map((e) => ({ ...e, seq: ++seq, ts: T0 + 3_000 }) as Event);

    s.storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES ('s1', ?, 0, 0, ?, NULL)",
      )
      .run(s.owner.user.id, T0 + 1_000_000);
    const sends: PushRequest[] = [];
    const push = createPush({
      db: s.storage.db,
      vapidPublicKey: "B".repeat(87),
      send: async (request) => {
        sends.push(request);
        return "sent";
      },
      logger: silentLogger,
      now: () => T0,
    });
    const methods = push.handler.client.methods ?? {};
    const conn = {
      identity: { userId: s.owner.user.id, session: "s1" },
    } as unknown as ClientConnection;
    for (const content of ["none", "summary", "preview"] as const) {
      methods["push.subscribe"]?.(conn, {
        endpoint: `https://push.example/sub/${content}`,
        keys: {
          p256dh:
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
          auth: "BTBZMqHH6r4Tts7J_aSIgg",
        },
        content,
      });
    }

    // Default preferences: tasks off. Zero wake-ups, content-free, summary or preview.
    push.notify(s.owner.user.id, committed);
    await push.close();
    expect(sends).toHaveLength(0);

    // Tasks on: one "task" wake-up per subscription, and the report adds none.
    methods["push.preferences.set"]?.(conn, { tasks: true });
    push.notify(s.owner.user.id, committed);
    await push.close();
    expect(sends.map((r) => r.topic)).toEqual(["task", "task", "task"]);
  });

  test("onRunEvent auto-settles clean completions, keeps failed/cancelled/handoff tasks working, and falls back to main chat with cross-bot attribution", async () => {
    const s = setup();
    const userSource = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Boss chat",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });

    // 1. Succeeded without keep-open -> auto-settles and posts **Task completed (<BotName>):**
    //    Plus cross-bot attribution when delegated to helperBot.
    const helperTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Review kernel",
        prompt: "Check kernel",
        botId: s.helperBot.id,
        sourceConversationId: userSource.id,
      },
    );
    const run1Id = must(helperTask.lastRunId, "helperTask.lastRunId");
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: helperTask.conversationId,
      role: "assistant",
      text: "Kernel 7.0.0-48 is ready.",
      final: true,
      runId: run1Id,
      createdAt: T0 + 1_000,
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: run1Id,
          userId: s.owner.user.id,
          botId: s.helperBot.id,
          conversationId: helperTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: T0 + 1_100,
        },
      },
    });
    const afterSuccess = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      helperTask.id,
    );
    expect(afterSuccess.state).toBe("settled");
    expect(afterSuccess.settledAt).toBeDefined();

    // 2. Failed task run -> reopens on run.started, stays working, posts **Task failed (<BotName>):**
    const failRunId = newId("run");
    const failRun: Run = {
      id: failRunId,
      userId: s.owner.user.id,
      botId: s.helperBot.id,
      conversationId: helperTask.conversationId,
      trigger: "task",
      status: "running",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_200,
    };
    s.service.onRunEvent({ type: "run.started", data: { run: failRun } });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          ...failRun,
          status: "failed",
          error: { code: "tool_failed", message: "ssh timed out" },
          finishedAt: T0 + 1_300,
        },
      },
    });
    const afterFail = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      helperTask.id,
    );
    expect(afterFail.state).toBe("working");
    expect(afterFail.settledAt).toBeUndefined();

    // 3. Cancelled run -> stays working, no report posted.
    const cancelRunId = newId("run");
    const cancelRun: Run = {
      id: cancelRunId,
      userId: s.owner.user.id,
      botId: s.helperBot.id,
      conversationId: helperTask.conversationId,
      trigger: "task",
      status: "running",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_400,
    };
    s.service.onRunEvent({ type: "run.started", data: { run: cancelRun } });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          ...cancelRun,
          status: "cancelled",
          finishedAt: T0 + 1_500,
        },
      },
    });
    const afterCancel = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      helperTask.id,
    );
    expect(afterCancel.state).toBe("working");
    expect(afterCancel.settledAt).toBeUndefined();

    const sourceMsgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      userSource.id,
    );
    expect(sourceMsgs.map((m) => m.text)).toEqual([
      `**Task completed (${s.helperBot.name}):** Review kernel\n\nKernel 7.0.0-48 is ready.`,
      `**Task failed (${s.helperBot.name}):** Review kernel\n\nssh timed out`,
    ]);

    // 4. Intermediate handoff turn inside task thread -> stays working and no report for the handoff run itself.
    const hopTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Deploy step",
        prompt: "Start deploy",
        botId: s.owner.bot.id,
        sourceConversationId: userSource.id,
      },
    );
    const hopRunId = must(hopTask.lastRunId, "hopTask.lastRunId");
    await s.service.handoffTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: hopTask.id, botId: s.helperBot.id, note: "Finish deploy" },
      { inTaskConversation: true, runId: hopRunId },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: hopRunId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: hopTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 1_600,
          finishedAt: T0 + 1_700,
        },
      },
    });
    const hopAfterFinish = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      hopTask.id,
    );
    expect(hopAfterFinish.state).toBe("working");
    expect(hopAfterFinish.settledAt).toBeUndefined();
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, userSource.id),
    ).toHaveLength(2);

    // 5. Fallback to assigned bot's main chat when sourceConversationId is deleted.
    const orphanConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Temporary",
      createdAt: T0 + 20,
      updatedAt: T0 + 20,
      kind: "topic",
    });
    const fallbackTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Fallback test",
        prompt: "Run fallback",
        botId: s.helperBot.id,
        sourceConversationId: orphanConv.id,
      },
    );
    const fallbackRunId = must(
      fallbackTask.lastRunId,
      "fallbackTask.lastRunId",
    );
    s.storage.conversations.delete(s.owner.user.id, orphanConv.id);
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: fallbackTask.conversationId,
      role: "assistant",
      text: "Fallback summary arrived.",
      final: true,
      runId: fallbackRunId,
      createdAt: T0 + 2_000,
    });
    s.emitted.length = 0;
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: fallbackRunId,
          userId: s.owner.user.id,
          botId: s.helperBot.id,
          conversationId: fallbackTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 2_000,
          finishedAt: T0 + 2_100,
        },
      },
    });
    const helperMain = must(
      s.storage.conversations.main(s.owner.user.id, s.helperBot.id),
      "helperBot main",
    );
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "conversation.created" &&
          e.event.data.conversation.id === helperMain.id,
      ),
    ).toBe(true);
    const mainMsgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      helperMain.id,
    );
    expect(mainMsgs).toHaveLength(1);
    expect(mainMsgs[0]?.text).toBe(
      "**Task completed:** Fallback test\n\nFallback summary arrived.",
    );
    const fallbackAfter = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      fallbackTask.id,
    );
    expect(fallbackAfter.state).toBe("settled");
    expect(fallbackAfter.settledAt).toBeDefined();
  });

  test("auto-settlement transitions clean completion, emits task.updated, handles follow-up reopen/re-settle, and respects pending schedule", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Boss main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });

    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Check disk usage",
        prompt: "Inspect disks",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const run1Id = must(task.lastRunId, "run1Id");
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Disk usage is at 42%.",
      final: true,
      runId: run1Id,
      createdAt: T0 + 1_100,
    });

    s.advance(2_000);
    s.emitted.length = 0;
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: run1Id,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: task.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 1_000,
          finishedAt: T0 + 3_000,
        },
      },
    });

    const settled1 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(settled1.state).toBe("settled");
    expect(settled1.settledAt).toBe(T0 + 3_000);
    const taskUpdatedEvent = s.emitted.find(
      (e) =>
        e.event.type === "task.updated" && e.event.data.task.id === task.id,
    );
    expect(taskUpdatedEvent?.event.type).toBe("task.updated");
    if (taskUpdatedEvent?.event.type === "task.updated") {
      expect(taskUpdatedEvent.event.data.task.state).toBe("settled");
      expect(taskUpdatedEvent.event.data.task.settledAt).toBe(T0 + 3_000);
    }

    // User follow-up message reopens settled -> working and clears settledAt, then clean finish re-settles with fresh settledAt.
    s.advance(1_000);
    const followUpRunId = newId("run");
    const followUpRun: Run = {
      id: followUpRunId,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: task.conversationId,
      trigger: "user",
      status: "running",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 4_000,
    };
    s.service.onRunEvent({ type: "run.started", data: { run: followUpRun } });
    const reopened = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(reopened.state).toBe("working");
    expect(reopened.settledAt).toBeUndefined();

    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Cleared old caches; now 28%.",
      final: true,
      runId: followUpRunId,
      createdAt: T0 + 4_500,
    });
    s.advance(1_500);
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          ...followUpRun,
          status: "succeeded",
          finishedAt: T0 + 5_500,
        },
      },
    });
    const settled2 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(settled2.state).toBe("settled");
    expect(settled2.settledAt).toBe(T0 + 5_500);
    expect(settled2.settledAt).toBeGreaterThan(must(settled1.settledAt, "s1"));
    const reports = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(reports.map((m) => m.text)).toEqual([
      "**Task completed:** Check disk usage\n\nDisk usage is at 42%.",
      "**Task completed:** Check disk usage\n\nCleared old caches; now 28%.",
    ]);

    // Pending scheduledAt suppresses auto-settlement.
    const scheduledTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Future check",
        prompt: "Wait for schedule",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 90_000,
      },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: newId("run"),
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: scheduledTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 5_600,
          finishedAt: T0 + 5_700,
        },
      },
    });
    const scheduledAfter = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      scheduledTask.id,
    );
    expect(scheduledAfter.state).toBe("working");
    expect(scheduledAfter.settledAt).toBeUndefined();
  });

  test("keepOpenRuns opt-out keeps task open on succeeded finish, ignores cross-conversation opt-outs, and clears on settle/handoff", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Boss main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });

    // 1. Explicit keep-open during task run keeps state working and posts **Task update:**
    const keepTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      {
        title: "Confirm reboot",
        prompt: "Ask before rebooting",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const keepRunId = must(keepTask.lastRunId, "keepRunId");
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: keepTask.id, state: "working" },
      { runId: keepRunId, conversationId: keepTask.conversationId },
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: keepTask.conversationId,
      role: "assistant",
      text: "Ready to reboot — proceed?",
      final: true,
      runId: keepRunId,
      createdAt: T0 + 1_100,
    });
    const keepFinishedRun: Run = {
      id: keepRunId,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: keepTask.conversationId,
      trigger: "task",
      status: "succeeded",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_000,
      finishedAt: T0 + 1_200,
    };
    s.service.onRunEvent({
      type: "run.finished",
      data: { run: keepFinishedRun },
    });
    // Duplicate run.finished for the same runId must not auto-settle it later.
    s.service.onRunEvent({
      type: "run.finished",
      data: { run: keepFinishedRun },
    });

    const kept = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      keepTask.id,
    );
    expect(kept.state).toBe("working");
    expect(kept.settledAt).toBeUndefined();
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(1);
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id)[0]
        ?.text,
    ).toBe("**Task update:** Confirm reboot\n\nReady to reboot — proceed?");

    // 2. Subsequent manual settle in same run clears keep-open and preserves manual settledAt.
    const nextRunId = newId("run");
    const nextRun: Run = {
      id: nextRunId,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: keepTask.conversationId,
      trigger: "user",
      status: "running",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_500,
    };
    s.service.onRunEvent({ type: "run.started", data: { run: nextRun } });
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: keepTask.id, state: "working" },
      { runId: nextRunId, conversationId: keepTask.conversationId },
    );
    s.advance(1_000);
    const manualSettled = s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: keepTask.id, state: "settled" },
      { runId: nextRunId, conversationId: keepTask.conversationId },
    );
    s.advance(1_000);
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: { ...nextRun, status: "succeeded", finishedAt: T0 + 3_000 },
      },
    });
    const afterManualSettle = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      keepTask.id,
    );
    expect(afterManualSettle.state).toBe("settled");
    expect(afterManualSettle.settledAt).toBe(manualSettled.settledAt);

    // 3. Opt-out from another conversation does NOT suppress auto-settle.
    const otherTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Cross-conv test",
        prompt: "Check scope",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const otherRunId = must(otherTask.lastRunId, "otherRunId");
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: otherTask.id, state: "working" },
      { runId: otherRunId, conversationId: sourceConv.id },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: otherRunId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: otherTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 3_100,
          finishedAt: T0 + 3_200,
        },
      },
    });
    const otherAfter = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      otherTask.id,
    );
    expect(otherAfter.state).toBe("settled");
    expect(otherAfter.settledAt).toBeDefined();

    // 4. In-thread handoff stays working on sender finish, clears keep-open, and auto-settles when receiver finishes cleanly.
    const hopTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Handoff settle",
        prompt: "Start work",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const hopRun1Id = must(hopTask.lastRunId, "hopRun1Id");
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: hopTask.id, state: "working" },
      { runId: hopRun1Id, conversationId: hopTask.conversationId },
    );
    await s.service.handoffTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: hopTask.id, botId: s.helperBot.id, note: "Take over." },
      { inTaskConversation: true, runId: hopRun1Id },
    );
    const hopRun1Done: Run = {
      id: hopRun1Id,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: hopTask.conversationId,
      trigger: "task",
      status: "succeeded",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 3_300,
      finishedAt: T0 + 3_400,
    };
    s.service.onRunEvent({ type: "run.finished", data: { run: hopRun1Done } });
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, hopTask.id).state,
    ).toBe("working");

    // Wait for deferred handoff timer (onRunSettled) to dispatch the receiving bot's run.
    await new Promise((r) => setTimeout(r, 20));
    const hopAfterDispatch = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      hopTask.id,
    );
    const hopRun2Id = must(hopAfterDispatch.lastRunId, "hopRun2Id");
    expect(hopRun2Id).not.toBe(hopRun1Id);

    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: hopTask.conversationId,
      role: "assistant",
      text: "Receiver finished cleanly.",
      final: true,
      runId: hopRun2Id,
      createdAt: T0 + 3_500,
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: hopRun2Id,
          userId: s.owner.user.id,
          botId: s.helperBot.id,
          conversationId: hopTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 3_450,
          finishedAt: T0 + 3_600,
        },
      },
    });
    const hopFinal = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      hopTask.id,
    );
    expect(hopFinal.state).toBe("settled");
    expect(hopFinal.settledAt).toBeDefined();
    expect(
      s.storage.messages
        .listByConversation(s.owner.user.id, sourceConv.id)
        .at(-1)?.text,
    ).toBe(
      `**Task completed (${s.helperBot.name}):** Handoff settle\n\nReceiver finished cleanly.`,
    );
  });

  test("scheduler tick dispatches due tasks, clears failed schedules, skips archived/disabled, and deleteTask + beforeBotDelete clean up", async () => {
    const s = setup({
      sendBehavior: async (userId, params) => {
        if (params.text.includes("FAIL")) {
          throw new Error("dispatch failure");
        }
        const convId = params.conversationId ?? s.owner.conversation.id;
        const runId = newId("run");
        return {
          conversationId: convId,
          messageId: newId("message"),
          runId,
          done: Promise.resolve({
            id: runId,
            userId,
            botId: s.owner.bot.id,
            conversationId: convId,
            trigger: "task",
            status: "succeeded",
            tainted: false,
            taintSources: [],
            startedAt: T0 + 5_000,
          }),
        };
      },
    });

    const dueGood = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Due ok",
        prompt: "Run cleanly",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 5_000,
      },
    );
    const dueFail = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Due fail",
        prompt: "FAIL cleanly",
        botId: s.helperBot.id,
        scheduledAt: T0 + 5_000,
      },
    );
    const future = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Future",
        prompt: "Later",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 50_000,
      },
    );

    s.advance(5_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 20));

    expect(s.sent.map((c) => c.params.conversationId).sort()).toEqual(
      [dueGood.conversationId, dueFail.conversationId].sort(),
    );
    const failAfter = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      dueFail.id,
    );
    expect(failAfter.lastRunStatus).toBe("failed");
    expect(failAfter.scheduledAt).toBeUndefined();

    // Ticking again does not re-fire failed task or future task.
    s.service.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.sent).toHaveLength(2);
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, future.id).lastRunId,
    ).toBeUndefined();

    // beforeBotDelete stops conversations, drops waiting work, and cancels approvals for deleted bot.
    s.service.beforeBotDelete(s.owner.bot.id as BotId);
    expect(
      s.stopped.some(
        (x) =>
          x.conversationId === dueGood.conversationId && x.dropWaiting === true,
      ),
    ).toBe(true);
    expect(
      s.cancelledApprovals.some(
        (x) => x.conversationId === dueGood.conversationId,
      ),
    ).toBe(true);

    // deleteTask stops runs, deletes conversation, and emits task.deleted.
    const del = s.service.deleteTask(
      s.owner.user.id,
      { kind: "user" },
      dueGood.id,
    );
    expect(del).toEqual({ ok: true, taskId: dueGood.id });
    expect(s.service.repo.get(s.owner.user.id, dueGood.id)).toBeNull();
    expect(
      s.storage.conversations.get(s.owner.user.id, dueGood.conversationId),
    ).toBeNull();
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "task.deleted" && e.event.data.taskId === dueGood.id,
      ),
    ).toBe(true);
  });

  test("task.* RPC handler binds list, get, create, update, handoff, run, and delete", async () => {
    const { owner, helperBot, service } = setup();
    const conn = { identity: { userId: owner.user.id } } as never;
    const methods = must(service.handler.client?.methods, "rpc methods");

    const createMethod = must(methods["task.create"], "task.create");
    const listMethod = must(methods["task.list"], "task.list");
    const getMethod = must(methods["task.get"], "task.get");
    const updateMethod = must(methods["task.update"], "task.update");
    const handoffMethod = must(methods["task.handoff"], "task.handoff");
    const runMethod = must(methods["task.run"], "task.run");
    const deleteMethod = must(methods["task.delete"], "task.delete");

    const created = (await createMethod(conn, {
      title: "Via RPC",
      prompt: "Run via RPC",
      botId: owner.bot.id,
    })) as unknown as { task: Task };
    expect(created.task.id).toBeDefined();

    const listed = listMethod(conn, {}) as unknown as {
      tasks: Task[];
    };
    expect(listed.tasks).toHaveLength(1);

    const fetched = getMethod(conn, {
      taskId: created.task.id,
    }) as unknown as { task: Task };
    expect(fetched.task.title).toBe("Via RPC");

    const updated = updateMethod(conn, {
      taskId: created.task.id,
      state: "settled",
    }) as unknown as { task: Task };
    expect(updated.task.state).toBe("settled");

    const handed = (await handoffMethod(conn, {
      taskId: created.task.id,
      botId: helperBot.id,
      note: "RPC handoff",
    })) as unknown as { task: Task };
    expect(handed.task.botId).toBe(helperBot.id);

    const ran = (await runMethod(conn, {
      taskId: created.task.id,
    })) as unknown as { task: Task };
    expect(ran.task.state).toBe("working");

    const deleted = deleteMethod(conn, {
      taskId: created.task.id,
    }) as unknown as { ok: boolean };
    expect(deleted.ok).toBe(true);
  });

  test("scheduleCheckin, captureRuntimeTimer, and tick suppress intermediate spam, wake due tasks, and enforce caps", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });

    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Install Parabolic",
        prompt: "Install flatpak",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const run1Id = must(task.lastRunId, "task.lastRunId");

    // Simulate Antigravity runtime timer captured before run1 finishes succeeded.
    const captured = s.service.captureRuntimeTimer(s.owner.user.id, task.id, {
      delaySeconds: 180,
      note: "Verify flatpak installation completed.",
    });
    expect(captured?.checkinAt).toBe(T0 + 1_000 + 180_000);
    expect(captured?.checkinPrompt).toBe(
      "Verify flatpak installation completed.",
    );
    expect(s.service.hasPendingCheckin(s.owner.user.id, task.id)).toBe(true);

    // Explicit checkinAt already set -> second captureRuntimeTimer is a no-op (respects explicit check-in).
    expect(
      s.service.captureRuntimeTimer(s.owner.user.id, task.id, {
        delaySeconds: 60,
        note: "Should not overwrite",
      }),
    ).toBeNull();

    // Finish run1 while waiting for check-in -> main-chat **Task update:** must be suppressed.
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Waiting for flatpak download.",
      final: true,
      runId: run1Id,
      createdAt: T0 + 1_050,
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: run1Id,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: task.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 1_000,
          finishedAt: T0 + 1_100,
        },
      },
    });
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(0);

    // Tick before checkinAt -> does not fire early.
    s.advance(60_000);
    s.service.tick();
    await Promise.resolve();
    expect(s.sent).toHaveLength(1);

    // Advance past checkinAt -> tick clears checkinAt, increments checkinCount, and dispatches check-in run.
    s.advance(130_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.params.text).toContain(
      `[Check-in 1/${MAX_TASK_CHECKINS}]`,
    );
    expect(s.sent[1]?.params.text).toContain(
      "Verify flatpak installation completed.",
    );

    const afterTick = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterTick.checkinAt).toBeUndefined();
    expect(afterTick.checkinPrompt).toBeUndefined();
    expect(afterTick.checkinCount).toBe(1);

    // Finish check-in run cleanly after settling -> main-chat report posts now!
    const run2Id = must(afterTick.lastRunId, "afterTick.lastRunId");
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task.id, state: "settled" },
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Parabolic installed cleanly.",
      final: true,
      runId: run2Id,
      createdAt: T0 + 200_000,
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: run2Id,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: task.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 191_000,
          finishedAt: T0 + 200_000,
        },
      },
    });
    const sourceMsgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(sourceMsgs.map((m) => m.text)).toEqual([
      "**Task completed:** Install Parabolic\n\nParabolic installed cleanly.",
    ]);
    // Settling also cleared checkinCount.
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, task.id)
        .checkinCount,
    ).toBeUndefined();
  });

  test("auto-recovers silent stall_timeout failures up to cap, then reports failure, and resets counters on user steering", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Repair USB",
        prompt: "Write ISO",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );

    const failStall = (runId: RunId, at: number) => {
      s.service.onRunEvent({
        type: "run.started",
        data: {
          run: {
            id: runId,
            userId: s.owner.user.id,
            botId: s.owner.bot.id,
            conversationId: task.conversationId,
            trigger: "task",
            status: "running",
            tainted: false,
            taintSources: [],
            startedAt: at,
          },
        },
      });
      s.service.onRunEvent({
        type: "run.finished",
        data: {
          run: {
            id: runId,
            userId: s.owner.user.id,
            botId: s.owner.bot.id,
            conversationId: task.conversationId,
            trigger: "task",
            status: "failed",
            error: {
              code: "stall_timeout",
              message: "no runtime activity for too long; restarting turn",
            },
            tainted: false,
            taintSources: [],
            startedAt: at,
            finishedAt: at + 1_000,
          },
        },
      });
    };

    // Recoveries 1..MAX_TASK_STALL_RECOVERIES schedule a silent recovery check-in without spamming main chat.
    const run1Id = must(task.lastRunId, "task.lastRunId");
    failStall(run1Id, T0 + 2_000);
    const afterStall1 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterStall1.stallRecoveries).toBe(1);
    expect(afterStall1.checkinAt).toBe(T0 + 1_000 + STALL_RECOVERY_DELAY_MS);
    expect(afterStall1.checkinPrompt).toBe(STALL_RECOVERY_PROMPT);
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(0);

    // Simulate tick firing recovery 1 -> second stall_timeout still recovers (stallRecoveries = 2).
    s.advance(STALL_RECOVERY_DELAY_MS + 1_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const afterTick1 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterTick1.checkinCount).toBe(1);
    failStall(must(afterTick1.lastRunId, "run2"), T0 + 20_000);
    const afterStall2 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterStall2.stallRecoveries).toBe(MAX_TASK_STALL_RECOVERIES);
    expect(afterStall2.checkinAt).toBeDefined();
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(0);

    // Exhausted retries -> third stall_timeout does NOT schedule another check-in and DOES report failure to main chat.
    s.advance(STALL_RECOVERY_DELAY_MS + 1_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const afterTick2 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    failStall(must(afterTick2.lastRunId, "run3"), T0 + 40_000);
    const exhausted = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(exhausted.checkinAt).toBeUndefined();
    const msgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toContain("**Task failed:** Repair USB");

    // User steering run resets checkinCount and stallRecoveries back to 0 (omitted).
    const steerRunId = newId("run");
    s.service.onRunEvent({
      type: "run.started",
      data: {
        run: {
          id: steerRunId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: task.conversationId,
          trigger: "user",
          status: "running",
          tainted: false,
          taintSources: [],
          startedAt: T0 + 50_000,
        },
      },
    });
    const steered = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(steered.checkinCount).toBeUndefined();
    expect(steered.stallRecoveries).toBeUndefined();
  });

  test("auto-defers scheduled check-ins on transient session-open failures up to cap, preserves note, and resets after success", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Long backup",
        prompt: "Back up volume",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );

    const finishRun = (
      runId: RunId,
      status: "succeeded" | "failed",
      error?: { code: string; message: string },
    ) => {
      s.service.onRunEvent({
        type: "run.started",
        data: {
          run: {
            id: runId,
            userId: s.owner.user.id,
            botId: s.owner.bot.id,
            conversationId: task.conversationId,
            trigger: "task",
            status: "running",
            tainted: false,
            taintSources: [],
            startedAt: s.now(),
          },
        },
      });
      s.service.onRunEvent({
        type: "run.finished",
        data: {
          run: {
            id: runId,
            userId: s.owner.user.id,
            botId: s.owner.bot.id,
            conversationId: task.conversationId,
            trigger: "task",
            status,
            ...(error ? { error } : {}),
            tainted: false,
            taintSources: [],
            startedAt: s.now(),
            finishedAt: s.now(),
          },
        },
      });
    };

    // Bot schedules a check-in with a custom note, then finishes initial run cleanly.
    s.service.scheduleCheckin(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: task.id, delayMs: 60_000, note: "Check backup rsync status" },
    );
    finishRun(must(task.lastRunId, "initial run"), "succeeded");

    // Tick dispatches check-in #1.
    s.advance(61_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const afterTick1 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterTick1.checkinCount).toBe(1);

    // Check-in #1 fails at session-open -> auto-defers by +120s, preserves note, keeps working, no failure report.
    const fail1At = s.now();
    finishRun(must(afterTick1.lastRunId, "checkin1 run"), "failed", {
      code: "runtime_error",
      message: "antigravity did not start a session",
    });
    const deferred1 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(deferred1.state).toBe("working");
    expect(deferred1.checkinAt).toBe(
      fail1At + CHECKIN_TRANSIENT_RETRY_DELAY_MS,
    );
    expect(deferred1.checkinPrompt).toBe("Check backup rsync status");
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(0);

    // Retry #1 fires -> fails with ANTIGRAVITY_AUTH_TRANSIENT -> auto-defers again (retry 2 of 2).
    s.advance(CHECKIN_TRANSIENT_RETRY_DELAY_MS + 1_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const afterTick2 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterTick2.checkinCount).toBe(2);
    const fail2At = s.now();
    finishRun(must(afterTick2.lastRunId, "checkin2 run"), "failed", {
      code: "runtime_error",
      message: ANTIGRAVITY_AUTH_TRANSIENT,
    });
    const deferred2 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(deferred2.state).toBe("working");
    expect(deferred2.checkinAt).toBe(
      fail2At + CHECKIN_TRANSIENT_RETRY_DELAY_MS,
    );
    expect(deferred2.checkinPrompt).toBe("Check backup rsync status");
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(0);

    // Retry #2 fires -> succeeds and schedules a new note-less check-in (resets transient retry budget).
    s.advance(CHECKIN_TRANSIENT_RETRY_DELAY_MS + 1_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const afterTick3 = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(afterTick3.checkinCount).toBe(3);
    s.service.scheduleCheckin(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: task.id, delayMs: 60_000 },
    );
    finishRun(must(afterTick3.lastRunId, "checkin3 run"), "succeeded");

    // Subsequent check-in has fresh MAX_CHECKIN_TRANSIENT_RETRIES budget and uses fallback prompt when note was absent.
    for (let i = 0; i < MAX_CHECKIN_TRANSIENT_RETRIES; i++) {
      s.advance(CHECKIN_TRANSIENT_RETRY_DELAY_MS + 1_000);
      s.service.tick();
      await new Promise((r) => setTimeout(r, 10));
      const cur = s.service.getTask(s.owner.user.id, { kind: "user" }, task.id);
      finishRun(must(cur.lastRunId, `retry run ${i}`), "failed", {
        code: "runtime_error",
        message: "antigravity did not start a session",
      });
      const deferred = s.service.getTask(
        s.owner.user.id,
        { kind: "user" },
        task.id,
      );
      expect(deferred.state).toBe("working");
      expect(deferred.checkinAt).toBeDefined();
      expect(deferred.checkinPrompt).toBe(CHECKIN_TRANSIENT_RETRY_PROMPT);
    }

    // 3rd consecutive failure exhausts MAX_CHECKIN_TRANSIENT_RETRIES -> stops deferring and reports failure.
    s.advance(CHECKIN_TRANSIENT_RETRY_DELAY_MS + 1_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const exhaustedTick = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    finishRun(must(exhaustedTick.lastRunId, "exhausted run"), "failed", {
      code: "runtime_error",
      message: "antigravity did not start a session",
    });
    const exhausted = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      task.id,
    );
    expect(exhausted.checkinAt).toBeUndefined();
    const msgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toContain("**Task failed:** Long backup");
  });

  test("does not defer non-transient errors, non-check-in runs, or check-ins already at MAX_TASK_CHECKINS", async () => {
    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Main",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "main",
    });

    // 1. Initial (non-check-in) task run failing with transient open error uses auto-recovery
    //    (not the 120s check-in transient defer), recording errorRecoveries = 1.
    const t1 = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Initial open fail",
        prompt: "Do work",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: must(t1.lastRunId, "t1.lastRunId"),
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: t1.conversationId,
          trigger: "task",
          status: "failed",
          error: {
            code: "runtime_error",
            message: "antigravity did not start a session",
          },
          tainted: false,
          taintSources: [],
          startedAt: s.now(),
          finishedAt: s.now(),
        },
      },
    });
    const t1After = s.service.getTask(s.owner.user.id, { kind: "user" }, t1.id);
    expect(t1After.errorRecoveries).toBe(1);
    expect(t1After.checkinPrompt).toContain("[BokyBot auto-recovery]");

    // 2. Check-in failing with non-transient sign-in or verification error does NOT auto-defer.
    for (const nonTransientMsg of [
      ANTIGRAVITY_SIGN_IN_REQUIRED,
      "antigravity did not start a session (Runtime files failed verification)",
    ]) {
      const t = await s.service.createTask(
        s.owner.user.id,
        { kind: "user" },
        {
          title: "Non-transient checkin",
          prompt: "Do work",
          botId: s.owner.bot.id,
          sourceConversationId: sourceConv.id,
        },
      );
      s.service.scheduleCheckin(
        s.owner.user.id,
        { kind: "bot", botId: s.owner.bot.id },
        { taskId: t.id, delayMs: 60_000 },
      );
      s.service.onRunEvent({
        type: "run.finished",
        data: {
          run: {
            id: must(t.lastRunId, "t.lastRunId"),
            userId: s.owner.user.id,
            botId: s.owner.bot.id,
            conversationId: t.conversationId,
            trigger: "task",
            status: "succeeded",
            tainted: false,
            taintSources: [],
            startedAt: s.now(),
            finishedAt: s.now(),
          },
        },
      });
      s.advance(61_000);
      s.service.tick();
      await new Promise((r) => setTimeout(r, 10));
      const fired = s.service.getTask(s.owner.user.id, { kind: "user" }, t.id);
      s.service.onRunEvent({
        type: "run.finished",
        data: {
          run: {
            id: must(fired.lastRunId, "fired.lastRunId"),
            userId: s.owner.user.id,
            botId: s.owner.bot.id,
            conversationId: t.conversationId,
            trigger: "task",
            status: "failed",
            error: { code: "runtime_error", message: nonTransientMsg },
            tainted: false,
            taintSources: [],
            startedAt: s.now(),
            finishedAt: s.now(),
          },
        },
      });
      expect(
        s.service.getTask(s.owner.user.id, { kind: "user" }, t.id).checkinAt,
      ).toBeUndefined();
    }

    // 3. Check-in hitting MAX_TASK_CHECKINS does NOT schedule beyond the cap.
    const tCap = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Capped checkin",
        prompt: "Do work",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const stored = must(
      s.service.repo.get(s.owner.user.id, tCap.id),
      "stored tCap",
    );
    s.service.repo.update(s.owner.user.id, {
      ...stored,
      checkinCount: MAX_TASK_CHECKINS - 1,
      checkinAt: s.now() + 60_000,
      lastRunStatus: "succeeded",
    });
    s.advance(61_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    const atCap = s.service.getTask(s.owner.user.id, { kind: "user" }, tCap.id);
    expect(atCap.checkinCount).toBe(MAX_TASK_CHECKINS);
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: must(atCap.lastRunId, "atCap.lastRunId"),
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: tCap.conversationId,
          trigger: "task",
          status: "failed",
          error: {
            code: "runtime_error",
            message: "antigravity did not start a session",
          },
          tainted: false,
          taintSources: [],
          startedAt: s.now(),
          finishedAt: s.now(),
        },
      },
    });
    expect(
      s.service.getTask(s.owner.user.id, { kind: "user" }, tCap.id).checkinAt,
    ).toBeUndefined();
  });

  test("pruneSettled removes settled tasks at or past 180 days with cascade + event purge while keeping sourceConversationId intact", async () => {
    expect(SETTLED_TASK_TTL_MS).toBe(180 * 24 * 60 * 60 * 1000);
    expect(SETTLED_TASK_SWEEP_MS).toBe(60 * 60 * 1000);

    const s = setup();
    const sourceConv = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Main thread",
      createdAt: T0,
      updatedAt: T0,
      kind: "main",
    });
    const sourceUserMsg = s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: sourceConv.id,
      role: "user",
      text: "Please handle this task.",
      final: true,
      createdAt: T0 + 10,
    });

    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Old settled job",
        prompt: "Clean logs",
        botId: s.owner.bot.id,
        sourceConversationId: sourceConv.id,
      },
    );
    const runId = must(task.lastRunId, "task.lastRunId");

    // Populate task conversation data: message, trace step, runtime session, approval, and events.
    const taskMsg = s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: task.conversationId,
      role: "assistant",
      text: "Cleaned all logs.",
      final: true,
      runId,
      createdAt: T0 + 1_100,
    });
    s.storage.traceSteps.put(s.owner.user.id, {
      id: newId("traceStep"),
      runId,
      conversationId: task.conversationId,
      index: 0,
      kind: "note",
      level: "info",
      text: "Step complete",
      startedAt: T0 + 1_050,
      endedAt: T0 + 1_100,
    });
    s.storage.runtimeSessions.put(
      s.owner.user.id,
      task.conversationId,
      "claude-code",
      "sess-old-1",
    );
    s.storage.runs.update(s.owner.user.id, runId, {
      status: "succeeded",
      finishedAt: T0 + 1_200,
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: must(
          s.storage.runs.get(s.owner.user.id, runId),
          "finished task run",
        ),
      },
    });
    const settled = s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task.id, state: "settled" },
    );
    expect(settled.settledAt).toBeDefined();

    // Verify source conversation has the task report message.
    expect(
      s.storage.messages.listByConversation(s.owner.user.id, sourceConv.id),
    ).toHaveLength(2);

    // 1 ms before 7-day boundary -> kept.
    s.advance(SETTLED_TASK_TTL_MS - 1);
    expect(s.service.pruneSettled()).toEqual([]);
    expect(s.service.repo.get(s.owner.user.id, task.id)).not.toBeNull();
    expect(
      s.storage.conversations.get(s.owner.user.id, task.conversationId),
    ).not.toBeNull();

    // Exact 7-day boundary -> removed cleanly.
    s.advance(1);
    s.emitted.length = 0;
    const pruned = s.service.pruneSettled();
    expect(pruned.map((t) => t.id)).toEqual([task.id]);

    expect(s.service.repo.get(s.owner.user.id, task.id)).toBeNull();
    expect(
      s.storage.conversations.get(s.owner.user.id, task.conversationId),
    ).toBeNull();
    expect(s.storage.messages.get(s.owner.user.id, taskMsg.id)).toBeNull();
    expect(s.storage.runs.get(s.owner.user.id, runId)).toBeNull();
    expect(
      s.storage.runtimeSessions.get(
        s.owner.user.id,
        task.conversationId,
        "claude-code",
      ),
    ).toBeNull();
    expect(
      s.storage.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM trace_steps WHERE conversation_id = ?",
        )
        .get(task.conversationId)?.n,
    ).toBe(0);
    expect(s.storage.db.query("PRAGMA foreign_key_check").all()).toEqual([]);

    // Events for the task conversation are purged except the tombstone.
    expect(
      s.storage.db
        .query<{ type: string }, [string, string]>(
          "SELECT type FROM events WHERE user_id = ? AND conversation_id = ?",
        )
        .all(s.owner.user.id, task.conversationId)
        .map((r) => r.type),
    ).toEqual(["conversation.deleted"]);
    expect(s.emitted.map((e) => e.event.type)).toEqual([
      "conversation.deleted",
      "task.deleted",
    ]);
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "task.deleted" && e.event.data.taskId === task.id,
      ),
    ).toBe(true);

    // Source conversation and all of its messages (including task report) survive untouched.
    expect(
      s.storage.conversations.get(s.owner.user.id, sourceConv.id),
    ).not.toBeNull();
    const survivingSourceMsgs = s.storage.messages.listByConversation(
      s.owner.user.id,
      sourceConv.id,
    );
    expect(survivingSourceMsgs).toHaveLength(2);
    expect(survivingSourceMsgs[0]?.id).toBe(sourceUserMsg.id);
  });

  test("settling cancels a handoff timer and a concurrent external restart", async () => {
    const s = setup();
    const userId = s.owner.user.id;
    const actor = { kind: "user" } as const;
    const task = await s.service.createTask(userId, actor, {
      botId: s.owner.bot.id,
      prompt: "handoff",
    });
    const runId = must(task.lastRunId, "run");
    await s.service.handoffTask(
      userId,
      actor,
      { taskId: task.id, botId: s.helperBot.id },
      { inTaskConversation: true, runId },
    );
    const restart = s.service.runTaskNow(userId, actor, { taskId: task.id });
    const run = must(s.storage.runs.get(userId, runId), "run");
    s.service.onRunEvent({
      type: "run.finished",
      data: { run: { ...run, status: "succeeded" } },
    });
    s.service.updateTask(userId, actor, { taskId: task.id, state: "settled" });
    await expect(restart).rejects.toMatchObject({ code: ErrorCode.Conflict });
    await Bun.sleep(5);
    s.service.onRunSettled({ ...run, status: "succeeded" });
    expect(s.sent).toHaveLength(1);
    expect(s.service.getTask(userId, actor, task.id).state).toBe("settled");
  });

  test("cancel clears a future scheduled start and check-in counters and enforces actor ownership", async () => {
    const s = setup();
    const userId = s.owner.user.id;
    const actor = { kind: "user" } as const;
    const task = await s.service.createTask(userId, actor, {
      botId: s.owner.bot.id,
      prompt: "later",
      scheduledAt: s.now() + 60_000,
    });
    s.service.repo.update(userId, {
      ...task,
      checkinCount: 2,
      stallRecoveries: 1,
    });
    expect(() =>
      s.service.cancelTask(s.member.user.id, actor, task.id),
    ).toThrow("owner only");
    expect(() =>
      s.service.cancelTask(
        userId,
        { kind: "bot", botId: s.member.bot.id },
        task.id,
      ),
    ).toThrow("Bot is not permitted");
    expect(s.stopped).toHaveLength(0);
    const result = s.service.cancelTask(userId, actor, task.id);
    expect(result.cancelledCheckins).toBe(0);
    expect(result.task.scheduledAt).toBeUndefined();
    expect(result.task.checkinCount).toBeUndefined();
    expect(result.task.stallRecoveries).toBeUndefined();
    s.advance(120_000);
    s.service.tick();
    expect(s.sent).toHaveLength(0);
  });

  test("pruneSettled skips working tasks, active runs and pending approvals but settlement drops handoffs", async () => {
    const s = setup();

    // 1. Working tasks are never pruned even 30 days later.
    const workingScheduled = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Long-lived working scheduled",
        prompt: "Keep working",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 365 * 24 * 60 * 60 * 1000,
      },
    );
    const workingRan = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Long-lived working finished",
        prompt: "Still open",
        botId: s.owner.bot.id,
      },
    );
    s.storage.runs.update(
      s.owner.user.id,
      must(workingRan.lastRunId, "workingRan.lastRunId"),
      { status: "succeeded", finishedAt: T0 + 1_100 },
    );

    // 2. Settled task with an active run is skipped until run finishes.
    const activeRunTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Settled while running",
        prompt: "Run in flight",
        botId: s.owner.bot.id,
      },
    );
    const activeRunId = must(
      activeRunTask.lastRunId,
      "activeRunTask.lastRunId",
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: activeRunTask.id, state: "settled" },
    );

    // 3. Settled task with a pending approval is skipped until approval resolves.
    const approvalTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Settled with approval",
        prompt: "Needs approval",
        botId: s.owner.bot.id,
      },
    );
    const approvalRunId = must(
      approvalTask.lastRunId,
      "approvalTask.lastRunId",
    );
    s.storage.runs.update(s.owner.user.id, approvalRunId, {
      status: "succeeded",
      finishedAt: T0 + 1_100,
    });
    const approval = s.storage.approvals.create(s.owner.user.id, {
      id: newId("approval"),
      runId: approvalRunId,
      conversationId: approvalTask.conversationId,
      callId: newId("toolCall"),
      tool: "shell",
      risk: "exec",
      summary: "Run check",
      args: { command: "ls" },
      argsHash: `sha256:${"cd".repeat(32)}`,
      reason: "policy",
      status: "pending",
      createdAt: T0 + 1_100,
      expiresAt: T0 + 30 * 24 * 60 * 60 * 1000,
    });
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: approvalTask.id, state: "settled" },
    );

    // 4. Explicit settlement cancels a pending in-thread handoff.
    const handoffTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Settled with pending handoff",
        prompt: "Hand off soon",
        botId: s.owner.bot.id,
      },
    );
    const handoffRunId = must(handoffTask.lastRunId, "handoffTask.lastRunId");
    await s.service.handoffTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: handoffTask.id, botId: s.helperBot.id, note: "Take over" },
      { inTaskConversation: true, runId: handoffRunId },
    );
    s.storage.runs.update(s.owner.user.id, handoffRunId, {
      status: "succeeded",
      finishedAt: T0 + 1_100,
    });
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: handoffTask.id, state: "settled" },
    );

    // Only the handoff task can be pruned after explicit settlement.
    s.advance(SETTLED_TASK_TTL_MS);
    expect(s.service.pruneSettled().map((task) => task.id)).toEqual([
      handoffTask.id,
    ]);
    expect(
      s.service.repo.get(s.owner.user.id, workingScheduled.id),
    ).not.toBeNull();
    expect(s.service.repo.get(s.owner.user.id, workingRan.id)).not.toBeNull();
    expect(
      s.service.repo.get(s.owner.user.id, activeRunTask.id),
    ).not.toBeNull();
    expect(s.service.repo.get(s.owner.user.id, approvalTask.id)).not.toBeNull();
    expect(s.service.repo.get(s.owner.user.id, handoffTask.id)).toBeNull();

    // Finish active run and resolve approval -> only those two are now pruned.
    s.storage.runs.update(s.owner.user.id, activeRunId, {
      status: "succeeded",
      finishedAt: T0 + 2_000,
    });
    s.storage.approvals.resolve(s.owner.user.id, approval.id, {
      status: "denied",
      decidedBy: s.owner.user.id,
      decidedAt: T0 + 2_000,
    });
    const prunedIds = s.service
      .pruneSettled()
      .map((t) => t.id)
      .sort();
    expect(prunedIds).toEqual([activeRunTask.id, approvalTask.id].sort());
    expect(
      s.service.repo.get(s.owner.user.id, workingScheduled.id),
    ).not.toBeNull();
    expect(s.service.repo.get(s.owner.user.id, workingRan.id)).not.toBeNull();
    expect(s.service.repo.get(s.owner.user.id, handoffTask.id)).toBeNull();
  });

  test("renaming preserves settledAt; reopening via updateTask, handoffTask, runTaskNow, and onRunEvent clears settledAt and resets clock", async () => {
    const s = setup();
    const DAY = 24 * 60 * 60 * 1000;

    // 1. Metadata rename keeps original settledAt so task still prunes 7 days after settlement.
    const renamedTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Original settled title",
        prompt: "Check backups",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 1000 * DAY,
      },
    );
    const settled1 = s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: renamedTask.id, state: "settled" },
    );
    const originalSettledAt = must(settled1.settledAt, "originalSettledAt");

    s.advance(5 * DAY);
    const afterRename = s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: renamedTask.id, title: "Updated settled title" },
    );
    expect(afterRename.state).toBe("settled");
    expect(afterRename.settledAt).toBe(originalSettledAt);
    expect(afterRename.updatedAt).toBe(originalSettledAt + 5 * DAY);

    s.advance(175 * DAY);
    expect(s.service.pruneSettled().map((t) => t.id)).toEqual([renamedTask.id]);

    // 2. Reopen via updateTask clears settledAt, prevents prune, and re-settling starts a fresh 180-day clock.
    const tUpdate = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Reopen via updateTask",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 1000 * DAY,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tUpdate.id, state: "settled" },
    );
    s.advance(6 * DAY);
    const reopenedByUpdate = s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tUpdate.id, state: "working" },
    );
    expect(reopenedByUpdate.state).toBe("working");
    expect(reopenedByUpdate.settledAt).toBeUndefined();
    s.advance(10 * DAY);
    expect(s.service.pruneSettled()).toEqual([]);

    const reSettled = s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tUpdate.id, state: "settled" },
    );
    expect(reSettled.settledAt).toBeDefined();
    s.advance(SETTLED_TASK_TTL_MS - 1);
    expect(s.service.pruneSettled()).toEqual([]);
    s.advance(1);
    expect(s.service.pruneSettled().map((t) => t.id)).toEqual([tUpdate.id]);

    // 3. Reopen via handoffTask clears settledAt and prevents prune.
    const tHandoff = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Reopen via handoffTask",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 100 * DAY,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tHandoff.id, state: "settled" },
    );
    s.advance(6 * DAY);
    const reopenedByHandoff = await s.service.handoffTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tHandoff.id, botId: s.helperBot.id, note: "Revisit" },
    );
    expect(reopenedByHandoff.state).toBe("working");
    expect(reopenedByHandoff.settledAt).toBeUndefined();

    // 4. Reopen via runTaskNow clears settledAt and prevents prune.
    const tRunNow = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Reopen via runTaskNow",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 100 * DAY,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tRunNow.id, state: "settled" },
    );
    s.advance(6 * DAY);
    const reopenedByRunNow = await s.service.runTaskNow(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tRunNow.id },
    );
    expect(reopenedByRunNow.state).toBe("working");
    expect(reopenedByRunNow.settledAt).toBeUndefined();

    // 5. Reopen via user reply (onRunEvent run.started trigger: "user") clears settledAt and prevents prune.
    const tUserReply = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Reopen via user reply",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 100 * DAY,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: tUserReply.id, state: "settled" },
    );
    s.advance(6 * DAY);
    const replyRun: Run = {
      id: newId("run"),
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      conversationId: tUserReply.conversationId,
      trigger: "user",
      status: "running",
      tainted: false,
      taintSources: [],
      startedAt: T0 + 1_000,
    };
    s.service.onRunEvent({ type: "run.started", data: { run: replyRun } });
    const reopenedByReply = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      tUserReply.id,
    );
    expect(reopenedByReply.state).toBe("working");
    expect(reopenedByReply.settledAt).toBeUndefined();
    // Opt out of auto-settle so the follow-up turn leaves the task working (e.g. awaiting user answer).
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: tUserReply.id, state: "working" },
      { runId: replyRun.id, conversationId: tUserReply.conversationId },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          ...replyRun,
          status: "succeeded",
          finishedAt: T0 + 1_100,
        },
      },
    });

    // Even 10 more days later (>16 days since original settle), reopened tasks are never pruned.
    s.advance(10 * DAY);
    expect(s.service.pruneSettled()).toEqual([]);
    for (const id of [tHandoff.id, tRunNow.id, tUserReply.id]) {
      expect(s.service.repo.get(s.owner.user.id, id)?.state).toBe("working");
    }
  });

  test("tasks with a pending check-in do not auto-settle when their run finishes", async () => {
    const s = setup();
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Long build with check-in",
        prompt: "Start build and check in",
        botId: s.owner.bot.id,
      },
    );
    const runId = must(task.lastRunId, "lastRunId");
    s.service.scheduleCheckin(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: task.id, delayMs: 300_000, note: "Check build progress" },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: task.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: T0 + 1_000,
        },
      },
    });
    const after = s.service.getTask(s.owner.user.id, { kind: "user" }, task.id);
    expect(after.state).toBe("working");
    expect(after.settledAt).toBeUndefined();
    expect(after.checkinAt).toBeDefined();
  });

  test("pruneSettled drains multiple batches, guards double-emit when deleteConversation returns false, respects feature toggle, and logs/continues on errors", async () => {
    // 1. Drain 55 expired settled tasks across >1 batch of 50.
    const batchSetup = setup();
    const settledAtOld = T0 + 1_000;
    const ids: Task["id"][] = [];
    for (let i = 0; i < 55; i++) {
      const conv = batchSetup.storage.conversations.create(
        batchSetup.owner.user.id,
        {
          id: newId("conversation"),
          botId: batchSetup.owner.bot.id,
          kind: "topic",
          expiryDays: null,
          title: `Batch ${i}`,
          createdAt: settledAtOld,
          updatedAt: settledAtOld,
        },
      );
      const t = batchSetup.service.repo.insert({
        id: newId("task"),
        userId: batchSetup.owner.user.id,
        botId: batchSetup.owner.bot.id,
        conversationId: conv.id,
        title: `Batch ${i}`,
        prompt: "Done",
        state: "settled",
        createdBy: { kind: "user" },
        createdAt: settledAtOld,
        updatedAt: settledAtOld,
        settledAt: settledAtOld,
      });
      ids.push(t.id);
    }
    batchSetup.advance(SETTLED_TASK_TTL_MS);

    // Feature disabled -> no-op.
    batchSetup.setFeatureEnabled(false);
    expect(batchSetup.service.pruneSettled()).toEqual([]);
    expect(batchSetup.service.repo.count(batchSetup.owner.user.id)).toBe(55);

    // Feature enabled -> all 55 drained in one sweep.
    batchSetup.setFeatureEnabled(true);
    const pruned = batchSetup.service.pruneSettled();
    expect(pruned).toHaveLength(55);
    expect(pruned.map((t) => t.id).sort()).toEqual(ids.sort());
    expect(batchSetup.service.repo.count(batchSetup.owner.user.id)).toBe(0);

    // 2. deleteConversation returning false avoids emitting task.deleted and stops cleanly.
    const noDeleteSetup = setup({
      deleteConversationOverride: () => false,
    });
    const ghost = await noDeleteSetup.service.createTask(
      noDeleteSetup.owner.user.id,
      { kind: "user" },
      {
        title: "Already gone conv",
        prompt: "Work",
        botId: noDeleteSetup.owner.bot.id,
        scheduledAt: T0 + 100 * 24 * 60 * 60 * 1000,
      },
    );
    noDeleteSetup.service.updateTask(
      noDeleteSetup.owner.user.id,
      { kind: "user" },
      { taskId: ghost.id, state: "settled" },
    );
    noDeleteSetup.advance(SETTLED_TASK_TTL_MS);
    noDeleteSetup.emitted.length = 0;
    expect(noDeleteSetup.service.pruneSettled()).toEqual([]);
    expect(
      noDeleteSetup.emitted.some((e) => e.event.type === "task.deleted"),
    ).toBe(false);

    // 3. Throwing deleteConversation logs warning and continues pruning remaining tasks.
    const warnings: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    let failConvId: ConversationId | undefined;
    const errSetup = setup({
      logger: {
        info: () => {},
        warn: (msg, meta) => {
          warnings.push({ msg, ...(meta ? { meta } : {}) });
        },
        error: () => {},
      },
      deleteConversationOverride: (userId, convId, realDelete) => {
        if (convId === failConvId) {
          throw new Error("secret failure detail should not appear");
        }
        return realDelete(userId, convId);
      },
    });
    const failing = await errSetup.service.createTask(
      errSetup.owner.user.id,
      { kind: "user" },
      {
        title: "Failing task",
        prompt: "Work",
        botId: errSetup.owner.bot.id,
        scheduledAt: T0 + 100 * 24 * 60 * 60 * 1000,
      },
    );
    failConvId = failing.conversationId;
    const succeeding = await errSetup.service.createTask(
      errSetup.owner.user.id,
      { kind: "user" },
      {
        title: "Succeeding task",
        prompt: "Work",
        botId: errSetup.owner.bot.id,
        scheduledAt: T0 + 100 * 24 * 60 * 60 * 1000,
      },
    );
    errSetup.service.updateTask(
      errSetup.owner.user.id,
      { kind: "user" },
      { taskId: failing.id, state: "settled" },
    );
    errSetup.service.updateTask(
      errSetup.owner.user.id,
      { kind: "user" },
      { taskId: succeeding.id, state: "settled" },
    );
    errSetup.advance(SETTLED_TASK_TTL_MS);

    const partial = errSetup.service.pruneSettled();
    expect(partial.map((t) => t.id)).toEqual([succeeding.id]);
    expect(
      errSetup.service.repo.get(errSetup.owner.user.id, failing.id),
    ).not.toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.meta).toEqual({ taskId: failing.id, error: "Error" });
  });

  test("start() runs prune sweep immediately and on interval until stop() / close()", async () => {
    const s = setup({ settledSweepMs: 25 });

    const task1 = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Expired before start",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 1000 * 24 * 60 * 60 * 1000,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task1.id, state: "settled" },
    );
    s.advance(SETTLED_TASK_TTL_MS);

    // start() sweeps immediately on startup.
    s.service.start();
    expect(s.service.repo.get(s.owner.user.id, task1.id)).toBeNull();

    // Settle a second task while running, advance clock, and let interval sweep it.
    const task2 = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Expires on interval",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 1000 * 24 * 60 * 60 * 1000,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task2.id, state: "settled" },
    );
    s.advance(SETTLED_TASK_TTL_MS);
    await Bun.sleep(80);
    expect(s.service.repo.get(s.owner.user.id, task2.id)).toBeNull();

    // stop() clears the interval so a newly-expired task is not swept automatically.
    s.service.stop();
    const task3 = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Paused during stop",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 1000 * 24 * 60 * 60 * 1000,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task3.id, state: "settled" },
    );
    s.advance(SETTLED_TASK_TTL_MS);
    await Bun.sleep(80);
    expect(s.service.repo.get(s.owner.user.id, task3.id)).not.toBeNull();

    // Re-enabling via start() sweeps immediately again.
    s.service.start();
    expect(s.service.repo.get(s.owner.user.id, task3.id)).toBeNull();

    // close() stops everything and prevents further sweeps/restarts.
    await s.service.close();
    const task4 = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "After close",
        prompt: "Work",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 100 * 24 * 60 * 60 * 1000,
      },
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "user" },
      { taskId: task4.id, state: "settled" },
    );
    s.advance(SETTLED_TASK_TTL_MS);
    s.service.start();
    expect(s.service.pruneSettled()).toEqual([]);
    expect(s.service.repo.get(s.owner.user.id, task4.id)).not.toBeNull();
  });

  test("onInteractiveEvent ensures target main chat or touches existing target chat for all pending task cards, ignoring OQ-01/non-task/terminal events", async () => {
    const s = setup();
    const sourceTopic = s.storage.conversations.create(s.owner.user.id, {
      id: newId("conversation"),
      botId: s.owner.bot.id,
      title: "Topic origin",
      createdAt: T0 + 10,
      updatedAt: T0 + 10,
      kind: "topic",
    });

    // Task A has NO sourceConversationId and helperBot has NO main chat yet.
    const taskHelper = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Helper work",
        prompt: "Check server",
        botId: s.helperBot.id,
      },
    );
    expect(
      s.storage.conversations.main(s.owner.user.id, s.helperBot.id),
    ).toBeNull();

    // 1. approval.requested on helper task creates helperBot's main conversation and emits conversation.created.
    s.advance(1_000);
    s.emitted.length = 0;
    const taskApproval: Approval = {
      id: newId("approval"),
      userId: s.owner.user.id,
      runId: must(taskHelper.lastRunId, "helper lastRunId"),
      conversationId: taskHelper.conversationId,
      callId: newId("toolCall"),
      deviceId: s.owner.device.id,
      tool: "exec",
      risk: "write",
      summary: "Run command",
      args: { cmd: "ls" },
      argsHash: "hash1",
      reason: "policy",
      status: "pending",
      createdAt: T0 + 2_000,
      expiresAt: T0 + 62_000,
    };
    const ensuredMain = s.service.onInteractiveEvent(s.owner.user.id, {
      type: "approval.requested",
      data: { approval: taskApproval },
    });
    expect(ensuredMain).not.toBeNull();
    expect(ensuredMain?.kind).toBe("main");
    expect(ensuredMain?.botId).toBe(s.helperBot.id);
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "conversation.created" &&
          e.event.data.conversation.id === ensuredMain?.id,
      ),
    ).toBe(true);

    // 2. OQ-01 cross-user approval (deciderId !== userId) must NOT ensure/touch any chat.
    s.emitted.length = 0;
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "approval.requested",
        data: {
          approval: {
            ...taskApproval,
            userId: s.member.user.id,
            deciderId: s.owner.user.id,
          },
        },
      }),
    ).toBeNull();
    expect(s.emitted).toHaveLength(0);

    // 3. Task B spawned from sourceTopic; secret.requested, browser.help, desktop.help, secret.quarantined all touch sourceTopic.
    const parentTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      {
        title: "Origin task",
        prompt: "Step 1",
        botId: s.owner.bot.id,
        sourceConversationId: sourceTopic.id,
      },
    );
    const parentRunId = must(parentTask.lastRunId, "parentTask.lastRunId");

    // secret.requested -> touches sourceTopic
    s.advance(1_000);
    s.emitted.length = 0;
    const secretReq: SecretRequest = {
      id: newId("secretRequest"),
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      runId: parentRunId,
      conversationId: parentTask.conversationId,
      callId: newId("toolCall"),
      label: "Deploy key",
      purpose: "Authenticate",
      use: { kind: "http", host: "example.com" },
      tainted: false,
      status: "pending",
      createdAt: T0 + 3_000,
      expiresAt: T0 + 63_000,
    };
    const afterSecret = s.service.onInteractiveEvent(s.owner.user.id, {
      type: "secret.requested",
      data: { request: secretReq },
    });
    expect(afterSecret?.id).toBe(sourceTopic.id);
    expect(
      s.emitted.some(
        (e) =>
          e.event.type === "conversation.updated" &&
          e.event.data.conversation.id === sourceTopic.id,
      ),
    ).toBe(true);

    // browser.help waiting -> touches sourceTopic; done -> ignored.
    s.advance(1_000);
    s.emitted.length = 0;
    const browserHelp: BrowserHelp = {
      id: newId("browserHelp"),
      userId: s.owner.user.id,
      runId: parentRunId,
      conversationId: parentTask.conversationId,
      botId: s.owner.bot.id,
      deviceId: s.owner.device.id,
      host: "example.com",
      reason: "CAPTCHA",
      status: "waiting",
      createdAt: T0 + 4_000,
      expiresAt: T0 + 64_000,
    };
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "browser.help",
        data: { help: { ...browserHelp, status: "done" } },
      }),
    ).toBeNull();
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "browser.help",
        data: { help: browserHelp },
      })?.id,
    ).toBe(sourceTopic.id);

    // desktop.help waiting -> touches sourceTopic; cancelled -> ignored.
    s.advance(1_000);
    const desktopHelp: DesktopHelp = {
      id: newId("desktopHelp"),
      userId: s.owner.user.id,
      runId: parentRunId,
      conversationId: parentTask.conversationId,
      botId: s.owner.bot.id,
      deviceId: s.owner.device.id,
      boxId: "dsb_box000001" as DesktopBoxId,
      reason: "Sign in",
      status: "waiting",
      createdAt: T0 + 5_000,
      expiresAt: T0 + 65_000,
    };
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "desktop.help",
        data: { help: { ...desktopHelp, status: "cancelled" } },
      }),
    ).toBeNull();
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "desktop.help",
        data: { help: desktopHelp },
      })?.id,
    ).toBe(sourceTopic.id);

    // secret.quarantined with run_id stored only in DB row -> touches sourceTopic; cross-user run -> ignored.
    s.advance(1_000);
    const qId = newId("quarantine");
    s.storage.db
      .query(
        `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind, label, source, exposed, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'api_key', 'Key', '{"kind":"tool","tool":"exec"}', 0, 'pending', ?, ?)`,
      )
      .run(
        qId,
        s.owner.user.id,
        parentRunId,
        s.owner.bot.id,
        "vlt_quarantine_test",
        T0 + 6_000,
        T0 + 66_000,
      );
    const quarantineEvent: SecretQuarantine = {
      id: qId,
      userId: s.owner.user.id,
      botId: s.owner.bot.id,
      kind: "api_key",
      label: "Key",
      source: { kind: "tool", tool: "exec" },
      placeholder: quarantinePlaceholder("Key", qId),
      status: "pending",
      createdAt: T0 + 6_000,
      expiresAt: T0 + 66_000,
    };
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "secret.quarantined",
        data: { quarantine: quarantineEvent },
      })?.id,
    ).toBe(sourceTopic.id);

    // 4. Nested task spawned inside parentTask.conversationId falls back to assigned bot's main chat (never targeting parentTask's hidden thread).
    const nestedTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      {
        title: "Nested",
        prompt: "Sub",
        botId: s.helperBot.id,
        sourceConversationId: parentTask.conversationId,
      },
    );
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "approval.requested",
        data: {
          approval: {
            ...taskApproval,
            id: newId("approval"),
            conversationId: nestedTask.conversationId,
            runId: must(nestedTask.lastRunId, "nestedTask.lastRunId"),
          },
        },
      })?.id,
    ).toBe(ensuredMain?.id);

    // 5. Regular non-task conversation is ignored.
    s.emitted.length = 0;
    expect(
      s.service.onInteractiveEvent(s.owner.user.id, {
        type: "approval.requested",
        data: {
          approval: {
            ...taskApproval,
            id: newId("approval"),
            conversationId: sourceTopic.id,
            runId: s.owner.run.id,
          },
        },
      }),
    ).toBeNull();
    expect(s.emitted).toHaveLength(0);
  });

  test("task taint persists monotonically across scheduled spawn, handoff, check-ins, and mid-run tainting", async () => {
    const s = setup();
    // 1. Spawn a future scheduled task from a tainted run -> persisted tainted & starts tainted on tick.
    const scheduled = await s.service.createTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      {
        title: "Tainted scheduled",
        prompt: "Summarize web report",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 60_000,
      },
      {
        tainted: true,
        taintSources: ["web"],
      },
    );
    expect(scheduled.tainted).toBe(true);
    expect(scheduled.taintSources).toEqual(["web"]);
    expect(s.sent).toHaveLength(0);

    s.advance(60_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.origin).toMatchObject({
      task: {
        taskId: scheduled.id,
        tainted: true,
        taintSources: ["web"],
      },
    });

    // 2. Hand off to helperBot from a run that also added "email" taint -> union of taintSources persists and launches tainted.
    const handed = await s.service.handoffTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: scheduled.id, botId: s.helperBot.id, note: "Continue safely" },
      { tainted: true, taintSources: ["email"] },
    );
    expect(handed.tainted).toBe(true);
    expect(handed.taintSources).toEqual(["web", "email"]);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.origin).toMatchObject({
      task: {
        taskId: scheduled.id,
        tainted: true,
        taintSources: ["web", "email"],
      },
    });

    // 3. Untainted task becomes tainted mid-run via onRunEvent -> check-in run preserves taint.
    const cleanTask = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Starts clean",
        prompt: "Monitor build",
        botId: s.owner.bot.id,
      },
    );
    expect(cleanTask.tainted).toBeUndefined();
    const run1Id = must(cleanTask.lastRunId, "cleanTask.lastRunId");
    s.service.scheduleCheckin(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: cleanTask.id, delayMs: 60_000, note: "Check build" },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: run1Id,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: cleanTask.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: true,
          taintSources: ["mcp"],
          startedAt: T0,
          finishedAt: T0 + 1_000,
        },
      },
    });
    const afterFinish = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      cleanTask.id,
    );
    expect(afterFinish.tainted).toBe(true);
    expect(afterFinish.taintSources).toEqual(["mcp"]);

    s.advance(60_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(s.sent.at(-1)?.origin).toMatchObject({
      task: {
        taskId: cleanTask.id,
        tainted: true,
        taintSources: ["mcp"],
      },
    });
    await s.service.close();
  });

  test("scheduled tasks and check-ins retry with backoff on transient Conflict/RateLimited instead of dropping schedule", async () => {
    let failCount = 2;
    const s = setup({
      sendBehavior: async (userId, params) => {
        if (failCount > 0) {
          failCount -= 1;
          throw new RpcError(
            failCount === 1 ? ErrorCode.Conflict : ErrorCode.RateLimited,
            "temporarily busy",
          );
        }
        const convId = must(params.conversationId, "conversationId");
        const runId = newId("run");
        const messageId = newId("message");
        const run = s.storage.runs.create(userId, {
          id: runId,
          botId: s.owner.bot.id,
          conversationId: convId,
          trigger: "task",
          status: "running",
          startedAt: T0,
        });
        return {
          conversationId: convId,
          messageId,
          runId,
          delivery: "started" as const,
          done: Promise.resolve(run),
        };
      },
    });

    // 1. Scheduled task hits Conflict then RateLimited, retains scheduledAt with backoff, and succeeds on 3rd tick.
    const scheduled = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      {
        title: "Busy scheduled",
        prompt: "Run when free",
        botId: s.owner.bot.id,
        scheduledAt: T0 + 10_000,
      },
    );
    s.advance(10_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    let cur = s.service.getTask(
      s.owner.user.id,
      { kind: "user" },
      scheduled.id,
    );
    expect(cur.state).toBe("working");
    expect(cur.lastRunStatus).toBeUndefined();
    const firstRetryAt = must(cur.scheduledAt, "firstRetryAt");
    expect(firstRetryAt).toBeGreaterThanOrEqual(T0 + 40_000);

    s.advance(30_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    cur = s.service.getTask(s.owner.user.id, { kind: "user" }, scheduled.id);
    expect(cur.scheduledAt).toBe(firstRetryAt + 60_000);

    s.advance(60_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    cur = s.service.getTask(s.owner.user.id, { kind: "user" }, scheduled.id);
    expect(cur.scheduledAt).toBeUndefined();
    expect(cur.lastRunStatus).toBe("running");

    // Finish first run, schedule a check-in, and verify transient Conflict preserves checkinAt, checkinPrompt, and checkinCount.
    s.service.scheduleCheckin(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: scheduled.id, delayMs: 60_000, note: "Verify deployment" },
    );
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: must(cur.lastRunId, "cur.lastRunId"),
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: scheduled.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: T0 + 100_000,
        },
      },
    });

    failCount = 1;
    s.advance(60_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    cur = s.service.getTask(s.owner.user.id, { kind: "user" }, scheduled.id);
    expect(cur.checkinAt).toBeDefined();
    expect(cur.checkinPrompt).toBe("Verify deployment");
    expect(cur.checkinCount).toBeUndefined();
    expect(cur.lastRunStatus).toBe("succeeded");

    s.advance(30_000);
    s.service.tick();
    await new Promise((r) => setTimeout(r, 10));
    cur = s.service.getTask(s.owner.user.id, { kind: "user" }, scheduled.id);
    expect(cur.checkinAt).toBeUndefined();
    expect(cur.checkinCount).toBe(1);
    expect(cur.lastRunStatus).toBe("running");

    await s.service.close();
  });

  test("preserves protocol TrustSource values (skill, memory, other_user, hub) and drops invalid ones", async () => {
    const s = setup();
    const task = await s.service.createTask(
      s.owner.user.id,
      { kind: "user" },
      { title: "Taint check", prompt: "Check sources", botId: s.owner.bot.id },
      {
        tainted: true,
        taintSources: [
          "skill",
          "memory",
          "other_user",
          "hub",
          "owner" as unknown as TrustSource,
          "external" as unknown as TrustSource,
          "bogus" as unknown as TrustSource,
        ],
      },
    );
    expect(task.tainted).toBe(true);
    expect(task.taintSources).toEqual(["skill", "memory", "other_user", "hub"]);
    await s.service.close();
  });

  test("settling with outcome: not_completed delivers Task could not be completed, while completed/failed/update keep their headers", async () => {
    const s = setup();
    const userActor = { kind: "user" } as const;

    // 1. Explicit outcome: "not_completed" during a task turn (same bot).
    const tBlocked = await s.service.createTask(s.owner.user.id, userActor, {
      title: "Open Stremio on Asus and play ~5GB Arcane episode",
      prompt: "Open Stremio on Asus and play Arcane.",
      botId: s.owner.bot.id,
      sourceConversationId: s.owner.conversation.id,
    });
    const runBlockedId = must(tBlocked.lastRunId, "tBlocked.lastRunId");
    const settledBlocked = s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: tBlocked.id, state: "settled", outcome: "not_completed" },
      { runId: runBlockedId, conversationId: tBlocked.conversationId },
    );
    expect(settledBlocked.state).toBe("settled");
    expect(settledBlocked.outcome).toBe("not_completed");

    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: tBlocked.conversationId,
      role: "assistant",
      text: "I couldn't run the computer-use test on Asus because GUI tools aren't enabled.",
      final: true,
      runId: runBlockedId,
      createdAt: s.now(),
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runBlockedId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: tBlocked.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: s.now(),
        },
      },
    });
    const blockedAfter = s.service.getTask(
      s.owner.user.id,
      userActor,
      tBlocked.id,
    );
    expect(blockedAfter.state).toBe("settled");
    expect(blockedAfter.outcome).toBe("not_completed");

    // 2. Explicit outcome: "not_completed" with cross-bot attribution.
    const tCrossBlocked = await s.service.createTask(
      s.owner.user.id,
      userActor,
      {
        title: "Open Stremio on Asus",
        prompt: "Run GUI test on Asus.",
        botId: s.helperBot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    const runCrossId = must(tCrossBlocked.lastRunId, "tCrossBlocked.lastRunId");
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.helperBot.id },
      { taskId: tCrossBlocked.id, state: "settled", outcome: "not_completed" },
      { runId: runCrossId, conversationId: tCrossBlocked.conversationId },
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: tCrossBlocked.conversationId,
      role: "assistant",
      text: "Asus desktop access was denied.",
      final: true,
      runId: runCrossId,
      createdAt: s.now(),
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runCrossId,
          userId: s.owner.user.id,
          botId: s.helperBot.id,
          conversationId: tCrossBlocked.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: s.now(),
        },
      },
    });

    // 3. Explicit outcome: "completed" delivers Task completed even if reply begins with "I couldn't...".
    const tExplicitDone = await s.service.createTask(
      s.owner.user.id,
      userActor,
      {
        title: "Verify explicit completed override",
        prompt: "Check logs.",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    const runExplicitDoneId = must(
      tExplicitDone.lastRunId,
      "tExplicitDone.lastRunId",
    );
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: tExplicitDone.id, state: "settled", outcome: "completed" },
      {
        runId: runExplicitDoneId,
        conversationId: tExplicitDone.conversationId,
      },
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: tExplicitDone.conversationId,
      role: "assistant",
      text: "I couldn't open the old cache, which confirms cleanup succeeded.",
      final: true,
      runId: runExplicitDoneId,
      createdAt: s.now(),
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runExplicitDoneId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: tExplicitDone.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: s.now(),
        },
      },
    });

    // 4. Auto-settled conservative fallback catches an unmistakable blocked reply when the bot forgot task_settle.
    const tAutoBlocked = await s.service.createTask(
      s.owner.user.id,
      userActor,
      {
        title: "Play Arcane on Asus",
        prompt: "Play Arcane.",
        botId: s.owner.bot.id,
        sourceConversationId: s.owner.conversation.id,
      },
    );
    const runAutoBlockedId = must(
      tAutoBlocked.lastRunId,
      "tAutoBlocked.lastRunId",
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: tAutoBlocked.conversationId,
      role: "assistant",
      text: "I couldn\u2019t run the computer-use test on Asus because the desktop session isn\u2019t active.",
      final: true,
      runId: runAutoBlockedId,
      createdAt: s.now(),
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runAutoBlockedId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: tAutoBlocked.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: s.now(),
        },
      },
    });
    expect(
      s.service.getTask(s.owner.user.id, userActor, tAutoBlocked.id).outcome,
    ).toBe("not_completed");

    // 5. Runtime error still delivers Task failed, and keep-open still delivers Task update.
    const tFailed = await s.service.createTask(s.owner.user.id, userActor, {
      title: "Crash test",
      prompt: "Run job.",
      botId: s.owner.bot.id,
      sourceConversationId: s.owner.conversation.id,
    });
    const runFailedId = must(tFailed.lastRunId, "tFailed.lastRunId");
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runFailedId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: tFailed.conversationId,
          trigger: "task",
          status: "failed",
          error: { code: "runtime_error", message: "boom" },
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: s.now(),
        },
      },
    });

    const tUpdate = await s.service.createTask(s.owner.user.id, userActor, {
      title: "Need user confirmation",
      prompt: "Ask first.",
      botId: s.owner.bot.id,
      sourceConversationId: s.owner.conversation.id,
    });
    const runUpdateId = must(tUpdate.lastRunId, "tUpdate.lastRunId");
    s.service.updateTask(
      s.owner.user.id,
      { kind: "bot", botId: s.owner.bot.id },
      { taskId: tUpdate.id, state: "working" },
      { runId: runUpdateId, conversationId: tUpdate.conversationId },
    );
    s.storage.messages.create(s.owner.user.id, {
      id: newId("message"),
      conversationId: tUpdate.conversationId,
      role: "assistant",
      text: "Ready when you confirm.",
      final: true,
      runId: runUpdateId,
      createdAt: s.now(),
    });
    s.service.onRunEvent({
      type: "run.finished",
      data: {
        run: {
          id: runUpdateId,
          userId: s.owner.user.id,
          botId: s.owner.bot.id,
          conversationId: tUpdate.conversationId,
          trigger: "task",
          status: "succeeded",
          tainted: false,
          taintSources: [],
          startedAt: T0,
          finishedAt: s.now(),
        },
      },
    });

    const reports = s.storage.messages
      .listByConversation(s.owner.user.id, s.owner.conversation.id)
      .map((m) => m.text);
    expect(reports).toContain(
      "**Task could not be completed:** Open Stremio on Asus and play ~5GB Arcane episode\n\nI couldn't run the computer-use test on Asus because GUI tools aren't enabled.",
    );
    expect(reports).toContain(
      `**Task could not be completed (${s.helperBot.name}):** Open Stremio on Asus\n\nAsus desktop access was denied.`,
    );
    expect(reports).toContain(
      "**Task completed:** Verify explicit completed override\n\nI couldn't open the old cache, which confirms cleanup succeeded.",
    );
    expect(reports).toContain(
      "**Task could not be completed:** Play Arcane on Asus\n\nI couldn\u2019t run the computer-use test on Asus because the desktop session isn\u2019t active.",
    );
    expect(reports).toContain("**Task failed:** Crash test\n\nboom");
    expect(reports).toContain(
      "**Task update:** Need user confirmation\n\nReady when you confirm.",
    );

    // 6. Reopening clears outcome; setting outcome on a working task is rejected.
    const reopened = s.service.updateTask(s.owner.user.id, userActor, {
      taskId: tBlocked.id,
      state: "working",
    });
    expect(reopened.outcome).toBeUndefined();
    expect(() =>
      s.service.updateTask(s.owner.user.id, userActor, {
        taskId: tBlocked.id,
        state: "working",
        outcome: "not_completed",
      }),
    ).toThrow(/outcome can only be set when settling/i);

    await s.service.close();
  });

  test("inferAutoSettledOutcome conservatively flags blocked openers without false positives", () => {
    expect(
      inferAutoSettledOutcome(
        "I couldn't run the computer-use test on Asus because desktop access is disabled.",
      ),
    ).toBe("not_completed");
    expect(
      inferAutoSettledOutcome(
        "Sorry, I cannot complete the deploy because I don't have access to that repo.",
      ),
    ).toBe("not_completed");
    expect(
      inferAutoSettledOutcome(
        "This task could not be completed due to missing permissions.",
      ),
    ).toBe("not_completed");

    // Non-blocked completions must stay undefined (normal Task completed).
    expect(
      inferAutoSettledOutcome(
        "I couldn't find any errors in the logs — everything looks healthy.",
      ),
    ).toBeUndefined();
    expect(
      inferAutoSettledOutcome(
        "I couldn't run tests with npm, so I ran them with bun and all 12 tests passed.",
      ),
    ).toBeUndefined();
    expect(
      inferAutoSettledOutcome(
        "Fixed the login bug where users couldn't sign in.",
      ),
    ).toBeUndefined();
    expect(
      inferAutoSettledOutcome("All checks passed and the service is healthy."),
    ).toBeUndefined();
  });
});
