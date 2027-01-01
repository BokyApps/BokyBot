/**
 * The `sandbox` tool (N-11): runs one command line in a throwaway Docker container,
 * streaming stdout and stderr to the Hub as it goes.
 *
 * - **Isolation:** `docker run --rm` with a read-only root filesystem, a `tmpfs`
 *   `/tmp` mounted `nosuid`, fixed memory/pids/cpu caps, and no network unless the
 *   call asks for it. The only host state the container sees is the call's working
 *   directory, mounted at `/work`, plus the folders the call asks for (SB-04).
 *   Nothing persists: when the command ends, cancelled or not, the container is gone.
 * - **Where:** `cwd` follows the files tools' path rules (`files/paths.ts`):
 *   relative to home, `~` expands, UNC refused on Windows. It is mounted
 *   read-write at `/work`, which is also the command's working directory. A `cwd`
 *   that is, sits inside or contains the node's own home is refused (SEC-32).
 * - **Other folders (SB-04):** `mounts` is a list of `{ host, ro }` folders the run may
 *   use, each mounted under `/mnt` (`/mnt/1`, `/mnt/2`, …). Every folder
 *   is re-checked on this device after `realpath` against SB-02's deny-list and against
 *   the node's own config and state dir, which the Hub cannot see when they are not the
 *   default ones. A call with folders forces `strictCwd`, and a read-only folder that
 *   overlaps the working directory is refused: the working directory is mounted
 *   read-write, so such a folder would not stay read-only. The Hub owns the scope (which
 *   folders a bot may use, SB-02); the node owns the deny-list.
 * - **Ceiling (SB-04, OQ-09):** `policy.json`'s `maxSandboxMode` is the device's own cap.
 *   Below `host` the working directory passes the same deny-list, and at `sandboxed` no
 *   host folder is mounted at all, the working directory included: a `cwd` or `mounts` is
 *   refused (`sandbox_ceiling`) and `/work` is a throwaway `tmpfs`. The policy floor
 *   refuses every other tool below `host` (`policy.ts`).
 * - **What runs:** `sh -c <command>` in `image` (default {@link DEFAULT_IMAGE}).
 *   The image name is pattern-checked: `name[:tag]` or `name@sha256:<digest>`,
 *   nothing else. Arbitrary registries are the operator's choice through this
 *   parameter, which is why every call is exec-risk and asked about (INV-09).
 * - **Environment:** an allowlist, never the node's own (INV-24, `shell/env.ts`).
 *   Only `-e` flags reach the container. The docker CLI itself gets only what it
 *   needs to find the daemon and its config (`dockerCliEnv`), never the node token.
 * - **Who:** the container runs as the node's own uid:gid with every capability
 *   dropped and no privilege escalation. Seccomp is the daemon's default profile; a
 *   daemon whose `docker info` says it runs without one is refused (SEC-32). As root it could write the bind-mounted
 *   directory as host root, making a "sandbox" stronger than the `shell` tool.
 *   The one exception is a rootless daemon (N-12, D-14): there container uid N maps
 *   to a host subuid, not to the node user, and container root *is* the node user, so
 *   `--user 0:0` explicitly overrides the image's configured user. A `docker info`
 *   that fails or says anything else is rootful.
 *   A rootful daemon whose user this device cannot name is refused (SB-04): a container
 *   without `--user` would run as root and leave root-owned files in a read-write mount.
 * - **Asking the daemon (N-12b):** `docker info` is asked on every call and awaited
 *   asynchronously. It used to be a blocking call with a five second timeout, which
 *   froze the node's event loop on every sandbox call: heartbeats, progress and cancels
 *   did not arrive while the daemon was asked. The answer is awaited before the path
 *   checks, so that from the last check to the spawn nothing awaits and no other tool
 *   call of this node can swap the workdir in between (the check-then-mount race, T8.06).
 * - **Pulling (N-12):** `pull` defaults to `"missing"`; `"never"` runs `--pull never`,
 *   so a call whose image is not already on the device fails instead of reaching a
 *   registry. The schema has no third value.
 * - **Symlinks (N-12):** `strictCwd: true` refuses a `cwd` with any symlinked path
 *   component, because a bind mount follows host symlinks and could mount elsewhere.
 * - **Stopping:** a cancel, the Hub's timeout or the call's own `timeoutMs`
 *   runs `docker kill` on the container first (killing the CLI alone would leave
 *   it running under dockerd) and then ends the CLI. Output so far is kept.
 * - **Output:** stdout and stderr merged in arrival order, head and tail kept
 *   like the `shell` tool. stdin is closed.
 *
 * - **Confined (SB-03, SB-03b, INV-26):** a call the Hub sends for a `sandboxed` or `scoped` run
 *   carries the bot's own folders (`files/paths.ts` `confinementFor`): the working directory
 *   is one of the folders the bot may write in, resolved by real path, and the mounts are
 *   those folders and nothing else, so the container sees exactly what the `files_*` tools
 *   may reach. `strictCwd` is forced. A `sandboxed` bot has no folder of its own, so its
 *   working directory is the bot's scratch folder; a `sandboxed` *ceiling* (SB-04) allows
 *   no host folder at all, and the call runs in a throwaway `tmpfs`.
 *
 * Docker must exist where the node runs; without it every call fails with
 * `docker_unavailable`. A confined call has no host fallback: the Hub reports it as
 * `sandbox_unavailable`.
 */
import {
  type ChildProcess,
  execFile,
  type SpawnOptions,
  spawn,
  spawnSync,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineTool, type ErrorInfo, LIMITS } from "@bokybot/protocol";
