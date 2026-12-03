/**
 * RF-12: small shared types for the `wire/` factories. Nothing here imports another wire
 * module: the modules form a DAG (storage → security/nodes → capabilities → … → http), and
 * `assembleHub` is the only place that knows them all, so there are no circular imports.
 */

import type { Bot, UserId } from "@bokybot/protocol";
import type { ResolvedModel } from "../agent/index.ts";
import type { HubConfig } from "../config.ts";
import type { Logger } from "../log.ts";

/** RF-12: what every wire step is handed: the Hub's config, its logger and its clock. */
export interface WireContext {
  config: HubConfig;
  logger: Logger;
  now: () => number;
}

/** The model a bot runs on: the test model, else its stored provider (H-13). */
export type ModelFor = (bot: Bot, userId: UserId) => ResolvedModel | null;

/**
 * OB-52: whether a `change_power` approval needs the decider's recent sign-in. The config
 * tools register the real rule once they are built; until then the answer is false.
 */
export type ConfigStepUpCall = (
  userId: UserId,
  call: { tool: string; args: Record<string, unknown> },
) => boolean;

/**
 * RF-12: a late-bound service read before its wire step ran. The flat assembly held the same
 * reference through a closure over a `const` assigned further down; these getters keep that
 * shape honest (they throw rather than silently no-op) without changing when anything is
 * built or what anything observes.
 */
export function wired<T>(service: T | undefined, name: string): T {
  if (service === undefined) throw new Error(`${name} is not wired yet`);
  return service;
}
