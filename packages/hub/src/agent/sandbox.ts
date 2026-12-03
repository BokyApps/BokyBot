/**
 * SB-03 (INV-26): the effective sandbox mode of a dispatched call, resolved at dispatch and
 * never above the bot's own setting. `host` runs as the node's own user, so it is effective
 * only when the run's user owns both the bot and the target device (T4.24); a shared bot is
 * never `host`. The node's own `maxSandboxMode` ceiling (SB-04, OQ-09) narrows it further:
 * the loop's `sandboxCeiling` option. Which model drives the run never narrows it (OB-96,
 * Sarel 2026-11-27: SB-06's model trust is gone; a brain the owner added is trusted).
 *
 * Every input comes from the run (its identity, the bot's snapshot) or from the router's own
 * access read (INV-12) — never from a model-supplied argument (INV-03, INV-04).
 */
import type { Bot, BotSandbox, DeviceId, UserId } from "@bokybot/protocol";
import { CONFINABLE_TOOLS } from "@bokybot/protocol";
import type { DispatchRewrite } from "../nodes/router.ts";

export type SandboxMode = BotSandbox["mode"];

/** Why a run's mode was narrowed below the bot's own setting (INV-26, T4.24). */
export type SandboxDemotion =
  | "shared_bot"
  | "not_bot_owner"
  | "not_device_owner"
  | "node_ceiling";

export type SandboxResolution =
  | { mode: SandboxMode; demoted: false }
  | { mode: SandboxMode; demoted: true; reason: SandboxDemotion };

/** `sandboxed` < `scoped` < `host`: a run gets the narrower of its constraints. */
const RANK: Record<SandboxMode, number> = { sandboxed: 0, scoped: 1, host: 2 };

/**
 * The mode a call runs in. The bot's own setting is the ceiling; the node's ceiling and the
 * sharing and ownership rules can only narrow it.
 */
export function resolveSandboxMode(input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  /** The user this run runs for. */
  userId: UserId;
  /** The target device's owner as the router resolved it, or null with no device. */
  deviceOwnerId: UserId | null;
  /** The node's own `maxSandboxMode` (SB-04). Absent: the node said nothing, so no ceiling. */
  ceiling?: SandboxMode | undefined;
}): SandboxResolution {
  const own = input.bot.sandbox.mode;
  if (own !== "host") {
    // A sandboxed or scoped bot is already off the host: only the node's own ceiling can
    // narrow it, and a ceiling can never widen it.
    if (input.ceiling !== undefined && narrower(own, input.ceiling) !== own) {
      // The node's ceiling took the bot's own scope away (SB-04, OQ-09): the folders the
      // owner gave the bot are not reachable on this device.
      return { mode: input.ceiling, demoted: true, reason: "node_ceiling" };
    }
    return { mode: own, demoted: false };
  }
  const reason = hostDemotion(input);
  if (reason) return { mode: "sandboxed", demoted: true, reason };
  if (input.ceiling !== undefined && input.ceiling !== "host") {
    // The node will not run as its own user (SB-04, OQ-09). A host bot has no folders of
    // its own, so it runs in the container with the scratch dir alone.
    return { mode: input.ceiling, demoted: true, reason: "node_ceiling" };
  }
  return { mode: "host", demoted: false };
}

/**
 * OB-96: the narrower of two resolutions, the first on a tie. Dispatch resolves the run's bot
 * snapshot (which a delegation may have narrowed) and the bot as it is now (which the owner
 * may have narrowed mid-run, say off Full access), and a call gets the narrower.
 */
export function narrowerResolution(
  a: SandboxResolution,
  b: SandboxResolution,
): SandboxResolution {
  return RANK[b.mode] < RANK[a.mode] ? b : a;
}

/** The rule that takes `host` away (INV-26). Every check fails closed. */
function hostDemotion(input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  userId: UserId;
  deviceOwnerId: UserId | null;
}): SandboxDemotion | null {
  if (input.bot.visibility === "shared") return "shared_bot";
  if (input.bot.userId !== input.userId) return "not_bot_owner";
  // A device the run's user does not own runs as that device's owner's user (T4.24).
  if (input.deviceOwnerId !== input.userId) return "not_device_owner";
  return null;
}

