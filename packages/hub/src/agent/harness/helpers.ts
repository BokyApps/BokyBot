/**
 * RF-11: Harness brain resolution, runtime tool naming/taint classification, and
 * usage-limit queuing helpers (DF-32, DF-38, DF-57, OB-23).
 */

import {
  type Bot,
  type HarnessBrain,
  normalizeBrain,
  type Run,
  type TrustSource,
  type UserId,
} from "@bokybot/protocol";
import type { RuntimeLimits } from "../../runtimes/limits.ts";
import type { Storage } from "../../storage/index.ts";
import type { EventStream } from "../../stream/index.ts";

/**
 * DF-57: the harness brain a bot thinks with. Undefined: the Hub's own loop. OB-89: only the
 * bot's own; a bot with no brain never borrows one at run time (it gets "pick a brain").
 */
export function harnessOf(bot: Bot): HarnessBrain | undefined {
  if (!bot.brain || bot.brain.kind === "api") return undefined;
  const brain = normalizeBrain(bot.brain);
  return brain.kind === "harness" ? brain : undefined;
}

/** OB-23: what a runtime's own tool hands back, as the taint it leaves on the run. */
export function runtimeSourceOf(tool: string): TrustSource {
  const name = tool.toLowerCase();
  if (/web|fetch|search|browser|http|url/.test(name)) return "web";
  if (/read|glob|grep|ls|list|notebook/.test(name)) return "file";
  if (name.startsWith("mcp")) return "mcp";
  return "shell";
}

/**
 * DF-32: a tool a runtime ran itself, under a Hub tool name. The prefix keeps it apart from
 * every Hub tool, so a runtime can't borrow a Hub tool's name, policy or "always" answer.
 */
export function runtimeToolName(name: string): string {
  return `runtime_${name.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`.slice(
    0,
    64,
  );
}

/**
 * DF-38: while the bot's runtime is over a usage limit, the run is queued with the reset
 * time (the chat shows "waiting for … limit reset at HH:MM") and runs once it has passed.
 */
export async function waitForRuntimeLimit(deps: {
  storage: Pick<Storage, "runs">;
  stream: Pick<EventStream, "commit">;
  limits: RuntimeLimits | undefined;
  userId: UserId;
  bot: Bot;
  run: Run;
  signal: AbortSignal;
}): Promise<Run> {
  const { storage, stream, limits, userId, bot, run, signal } = deps;
  const harness = harnessOf(bot);
  const runtimeId = harness?.runtimeId ?? null;
  const until = runtimeId
    ? limits?.until(runtimeId, harness?.accountId)
    : undefined;
  if (!limits || !runtimeId || until === undefined) return run;
  const update = (patch: Parameters<typeof storage.runs.update>[2]) =>
    stream.commit((emit) => {
      const updated = storage.runs.update(userId, run.id, patch);
      if (updated)
        emit(userId, { type: "run.updated", data: { run: updated } });
      return updated ?? run;
    });
  update({ status: "queued", waiting: { runtimeId, until } });
  await limits.wait(runtimeId, signal, harness?.accountId);
  if (signal.aborted) return run;
  return update({ status: "running", waiting: null });
}
