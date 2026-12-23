/**
 * Capability-based native web search routing across harness runtimes and API brains.
 *
 * Empirically verified native built-in web search support (zero hardcoded model lists):
 * - Antigravity (`antigravity`): YES — built-in `search_web`
 * - Claude Code (`claude-code`): YES — built-in `WebSearch` / `WebFetch`
 * - Codex CLI (`codex`): YES — built-in Responses `web_search` (`web_search = "live"`)
 * - Grok CLI (`grok`): YES — built-in web search and X search
 * - Command Code (`commandcode`): NO — requires Hub `web_search` fallback
 * - OpenCode (`opencode`) / generic ACP (`acp`): NO — fail closed to Hub `web_search`
 * - API brains (OpenAI, Anthropic, Gemini OpenAI-compat, OpenRouter, NanoGPT, local):
 *   NO — require Hub `web_search` fallback
 */
import { type Bot, normalizeBrain, type RuntimeId } from "@bokybot/protocol";
import type { RuntimeAdapter } from "../runtimes/types.ts";

export interface NativeWebSearchRegistry {
  get(id: RuntimeId): Pick<RuntimeAdapter, "nativeWebSearch"> | undefined;
}

/**
 * Fallback set of built-in runtime IDs verified to ship native web search, used only when a
 * caller inspects a bot without a live `RuntimeRegistry` instance. When a registry is supplied,
 * `adapter.nativeWebSearch === true` is the sole source of truth.
 */
export const NATIVE_WEB_SEARCH_RUNTIMES: ReadonlySet<RuntimeId> = new Set([
  "antigravity",
  "claude-code",
  "codex",
  "grok",
]);

export interface NativeWebSearchStatus {
  readonly supported: boolean;
  readonly source: "runtime" | "none";
  readonly runtimeId?: RuntimeId;
}

export function resolveBotNativeWebSearch(
  bot: Pick<Bot, "brain"> | undefined,
  runtimes?: NativeWebSearchRegistry,
): NativeWebSearchStatus {
  if (!bot?.brain) return { supported: false, source: "none" };
  const brain = normalizeBrain(bot.brain);
  if (brain.kind !== "harness") return { supported: false, source: "none" };
  const supported = runtimes
    ? runtimes.get(brain.runtimeId)?.nativeWebSearch === true
    : NATIVE_WEB_SEARCH_RUNTIMES.has(brain.runtimeId);
  return supported
    ? { supported: true, source: "runtime", runtimeId: brain.runtimeId }
    : { supported: false, source: "none", runtimeId: brain.runtimeId };
}

/**
 * Decides whether a bot should be offered the Hub `web_search` tool for a run.
 *
 * - Brains WITHOUT native web search (API brains, Command Code, OpenCode, generic ACP, or a
 *   Backup Brain failover to a non-search brain) ALWAYS use Hub `web_search`.
 * - Brains WITH native web search (Antigravity, Claude Code, Codex, Grok) use their own native
 *   web search directly by default — Hub `web_search` is suppressed unless the Hub owner
 *   explicitly enabled `hubOverrideNative` OR the bot has an explicit per-bot
 *   `bot.capabilities.web_search` override.
 */
export function shouldUseHubWebSearch(params: {
  bot?: Pick<Bot, "brain" | "capabilities"> | undefined;
  runtimes?: NativeWebSearchRegistry | undefined;
  hubOverrideNative: boolean;
}): boolean {
  const { bot, runtimes, hubOverrideNative } = params;
  if (!bot) return true;
  if (hubOverrideNative) return true;
  if (bot.capabilities?.web_search !== undefined) return true;
  return !resolveBotNativeWebSearch(bot, runtimes).supported;
}
