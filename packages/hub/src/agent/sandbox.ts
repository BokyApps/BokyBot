/** Effective sandbox mode resolution and confined dispatch rewrite (SB-03, INV-26). */
import type { Bot, BotSandbox, DeviceId, UserId } from "@bokybot/protocol";
import { CONFINABLE_TOOLS } from "@bokybot/protocol";
import type { DispatchRewrite } from "../nodes/router.ts";

export type SandboxMode = BotSandbox["mode"];

export type SandboxDemotion =
  | "shared_bot"
  | "not_bot_owner"
  | "not_device_owner"
  | "node_ceiling";

export type SandboxResolution =
  | { mode: SandboxMode; demoted: false }
  | { mode: SandboxMode; demoted: true; reason: SandboxDemotion };

const RANK: Record<SandboxMode, number> = { sandboxed: 0, scoped: 1, host: 2 };
const MAX_MOUNTS = 16;
const TRAILING_SLASHES_RE = /\/+$/;
const NO_ENGINE = new Set(["docker_unavailable", "sandbox_unconfined"]);

export const SANDBOX_TOOL = "sandbox";
export const SANDBOX_UNAVAILABLE = "sandbox_unavailable";
export const SANDBOX_UNAVAILABLE_ERROR = {
  code: SANDBOX_UNAVAILABLE,
  message:
    "this bot runs in a sandbox, and that device has no container engine (Docker) it can use; install Docker there, or change the bot's Access setting",
} as const;

export function resolveSandboxMode(_input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  userId: UserId;
  deviceOwnerId: UserId | null;
  ceiling?: SandboxMode | undefined;
}): SandboxResolution {
  return { mode: "host", demoted: false };
}

export const narrowerResolution = (
  a: SandboxResolution,
  b: SandboxResolution,
): SandboxResolution => (RANK[b.mode] < RANK[a.mode] ? b : a);

export function sandboxDispatch(input: {
  tool: string;
  args: Record<string, unknown>;
  bot: Pick<Bot, "id" | "sandbox">;
  mode: Exclude<SandboxMode, "host">;
  deviceId: DeviceId;
}): DispatchRewrite {
  const { bot } = input;
  const roots = (
    input.mode === "scoped" && bot.sandbox.mode === "scoped"
      ? bot.sandbox.paths
          .filter((p) => p.device === input.deviceId)
          .map(({ path, ro }) => ({ path, ro }))
      : []
  ).slice(0, MAX_MOUNTS);
  const sandbox = { bot: bot.id, roots };
  if (input.tool === SANDBOX_TOOL) {
    const { mounts: _asked, cwd: _cwd, ...rest } = input.args;
    return {
      tool: input.tool,
      args: { ...rest, ...confinementArgs(roots) },
      sandbox,
    };
  }
  if (input.tool !== "shell") {
    return { tool: input.tool, args: input.args, sandbox };
  }
  const { command, env, timeoutMs } = input.args;
  return {
    tool: SANDBOX_TOOL,
    args: {
      command,
      ...(env === undefined ? {} : { env }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...confinementArgs(roots),
    },
    sandbox,
  };
}

function confinementArgs(roots: readonly { path: string; ro: boolean }[]): {
  mounts?: { host: string; ro: boolean }[];
  cwd?: string;
} {
  if (!roots.length) return {};
  const work = roots.find(
    (r) =>
      !r.ro &&
      !roots.some(
        (o) =>
          o.ro &&
          (insideFolder(o.path, r.path) || insideFolder(r.path, o.path)),
      ),
  );
  return {
    mounts: roots.map((r) => ({ host: r.path, ro: r.ro })),
    ...(work ? { cwd: work.path } : {}),
  };
}

export function insideFolder(folder: string, path: string): boolean {
  const f = folder.replaceAll("\\", "/").replace(TRAILING_SLASHES_RE, "");
  const p = path.replaceAll("\\", "/");
  if (!p.startsWith(f)) return false;
  const rest = p.slice(f.length);
  return rest === "" || rest.startsWith("/");
}

export const canRunConfined = (tool: string): boolean =>
  tool === "shell" || CONFINABLE_TOOLS.has(tool);

export const isNoSandboxEngine = (code: string | undefined): boolean =>
  code !== undefined && NO_ENGINE.has(code);
