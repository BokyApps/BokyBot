/**
 * Resolves a Hub owner's unshared harness-brain bot into an ephemeral, strictly
 * confined `ResolvedModel` for Project Mode planning, lead checks, and reviews.
 *
 * Security invariants:
 * - Only unarchived, unshared bots owned by the Hub owner (`isOwner(bot.userId)`).
 * - Antigravity is allowed only on its single `default` account (never pooled/rotated).
 * - Each `llm.stream` call writes an isolated temp rules folder (`project-<uuid>`)
 *   holding the system prompt as `AGENTS.md` + `CLAUDE.md`, opens an ephemeral
 *   `RuntimeSession` with zero host filesystem roots (`roots: []`, `writableRoots: []`,
 *   `hostAccess: false`), `approvals: () => "hub"`, `approve: async () => "deny"`,
 *   `ownerOnly: true`, `servedProxy: false`, and an empty Hub MCP bridge (`specs: []`),
 *   and tears everything down in `finally`.
 */

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { type Bot, newId, type UserId } from "@bokybot/protocol";
import { harnessOf } from "../agent/harness/helpers.ts";
import type { ResolvedModel } from "../agent/runs/types.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { Logger } from "../log.ts";
import type { LlmEvent, LlmRequest } from "../providers/index.ts";
import { ANTIGRAVITY_ACCOUNT } from "../runtimes/antigravity.ts";
import { runtimeSandbox } from "../runtimes/approval.ts";
import type {
  RuntimeEvent,
  RuntimeRegistry,
  RuntimeSession,
} from "../runtimes/index.ts";
import { createHubMcp } from "../runtimes/mcp.ts";
import { writeRulesFolder } from "../runtimes/rules.ts";
import { RuntimeRefused } from "../runtimes/types.ts";

export interface HarnessProjectModelDeps {
  dataDir: string;
  registry: Pick<RuntimeRegistry, "get" | "acquire">;
  isOwner: (userId: UserId) => boolean;
  /** Optional runtime enablement check (defaults to true when omitted). */
  isEnabled?: (runtimeId: string) => boolean;
  logger: Pick<Logger, "warn" | "addSecret">;
  now?: () => number;
  maxRunMs?: number;
}

const CLOSE_TIMEOUT_MS = 2000;

