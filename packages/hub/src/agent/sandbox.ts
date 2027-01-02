/**
 * Effective sandbox mode resolution, confined dispatch rewrite, and Hub-side fail-closed
 * file-path validation (SB-03, INV-26).
 */
import path from "node:path";
import type {
  Bot,
  BotSandbox,
  DeviceId,
  DeviceShare,
  ToolCallSandbox,
  UserId,
} from "@bokybot/protocol";
import { CONFINABLE_TOOLS } from "@bokybot/protocol";
import type { DispatchRewrite } from "../nodes/router.ts";

export type SandboxMode = BotSandbox["mode"];

export type DeviceShareConstraint = Pick<
  DeviceShare,
  "level" | "scope" | "allowedFolders"
>;

export type SandboxDemotion =
  | "shared_bot"
  | "not_bot_owner"
  | "not_device_owner"
  | "device_share_folders"
  | "node_ceiling";

export type SandboxResolution =
  | { mode: SandboxMode; demoted: false }
  | { mode: SandboxMode; demoted: true; reason: SandboxDemotion };

const RANK: Record<SandboxMode, number> = { sandboxed: 0, scoped: 1, host: 2 };
const MAX_MOUNTS = 16;
const TRAILING_SLASHES_RE = /\/+$/;
const NO_ENGINE = new Set([
  "docker_unavailable",
  "sandbox_daemon_unreachable",
  "sandbox_unconfined",
]);
const WIN_ABS_RE = /^[A-Za-z]:\//;
const WIN_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/;
const FILES_TOOLS = new Set([
  "files_read",
  "files_write",
  "files_edit",
  "files_list",
  "files_glob",
  "files_grep",
  "files_stat",
]);
const FILES_WRITE_TOOLS = new Set(["files_write", "files_edit"]);

export const SANDBOX_TOOL = "sandbox";
export const SANDBOX_UNAVAILABLE = "sandbox_unavailable";
export const SANDBOX_UNAVAILABLE_ERROR = {
  code: SANDBOX_UNAVAILABLE,
  message:
    "this bot runs in a sandbox, and that device has no container engine (Docker or Podman) it can use; install Docker or rootless Podman there, or change the bot's Access setting",
} as const;

/** Honest `sandbox_unavailable` diagnostic distinguishing missing engine vs unreachable daemon vs unconfirmed seccomp. */
export function sandboxUnavailableError(nodeCode?: string): {
  code: typeof SANDBOX_UNAVAILABLE;
  message: string;
} {
  if (nodeCode === "docker_unavailable") {
    return {
      code: SANDBOX_UNAVAILABLE,
      message:
        "this bot runs in a sandbox, and that device has no container engine (Docker or Podman) installed; install Docker or rootless Podman there, or change the bot's Access setting",
    };
  }
  if (nodeCode === "sandbox_daemon_unreachable") {
    return {
      code: SANDBOX_UNAVAILABLE,
      message:
        "this bot runs in a sandbox; Docker or Podman is installed on that device, but the container engine is not running or not reachable (start it or check permissions, or change the bot's Access setting)",
    };
  }
  if (nodeCode === "sandbox_unconfined") {
    return {
      code: SANDBOX_UNAVAILABLE,
      message:
        "this bot runs in a sandbox, and that device's container engine could not confirm seccomp isolation; check its container security settings, or change the bot's Access setting",
    };
  }
  return { ...SANDBOX_UNAVAILABLE_ERROR };
}

function narrower(a: SandboxMode, b: SandboxMode): SandboxMode {
  return RANK[a] <= RANK[b] ? a : b;
}

/** The rule that takes `host` away (INV-26). Every check fails closed. */
function hostDemotion(input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  userId: UserId;
  deviceOwnerId: UserId | null;
  deviceShare?: DeviceShareConstraint | null | undefined;
}): SandboxDemotion | null {
  if (input.bot.visibility === "shared") return "shared_bot";
  if (input.bot.userId !== input.userId) return "not_bot_owner";
  if (input.deviceOwnerId !== input.userId) {
    if (input.deviceShare?.scope === "whole") return null;
    if (input.deviceShare?.scope === "folders") return "device_share_folders";
    return "not_device_owner";
  }
  return null;
}

