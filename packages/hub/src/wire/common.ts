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

export function wired<T>(service: T | undefined, name: string): T {
  if (service === undefined) throw new Error(`${name} is not wired yet`);
  return service;
}
