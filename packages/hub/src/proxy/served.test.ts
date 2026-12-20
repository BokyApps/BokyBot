/**
 * DA-05: `servedBotRunner` turns one LLM-proxy request for a bot into one Hub run and hands
 * back the final answer. A fake agent stands in for the loop (visibility, cancel, usage),
 * with real storage for the messages it must read.
 */
import { describe, expect, test } from "bun:test";
import {
  type BotId,
  ErrorCode,
  newId,
  RpcError,
  type Run,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { AgentLoop, SendParams } from "../agent/loop.ts";
import { silentLogger } from "../log.ts";
import { servedBotRunner } from "./served.ts";

type Sent = Awaited<ReturnType<AgentLoop["send"]>>;

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const runner = (agent: Pick<AgentLoop, "send" | "cancel">) =>
    servedBotRunner({ storage, agent, logger: silentLogger });
  return { storage, alice, bob, runner };
}

/** A finished `Run`, as `done` resolves it; only the fields the runner reads are set. */
const ended = (run: Partial<Run> & { id: Run["id"] }): Promise<Run> =>
  Promise.resolve(run as Run);

describe("DA-05: servedBotRunner", () => {
  test("returns this run's final answer and its usage, not an older answer", async () => {
    const { storage, alice, runner } = setup();
    const conversationId = alice.conversation.id;
    const runId = newId("run");
    storage.messages.create(alice.user.id, {
      id: newId("message"),
      conversationId,
      role: "assistant",
      text: "an older answer",
      final: true,
      runId: newId("run"),
      createdAt: 2,
    });
    storage.messages.create(alice.user.id, {
      id: newId("message"),
      conversationId,
      role: "assistant",
      text: "the answer",
      final: true,
      runId,
      createdAt: 3,
    });
    const agent = {
      send: async () => ({
        conversationId,
        messageId: newId("message"),
        runId,
        done: ended({
          id: runId,
          status: "succeeded",
          usage: { inputTokens: 7, outputTokens: 3 },
        }),
      }),
      cancel: () => false,
    } satisfies Pick<AgentLoop, "send" | "cancel">;
    const result = await runner(agent)(
      alice.user.id,
      alice.bot.id,
      "hello",
      new AbortController().signal,
    );
    expect(result).toEqual({
      status: "ok",
      content: "the answer",
      inputTokens: 7,
      outputTokens: 3,
    });
  });

  test("a bot the caller can't see is not found, never another user's bot", async () => {
    const { storage, alice, bob, runner } = setup();
    const agent = {
      send: async (userId: UserId, p: SendParams): Promise<Sent> => {
        // What `agent.send` does: resolve with `getVisible`.
        if (!storage.bots.getVisible(userId, p.botId as BotId)) {
          throw new RpcError(ErrorCode.NotFound, "not found");
        }
        throw new Error("unreachable: the bot should not be visible to bob");
      },
      cancel: () => false,
    } satisfies Pick<AgentLoop, "send" | "cancel">;
    const result = await runner(agent)(
      bob.user.id,
      alice.bot.id,
      "hello",
      new AbortController().signal,
    );
    expect(result).toEqual({ status: "not_found" });
  });

  test("a busy bot is reported busy, not failed", async () => {
    const { alice, runner } = setup();
    const agent = {
      send: async () => {
        throw new RpcError(ErrorCode.RateLimited, "too many runs");
      },
      cancel: () => false,
    } satisfies Pick<AgentLoop, "send" | "cancel">;
    const result = await runner(agent)(
      alice.user.id,
      alice.bot.id,
      "hello",
      new AbortController().signal,
    );
    expect(result).toEqual({ status: "busy" });
  });

  test("a failed run returns its error code", async () => {
    const { alice, runner } = setup();
    const runId = newId("run");
    const agent = {
      send: async () => ({
        conversationId: alice.conversation.id,
        messageId: newId("message"),
        runId,
        done: ended({
          id: runId,
          status: "failed",
          error: { code: "no_model", message: "add a provider" },
        }),
      }),
      cancel: () => false,
    } satisfies Pick<AgentLoop, "send" | "cancel">;
    const result = await runner(agent)(
      alice.user.id,
      alice.bot.id,
      "hello",
      new AbortController().signal,
    );
    expect(result).toEqual({ status: "failed", code: "no_model" });
  });

  test("aborting the request cancels the run", async () => {
    const { alice, runner } = setup();
    const runId = newId("run");
    const controller = new AbortController();
    let resolve!: (r: Run) => void;
    const done = new Promise<Run>((r) => {
      resolve = r;
    });
    let cancelled = false;
    const agent = {
      send: async () => ({
        conversationId: alice.conversation.id,
        messageId: newId("message"),
        runId,
        done,
      }),
      cancel: () => {
        cancelled = true;
        resolve({ id: runId, status: "cancelled" } as Run);
        return true;
      },
    } satisfies Pick<AgentLoop, "send" | "cancel">;
    const promise = runner(agent)(
      alice.user.id,
      alice.bot.id,
      "hello",
      controller.signal,
    );
    controller.abort();
    const result = await promise;
    expect(cancelled).toBe(true);
    expect(result).toEqual({ status: "failed", code: "cancelled" });
  });
});