import { z } from "zod";
import { whichFor } from "../device.ts";
import {
  confinementFor,
  inside,
  normalizeSandboxWorkPath,
  type PathContext,
  protectedError,
  resolveToolPath,
} from "../files/paths.ts";
import type { Node } from "../node.ts";
import type { SandboxCeiling } from "../policy.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import { childEnv, ENV_NAME, isReservedName } from "../shell/env.ts";
import { OutputBuffer } from "../shell/shell.ts";
import {
  canonicalMountPath,
  checkMounts,
  MAX_SANDBOX_MOUNTS,
  mountDenyReason,
  mountSpecRefusal,
} from "./mounts.ts";

export const DEFAULT_IMAGE = "alpine:3.21";
export const MAX_COMMAND_CHARS = 100_000;
export const DEFAULT_SANDBOX_TIMEOUT_MS = 120_000;
/** Fixed guardrails: 512 MiB RAM (no extra swap), 256 processes, one CPU. */
export const SANDBOX_MEMORY = "512m";
export const SANDBOX_PIDS_LIMIT = "256";
export const SANDBOX_CPUS = "1.0";
/** `name[:tag]` or `name@sha256:<digest>`: nothing with shell metacharacters. */
export const IMAGE_RE =
  /^[a-z0-9]+(?:[._/-][a-z0-9]+)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})?$/;
export const CONTAINER_PREFIX = "bokybot-sb-";

export const sandboxTool = defineTool({
  name: "sandbox",
  description:
    "Run a command line in an isolated throwaway container via Docker or Podman (default image, /work is your private scratch working directory, no network unless asked) and return its output and exit code. For a Sandboxed bot, omit `device` to run directly inside your own isolated sandbox without needing any paired device access. The container is removed when the command ends. stdin is closed.",
  params: z.object({
    command: z
      .string()
      .min(1)
      .max(MAX_COMMAND_CHARS)
      .describe("The command line to run (via sh -c in the container)."),
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Working directory, mounted at /work: absolute, or relative to home. Default home. Refused if it is or contains the node's own config directory, so pick a project folder.",
      ),
    image: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("Container image (name[:tag] or digest). Default alpine:3.21."),
    pull: z
      .enum(["missing", "never"])
      .default("missing")
      .describe(
        'Image pull policy: "missing" (default) pulls only when absent; "never" never reaches a registry (N-12).',
      ),
    network: z
      .boolean()
      .default(false)
      .describe("Give the container network access. Default false (none)."),
    strictCwd: z
      .boolean()
      .default(false)
      .describe(
        "Refuse a cwd with a symlinked path component (N-12; a bind mount follows host symlinks). Default false.",
      ),
    mounts: z
      .array(
        z.object({
          host: z.string().min(1).max(LIMITS.sandboxPath),
          ro: z.boolean(),
        }),
      )
      .max(MAX_SANDBOX_MOUNTS)
      .optional()
      .describe(
        "Other host folders this run may use, each mounted under /mnt (/mnt/1, /mnt/2, ...). A folder holding credentials is refused.",
      ),
    env: z
      .record(z.string().regex(ENV_NAME), z.string().max(32_768))
      .refine((env) => Object.keys(env).length <= 64, "at most 64 variables")
      .refine(
        (env) => !Object.keys(env).some(isReservedName),
        "BOKY_* variables are reserved for the node",
      )
      .optional()
      .describe("Extra environment variables for this command."),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  }),
  targetable: true,
  risk: "exec",
});

export interface SandboxToolOptions {
  /** Default: the OS home directory. */
  home?: string;
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** Where the allowlist reads from. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Finds an executable. Default: a PATH walk over `env`. */
  which?: (command: string) => string | undefined;
  /** Default container image. Default {@link DEFAULT_IMAGE}. */
  defaultImage?: string;
  /**
   * The node's own config and key files. The workdir is mounted read-write into the
   * container, so a `cwd` that is, sits inside or contains one of these is refused, as
   * coding_cli refuses it (INV-08, INV-24, T4.13).
   */
  protectedPaths?: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[];
  /** Spawns the docker CLI. Default: `node:child_process` spawn. */
  spawnDocker?: DockerSpawn;
  /** Best-effort `docker kill`. Default: spawnSync. */
  killContainer?: (dockerFile: string, name: string) => void;
  /** Runs `docker info` before every call; null when it fails. Default: an async `execFile` (N-12b). */
  dockerInfo?: DockerInfo;
  /**
   * How long the daemon may take to answer `docker info` before the call is refused.
   * Default {@link DOCKER_INFO_TIMEOUT_MS}.
   */
  dockerInfoTimeoutMs?: number;
  /** After the shell exits, how long its pipes may stay open before the call ends. Default 250 ms. */
  drainMs?: number;
  /** The uid:gid the container runs as. Default: the node's own; none on Windows. */
  user?: string | undefined;
  /** `policy.json`'s `maxSandboxMode` (SB-04, OQ-09). Default `host`: no extra limit. */
  maxSandboxMode?: SandboxCeiling;
}

/** The environment the docker CLI may see: daemon location and config, nothing else. */
const DOCKER_CLI_ENV = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  "CONTAINER_HOST",
  "CONTAINERS_CONF",
  "CONTAINERS_STORAGE_CONF",
  "CONTAINERS_REGISTRIES_CONF",
  "PODMAN_CONNECTIONS_CONF",
];