export function resolveSandboxMode(input: {
  bot: Pick<Bot, "sandbox" | "visibility" | "userId">;
  userId: UserId;
  deviceOwnerId: UserId | null;
  ceiling?: SandboxMode | undefined;
  deviceShare?: DeviceShareConstraint | null | undefined;
}): SandboxResolution {
  const own = input.bot.sandbox.mode;
  if (own !== "host") {
    if (input.ceiling !== undefined && narrower(own, input.ceiling) !== own) {
      return { mode: input.ceiling, demoted: true, reason: "node_ceiling" };
    }
    return { mode: own, demoted: false };
  }
  const reason = hostDemotion(input);
  if (reason === "device_share_folders") {
    if (input.ceiling === "sandboxed") {
      return { mode: "sandboxed", demoted: true, reason: "node_ceiling" };
    }
    return { mode: "scoped", demoted: true, reason };
  }
  if (reason) return { mode: "sandboxed", demoted: true, reason };
  if (input.ceiling !== undefined && input.ceiling !== "host") {
    return { mode: input.ceiling, demoted: true, reason: "node_ceiling" };
  }
  return { mode: "host", demoted: false };
}

export const narrowerResolution = (
  a: SandboxResolution,
  b: SandboxResolution,
): SandboxResolution => (RANK[b.mode] < RANK[a.mode] ? b : a);

function normalizeLexical(raw: string): string {
  const slashed = raw.replaceAll("\\", "/");
  if (WIN_ABS_RE.test(slashed)) {
    const drive = slashed.slice(0, 2).toLowerCase();
    const rest = path.posix.normalize(slashed.slice(2));
    const trimmed =
      rest.length > 1 ? rest.replace(TRAILING_SLASHES_RE, "") : rest;
    return `${drive}${trimmed}`;
  }
  const norm = path.posix.normalize(slashed);
  return norm.length > 1 ? norm.replace(TRAILING_SLASHES_RE, "") : norm;
}

function scopedRootsForDevice(
  bot: Pick<Bot, "sandbox">,
  deviceId: DeviceId,
): { path: string; ro: boolean }[] {
  if (bot.sandbox.mode !== "scoped") return [];
  return bot.sandbox.paths
    .filter((p) => p.device === deviceId)
    .map(({ path: folder, ro }) => ({ path: folder, ro }));
}

/**
 * Intersects snapshot and live scoped roots on `deviceId` so removing a folder or
 * downgrading `rw` to `ro` mid-run takes effect immediately without widening an active run.
 */
export function effectiveScopedRoots(
  bot: Pick<Bot, "sandbox">,
  liveBot: Pick<Bot, "sandbox"> | undefined,
  deviceId: DeviceId,
): { path: string; ro: boolean }[] {
  const base = scopedRootsForDevice(bot, deviceId);
  if (!liveBot || liveBot.sandbox.mode === "host") {
    return base.slice(0, MAX_MOUNTS);
  }
  const live = scopedRootsForDevice(liveBot, deviceId);
  const byKey = new Map<string, { path: string; ro: boolean }>();
  for (const r of live) {
    const key = normalizeLexical(r.path);
    const prev = byKey.get(key);
    byKey.set(key, { path: r.path, ro: prev ? prev.ro || r.ro : r.ro });
  }
  const out: { path: string; ro: boolean }[] = [];
  for (const r of base) {
    const match = byKey.get(normalizeLexical(r.path));
    if (!match) continue;
    out.push({ path: r.path, ro: r.ro || match.ro });
  }
  return out.slice(0, MAX_MOUNTS);
}

