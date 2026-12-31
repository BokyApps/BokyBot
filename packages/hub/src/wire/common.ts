/** Shared types for `wire/` factories (strict DAG; `assembleHub` composes them). */
import type { Bot, UserId } from "@bokybot/protocol";
import type { ResolvedModel } from "../agent/index.ts";
import type { HubConfig } from "../config.ts";
import type { Logger } from "../log.ts";

export interface WireContext {
  config: HubConfig;
  logger: Logger;
  now: () => number;
}

export type ModelFor = (bot: Bot, userId: UserId) => ResolvedModel | null;

export type ConfigStepUpCall = (
  userId: UserId,
  call: { tool: string; args: Record<string, unknown> },
) => boolean;

/** How a harness is paid for: an API key is metered, a subscription is a personal account. */
export const runtimeAuthModeOf =
  (config: Pick<HubConfig, "claudeCodeAuth" | "codexAuth">) =>
  (runtimeId: string): "subscription" | "api-key" | undefined => {
    if (runtimeId === "claude-code") {
      return config.claudeCodeAuth ?? "subscription";
    }
    if (runtimeId === "codex") return config.codexAuth ?? "subscription";
    return undefined;
  };

export function wired<T>(service: T | undefined, name: string): T {
  if (service === undefined) throw new Error(`${name} is not wired yet`);
  return service;
}