/**
 * What a `sandboxed` or `scoped` call is sent as (SB-03): the same tool with its confinement
 * attached, except `shell`, which runs in the node's `sandbox` tool with the bot's scratch
 * folder as `/work`. The node mounts and confines; the Hub only names the bot and the
 * folders the effective mode grants on this device (none unless it is `scoped`). `shell`'s
 * `command`, `env` and `timeoutMs` have the same limits in `sandbox`; its `cwd` names a host
 * folder the container can't see, and its `shell` has no counterpart (`sh -c`), so both go.
 * The audit row and the trace still name the tool the model asked for.
 *
 * The folders that go into the container are the *bot's* own, never the model's: a model
 * may not ask for a folder the owner did not give the bot, and the folders it may use are
 * the ones the run prompt names (SB-09). The node mounts them in the order they are sent,
 * at `/mnt/1`, `/mnt/2`, … (SB-04's rule, `sandboxMountTarget`).
 *
 * SB-03b: a confined call's mounts are the bot's own folders, never the ones the model
 * asked for, and it works in one of them (`cwd`). The node re-checks the two against each
 * other: the folders against its own deny-list, the working directory against the folders
 * (it must be one the bot may write in, since `/work` is mounted read-write).
 */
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
    // The model may ask for any folder and name any working directory; the bot may use
    // only its own (SB-03b). Both the model's `mounts` and its `cwd` go.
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

/** How many folders one confined call may mount (the node's own limit, SB-04). */
const MAX_MOUNTS = 16;

/**
 * The mounts and the working directory of a confined call (SB-03b): the bot's own folders,
 * and one of them to work in. A run with no folder of its own gets the node's scratch
 * folder, which is the node's own default, so no `cwd` is sent.
 */
function confinementArgs(roots: readonly { path: string; ro: boolean }[]): {
  mounts?: { host: string; ro: boolean }[];
  cwd?: string;
} {
  if (roots.length === 0) return {};
  // The working directory is a folder the bot may write in: `/work` is mounted
  // read-write, so a read-only folder may not be it (SB-04's rule). Nor may it hold or
  // sit inside a read-only folder: that folder would be writable through `/work`.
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

/**
 * Whether `path` is inside `folder`. Lexical, and only a hint: the Hub sends the folder it
 * found, never the model's own path, and the node resolves both (SB-03b).
 */
export function insideFolder(folder: string, path: string): boolean {
  const f = folder.replaceAll("\\", "/").replace(/\/+$/, "");
  const p = path.replaceAll("\\", "/");
  if (!p.startsWith(f)) return false;
  const rest = p.slice(f.length);
  return rest === "" || rest.startsWith("/");
}

/**
 * The tools a confined run may run (SB-03b): the container and the files tools, which
 * honour the confinement. Every other tool (`coding_cli`, `browser`, the GUI tools, an MCP
 * server) runs as the node's own user on the host, so a confined run refuses it rather than
 * let it reach past the confinement.
 */
export function canRunConfined(tool: string): boolean {
  // `shell` is the container's tool under another name: the dispatch rewrites it.
  return tool === "shell" || CONFINABLE_TOOLS.has(tool);
}

export const SANDBOX_TOOL = "sandbox";

/** The error code the model and the chat see when a confined call has no sandbox (INV-26). */
export const SANDBOX_UNAVAILABLE = "sandbox_unavailable";

/**
 * There is no host fallback (INV-26): a confined call whose device has no usable container
 * engine (no Docker, a daemon without seccomp, or a node without the `sandbox` tool) fails
 * with this, naming where the owner can change it.
 */
export const SANDBOX_UNAVAILABLE_ERROR = {
  code: SANDBOX_UNAVAILABLE,
  message:
    "this bot runs in a sandbox, and that device has no container engine (Docker) it can use; install Docker there, or change the bot's Access setting",
} as const;

/** Node error codes that mean the container engine can't run the call (N-11, SEC-32). */
const NO_ENGINE = new Set(["docker_unavailable", "sandbox_unconfined"]);

export function isNoSandboxEngine(code: string | undefined): boolean {
  return code !== undefined && NO_ENGINE.has(code);
}

function narrower(a: SandboxMode, b: SandboxMode): SandboxMode {
  return RANK[a] <= RANK[b] ? a : b;
}