export function sandboxDispatch(input: {
  tool: string;
  args: Record<string, unknown>;
  bot: Pick<Bot, "id" | "sandbox">;
  liveBot?: Pick<Bot, "id" | "sandbox"> | undefined;
  mode: Exclude<SandboxMode, "host">;
  deviceId: DeviceId;
  userId?: UserId | undefined;
  isolated?: boolean | undefined;
  publicOrigin?: string | undefined;
}): DispatchRewrite {
  const { bot } = input;
  const roots =
    input.mode === "scoped" && input.isolated !== true
      ? effectiveScopedRoots(bot, input.liveBot, input.deviceId)
      : [];
  const needsOrigin = input.tool === "desktop" || input.tool === "browser";
  const sandbox: ToolCallSandbox = {
    bot: bot.id,
    ...(input.userId !== undefined ? { user: input.userId } : {}),
    roots,
    ...(input.isolated === true ? { isolated: true } : {}),
    ...(needsOrigin && input.publicOrigin !== undefined
      ? { publicOrigin: input.publicOrigin }
      : {}),
  };
  if (input.tool === SANDBOX_TOOL) {
    const { mounts: _asked, cwd: _cwd, ...rest } = input.args;
    return {
      tool: input.tool,
      args: { ...rest, ...confinementArgs(roots) },
      sandbox,
    };
  }
  if (input.tool === "browser") {
    // Strip host-browser selection fields and force sandboxed desktop-box Chromium.
    const {
      browser: _browser,
      headless: _headless,
      profile: _profile,
      ...rest
    } = input.args;
    return {
      tool: "browser",
      args: { ...rest, desktop: true },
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

function globEscapesRoot(pattern: string): boolean {
  if (pattern.includes("\0")) return true;
  const slashed = pattern.replaceAll("\\", "/");
  if (
    slashed.startsWith("/") ||
    slashed.startsWith("~") ||
    WIN_ABS_RE.test(slashed) ||
    WIN_DRIVE_REL_RE.test(pattern)
  ) {
    return true;
  }
  return slashed.split("/").includes("..");
}

/**
 * Hub-side defense-in-depth validation for confined `files_*` calls before dispatch.
 * Blocks absolute paths outside allowed roots, `..` traversal, prefix collisions,
 * read-only writes, and escaping glob patterns even before the RPC leaves the Hub.
 */
export type ConfinedFileErrorCode =
  | "path_outside_sandbox"
  | "path_read_only"
  | "invalid_path";

/**
 * Computes the effective folder roots for a folder-scoped device share intersected with the
 * recipient bot's own sandbox configuration (intersection always wins).
 */
export function effectiveDeviceShareRoots(
  share: DeviceShareConstraint,
  bot: Pick<Bot, "sandbox">,
  liveBot: Pick<Bot, "sandbox"> | undefined,
  deviceId: DeviceId,
): { path: string; ro: boolean }[] {
  if (share.scope !== "folders" || !share.allowedFolders?.length) return [];
  const shareRo = share.level === "read_only";
  const shareRoots = share.allowedFolders.map((p) => ({
    path: p,
    ro: shareRo,
  }));
  const botNeedsScope =
    bot.sandbox.mode === "scoped" || liveBot?.sandbox.mode === "scoped";
  if (!botNeedsScope) {
    return shareRoots.slice(0, MAX_MOUNTS);
  }
  const botRoots =
    bot.sandbox.mode === "scoped"
      ? effectiveScopedRoots(bot, liveBot, deviceId)
      : liveBot
        ? scopedRootsForDevice(liveBot, deviceId)
        : [];
  // If the recipient bot did not configure device-specific folder mounts for this shared device,
  // honor the share's own strict folder confinement directly.
  if (botRoots.length === 0) {
    return shareRoots.slice(0, MAX_MOUNTS);
  }
  const intersected: { path: string; ro: boolean }[] = [];
  const seen = new Set<string>();
  for (const s of shareRoots) {
    for (const b of botRoots) {
      let chosen: string | null = null;
      if (insideFolder(s.path, b.path)) chosen = b.path;
      else if (insideFolder(b.path, s.path)) chosen = s.path;
      if (!chosen) continue;
      const key = normalizeLexical(chosen);
      if (seen.has(key)) continue;
      seen.add(key);
      intersected.push({ path: chosen, ro: s.ro || b.ro });
    }
  }
  return intersected.slice(0, MAX_MOUNTS);
}

export function checkConfinedFileCall(input: {
  tool: string;
  args: Record<string, unknown>;
  mode: Exclude<SandboxMode, "host">;
  roots: readonly { path: string; ro: boolean }[];
  strictRoots?: boolean | undefined;
}): { code: ConfinedFileErrorCode; message: string } | null {
  if (!FILES_TOOLS.has(input.tool)) return null;
  if (
    input.tool === "files_glob" &&
    typeof input.args.pattern === "string" &&
    globEscapesRoot(input.args.pattern)
  ) {
    return {
      code: "path_outside_sandbox",
      message: "pattern: outside this bot's folders",
    };
  }
  if (
    input.tool === "files_grep" &&
    typeof input.args.glob === "string" &&
    globEscapesRoot(input.args.glob)
  ) {
    return {
      code: "path_outside_sandbox",
      message: "glob: outside this bot's folders",
    };
  }
  const rawPath = input.args.path;
  if (rawPath === undefined) {
    if (input.strictRoots === true) {
      return {
        code: "path_outside_sandbox",
        message: "path: specify a path inside the shared folders",
      };
    }
    return null;
  }
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { code: "invalid_path", message: "path: empty or invalid" };
  }
  if (rawPath.includes("\0")) {
    return { code: "invalid_path", message: "path: contains a NUL character" };
  }
  const rawSlashed = rawPath.replaceAll("\\", "/");
  // Normalize container-relative `/work` or `/work/...` to scratch-relative paths so
  // Sandboxed bots can address `/work` uniformly while `..` escapes remain blocked.
  // Never apply `/work` aliasing when `strictRoots` is enabled (no scratch folder exists).
  const slashed =
    input.strictRoots === true
      ? rawSlashed
      : rawSlashed === "/work" || rawSlashed === "/work/"
        ? "~"
        : rawSlashed.startsWith("/work/")
          ? rawSlashed.slice("/work/".length) || "~"
          : rawSlashed;
  if (slashed.startsWith("//") || WIN_DRIVE_REL_RE.test(rawPath)) {
    return {
      code: "path_outside_sandbox",
      message: "path: outside this bot's folders",
    };
  }
  const isAbsolute = slashed.startsWith("/") || WIN_ABS_RE.test(slashed);
  if (!isAbsolute) {
    if (input.strictRoots === true) {
      return {
        code: "path_outside_sandbox",
        message: "path: outside the shared folders",
      };
    }
    let rel = slashed;
    if (rel === "~") return null;
    if (rel.startsWith("~/")) {
      rel = rel.slice(2);
    } else if (rel.startsWith("~")) {
      return { code: "invalid_path", message: "path: ~user is not supported" };
    }
    const norm = path.posix.normalize(rel);
    if (norm === ".." || norm.startsWith("../")) {
      return {
        code: "path_outside_sandbox",
        message: "path: outside this bot's folders",
      };
    }
    return null;
  }
  if (input.mode !== "scoped" || input.roots.length === 0) {
    return {
      code: "path_outside_sandbox",
      message: "path: outside this bot's folders",
    };
  }
  const under = input.roots.filter((r) => insideFolder(r.path, rawPath));
  if (under.length === 0) {
    return {
      code: "path_outside_sandbox",
      message: "path: outside this bot's folders",
    };
  }
  if (FILES_WRITE_TOOLS.has(input.tool) && under.some((r) => r.ro)) {
    return {
      code: "path_read_only",
      message: "path: this bot may only read that folder",
    };
  }
  return null;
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

export function insideFolder(folder: string, target: string): boolean {
  const f = normalizeLexical(folder);
  const p = normalizeLexical(target);
  if (f === "/") return p.startsWith("/");
  if (WIN_ABS_RE.test(f) || WIN_ABS_RE.test(p)) {
    const fl = f.toLowerCase();
    const pl = p.toLowerCase();
    if (!pl.startsWith(fl)) return false;
    const rest = pl.slice(fl.length);
    return rest === "" || rest.startsWith("/");
  }
  if (!p.startsWith(f)) return false;
  const rest = p.slice(f.length);
  return rest === "" || rest.startsWith("/");
}

export const canRunConfined = (tool: string): boolean =>
  tool === "shell" || CONFINABLE_TOOLS.has(tool);

export const isNoSandboxEngine = (code: string | undefined): boolean =>
  code !== undefined && NO_ENGINE.has(code);
