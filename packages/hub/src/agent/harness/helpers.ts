/** Harness brain resolution, tool naming/taint classification, and limit-wait helper (DF-32, DF-38, DF-57, OB-23). */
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

const WEB_TOOL_RE = /web|fetch|search|browser|http|url/;
const FILE_TOOL_RE = /read|glob|grep|ls|list|notebook/;
const NON_IDENT_RE = /[^a-z0-9_]/g;

export function harnessOf(bot: Bot): HarnessBrain | undefined {
  if (!bot.brain || bot.brain.kind === "api") return undefined;
  const brain = normalizeBrain(bot.brain);
  return brain.kind === "harness" ? brain : undefined;
}

export function runtimeSourceOf(tool: string): TrustSource {
  const name = tool.toLowerCase();
  if (WEB_TOOL_RE.test(name)) return "web";
  if (FILE_TOOL_RE.test(name)) return "file";
  if (name.startsWith("mcp")) return "mcp";
  return "shell";
}

export const runtimeToolName = (name: string): string =>
  `runtime_${name.toLowerCase().replace(NON_IDENT_RE, "_")}`.slice(0, 64);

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
  return signal.aborted ? run : update({ status: "running", waiting: null });
}
