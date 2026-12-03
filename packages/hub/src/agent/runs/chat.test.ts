import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type BotId,
  type ConversationId,
  ErrorCode,
  MAX_WAITING_MESSAGES,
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
import { createRunFinisher, createTextSanitizers } from "./shared.ts";
import type { ActiveRun, AgentLoopOptions } from "./types.ts";

describe("runs/chat: createChatCoordinator (OB-63, G1-T7, OB-61)", () => {
  function setup(opts?: {
    maxActivePerUser?: number;
    executeChatRun?: (
      userId: UserId,
      bot: Bot,
      run: Run,
      controller: AbortController,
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
      now: () => T0 + 1_000,
      finish,
      executeChatRun: async (userId, bot, run, controller) => {
        runStarts++;
        if (opts?.executeChatRun) {
          return opts.executeChatRun(userId, bot, run, controller);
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
      clientMessageId: "cm_1",
    });
    const second = await coordinator.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text: "hello once",
      clientMessageId: "cm_1",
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
        clientMessageId: "cm_1",
      },
      { routineId: newId("routine") },
    );
    expect(third.runId).not.toBe(first.runId);
    await third.done;
    expect(getRunStarts()).toBe(2);
  });

  test("enforces maxActivePerUser for chat runs while ignoring card runs", async () => {
    let releaseFirst!: () => void;
    const { storage, alice, active, coordinator, finish } = setup({
      maxActivePerUser: 1,
      executeChatRun: async (userId, _bot, run) => {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        return finish(userId, run.id, "succeeded");
      },
    });

    // Put a card run in `active` — must NOT count against the chat run cap
    active.set(newId("run"), {
      userId: alice.user.id,
      botId: alice.bot.id,
      conversationId: newId("conversation"),
      controller: new AbortController(),
      card: true,
      done: Promise.resolve(alice.run),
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
              cardRun: false,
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
});