/** A name the docker CLI itself reads, so it can't also carry a container's value. */
export function isDockerCliName(name: string): boolean {
  return DOCKER_CLI_ENV.some((n) => n.toUpperCase() === name.toUpperCase());
}

export function dockerCliEnv(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of DOCKER_CLI_ENV) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The node's own uid:gid, or undefined where there is none (Windows). */
export function ownUser(platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") return undefined;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined || gid === undefined ? undefined : `${uid}:${gid}`;
}

/** Spawns `docker` with `args`. Only used through the narrow `DockerProc` below. */
export type DockerSpawn = (
  file: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

export interface DockerProc {
  readonly pid: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null | undefined;
  readonly stderr: NodeJS.ReadableStream | null | undefined;
  kill(): void;
  on(event: "error", listener: () => void): void;
  on(
    event: "close" | "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
}

const defaultSpawn: DockerSpawn = (file, args, options) =>
  spawn(file, args, options);

export type ContainerEngineKind = "docker" | "podman";

export function isPodmanBinary(file: string): boolean {
  return /^podman(?:\.exe)?$/i.test(path.basename(file));
}

export function defaultKill(
  dockerFile: string,
  name: string,
  source?: Readonly<Record<string, string | undefined>>,
): void {
  const cliEnv = source ? dockerCliEnv(source) : undefined;
  try {
    spawnSync(dockerFile, ["kill", name], {
      stdio: "ignore",
      timeout: 5_000,
      ...(cliEnv ? { env: cliEnv } : {}),
    });
  } catch {
    // Already gone, or engine is gone too: either way there is nothing to stop.
  }
  if (isPodmanBinary(dockerFile)) {
    try {
      spawnSync(dockerFile, ["rm", "-f", name], {
        stdio: "ignore",
        timeout: 5_000,
        ...(cliEnv ? { env: cliEnv } : {}),
      });
    } catch {
      // Best-effort cleanup when `--rm` races with `kill`.
    }
  }
}

/**
 * Runs `docker info` / `podman info` and returns normalized security options JSON,
 * or null when the call fails (N-12).
 *
 * Async on purpose (N-12b): the check used to be a blocking `spawnSync` with a five second
 * timeout, so every sandbox call froze the node's event loop for up to five seconds and
 * heartbeats, progress and cancels did not arrive while the daemon was asked.
 */
export type DockerInfo = (dockerFile: string) => Promise<string | null>;

/** How long the daemon may take to answer `info` before it counts as unreadable. */
export const DOCKER_INFO_TIMEOUT_MS = 5_000;

export type EngineProbeResult =
  | { ok: true; engine: ContainerEngineKind; info: string }
  | { ok: false; reason: "daemon_unreachable" | "unconfined" };

const DAEMON_UNREACHABLE_RE =
  /permission denied|cannot connect to the docker daemon|is the docker daemon running|dial unix|connect: no such file|connect: connection refused|cannot connect to podman|unable to connect to podman|error connecting to/i;

const PODMAN_WRAPPER_RE =
  /emulate docker cli using podman|\*define\.Info|can't evaluate field SecurityOptions/i;

function parsePodmanSecurityJson(stdout: string): string | null {
  try {
    const security = JSON.parse(stdout) as {
      rootless?: boolean;
      seccompEnabled?: boolean;
      seccompProfilePath?: string;
    };
    const seccompOn =
      security.seccompEnabled === true &&
      security.seccompProfilePath !== "unconfined";
    return JSON.stringify([
      ...(security.rootless === true ? ["name=rootless"] : []),
      ...(seccompOn ? ["name=seccomp"] : []),
    ]);
  } catch {
    return null;
  }
}

function execInfoRaw(
  file: string,
  format: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<{
  ok: boolean;
  killed: boolean;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        ["info", "--format", format],
        {
          encoding: "utf8",
          timeout: timeoutMs,
          windowsHide: true,
          env: dockerCliEnv(env),
        },
        (error, stdout, stderr) => {
          resolve({
            ok: !error && typeof stdout === "string",
            killed: Boolean(error && "killed" in error && error.killed),
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
          });
        },
      );
    } catch {
      resolve({ ok: false, killed: false, stdout: "", stderr: "" });
    }
  });
}

/**
 * Probes a container engine binary (`docker` or `podman`, including `podman-docker`
 * shims where `/usr/bin/docker` delegates to Podman) without blocking the event loop.
 */
export async function probeContainerEngine(
  file: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = DOCKER_INFO_TIMEOUT_MS,
): Promise<EngineProbeResult> {
  if (isPodmanBinary(file)) {
    const res = await execInfoRaw(
      file,
      "{{json .Host.Security}}",
      env,
      timeoutMs,
    );
    if (!res.ok) {
      if (
        !res.killed &&
        DAEMON_UNREACHABLE_RE.test(`${res.stderr}\n${res.stdout}`)
      ) {
        return { ok: false, reason: "daemon_unreachable" };
      }
      return { ok: false, reason: "unconfined" };
    }
    const normalized = parsePodmanSecurityJson(res.stdout);
    if (normalized === null) return { ok: false, reason: "unconfined" };
    return { ok: true, engine: "podman", info: normalized };
  }

  const res = await execInfoRaw(
    file,
    "{{json .SecurityOptions}}",
    env,
    timeoutMs,
  );
  if (res.ok) {
    const parsed = securityOptions(res.stdout);
    if (parsed !== null) {
      const emulatedPodman = PODMAN_WRAPPER_RE.test(res.stderr);
      return {
        ok: true,
        engine: emulatedPodman ? "podman" : "docker",
        info: res.stdout,
      };
    }
  }
  // Handle `podman-docker` wrappers: `/usr/bin/docker` runs Podman, which lacks `.SecurityOptions`.
  if (!res.killed && PODMAN_WRAPPER_RE.test(`${res.stderr}\n${res.stdout}`)) {
    const podmanRes = await execInfoRaw(
      file,
      "{{json .Host.Security}}",
      env,
      timeoutMs,
    );
    if (!podmanRes.ok) {
      if (
        !podmanRes.killed &&
        DAEMON_UNREACHABLE_RE.test(`${podmanRes.stderr}\n${podmanRes.stdout}`)
      ) {
        return { ok: false, reason: "daemon_unreachable" };
      }
      return { ok: false, reason: "unconfined" };
    }
    const normalized = parsePodmanSecurityJson(podmanRes.stdout);
    if (normalized === null) return { ok: false, reason: "unconfined" };
    return { ok: true, engine: "podman", info: normalized };
  }
  if (
    !res.ok &&
    !res.killed &&
    DAEMON_UNREACHABLE_RE.test(`${res.stderr}\n${res.stdout}`)
  ) {
    return { ok: false, reason: "daemon_unreachable" };
  }
  return { ok: false, reason: "unconfined" };
}

