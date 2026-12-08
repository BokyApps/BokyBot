import { afterEach, describe, expect, test } from "bun:test";
import {
  type Bot,
  type BotId,
  type ConversationId,
  ErrorCode,
  newId,
  RpcError,
  type Run,
  type RunId,
  TASKS_MAX,
  type Task,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import type { RunOrigin, SendParams } from "../agent/runs/types.ts";
import { silentLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import {
  createEventStream,
  type EventInput,
  type EventStream,
} from "../stream/event-stream.ts";
import {
  createProjectService,
  type ProjectService,
  resolveBrainSwarm,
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
  test("resolves direct runtime, explicit pool override, pool account inheritance, and model presets", () => {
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

    const botPool: Bot = {
      ...owner.bot,
      brain: { kind: "harness", runtimeId: "claude-code", accountId: "pool" },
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
    expect(resolveBrainSwarm(storage, botPool)).toBe(false);
    expect(resolveBrainSwarm(storage, botPreset)).toBe(false);

    // Enabling a pooled runtime account enables `:pool` automatically.
    storage.runtimeSettings.setAllowSwarm(
      "harness:claude-code:work",
      true,
      T0 + 1,
    );
    expect(resolveBrainSwarm(storage, botPool)).toBe(true);

    // Explicit `:pool` override wins over pooled accounts.
    storage.runtimeSettings.setAllowSwarm(
      "harness:claude-code:pool",
      false,
      T0 + 2,
    );
    expect(resolveBrainSwarm(storage, botPool)).toBe(false);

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
    const stopped: Array<{ userId: UserId; conversationId: ConversationId }> =
      [];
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
        const removed = realStream.deleteConversation(userId, conversationId);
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
      runtimeSessions: storage.runtimeSessions,
      users: storage.users,
      runtimeSettings: storage.runtimeSettings,
      modelPresets: storage.modelPresets,
      runtimeAccounts: storage.runtimeAccounts,
      isOwner: (userId) => storage.users.get(userId)?.role === "owner",
      isFeatureEnabled: () => featureEnabled,
      now: () => nowMs,
      stopConversation: (userId, conversationId) => {
        stopped.push({ userId, conversationId });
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
      service,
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

    // Fill repository to TASKS_MAX and verify Conflict on next insert.
    for (let i = 0; i < TASKS_MAX; i++) {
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
    ).rejects.toThrow(RpcError);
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

    // beforeBotDelete stops conversations assigned to deleted bot.
    s.service.beforeBotDelete(s.owner.bot.id as BotId);
    expect(
      s.stopped.some((x) => x.conversationId === dueGood.conversationId),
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
});