export function resolveHarnessProjectBot(
  bot: Bot,
  deps: HarnessProjectModelDeps,
): ResolvedModel | null {
  if (bot.archivedAt !== undefined) return null;
  if (!deps.isOwner(bot.userId)) return null;
  if (bot.visibility === "shared" || (bot.sharedWith?.length ?? 0) > 0)
    return null;
  const brain = harnessOf(bot);
  if (!brain) return null;
  if (
    brain.runtimeId === "antigravity" &&
    brain.accountId !== ANTIGRAVITY_ACCOUNT
  ) {
    return null;
  }
  if (deps.isEnabled && !deps.isEnabled(brain.runtimeId)) return null;
  const adapter = deps.registry.get(brain.runtimeId);
  if (!adapter) return null;
  const now = deps.now ?? Date.now;

  return {
    model: brain.model ?? brain.runtimeId,
    llm: {
      async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
        const externalSignal = request.signal;
        if (externalSignal?.aborted) {
          yield { type: "done", reason: "cancelled" };
          return;
        }
        const systemMessages = request.messages
          .filter((m) => m.role === "system")
          .map((m) => cleanUntrusted(m.content).trim())
          .filter(Boolean);
        const rulesText = [
          ...systemMessages,
          "You are running inside an isolated read-only directory with no filesystem, shell, web, or external tool access. Answer directly in the requested format without attempting to call any tools.",
        ].join("\n\n");
        const userText = request.messages
          .filter((m) => m.role !== "system")
          .map((m) =>
            m.role === "user"
              ? m.content
              : `${m.role}: ${"content" in m ? m.content : ""}`,
          )
          .join("\n\n");

        const controller = new AbortController();
        const signal = externalSignal
          ? AbortSignal.any([externalSignal, controller.signal])
          : controller.signal;
        const mcp = createHubMcp({
          specs: [],
          call: async () => {
            throw new Error("tools are disabled in project planning/review");
          },
          signal,
          expiresAt:
            deps.maxRunMs === undefined
              ? Number.POSITIVE_INFINITY
              : now() + deps.maxRunMs,
          now,
          addSecret: (value) => deps.logger.addSecret(value),
        });

        let rulesDir = "";
        let release: (() => void) | undefined;
        let session: RuntimeSession | undefined;
        let rateLimited = false;

        try {
          const scopeId = `project-${randomUUID()}`;
          rulesDir = await writeRulesFolder(
            deps.dataDir,
            bot.id,
            scopeId,
            rulesText,
            now,
          );
          if (deps.registry.acquire) {
            release = await deps.registry.acquire(brain.runtimeId, signal);
          }
          if (externalSignal?.aborted) {
            yield { type: "done", reason: "cancelled" };
            return;
          }
          const sandbox = await runtimeSandbox({
            roots: [],
            dataDir: deps.dataDir,
            rules: rulesDir,
          });
          session = await adapter.openSession({
            accountId: brain.accountId,
            botId: bot.id,
            conversationId: newId("conversation"),
            cwd: rulesDir,
            roots: [],
            sandbox,
            hostAccess: false,
            mcp,
            instructions: rulesText,
            ...(brain.model ? { model: brain.model } : {}),
            ...(brain.reasoning ? { reasoning: brain.reasoning } : {}),
            personTyped: false,
            servedProxy: false,
            approvals: () => "hub",
            ownerOnly: true,
            approve: async () => "deny",
          });
          if (externalSignal?.aborted) {
            yield { type: "done", reason: "cancelled" };
            return;
          }

          let usage: { inputTokens: number; outputTokens: number } | undefined;
          let terminal:
            | Extract<RuntimeEvent, { type: "done" | "error" }>
            | undefined;

          for await (const event of session.turn({ text: userText }, signal)) {
            if (externalSignal?.aborted) break;
            if (event.type === "text") {
              yield { type: "text", text: event.text };
            } else if (event.type === "reasoning") {
              yield { type: "reasoning", text: event.text };
            } else if (event.type === "narration") {
              yield {
                type: "reasoning",
                text: event.text.endsWith("\n")
                  ? event.text
                  : `${event.text}\n`,
              };
            } else if (event.type === "usage") {
              usage = {
                inputTokens: (usage?.inputTokens ?? 0) + event.inputTokens,
                outputTokens: (usage?.outputTokens ?? 0) + event.outputTokens,
              };
            } else if (event.type === "rate_limit") {
              if (event.status === "rejected") rateLimited = true;
            } else if (event.type === "done" || event.type === "error") {
              terminal = event;
              break;
            }
          }

          if (externalSignal?.aborted) {
            yield { type: "done", reason: "cancelled" };
            return;
          }
          if (terminal?.type === "error") {
            yield {
              type: "error",
              message:
                cleanUntrusted(terminal.message).slice(0, 500) ||
                `${brain.runtimeId} failed`,
              ...(rateLimited ? { code: "rate_limited" as const } : {}),
            };
            return;
          }
          if (!terminal) {
            yield {
              type: "error",
              message: `${brain.runtimeId} ended without finishing`,
              ...(rateLimited ? { code: "rate_limited" as const } : {}),
            };
            return;
          }
          if (usage) yield { type: "usage", ...usage };
          yield { type: "done", reason: "stop" };
        } catch (err) {
          if (externalSignal?.aborted) {
            yield { type: "done", reason: "cancelled" };
            return;
          }
          deps.logger.warn("harness project model call failed", {
            botId: bot.id,
            runtimeId: brain.runtimeId,
          });
          yield {
            type: "error",
            message:
              err instanceof RuntimeRefused
                ? err.message
                : `${brain.runtimeId} failed`,
            ...(rateLimited ? { code: "rate_limited" as const } : {}),
          };
        } finally {
          controller.abort();
          mcp.close();
          if (session) {
            await Promise.race([
              session.close().catch(() => {}),
              new Promise<void>((resolve) =>
                setTimeout(resolve, CLOSE_TIMEOUT_MS),
              ),
            ]);
          }
          release?.();
          if (rulesDir) {
            await rm(rulesDir, { recursive: true, force: true }).catch(
              () => {},
            );
          }
        }
      },
    },
  };
}
