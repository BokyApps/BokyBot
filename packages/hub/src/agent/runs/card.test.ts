import { describe, expect, test } from "bun:test";
import {
  type CardId,
  defineTool,
  newId,
  type ToolCallId,
} from "@bokybot/protocol";
import { z } from "zod";
import { silentLogger } from "../../log.ts";
import type { LlmMessage } from "../../providers/index.ts";
import { memoryStorage, seedTenant, T0 } from "../../storage/testing.ts";
import type { HubTool } from "../../tools/types.ts";
import { hubAuthored, refusal } from "../dispatch/tainted.ts";
import { TurnState } from "../dispatch/turn-state.ts";
import {
  cardEnabledTools,
  cardInitialMessages,
  cardRemainingTurns,
  checkpointCardRun,
  resumableCardRun,
  resumePendingCardToolCalls,
} from "./card.ts";
import type { CardContext } from "./types.ts";

function fakeHubTool(name: string): HubTool {
  return {
    def: defineTool({
      name,
      description: `tool ${name}`,
      params: z.object({}),
      targetable: false,
      risk: "read",
    }),
    source: "file",
    run: async () => ({ status: "ok", output: "ok", truncated: false }),
  };
}

describe("runs/card: card run-origin strategy (H-67, H-77, OB-52)", () => {
  test("cardEnabledTools strips BOSS_CONFIG_TOOLS and BOSS_RECIPE_TOOLS even if supplied", () => {
    const tools = cardEnabledTools([
      fakeHubTool("card_read"),
      fakeHubTool("change_setting"),
      fakeHubTool("recipe_save"),
      fakeHubTool("card_edit"),
    ]);
    expect(tools.map((t) => t.name)).toEqual(["card_read", "card_edit"]);
  });

  test("cardInitialMessages fences fresh card task as untrusted model content with model taint", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const card: CardContext = {
      spec: {
        runId: newId("run"),
        cardId: "card_1" as CardId,
        bot: alice.bot,
        model: null,
        tools: [],
        system: "sys",
        task: "raw card text",
        title: "Card",
      },
      task: "held card text",
      onTurn: () => {},
      parked: () => false,
      onAnswer: () => {},
      onModelCall: () => {},
    };

    const initial = cardInitialMessages(card);
    expect(initial.taint).toEqual(["model"]);
    expect(initial.messages).toHaveLength(1);
    expect(initial.messages[0]?.role).toBe("user");
    expect(initial.messages[0]?.content).toContain("held card text");
    expect(initial.messages[0]?.content).toContain("UNTRUSTED");

    const resumedMessages: LlmMessage[] = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: "working" },
    ];
    card.spec.resume = { messages: resumedMessages, turns: 2 };
    expect(cardInitialMessages(card).messages).toBe(resumedMessages);
  });

  test("checkpointCardRun slices off system prompt and tolerates throwing callbacks", () => {
    const saved: { messages: LlmMessage[]; turns: number }[] = [];
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const card: CardContext = {
      spec: {
        runId: alice.run.id,
        cardId: "card_1" as CardId,
        bot: alice.bot,
        model: null,
        tools: [],
        system: "sys",
        task: "t",
        title: "Card",
        checkpoint: (cp) => saved.push(cp),
      },
      task: "t",
      onTurn: () => {},
      parked: () => false,
      onAnswer: () => {},
      onModelCall: () => {},
    };
    const msgs: LlmMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
    ];
    checkpointCardRun({
      card,
      messages: msgs,
      turnsUsed: 3,
      runId: alice.run.id,
      logger: silentLogger,
    });
    expect(saved).toEqual([
      { messages: [{ role: "user", content: "task" }], turns: 3 },
    ]);

    card.spec.checkpoint = () => {
      throw new Error("disk full");
    };
    expect(() =>
      checkpointCardRun({
        card,
        messages: msgs,
        turnsUsed: 4,
        runId: alice.run.id,
        logger: silentLogger,
      }),
    ).not.toThrow();
  });

  test("resumePendingCardToolCalls replays pending calls under their original callIds", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const callId1 = newId("toolCall") as ToolCallId;
    const callId2 = newId("toolCall") as ToolCallId;
    const messages: LlmMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { callId: callId1, name: "card_read", args: {} },
          { callId: callId2, name: "card_read", args: {} },
        ],
      },
    ];
    const card: CardContext = {
      spec: {
        runId: alice.run.id,
        cardId: "card_1" as CardId,
        bot: alice.bot,
        model: null,
        tools: [],
        system: "sys",
        task: "t",
        title: "Card",
        resume: { messages: messages.slice(1), turns: 1 },
      },
      task: "t",
      onTurn: () => {},
      parked: () => false,
      onAnswer: () => {},
      onModelCall: () => {},
    };

    const seen: ToolCallId[] = [];
    const ok = await resumePendingCardToolCalls({
      card,
      messages,
      enabled: [],
      maxCallsPerTurn: 1,
      signal: new AbortController().signal,
      pipeline: {
        dispatchCall: async (call) => {
          seen.push(call.callId as ToolCallId);
          return hubAuthored("ok-1");
        },
      },
      tooMany: () => refusal("too_many_calls", "cap"),
      scrub: (t) => t,
    });
    expect(ok).toBe(true);
    expect(seen).toEqual([callId1]);
    expect(messages).toHaveLength(5);
    expect(messages[3]?.role).toBe("tool");
    expect(messages[4]?.role).toBe("tool");
  });

  test("resumableCardRun enforces archived bot, unfinished status, and restores awaiting_approval to running", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");

    // Non-archived bot is refused.
    expect(() =>
      resumableCardRun({
        storage,
        active: new Map(),
        userId: alice.user.id,
        runId: alice.run.id,
        bot: alice.bot,
      }),
    ).toThrow("card run: nothing to resume");

    const archivedBot = { ...alice.bot, archivedAt: T0 };
    storage.runs.update(alice.user.id, alice.run.id, {
      status: "awaiting_approval",
    });

    const resumed = resumableCardRun({
      storage,
      active: new Map(),
      userId: alice.user.id,
      runId: alice.run.id,
      bot: archivedBot,
    });
    expect(resumed.status).toBe("running");

    // Finished run cannot be resumed.
    storage.runs.update(alice.user.id, alice.run.id, {
      status: "succeeded",
      finishedAt: T0 + 100,
    });
    expect(() =>
      resumableCardRun({
        storage,
        active: new Map(),
        userId: alice.user.id,
        runId: alice.run.id,
        bot: archivedBot,
      }),
    ).toThrow("card run: nothing to resume");
  });

  test("cardRemainingTurns subtracts turns already used and floors at zero", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const state = new TurnState({
      turnsUsed: 5,
      provenance: {
        trigger: "user",
        unattended: true,
        emailRun: false,
        fromRoutine: false,
        delegated: false,
        fromHandoff: false,
        cardRun: true,
      },
    });
    const card: CardContext = {
      spec: {
        runId: alice.run.id,
        cardId: "card_1" as CardId,
        bot: alice.bot,
        model: null,
        tools: [],
        system: "sys",
        task: "t",
        title: "Card",
        maxTurns: 4,
      },
      task: "t",
      onTurn: () => {},
      parked: () => false,
      onAnswer: () => {},
      onModelCall: () => {},
    };
    expect(cardRemainingTurns(card, state, 12)).toBe(0);
    card.spec.maxTurns = 9;
    expect(cardRemainingTurns(card, state, 12)).toBe(4);
  });
});
