/**
 * DA-05: a bot served as an OpenAI-compatible model. `servedBotRunner` runs one Hub run for
 * the caller and resolves with the final answer, so the LLM proxy (H-18) can hand a request
 * for `bot/<botId>` to the same loop a chat uses: the bot's instructions, tools, skills,
 * memory and policy all apply, and the client sees only the final answer, never the trace.
 *
 * The caller is the device's user, never the bot's owner: a bot they cannot see is "not
 * found", exactly like a model they cannot use (INV-03, INV-04). A run is created per
 * request; the request's own message history is not replayed here — the bot's memory and the
 * conversation the run creates are its context, which is this card's scope.
 */
import {
  type BotId,
  ErrorCode,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { AgentLoop } from "../agent/loop.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";

export type ServedBotResult =
  | { status: "ok"; content: string; inputTokens: number; outputTokens: number }
  | { status: "not_found" }
  | { status: "busy" }
  | { status: "failed"; code: string };

export interface ServedBots {
  /** The bots `userId` may call as a model, for `GET /models`. */
  list: (userId: UserId) => readonly { id: string; name: string }[];
  /** Runs one of `userId`'s visible bots on `text`; `signal` aborts the run. */
  run: (
    userId: UserId,
    botId: string,
    text: string,
    signal: AbortSignal,
  ) => Promise<ServedBotResult>;
}

export function servedBotRunner(options: {
  storage: Pick<Storage, "messages">;
  agent: Pick<AgentLoop, "send" | "cancel">;
  logger: Logger;
}): ServedBots["run"] {
  const { storage, agent, logger } = options;
  return async (userId, botId, text, signal) => {
    let sent: Awaited<ReturnType<AgentLoop["send"]>>;
    try {
      // `send` resolves the bot with `getVisible`, so another user's private bot is NotFound.
      // OB-99: a program sent this, not a person, so an Antigravity brain refuses it.
      sent = await agent.send(userId, {
        botId: botId as BotId,
        text,
        automated: true,
      });
    } catch (e) {
      if (e instanceof RpcError) {
        if (e.code === ErrorCode.NotFound) return { status: "not_found" };
        if (e.code === ErrorCode.Conflict || e.code === ErrorCode.RateLimited) {
          return { status: "busy" };
        }
      }
      logger.error("a served bot run could not start", {
        error: e instanceof Error ? e.name : "unknown",
      });
      return { status: "failed", code: "internal" };
    }
    const { runId, conversationId } = sent;
    const onAbort = () => void agent.cancel(userId, runId);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      // `done` never rejects (H-05 review M2), but a throwing storage read still must not
      // escape into the proxy.
      const run = await sent.done;
      if (run.status !== "succeeded") {
        return { status: "failed", code: run.error?.code ?? run.status };
      }
      // Only the final assistant turn of *this* run: the answer, not a trace step.
      const answer = storage.messages
        .listByConversation(userId, conversationId)
        .filter((m) => m.role === "assistant" && m.runId === runId)
        .at(-1);
      return {
        status: "ok",
        content: answer?.text ?? "",
        inputTokens: run.usage?.inputTokens ?? 0,
        outputTokens: run.usage?.outputTokens ?? 0,
      };
    } catch (e) {
      logger.error("a served bot run failed", {
        runId,
        error: e instanceof Error ? e.name : "unknown",
      });
      return { status: "failed", code: "internal" };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
}