/**
 * Asks the container engine for its security options without blocking the node (N-12b).
 * Supports Docker, Podman, and `podman-docker` shims; returns null on failure (fail closed).
 */
export async function defaultDockerInfo(
  dockerFile: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = DOCKER_INFO_TIMEOUT_MS,
): Promise<string | null> {
  const probed = await probeContainerEngine(dockerFile, env, timeoutMs);
  return probed.ok ? probed.info : null;
}

/**
 * Whether `docker info`'s security options name the rootless daemon (N-12). Anything else,
 * including a failed call (`null`), reads as rootful so `--user` stays (fail closed).
 */
export function dockerReportsRootless(info: string | null): boolean {
  // `["name=seccomp,profile=builtin","name=rootless",…]`: the marker is a whole option's
  // name, not a substring anywhere (a seccomp profile path could contain it).
  return (
    securityOptions(info)?.some((o) => o.split(",")[0] === "name=rootless") ??
    false
  );
}

/**
 * Whether `docker info` says containers would run without seccomp (SEC-32): its security
 * options name no `seccomp` (a kernel without it) or name it with `profile=unconfined` (a
 * daemon set to drop it). The node passes no profile of its own, so the daemon's default is
 * the container's. Fail closed (AGENTS.md): when the answer cannot be read at all (no daemon
 * reply, or not a list), seccomp cannot be confirmed, so the call is refused. AppArmor is not
 * required, as SELinux hosts and Docker Desktop have none, and nothing here can turn it off.
 */
export function dockerReportsUnconfined(info: string | null): boolean {
  const options = securityOptions(info);
  if (options === null) return true;
  const seccomp = options.find((o) => o.split(",")[0] === "name=seccomp");
  return (
    seccomp === undefined || seccomp.split(",").includes("profile=unconfined")
  );
}

