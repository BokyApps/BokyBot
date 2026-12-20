/** DA-05: runs a visible bot through the agent loop and returns its final answer for the LLM proxy. */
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
  list: (userId: UserId) => readonly { id: string; name: string }[];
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
      // OB-99: automated=true so Antigravity brains refuse programmatic proxy calls.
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
      const run = await sent.done;
      if (run.status !== "succeeded") {
        return { status: "failed", code: run.error?.code ?? run.status };
      }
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
