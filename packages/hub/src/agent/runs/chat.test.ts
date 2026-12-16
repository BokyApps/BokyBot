import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type BotId,
  type ConversationId,
  ErrorCode,
  MAX_WAITING_MESSAGES,
  type MessageId,
  newId,
  RpcError,
  type Run,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../../connection.ts";
import { silentLogger } from "../../log.ts";
import type { LlmMessage } from "../../providers/index.ts";
import { memoryStorage, seedTenant, T0 } from "../../storage/testing.ts";
import { createEventStream } from "../../stream/index.ts";
import { createCostAccounting } from "../cost/tracker.ts";
import { TurnState } from "../dispatch/turn-state.ts";
import { createChatCoordinator } from "./chat.ts";
import { createHandoffCoordinator } from "./handoff.ts";
import { createHistoryLoader } from "./history.ts";
import {
  createRunFinisher,
  createRunTraceWriters,
  createTextSanitizers,
} from "./shared.ts";
import type { ActiveRun, AgentLoopOptions, TaskRunContext } from "./types.ts";

describe("runs/chat: createChatCoordinator (OB-63, G1-T7, OB-61)", () => {
  function setup(opts?: {
    maxActivePerUser?: number;
    maxActiveTasksPerUser?: number;
    executeChatRun?: (
      userId: UserId,
      bot: Bot,
      run: Run,
      controller: AbortController,
      fromTask?: TaskRunContext,
    ) => Promise<Run>;
  }) {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const stream = createEventStream({ storage, logger: silentLogger });
    const sanitizers = createTextSanitizers({
      logger: silentLogger,
      quarantine: undefined,
    });
    const historyLoader = createHistoryLoader({
      storage,
      attachments: undefined,
      historyLimit: 20,
      held: sanitizers.held,
    });
    const handoffs = createHandoffCoordinator({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 1_000,
      maxHandoffs: 3,
    });
    const active = new Map<RunId, ActiveRun>();
    const restarts = new Map<ConversationId, number>();
    const orderedBy = new Map<RunId, { botId: BotId; name: string }>();
    const cost = createCostAccounting({
      storage,
      stream,
      logger: silentLogger,
      now: () => T0 + 2_000,
      sessionBudget: 0,
      prices: undefined,
    });
    const finish = createRunFinisher({
      storage,
      stream,
      now: () => T0 + 2_000,
      scrubFit: sanitizers.scrubFit,
      cost,
      orderedBy,
    });

    const options: AgentLoopOptions = {
      storage,
      stream,
      router: {
        call: async () => {
          throw new Error("unexpected router.call");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      tools: [],
      authorize: async () => ({ decision: "allow" }),
      logger: silentLogger,
    };

    let runStarts = 0;
    const coordinator = createChatCoordinator({
      options,
      sanitizers,
      historyLoader,
      handoffs,
      active,
      restarts,
      orderedBy,
      isClosing: () => false,
      maxActivePerUser: opts?.maxActivePerUser ?? 2,
      ...(opts?.maxActiveTasksPerUser !== undefined
        ? { maxActiveTasksPerUser: opts.maxActiveTasksPerUser }
        : {}),
      now: () => T0 + 1_000,
      finish,
      executeChatRun: async (
        userId,
        bot,
        run,
        controller,
        _handoffDepth,
        _fromHandoff,
        _automated,
        fromTask,
      ) => {
        runStarts++;
        if (opts?.executeChatRun) {
          return opts.executeChatRun(userId, bot, run, controller, fromTask);
        }
        return finish(userId, run.id, "succeeded");
      },
    });

    const fakeConn = {
      identity: { userId: alice.user.id, role: "owner" as const },
    } as unknown as ClientConnection;

    return {
      storage,
      alice,
      handoffs,
      sanitizers,
      stream,
      active,
      restarts,
      finish,
      coordinator,
      fakeConn,
      getRunStarts: () => runStarts,
    };
  }

  test("dedupes resends sharing clientMessageId while bypassing dedupe for internal origins (G1-T7)", async () => {
    const { alice, coordinator, getRunStarts } = setup();

    const first = await coordinator.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "hello once",
      clientMessageId: "client_0001",
    });
    const second = await coordinator.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "hello once",
      clientMessageId: "client_0001",
    });
    expect(second.runId).toBe(first.runId);
    expect(second.messageId).toBe(first.messageId);
    await first.done;
    expect(getRunStarts()).toBe(1);

    // Same clientMessageId with an internal origin is NOT deduped
    const third = await coordinator.send(
      alice.user.id,
      {
        conversationId: alice.conversation.id,
        text: "routine ping",
        clientMessageId: "client_0001",
      },
      { routineId: newId("routine") },
    );
    expect(third.runId).not.toBe(first.runId);
    await third.done;
    expect(getRunStarts()).toBe(2);
  });

  test("RPC acknowledges before runtime setup and concurrent reconnect resends start one run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const s = setup({
      executeChatRun: async (userId, _bot, run) => {
        await gate; // session opening/model work can take arbitrarily long
        return s.finish(userId, run.id, "succeeded");
      },
    });
    const params = {
      conversationId: s.alice.conversation.id,
      text: "send exactly once",
      clientMessageId: "client_reconnect_1",
    };
    const handler = s.coordinator.handler.client?.methods?.["chat.send"];
    if (!handler) throw new Error("missing chat.send handler");
    const [first, retry] = await Promise.all([
      handler(s.fakeConn, params),
      handler(s.fakeConn, params),
    ]);
    expect(first).toEqual(retry);
    // Stronger than a timing threshold: acceptance returns before setup even starts.
    expect(s.getRunStarts()).toBe(0);
    expect(
      s.storage.messages
        .listByConversation(s.alice.user.id, params.conversationId)
        .filter((message) => message.text === params.text),
    ).toHaveLength(1);
    await Bun.sleep(5);
    expect(s.getRunStarts()).toBe(1);
    const replay = await s.coordinator.send(s.alice.user.id, params);
    expect(String(replay.messageId)).toBe(first.messageId);
    release();
    await replay.done;
  });

  test("a run cancelled immediately after acceptance never starts runtime setup", async () => {
    const s = setup();
    const sent = await s.coordinator.send(s.alice.user.id, {
      conversationId: s.alice.conversation.id,
      text: "cancel before setup",
      clientMessageId: "client_cancel_123",
    });
    expect(s.coordinator.cancel(s.alice.user.id, sent.runId)).toBe(true);
    expect((await sent.done).status).toBe("cancelled");
    expect(s.getRunStarts()).toBe(0);
  });

  test("failed acceptance can retry the same id and dedupe is scoped to its user", async () => {
    const s = setup();
    const bob = seedTenant(s.storage, "bob", "owner");
    const params = { text: "hello", clientMessageId: "client_retry_123" };
    await expect(
      s.coordinator.send(s.alice.user.id, {
        ...params,
        conversationId: bob.conversation.id,
      }),
    ).rejects.toBeInstanceOf(RpcError);
    const alice = await s.coordinator.send(s.alice.user.id, {
      ...params,
      conversationId: s.alice.conversation.id,
    });
    const bobSend = await s.coordinator.send(bob.user.id, {
      ...params,
      conversationId: bob.conversation.id,
    });
    expect(alice.messageId).not.toBe(bobSend.messageId);
    await Promise.all([alice.done, bobSend.done]);
  });

  test("enforces maxActivePerUser for chat runs", async () => {
    let releaseFirst!: () => void;
    const { storage, alice, coordinator, finish } = setup({
      maxActivePerUser: 1,
      executeChatRun: async (userId, _bot, run) => {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        return finish(userId, run.id, "succeeded");
      },
    });

    const first = await coordinator.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "first chat run",
    });

    // Second conversation hits maxActivePerUser=1
    const otherConv = storage.conversations.create(alice.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "Other",
      createdAt: T0,
      updatedAt: T0,
    });
    let caught: unknown;
    try {
      await coordinator.send(alice.user.id, {
        conversationId: otherConv.id,
        text: "second chat run",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcError);
    expect((caught as RpcError).code).toBe(ErrorCode.RateLimited);

    await Bun.sleep(5);
    releaseFirst();
    await first.done;
  });

  test("queues steering messages up to MAX_WAITING_MESSAGES, injects them via takeSteering, and restores them if the run is cancelled", async () => {
    let releaseRun!: () => void;
    let firstRunStarted!: () => void;
    const runReady = new Promise<void>((r) => {
      firstRunStarted = r;
    });
    const runOrder: string[] = [];

    const { alice, coordinator, finish } = setup({
      executeChatRun: async (userId, _bot, run) => {
        runOrder.push(run.id);
        if (runOrder.length === 1) {
          firstRunStarted();
          await new Promise<void>((r) => {
            releaseRun = r;
          });
          // Simulate taking steered messages mid-turn then cancelling the run
          const msgs: LlmMessage[] = [];
          const state = new TurnState({
            taintSources: [],
            turnsUsed: 0,
            provenance: {
              trigger: "user",
              unattended: false,
              emailRun: false,
              fromRoutine: false,
              delegated: false,
              fromHandoff: false,
            },
          });
          await coordinator.takeSteering({
            userId,
            conversationId: run.conversationId,
            runId: run.id,
            state,
            foundIn: (source) => ({
              ownerId: userId,
              runId: run.id,
              botId: alice.bot.id,
              source,
            }),
            msgs,
          });
          expect(msgs).toHaveLength(MAX_WAITING_MESSAGES);
          return finish(userId, run.id, "cancelled");
        }
        return finish(userId, run.id, "succeeded");
      },
    });

    const first = await coordinator.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "initial",
    });
    await runReady;

    // Queue MAX_WAITING_MESSAGES steering messages
    for (let i = 0; i < MAX_WAITING_MESSAGES; i++) {
      const steered = await coordinator.send(alice.user.id, {
        conversationId: alice.conversation.id,
        text: `follow up ${i}`,
      });
      expect(steered.delivery).toBe("steer");
      expect(steered.runId).toBe(first.runId);
    }

    // One more exceeds MAX_WAITING_MESSAGES
    let capErr: unknown;
    try {
      await coordinator.send(alice.user.id, {
        conversationId: alice.conversation.id,
        text: "too many",
      });
    } catch (e) {
      capErr = e;
    }
    expect(capErr).toBeInstanceOf(RpcError);
    expect((capErr as RpcError).code).toBe(ErrorCode.RateLimited);

    // Finish first run as cancelled -> steered messages are restored and trigger a follow-up run
    releaseRun();
    await first.done;
    // Allow microtasks for drainWaiting follow-up run to complete
    await new Promise((r) => setTimeout(r, 20));
    expect(runOrder.length).toBe(2);
  });

  test("dropWaiting discards steering, queued messages and group handoffs even before an abort completes", async () => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const h = setup({
      executeChatRun: async (userId, _bot, run) => {
        ready.resolve();
        await release.promise;
        return h.finish(userId, run.id, "cancelled");
      },
    });
    const { alice, coordinator, storage, stream, handoffs } = h;
    const userId = alice.user.id;
    const conversationId = alice.conversation.id;
    const first = await coordinator.send(userId, {
      conversationId,
      text: "start",
    });
    await ready.promise;
    const runId = first.runId;
    const state = new TurnState({
      taintSources: [],
      turnsUsed: 0,
      provenance: {
        trigger: "user",
        unattended: false,
        emailRun: false,
        fromRoutine: false,
        delegated: false,
        fromHandoff: false,
      },
    });
    await coordinator.send(userId, { conversationId, text: "steered" });
    const msgs: LlmMessage[] = [];
    await coordinator.takeSteering({
      userId,
      conversationId,
      runId,
      state,
      msgs,
      foundIn: (source) => ({
        ownerId: userId,
        runId,
        botId: alice.bot.id,
        source,
      }),
    });
    expect(msgs).toHaveLength(1);
    const queued = await coordinator.send(userId, {
      conversationId,
      text: "queued",
    });
    const { putStep, note } = createRunTraceWriters({
      storage,
      stream,
      userId,
      conversationId,
      runId,
      state,
      now: () => T0 + 1000,
      scrubStep: h.sanitizers.scrubStep,
    });
    await handoffs.executeGroupHandoff({
      userId,
      runId,
      handoffDepth: 0,
      stepBudget: 10,
      allowedDevices: "all",
      unattended: false,
      runtimeMode: false,
      peers: [alice.bot],
      state,
      putStep,
      note,
      pipeline: {
        refusedRow: () => {
          throw new Error("unexpected refusal");
        },
      },
      args: { bot: alice.bot.id, task: "continue" },
      auditBase: { userId, botId: alice.bot.id, runId, tool: "handoff" },
    });
    expect(
      coordinator.stopConversation(newId("user"), conversationId, {
        dropWaiting: true,
      }),
    ).toBe(0);
    expect(handoffs.hasQueued(runId)).toBe(true);
    expect(
      coordinator.stopConversation(userId, conversationId, {
        dropWaiting: true,
      }),
    ).toBe(1);
    expect(h.active.get(runId)?.controller.signal.aborted).toBe(true);
    expect(handoffs.hasQueued(runId)).toBe(false);
    expect(
      coordinator.stopConversation(userId, conversationId, {
        dropWaiting: true,
      }),
    ).toBe(0);
    expect(storage.events.list(userId).at(-1)).toMatchObject({
      type: "message.updated",
      data: { message: { id: queued.messageId } },
    });
    release.resolve();
    await first.done;
    expect(h.active.size).toBe(0);
    expect(h.getRunStarts()).toBe(1);
  });

  test("conversation.restart bumps restart counter and conversation.delete refuses main chats (OB-61)", async () => {
    const { storage, alice, restarts, coordinator, fakeConn } = setup();

    const main = storage.conversations.create(alice.user.id, {
      id: newId("conversation"),
      botId: alice.bot.id,
      title: "Main",
      kind: "main",
      createdAt: T0,
      updatedAt: T0,
    });

    const restartHandler =
      coordinator.handler.client.methods?.["conversation.restart"];
    const restarted = await restartHandler?.(fakeConn, {
      conversationId: main.id,
    });
    expect(restarted).toEqual({ stopped: 0, cleared: 0 });
    expect(restarts.get(main.id)).toBe(1);

    const deleteHandler =
      coordinator.handler.client.methods?.["conversation.delete"];
    let deleteErr: unknown;
    try {
      await deleteHandler?.(fakeConn, { conversationId: main.id });
    } catch (e) {
      deleteErr = e;
    }
    expect(deleteErr).toBeInstanceOf(RpcError);
    expect((deleteErr as RpcError).code).toBe(ErrorCode.InvalidParams);
  });

  test("origin.task sets trigger/parentRunId/fromTask and uses separate maxActiveTasksPerUser pool", async () => {
    const activeResolvers = new Map<RunId, () => void>();
    const seenTasks: Array<{
      run: Run;
      fromTask?: TaskRunContext | undefined;
    }> = [];

    const s = setup({
      maxActivePerUser: 1,
      maxActiveTasksPerUser: 1,
      executeChatRun: async (userId, _bot, run, _controller, fromTask) => {
        seenTasks.push({ run, fromTask });
        await new Promise<void>((resolve) => {
          activeResolvers.set(run.id, resolve);
        });
        return s.finish(userId, run.id, "succeeded");
      },
    });

    const userConv = s.storage.conversations.create(s.alice.user.id, {
      id: newId("conversation"),
      botId: s.alice.bot.id,
      kind: "topic",
      title: "Interactive chat",
      createdAt: T0,
      updatedAt: T0,
    });
    const taskConv1 = s.storage.conversations.create(s.alice.user.id, {
      id: newId("conversation"),
      botId: s.alice.bot.id,
      kind: "topic",
      expiryDays: null,
      title: "Task 1",
      createdAt: T0,
      updatedAt: T0,
    });
    const taskConv2 = s.storage.conversations.create(s.alice.user.id, {
      id: newId("conversation"),
      botId: s.alice.bot.id,
      kind: "topic",
      expiryDays: null,
      title: "Task 2",
      createdAt: T0,
      updatedAt: T0,
    });

    // Saturate the interactive chat pool (maxActivePerUser = 1).
    const chatSent = await s.coordinator.send(s.alice.user.id, {
      conversationId: userConv.id,
      text: "Hello chat",
    });

    // A background task run still starts immediately in its own pool.
    const taskOrigin: TaskRunContext = {
      taskId: newId("task"),
      sourceRunId: s.alice.run.id,
      tainted: true,
      taintSources: ["web"],
      originDeviceId: s.alice.device.id,
    };
    const task1Sent = await s.coordinator.send(
      s.alice.user.id,
      {
        conversationId: taskConv1.id,
        text: "Run task 1",
        originDeviceId: s.alice.device.id,
      },
      { task: taskOrigin },
    );

    // A second background task rejects with RateLimited because maxActiveTasksPerUser = 1.
    let taskLimitErr: unknown;
    try {
      await s.coordinator.send(
        s.alice.user.id,
        { conversationId: taskConv2.id, text: "Run task 2" },
        { task: { taskId: newId("task") } },
      );
    } catch (e) {
      taskLimitErr = e;
    }
    expect(taskLimitErr).toBeInstanceOf(RpcError);
    expect((taskLimitErr as RpcError).code).toBe(ErrorCode.RateLimited);

    await new Promise((r) => setTimeout(r, 10));
    expect(seenTasks.map((x) => x.run.id)).toEqual([
      chatSent.runId,
      task1Sent.runId,
    ]);
    expect(seenTasks[1]?.run.trigger).toBe("task");
    expect(seenTasks[1]?.run.parentRunId).toBe(s.alice.run.id);
    expect(seenTasks[1]?.run.originDeviceId).toBe(s.alice.device.id);
    expect(seenTasks[1]?.fromTask).toEqual(taskOrigin);

    // An internal task origin onto an already-active conversation refuses with Conflict.
    let sameConvConflict: unknown;
    try {
      await s.coordinator.send(
        s.alice.user.id,
        { conversationId: taskConv1.id, text: "Internal double send" },
        { task: { taskId: taskOrigin.taskId } },
      );
    } catch (e) {
      sameConvConflict = e;
    }
    expect(sameConvConflict).toBeInstanceOf(RpcError);

    // Finish task 1; starting task 2 succeeds even while the interactive chat run is still active.
    activeResolvers.get(task1Sent.runId)?.();
    await task1Sent.done;
    await new Promise((r) => setTimeout(r, 15));

    const task2Sent = await s.coordinator.send(
      s.alice.user.id,
      { conversationId: taskConv2.id, text: "Run task 2" },
      { task: { taskId: newId("task") } },
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(seenTasks.map((x) => x.run.id)).toContain(task2Sent.runId);
    expect(
      seenTasks.find((x) => x.run.id === task2Sent.runId)?.run.trigger,
    ).toBe("task");

    activeResolvers.get(task2Sent.runId)?.();
    activeResolvers.get(chatSent.runId)?.();
    await Promise.all([task2Sent.done, chatSent.done]);
  });

  test("conversation.messages paginates oldest-first with before/hasMore and enforces user isolation", async () => {
    const s = setup();
    const conv = s.storage.conversations.create(s.alice.user.id, {
      id: newId("conversation"),
      botId: s.alice.bot.id,
      kind: "topic",
      title: "Paginated chat",
      createdAt: T0,
      updatedAt: T0,
    });
    const createdIds: MessageId[] = [];
    for (let i = 0; i < 5; i++) {
      const m = s.storage.messages.create(s.alice.user.id, {
        id: newId("message"),
        conversationId: conv.id,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `msg-${i}`,
        final: true,
        createdAt: T0 + i * 1000,
      });
      createdIds.push(m.id);
    }

    const msgHandler =
      s.coordinator.handler.client.methods?.["conversation.messages"];
    const page1 = await msgHandler?.(s.fakeConn, {
      conversationId: conv.id,
      limit: 2,
    });
    expect(page1?.messages.map((m) => m.text)).toEqual(["msg-3", "msg-4"]);
    expect(page1?.hasMore).toBe(true);

    const page2 = await msgHandler?.(s.fakeConn, {
      conversationId: conv.id,
      before: createdIds[3],
      limit: 2,
    });
    expect(page2?.messages.map((m) => m.text)).toEqual(["msg-1", "msg-2"]);
    expect(page2?.hasMore).toBe(true);

    const page3 = await msgHandler?.(s.fakeConn, {
      conversationId: conv.id,
      before: createdIds[1],
      limit: 2,
    });
    expect(page3?.messages.map((m) => m.text)).toEqual(["msg-0"]);
    expect(page3?.hasMore).toBe(false);

    // Another user gets NotFound (INV-04).
    const bob = seedTenant(s.storage, "bob");
    const bobConn = {
      ...s.fakeConn,
      identity: {
        role: "client" as const,
        userId: bob.user.id,
        user: bob.user,
      },
    };
    let err: unknown;
    try {
      await msgHandler?.(bobConn, { conversationId: conv.id });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.NotFound);
  });

  test("run.traceSteps loads steps in order and refuses another user's run", async () => {
    const s = setup();
    const run = s.storage.runs.create(s.alice.user.id, {
      id: newId("run"),
      conversationId: s.alice.conversation.id,
      botId: s.alice.bot.id,
      status: "succeeded",
      trigger: "user",
      startedAt: T0,
      finishedAt: T0 + 500,
    });
    s.storage.traceSteps.put(s.alice.user.id, {
      id: newId("traceStep"),
      runId: run.id,
      conversationId: s.alice.conversation.id,
      index: 0,
      kind: "reasoning",
      text: "thinking...",
      startedAt: T0 + 10,
    });
    s.storage.traceSteps.put(s.alice.user.id, {
      id: newId("traceStep"),
      runId: run.id,
      conversationId: s.alice.conversation.id,
      index: 1,
      kind: "note",
      text: "done",
      level: "info",
      startedAt: T0 + 20,
    });

    const traceHandler =
      s.coordinator.handler.client.methods?.["run.traceSteps"];
    const res = await traceHandler?.(s.fakeConn, { runId: run.id });
    expect(res?.steps.map((st) => st.index)).toEqual([0, 1]);

    const bob = seedTenant(s.storage, "bob");
    const bobConn = {
      ...s.fakeConn,
      identity: {
        role: "client" as const,
        userId: bob.user.id,
        user: bob.user,
      },
    };
    let err: unknown;
    try {
      await traceHandler?.(bobConn, { runId: run.id });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(ErrorCode.NotFound);
  });
});