function securityOptions(info: string | null): string[] | null {
  if (info === null) return null;
  try {
    const options: unknown = JSON.parse(info);
    return Array.isArray(options)
      ? options.filter((o): o is string => typeof o === "string")
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether `strictCwd` refuses `abs` (N-12): any component is a symbolic link, or (POSIX) its
 * realpath differs from the resolved path. `docker -v` follows host symlinks, so a `cwd` that
 * only *names* a path inside the mount could mount somewhere else. A component that cannot be
 * read is refused too (fail closed): the directory check passed just before, so it vanished or
 * was swapped in between — the race `strictCwd` exists for.
 */
export function symlinkedCwd(abs: string, platform: NodeJS.Platform): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const root = p.parse(abs).root;
  let current = root;
  for (const part of abs.slice(root.length).split(p.sep)) {
    if (part === "") continue;
    current = p.join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  if (platform !== "win32") {
    try {
      if (realpathSync(abs) !== abs) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** A container name docker accepts, unique per call. */
export function sandboxName(): string {
  return `${CONTAINER_PREFIX}${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

/**
 * The `docker run` arguments for a call. Pure, so tests pin the guardrails
 * (read-only root, no network unless asked, fixed caps, the mounted folders)
 * without a daemon. Environment entries are sorted by name for determinism.
 *
 * The folders are mounted with the long `--mount` syntax, not `-v`: it never creates a
 * missing source folder, so a folder that vanished between the check and the spawn fails
 * the call instead of leaving a root-owned directory behind. Docker's CLI has no `nosuid`
 * for a bind mount, so a setuid file in a mounted folder is made harmless the other way:
 * `no-new-privileges` (the kernel then ignores the setuid bit) with every capability
 * dropped. The `tmpfs` `/tmp` is mounted `nosuid`, which docker does allow there.
 */
export function dockerArgs(
  options: {
    name: string;
    image: string;
    /** Mounted read-write at `/work`, the working directory. None: no host directory. */
    hostDir?: string | undefined;
    /** With no `hostDir`: `/work` is a throwaway `tmpfs` (a `sandboxed` ceiling, SB-04). */
    scratchWork?: boolean;
    /** The other folders of the call (SB-04), each at its own target under `/mnt`. */
    mounts?: readonly { host: string; target: string; ro: boolean }[];
    network: boolean;
    /** `--pull` policy (N-12). Default `"missing"`, N-11's original behaviour. */
    pull?: "missing" | "never" | undefined;
    env: Readonly<Record<string, string>>;
    /**
     * `-e NAME` only, the value read from the docker CLI's own environment: argv is visible
     * to every user of the machine, and an MCP server's variables are often keys (SEC-41
     * review M2). The caller must then put `env` in the CLI's environment.
     */
    envByName?: boolean;
    user?: string | undefined;
    /** Container engine kind: Docker (default) or Podman. */
    engine?: ContainerEngineKind | undefined;
  } & (
    | { command: string }
    // Exec form, no shell: an MCP server's own command line (SEC-41).
    | { argv: readonly [string, ...string[]] }
  ),
): string[] {
  const engine: ContainerEngineKind = options.engine ?? "docker";
  let networkMode = "none";
  if (options.network) {
    networkMode = engine === "podman" ? "private" : "bridge";
  }
  const roMountSuffix =
    engine === "podman" ? ",readonly" : ",readonly,bind-recursive=readonly";
  const args = [
    "run",
    "--rm",
    "-i",
    "--name",
    options.name,
    ...(options.user === undefined ? [] : ["--user", options.user]),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--network",
    networkMode,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=64m",
    "--memory",
    SANDBOX_MEMORY,
    "--memory-swap",
    SANDBOX_MEMORY,
    "--pids-limit",
    SANDBOX_PIDS_LIMIT,
    "--cpus",
    SANDBOX_CPUS,
    "--pull",
    options.pull ?? "missing",
    ...(options.hostDir === undefined
      ? options.scratchWork
        ? // World-writable so the `--user` uid can write it; the container is one user's.
          ["--tmpfs", "/work:rw,exec,nosuid,size=256m,mode=1777", "-w", "/work"]
        : []
      : [
          "--mount",
          `type=bind,source=${options.hostDir},target=/work`,
          "-w",
          "/work",
        ]),
    ...(options.mounts ?? []).flatMap((mount) => [
      "--mount",
      `type=bind,source=${mount.host},target=${mount.target}${
        mount.ro ? roMountSuffix : ""
      }`,
    ]),
  ];
  for (const [key, value] of Object.entries(options.env).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    args.push("-e", options.envByName ? key : `${key}=${value}`);
  }
  if ("argv" in options) args.push(options.image, ...options.argv);
  else args.push(options.image, "sh", "-c", options.command);
  return args;
}

export function registerSandboxTool(
  node: Node,
  options: SandboxToolOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const source = options.env ?? process.env;
  const windows = platform === "win32";
  const which =
    options.which ?? ((command: string) => whichFor(command, source, windows));
  const infoTimeoutMs = options.dockerInfoTimeoutMs ?? DOCKER_INFO_TIMEOUT_MS;
  const probeEngine = async (file: string): Promise<EngineProbeResult> => {
    if (options.dockerInfo) {
      const info = await options.dockerInfo(file);
      if (info === null) return { ok: false, reason: "unconfined" };
      return {
        ok: true,
        engine: isPodmanBinary(file) ? "podman" : "docker",
        info,
      };
    }
    return probeContainerEngine(file, source, infoTimeoutMs);
  };
  const protectedPaths = options.protectedPaths ?? [];
  const allowedSubpaths = options.allowedSubpaths ?? [];
  const maxSandboxMode = options.maxSandboxMode ?? "host";
  node.registerTool(sandboxTool, async (args, ctx) => {
    const confined = ctx.sandbox
      ? await confinedArgs(
          args,
          ctx.sandbox,
          {
            home,
            platform,
            pid: process.pid,
            protectedPaths,
            allowedSubpaths,
          },
          maxSandboxMode,
        )
      : args;
    if ("code" in confined) {
      return { status: "error", output: "", error: confined };
    }
    return runSandbox(confined, ctx, {
      platform,
      home,
      source,
      which,
      defaultImage: options.defaultImage ?? DEFAULT_IMAGE,
      spawnDocker: options.spawnDocker ?? defaultSpawn,
      killContainer:
        options.killContainer ??
        ((file, name) => defaultKill(file, name, source)),
      drainMs: options.drainMs ?? 250,
      protectedPaths: options.protectedPaths ?? [],
      allowedSubpaths,
      user: "user" in options ? options.user : ownUser(platform),
      maxSandboxMode,
      // Asked on every call, never cached: `docker context use` can point the CLI at a
      // rootful daemon without restarting the node, and a stale "rootless" would then run
      // the container as host root (N-12).
      probeEngine,
    });
  });
}

/**
 * A confined call's arguments (SB-03, SB-03b): the bot's own folders and nothing else.
 *
 * The working directory is the one the Hub sent (SB-04's handover): a folder of the bot's
 * own that it may write in, resolved by real path and kept inside the confinement, so the
 * mount is that folder or one below it and nothing a symlink points at. The mounts are the
 * bot's own folders, in the order they were sent, never the ones a model asked for: the
 * container sees exactly what the `files_*` tools may reach.
 */
async function confinedArgs(
  args: z.output<typeof sandboxTool.params>,
  sandbox: NonNullable<ToolContext["sandbox"]>,
  ctx: PathContext,
  maxSandboxMode: SandboxCeiling,
): Promise<z.output<typeof sandboxTool.params> | ErrorInfo> {
  const protectedReal = ctx.protectedPaths.map((p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  });
  const confinement = await confinementFor(sandbox, ctx, protectedReal);
  if ("code" in confinement) return confinement;
  // SB-04, OQ-09: a `sandboxed` ceiling allows no host folder at all, the bot's scratch
  // folder included, so `/work` is a throwaway `tmpfs` and the call has no working
  // directory and no folder of its own. A Hub that asked for folders is told the ceiling
  // (SB-04's rule) rather than given a container that quietly forgot them.
  if (maxSandboxMode === "sandboxed") {
    if ((args.mounts?.length ?? 0) > 0 || args.cwd !== undefined) {
      return {
        code: "sandbox_ceiling",
        message: "this device's local policy allows no host folder",
      };
    }
    const { cwd: _cwd, mounts: _mounts, ...rest } = args;
    return { ...rest, strictCwd: true };
  }
  const scratch = confinement.roots[0].path;
  const normalizedCwd =
    args.cwd !== undefined ? normalizeSandboxWorkPath(args.cwd) : "~";
  const where = resolveToolPath(normalizedCwd, { ...ctx, home: scratch });
  if (!where.ok) return where.error;
  let real: string;
  try {
    real = realpathSync(where.path);
  } catch {
    return { code: "not_found", message: "cwd: no such directory" };
  }
  // `/work` is mounted read-write, so the working directory is a folder the bot may write
  // in: its scratch folder, or one of its own read-write folders.
  if (!confinement.roots.some((r) => !r.ro && inside(real, r.path, ctx))) {
    return confinement.roots.some((r) => r.ro && inside(real, r.path, ctx))
      ? {
          code: "path_read_only",
          message: "cwd: this bot may only read that folder",
        }
      : {
          code: "path_outside_sandbox",
          message: "cwd: outside this bot's folders",
        };
  }
  const mounts = confinement.roots
    .slice(1)
    .map((r) => ({ host: r.path, ro: r.ro }));
  return { ...args, cwd: real, mounts, strictCwd: true };
}

interface RunDeps {
  platform: NodeJS.Platform;
  home: string;
  source: Readonly<Record<string, string | undefined>>;
  which: (command: string) => string | undefined;
  defaultImage: string;
  spawnDocker: DockerSpawn;
  killContainer: (dockerFile: string, name: string) => void;
  drainMs: number;
  protectedPaths: readonly string[];
  allowedSubpaths: readonly string[];
  user: string | undefined;
  probeEngine: (file: string) => Promise<EngineProbeResult>;
  maxSandboxMode: SandboxCeiling;
}

async function runSandbox(
  args: z.output<typeof sandboxTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
): Promise<ToolOutput> {
  const fail = (error: ErrorInfo): ToolOutput => ({
    status: "error",
    output: "",
    error,
  });
  const windows = deps.platform === "win32";

  const pathCtx: PathContext = {
    home: deps.home,
    platform: deps.platform,
    pid: process.pid,
    protectedPaths: deps.protectedPaths,
    allowedSubpaths: deps.allowedSubpaths,
  };
  const scoped = (args.mounts?.length ?? 0) > 0;
  // SB-04, OQ-09: a `sandboxed` ceiling means no extra folders,
  // whatever the Hub resolved the bot's mode to.
  if (scoped && deps.maxSandboxMode === "sandboxed") {
    return fail({
      code: "sandbox_ceiling",
      message: "mounts: this device's local policy allows no extra folders",
    });
  }
  // Nor a host working directory: `/work` is mounted read-write, so a caller's `cwd`
  // would be a host folder by another name (#198 review). The run gets a throwaway
  // `tmpfs` `/work` instead, and a `cwd` is refused, `mounts: []` or not.
  const scratch = deps.maxSandboxMode === "sandboxed";
  if (scratch && args.cwd !== undefined) {
    return fail({
      code: "sandbox_ceiling",
      message: "cwd: this device's local policy allows no host folder",
    });
  }
  const image = args.image ?? deps.defaultImage;
  if (!IMAGE_RE.test(image)) {
    return fail({
      code: "bad_image",
      message: "image: a name[:tag] or name@sha256:<digest>",
    });
  }
  const candidates: string[] = [];
  const dockerBin = deps.which("docker");
  if (dockerBin) candidates.push(dockerBin);
  const podmanBin = deps.which("podman");
  if (podmanBin && podmanBin !== dockerBin) candidates.push(podmanBin);
  if (candidates.length === 0) {
    return fail({
      code: "docker_unavailable",
      message:
        "sandbox: no container engine (Docker or Podman) is installed on this device",
    });
  }
  // The container engine's answer, awaited here and nowhere else (N-12b). Asked before the
  // path checks so that from the last check to the spawn nothing awaits and no other tool
  // call of this node can swap the workdir in between (the check-then-mount race, T8.06).
  // Try every installed engine (`docker`, then `podman`) so a machine where Docker is
  // installed but unreachable/permission-denied seamlessly falls back to rootless Podman.
  let selected: {
    file: string;
    engine: ContainerEngineKind;
    info: string;
  } | null = null;
  const failureReasons: Array<"daemon_unreachable" | "unconfined"> = [];
  for (const candidate of candidates) {
    const probed = await deps.probeEngine(candidate);
    if (ctx.signal.aborted) return { status: "cancelled", output: "" };
    if (probed.ok && !dockerReportsUnconfined(probed.info)) {
      // If `/usr/bin/docker` is a `podman-docker` wrapper and native `podman` is also
      // installed, prefer native `podman` so stderr is not polluted with shim warnings.
      if (
        probed.engine === "podman" &&
        !isPodmanBinary(candidate) &&
        podmanBin &&
        podmanBin !== candidate
      ) {
        const nativePodman = await deps.probeEngine(podmanBin);
        if (ctx.signal.aborted) return { status: "cancelled", output: "" };
        if (nativePodman.ok && !dockerReportsUnconfined(nativePodman.info)) {
          selected = {
            file: podmanBin,
            engine: "podman",
            info: nativePodman.info,
          };
          break;
        }
      }
      selected = { file: candidate, engine: probed.engine, info: probed.info };
      break;
    }
    failureReasons.push(probed.ok ? "unconfined" : probed.reason);
  }
  if (selected === null) {
    const allUnreachable =
      failureReasons.length > 0 &&
      failureReasons.every((reason) => reason === "daemon_unreachable");
    if (allUnreachable) {
      return fail({
        code: "sandbox_daemon_unreachable",
        message:
          "sandbox: Docker or Podman is installed on this device, but the container engine is not running or not reachable (check daemon status or socket permissions)",
      });
    }
    return fail({
      code: "sandbox_unconfined",
      message:
        "sandbox: seccomp is off or cannot be confirmed for this container engine",
    });
  }
  const dockerFile = selected.file;
  const engine = selected.engine;
  const info = selected.info;
  // SB-04: the container must run as this device's own user, or a read-write mount
  // would leave root-owned files on the host. A rootless engine maps container root to
  // the node user, so `--user 0:0` is used there (N-12, D-14); a rootful one needs the
  // uid, and a device whose user cannot be named is refused rather than run as root.
  const rootless = dockerReportsRootless(info);
  if (!rootless && deps.user === undefined && deps.platform !== "win32") {
    return fail({
      code: "sandbox_user_unknown",
      message: `${engine}: this device's user is unknown, so the container would run as root`,
    });
  }
  // From here to the spawn nothing awaits: the checks and the mount are one step.
  let realWhere: string | undefined;
  if (!scratch) {
    const where = resolveToolPath(args.cwd ?? "~", pathCtx);
    if (!where.ok) return fail(where.error);
    // The protected paths are resolved first, once, so the workdir is then checked
    // against a fixed set (SEC-32 review: resolving them after the workdir left a
    // window for a symlink swap). An entry that does not resolve (a config typo) is
    // kept as given rather than crashing the call.
    const protectedReal = deps.protectedPaths.map((p) => {
      try {
        return canonicalMountPath(realpathSync(p));
      } catch {
        return canonicalMountPath(p);
      }
    });
    const allowedReal = deps.allowedSubpaths.map((p) => {
      try {
        return canonicalMountPath(realpathSync(p));
      } catch {
        return canonicalMountPath(p);
      }
    });
    // The mount is judged on the directory's real path, so a symlink into the
    // node's own home is refused too (INV-08, INV-24). cwd must exist, so a
    // synchronous realpath is enough; protection is checked before docker runs.
    // The mount uses `realWhere`, never the caller's unresolved `where.path`, so
    // the checked path and the mounted path are the same string (SEC-32 review).
    // What remains is docker resolving the source's components itself at spawn (a
    // swap of an intermediate dir): the normal bind-mount race, which `strictCwd`
    // narrows but the CLI side cannot close (threat model T8.06).
    let realDir: string;
    // DF-17: first-use setup of the fixed project root, never an arbitrary caller path.
    if (where.path === path.join(deps.home, "bokybot-projects")) {
      try {
        mkdirSync(where.path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          return fail({
            code: "projects_dir_unavailable",
            message:
              "sandbox: cannot create ~/bokybot-projects; check home directory permissions",
          });
        }
      }
    }
    try {
      if (!statSync(where.path).isDirectory()) {
        return fail({
          code: "not_a_directory",
          message: "cwd: not a directory",
        });
      }
      realDir = realpathSync(where.path);
    } catch {
      return fail({ code: "not_found", message: "cwd: no such directory" });
    }
    const refused = protectedError(
      canonicalMountPath(realDir),
      pathCtx,
      protectedReal,
      allowedReal,
    );
    if (refused) return fail(refused);
    // The working directory is mounted with the long `--mount` syntax, which is CSV: a
    // comma in the name would smuggle a second field (`source=/etc`) past every check
    // above, so the folder docker mounts would not be the one that was checked.
    const unsafeCwd = mountSpecRefusal(realDir);
    if (unsafeCwd !== null) {
      return fail({ code: "invalid_path", message: `cwd: ${unsafeCwd}` });
    }
    // Nor may the workdir *contain* the node's home, as with coding_cli (T4.13): mounting `~`
    // would hand the container the device key and mcp.json (SEC-32).
    const comparableRealDir = canonicalMountPath(realDir);
    if (protectedReal.some((p) => inside(p, comparableRealDir, pathCtx))) {
      return fail({
        code: "path_protected",
        message: "cwd: may not contain this node's own credential files",
      });
    }
    // N-12 strictCwd: a bind mount follows host symlinks, so a symlinked component could mount
    // a directory other than the one named. Refused before docker runs. A call that mounts
    // other folders (SB-04) always gets it: those folders are mounted the same way.
    const strictCwd = args.strictCwd || scoped;
    if (strictCwd && symlinkedCwd(where.path, deps.platform)) {
      return fail({
        code: "symlinked_cwd",
        message: "cwd: a path component is a symlink",
      });
    }
    realWhere = realDir;
  }

  // SB-04: the other folders of the call, each re-checked on this device after
  // `realpath` against SB-02's deny-list and against the node's own config and state
  // dir, which the Hub cannot see when they are not the default ones.
  const checked = checkMounts(args.mounts ?? [], {
    home: deps.home,
    platform: deps.platform,
    protectedPaths: deps.protectedPaths,
    allowedSubpaths: deps.allowedSubpaths,
  });
  if (!checked.ok) return fail(checked.error);
  // A call that mounts folders is a scoped call, and its working directory is one of
  // the run's folders too: it passes the same deny-list. Otherwise the model could
  // name a denied folder as the working directory and reach it read-write through
  // `/work`, which would make the mounted folders' deny-list meaningless. Below a
  // `host` ceiling every call gets it: `/work` mounting `~` would hand the container
  // `~/.ssh`, a reach the ceiling exists to forbid.
  if (
    realWhere !== undefined &&
    (checked.mounts.length > 0 || deps.maxSandboxMode !== "host")
  ) {
    const why = mountDenyReason(realWhere, {
      home: deps.home,
      protectedPaths: deps.protectedPaths,
      allowedSubpaths: deps.allowedSubpaths,
    });
    if (why !== null) {
      return fail({ code: "cwd_refused", message: `cwd: ${why}` });
    }
  }
  // The working directory is mounted read-write at `/work`, so a read-only folder that
  // overlaps it — inside it or holding it — would be writable through `/work` whatever
  // its own mount says. That is refused. A read-write folder may overlap: it is
  // read-write either way.
  for (const mount of checked.mounts) {
    if (
      realWhere !== undefined &&
      mount.ro &&
      (inside(
        canonicalMountPath(mount.host),
        canonicalMountPath(realWhere),
        pathCtx,
      ) ||
        inside(
          canonicalMountPath(realWhere),
          canonicalMountPath(mount.host),
          pathCtx,
        ))
    ) {
      return fail({
        code: "mount_refused",
        message:
          "mounts: a read-only folder may not overlap the working directory",
      });
    }
  }

  const name = sandboxName();
  const runArgs = dockerArgs({
    name,
    image,
    command: args.command,
    hostDir: realWhere,
    scratchWork: scratch,
    mounts: checked.mounts,
    network: args.network,
    pull: args.pull,
    env: childEnv(deps.source, args.env ?? {}, deps.platform),
    // Explicitly override the image USER: under rootless Docker/Podman, container root
    // maps to the node user and can write owner-only bind mounts (SB-04).
    user: rootless ? "0:0" : deps.user,
    engine,
  });

  return new Promise((resolve) => {
    const output = new OutputBuffer(
      Math.floor(LIMITS.toolOutput / 4),
      Math.floor(LIMITS.toolOutput / 2),
    );
    let child: ChildProcess;
    try {
      child = deps.spawnDocker(dockerFile, runArgs, {
        env: dockerCliEnv(deps.source),
        stdio: ["ignore", "pipe", "pipe"],
        detached: !windows,
        windowsHide: true,
      });
    } catch {
      resolve({
        status: "error",
        output: "",
        error: {
          code: "spawn_failed",
          message: `${engine}: the container could not be started`,
        },
      });
      return;
    }

    let timedOut = false;
    let killed = false;
    const stop = () => {
      if (killed) return;
      killed = true;
      // The container lives under dockerd, not under this process: killing the
      // CLI alone would leave it running. Stop the container first, then the CLI.
      deps.killContainer(dockerFile, name);
      try {
        (child as unknown as DockerProc).kill();
      } catch {
        // Already gone.
      }
      if (!windows && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, args.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS);
    const onAbort = () => stop();
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    const proc = child as unknown as DockerProc;
    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", (text: string) => {
      output.push(text);
      ctx.progress("stdout", text);
    });
    proc.stderr?.on("data", (text: string) => {
      output.push(text);
      ctx.progress("stderr", text);
    });

    let settled = false;
    const finish = (result: ToolOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    proc.on("error", () =>
      finish({
        status: "error",
        output: output.toString(),
        error: {
          code: "spawn_failed",
          message: `${engine}: the container could not be started`,
        },
      }),
    );
    // `close`, not `exit`: it waits for stdout and stderr to drain, so no output is lost.
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      const text = output.toString();
      const truncated = output.truncated;
      if (ctx.signal.aborted) {
        finish({ status: "cancelled", output: text, truncated });
      } else if (timedOut) {
        finish({
          status: "timeout",
          output: text,
          truncated,
          error: {
            code: "timeout",
            message: `the command ran past ${args.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS} ms and was stopped`,
          },
        });
      } else if (code === 0) {
        finish({ status: "ok", output: text, exitCode: 0, truncated });
      } else if (
        text.includes("bind-recursive=readonly") &&
        /not supported|unsupported|requires.*kernel|kernel.*(version|support)/i.test(
          text,
        )
      ) {
        finish({
          status: "error",
          output: text,
          truncated,
          ...(code === null ? {} : { exitCode: code }),
          error: {
            code: "sandbox_kernel_unsupported",
            message:
              "docker: read-only recursive mounts require Linux kernel 5.12 or newer",
          },
        });
      } else {
        finish({
          status: "error",
          output: text,
          truncated,
          ...(code === null ? {} : { exitCode: code }),
          error:
            code === null
              ? {
                  code: "killed",
                  message: `the command was ended by ${signal ?? "a signal"}`,
                }
              : {
                  code: "exit_nonzero",
                  message: `the command exited with code ${code}`,
                },
        });
      }
    };
    proc.on("close", settle);
    proc.on("exit", (code, signal) => {
      setTimeout(() => {
        try {
          (child.stdout as unknown as { destroy(): void } | null)?.destroy();
          (child.stderr as unknown as { destroy(): void } | null)?.destroy();
        } catch {
          // Already gone.
        }
        settle(code, signal);
      }, deps.drainMs).unref();
    });
  });
}
