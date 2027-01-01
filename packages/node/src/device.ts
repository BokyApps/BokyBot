import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  createReadStream,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { arch, homedir, hostname, release, userInfo } from "node:os";
import { basename, delimiter, dirname, resolve } from "node:path";
import {
  type DetectedTool,
  DeviceInfo,
  type NodeBinaryName,
  nodeBinaryNameFor,
  type Platform,
} from "@bokybot/protocol";
import pkg from "../package.json" with { type: "json" };
import {
  type DesktopSessionOptions,
  desktopSession,
} from "./desktop/session.ts";
import { childEnv } from "./shell/env.ts";

/*
 * NU-01: the Hub's Dockerfile builds every node with `bun build --define` for these two, so a
 * compiled node knows the release and commit it came from. Run from source they are not
 * defined at all, and `typeof` reads an undeclared identifier without throwing.
 */
declare const __BOKY_NODE_VERSION__: string | undefined;
declare const __BOKY_NODE_COMMIT__: string | undefined;

const definedVersion =
  typeof __BOKY_NODE_VERSION__ === "string" ? __BOKY_NODE_VERSION__ : "";
const definedCommit =
  typeof __BOKY_NODE_COMMIT__ === "string" ? __BOKY_NODE_COMMIT__ : "";

/**
 * The node's own version, reported as `DeviceInfo.nodeVersion`: the build's `BOKY_VERSION`
 * when it was built with one, else the package version.
 */
export const NODE_VERSION: string =
  cleanLabel(definedVersion.trim(), 128) || pkg.version;

/** The commit the node was built from, when its build said one (`DeviceInfo.nodeCommit`). */
export const NODE_COMMIT: string | undefined =
  cleanLabel(definedCommit.trim(), 64) || undefined;

const PLATFORMS: Record<string, Platform | undefined> = {
  linux: "linux",
  darwin: "darwin",
  win32: "windows",
  android: "android",
};

/** The protocol `Platform` for `name`, or undefined on an OS the protocol has no name for. */
export function platformFor(name: string): Platform | undefined {
  return PLATFORMS[name];
}

/** The protocol `Platform` for this process, or undefined on an OS the protocol has no name for. */
export function currentPlatform(): Platform | undefined {
  return platformFor(process.platform);
}

/**
 * Drops control characters (the schema rejects them: it is untrusted text that ends up near
 * a prompt) and cuts to `max` characters, without splitting a surrogate pair.
 */
export function cleanLabel(value: string, max = 128): string {
  let out = "";
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) {
      continue;
    }
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

function username(): string {
  try {
    return userInfo().username;
  } catch {
    // No passwd entry (a container running as an arbitrary uid): fall back to the environment.
    return process.env.USER ?? process.env.USERNAME ?? "unknown";
  }
}

// ── Detection ───────────────────────────────────────────────────────────────────

/**
 * The protocol caps `shells` and `tools` at 64 entries each (the schema's `DEVICE_LIST`). That
 * is not the binding limit for `node.hello`: it is a pre-auth method, and the Hub closes frames
 * above `LIMITS.preAuthFrameBytes` (16 KiB). Today's fixed `TOOL_SPECS` keeps the report near
 * 1 KiB, but `NodeOptions.deviceInfo` and a caller of `detectTools` can build a ~80 KiB report
 * from 64 entries — the node would then fail `node.hello` and reconnect forever. Growing the
 * tool list past a handful of entries needs a byte-budget check, not just this entry cap.
 */
export const MAX_DEVICE_ENTRIES = 64;

/** How long a single `--version` probe may take before its tool is reported without a version. */
const PROBE_TIMEOUT_MS = 2000;

/** How long the whole report may spend on version probes before the rest are skipped. */
export const PROBE_TOTAL_MS = 5000;

/** How many version probes may run at once. */
const PROBE_CONCURRENCY = 4;

/**
 * The clock the report's total deadline is measured against. `Date.now()` can step backwards
 * (NTP), which would hand the report a fresh budget and break the bound, so the default is
 * monotonic. Injected clocks must be monotonic for the same reason.
 */
const monotonicNow = (): number => performance.now();

/**
 * Reads the clock without letting it take the report down. `now` is a public option, so a
 * caller can hand us a broken one; a rejected `collectDeviceInfo` becomes a permanent
 * `NodeFatalError` in `node.ts`, so an unreadable clock costs the version probes instead.
 * `probeVersion` reads the clock inside its own guard, so this covers the one call outside one.
 */
function safeNow(now: () => number): number {
  try {
    return now();
  } catch {
    return 0;
  }
}

/** Every tool in `TOOL_SPECS` answers `--version`; the stderr fallback covers Python 2. */
const VERSION_ARGS: readonly string[] = ["--version"];

/** Standard POSIX shells, most standard first. */
const POSIX_SHELLS: readonly string[] = [
  "/bin/sh",
  "/bin/bash",
  "/usr/bin/bash",
  "/bin/zsh",
  "/usr/bin/zsh",
  "/usr/local/bin/zsh",
  "/bin/dash",
  "/usr/bin/dash",
  "/bin/fish",
  "/usr/bin/fish",
  "/usr/local/bin/fish",
];

/** Windows shells: `cmd.exe`, Windows PowerShell and PowerShell 7+. */
const WINDOWS_SHELLS: readonly string[] = [
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
];

/** One tool to look for, and the canonical name to report it under. */
export interface ToolSpec {
  /** The name the Hub sees, always the canonical lowercase one (`python`, not `python3`). */
  name: string;
  /** Commands to try, in order (`python3` before `python`). */
  commands: readonly string[];
}

/** The tools a node reports on `node.hello` (N-04). */
export const TOOL_SPECS: readonly ToolSpec[] = [
  { name: "git", commands: ["git"] },
  { name: "podman", commands: ["podman"] },
  { name: "docker", commands: ["docker"] },
  { name: "node", commands: ["node"] },
  { name: "python", commands: ["python3", "python"] },
  { name: "codex", commands: ["codex"] },
  { name: "claude", commands: ["claude"] },
  { name: "dsh", commands: ["dsh"] },
  // playwright is often a local dependency, not a global binary: absent stays absent.
  { name: "playwright", commands: ["playwright"] },
];

/**
 * The host facts a `DeviceInfo` can't read from `node:os`: where a command lives and what
 * version it prints. Both are injected so tests never touch the real machine, and both may be
 * slow or fail: every caller below bounds them and drops whatever doesn't answer in time.
 */
export interface DeviceProbe {
  /**
   * Resolves a command the way `which` would: an explicit path must exist and be executable, a
   * bare name is looked up on `PATH` (honouring `PATHEXT` on Windows). Undefined if there is none.
   */
  which(command: string): string | undefined;
  /** Runs a version probe and resolves its output. May reject, throw or hang. */
  run(
    file: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<string>;
}

function isExecutable(path: string): boolean {
  try {
    // X_OK alone accepts a directory, which would report a tool whose path can never run.
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A name that already has an extension is used as given; otherwise `PATHEXT` decides. */
function extensionsFor(
  command: string,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  if (/\.[a-z0-9]+$/i.test(command)) return [""];
  return ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")];
}

function findExecutable(
  candidate: string,
  extensions: readonly string[],
): string | undefined {
  for (const extension of extensions) {
    const path = candidate + extension;
    if (isExecutable(path)) return resolve(path);
  }
  return undefined;
}

/**
 * The synchronous real `which`: a small, readable PATH walk over the local filesystem.
 * `windows` selects `PATHEXT` extension probing; PATH is split on the *host's* separator either
 * way, so a Windows-shaped call from a POSIX host is for tests, not for a real Windows box.
 */
export function whichFor(
  command: string,
  env: NodeJS.ProcessEnv,
  windows: boolean,
): string | undefined {
  const extensions = windows ? extensionsFor(command, env) : [""];
  if (command.includes("/") || command.includes("\\")) {
    return findExecutable(command, extensions);
  }
  const path = env.PATH ?? env.Path ?? "";
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const found = findExecutable(resolve(dir, command), extensions);
    if (found) return found;
  }
  return undefined;
}

/**
 * The environment every host probe runs with. Same allowlist as every other node child
 * (`shell/env.ts`, INV-24): a probe names its binary but finds it on `PATH`, so a binary
 * planted earlier in `PATH` runs here at startup, pre-approval, and it would otherwise run
 * with the node's whole inherited environment, `BOKY_NODE_TOKEN`'s siblings included
 * (SEC-15/RT-04). Exported so the test can assert on the environment itself.
 */
export function probeEnv(): Record<string, string> {
  return childEnv(process.env, {}, process.platform);
}

/**
 * Runs a version probe with {@link probeEnv}. See there for why it is not inherited.
 */
function runOnHost(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: 64 * 1024,
        env: probeEnv(),
      },
      (error, stdout, stderr) => {
        if (error) rejectRun(error);
        // Python 2 prints its version to stderr; any tool that stays quiet is just skipped.
        else resolveRun(stdout.trim() || stderr.trim());
      },
    );
  });
}

/** The real host: `which` over `PATH` and real child processes. */
export const hostProbe: DeviceProbe = {
  which: (command) =>
    whichFor(command, process.env, process.platform === "win32"),
  run: runOnHost,
};

/**
 * Resolves to the probe's output, or to undefined when it throws, rejects or is still running
 * after `timeoutMs`. Never rejects: one bad tool must not cost the whole device report.
 */
function runBounded(
  run: () => string | Promise<string>,
  timeoutMs: number,
): Promise<string | undefined> {
  return new Promise((resolveRun) => {
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      resolveRun(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    void Promise.resolve()
      .then(run)
      .then(finish, () => finish(undefined))
      .finally(() => clearTimeout(timer));
  });
}

/** The first line of a version banner, control characters stripped and clipped to the label cap. */
function cleanVersion(output: string): string | undefined {
  const end = output.search(/[\r\n]/);
  const version = cleanLabel(end === -1 ? output : output.slice(0, end)).trim();
  return version.length > 0 ? version : undefined;
}

/** The last path segment, on either separator: a Windows host is shaped from any host. */
function baseName(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return path.slice(cut + 1);
}

/** Candidate shells for `platform`: standard absolute paths, plus `$SHELL` on POSIX. */
export function shellCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === "win32") return [...WINDOWS_SHELLS];
  const preferred = env.SHELL?.trim();
  return preferred ? [...POSIX_SHELLS, preferred] : [...POSIX_SHELLS];
}

/**
 * Resolves `candidates` and reports the shells that exist, deduped by name, in candidate
 * order. The whole per-candidate body is defensive: a probe that throws, or answers with
 * something that is not a path, costs only that candidate — `DeviceProbe` is public, and a
 * throw here would otherwise reject the device report and stop the node for good.
 */
export function detectShells(
  candidates: readonly string[],
  probe: DeviceProbe,
): string[] {
  const shells: string[] = [];
  for (const candidate of candidates) {
    try {
      const path = probe.which(candidate);
      if (typeof path !== "string") continue;
      const name = cleanLabel(baseName(path));
      if (!name || shells.includes(name)) continue;
      shells.push(name);
      if (shells.length === MAX_DEVICE_ENTRIES) break;
    } catch {}
  }
  return shells;
}

function resolveCommand(
  commands: readonly string[],
  probe: DeviceProbe,
): string | undefined {
  for (const command of commands) {
    try {
      const path = probe.which(command);
      if (typeof path === "string" && path.length > 0) return path;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/**
 * The version banner, cleaned and clipped, or undefined when the probe doesn't answer inside
 * what is left of `deadline`. This is the one owner of the report's deadline: the budget is
 * read immediately before the attempt, so a tool reached after it is still reported with its
 * path, it just loses its version instead of starting a probe.
 */
async function probeVersion(
  file: string,
  probe: DeviceProbe,
  timeoutMs: number,
  deadline: number,
  now: () => number,
): Promise<string | undefined> {
  const remaining = Math.min(timeoutMs, deadline - now());
  if (remaining <= 0) return undefined;
  const output = await runBounded(
    () => probe.run(file, [...VERSION_ARGS], remaining),
    remaining,
  );
  // `DeviceProbe` is public: a resolution that is not text is simply no version.
  return typeof output === "string" ? cleanVersion(output) : undefined;
}

async function detectTool(
  spec: ToolSpec,
  probe: DeviceProbe,
  timeoutMs: number,
  deadline: number,
  now: () => number,
): Promise<DetectedTool | undefined> {
  const name = cleanLabel(spec.name);
  if (!name) return undefined; // The schema rejects an empty name.
  const path = resolveCommand(spec.commands, probe);
  if (!path) return undefined;

  const tool: DetectedTool = { name };
  const cleanPath = cleanLabel(path, 1024);
  if (cleanPath) tool.path = cleanPath;

  try {
    const version = await probeVersion(path, probe, timeoutMs, deadline, now);
    if (version) tool.version = version;
  } catch {
    // A probe that throws, or a clock that does, costs only the version — never the entry.
  }
  return tool;
}

/**
 * Reports the tools in `specs` that exist, with their resolved path and — when the version
 * probe answers inside the per-probe and total deadlines — their version. A missing, slow or
 * failing tool contributes nothing. Probes run concurrently but bounded, the result keeps
 * `specs` order, and the list stops at the schema's entry cap.
 *
 * `now` must be monotonic (`Date.now` can step backwards and hand the report a fresh budget);
 * `monotonicNow` is the default. A clock that throws is treated as "no budget left" rather than
 * killing the report — a rejection here stops the node for good (`node.ts`), so the one place
 * the clock is read outside a guard handles it.
 */
export async function detectTools(
  specs: readonly ToolSpec[],
  probe: DeviceProbe,
  timeoutMs = PROBE_TIMEOUT_MS,
  now: () => number = monotonicNow,
): Promise<DetectedTool[]> {
  const deadline = safeNow(now) + PROBE_TOTAL_MS;
  const found: DetectedTool[] = [];
  for (let i = 0; i < specs.length; i += PROBE_CONCURRENCY) {
    const batch = specs.slice(i, i + PROBE_CONCURRENCY);
    const probed = await Promise.all(
      batch.map(async (spec) => {
        try {
          return await detectTool(spec, probe, timeoutMs, deadline, now);
        } catch {
          return undefined; // A malformed spec contributes nothing; the probe catch is above.
        }
      }),
    );
    for (const tool of probed) {
      if (tool && found.length < MAX_DEVICE_ENTRIES) found.push(tool);
    }
    if (found.length === MAX_DEVICE_ENTRIES) break;
  }
  return found;
}

// ── Self-update (NU-01) ─────────────────────────────────────────────────────────

/** Whether, and as what, this process could replace its own binary. */
export interface SelfUpdateInfo {
  /** Running as the compiled standalone `bokybot-node` binary (not `bun run`). */
  compiled: boolean;
  /** The allowlisted binary name for this host, when the Hub builds one for it. */
  targetName: NodeBinaryName | undefined;
  /** The running binary, symlinks resolved. Only for a compiled node. */
  binPath: string | undefined;
  /** The running binary's SHA-256. Only for a compiled node whose binary could be read. */
  sha256: string | undefined;
  supported: boolean;
  writable: boolean;
  reason: "ok" | "not_compiled" | "not_writable" | "unsupported_os";
}

/** The process facts behind {@link collectSelfUpdateInfo}; tests replace them. */
export interface SelfUpdateProbe {
  platform: NodeJS.Platform;
  arch: string;
  execPath: string;
  /** `Bun.main`: `/$bunfs/…` (or `B:/~BUN/…` on Windows) inside a compiled binary. */
  main: string | undefined;
  realpath(path: string): string;
  /** The binary's SHA-256, or undefined when it can't be read. */
  hash(path: string): Promise<string | undefined>;
  /** Whether this user can rename a new file over `binPath` in `dir`. */
  canReplace(dir: string, binPath: string): boolean;
}

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  linux: "linux",
  darwin: "darwin",
  win32: "windows",
};
const ARCH_NAMES: Record<string, string> = { x64: "x64", arm64: "arm64" };

/** True inside a binary made by `bun build --compile`. */
export function isCompiledMain(
  main: string | undefined,
  execPath: string,
): boolean {
  if (typeof main !== "string") return false;
  const embedded =
    main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
  // A compiled binary is its own executable; `bun` or `node` running a file never is.
  return embedded && !/^(bun|node)(\.exe)?$/i.test(basename(execPath));
}

/** Streams a file through SHA-256. Undefined when it can't be read. */
export function hashFile(path: string): Promise<string | undefined> {
  return new Promise((resolveHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", () => resolveHash(undefined));
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

/**
 * Whether a new binary can be renamed over `binPath`: the folder is writable and searchable
 * by this user, the binary is a regular file, and a sticky folder (`/tmp`-like) doesn't stop
 * this user from replacing a file someone else owns. A root-owned `/usr/local/bin` with a
 * service running as a normal user is the common "no".
 */
export function canReplaceBinary(dir: string, binPath: string): boolean {
  try {
    const bin = lstatSync(binPath);
    if (!bin.isFile()) return false;
    accessSync(dir, constants.W_OK | constants.X_OK);
    if (process.platform === "win32") {
      // The read-only attribute is all W_OK sees on Windows; renaming the running .exe aside
      // is what the swap does, and that needs the folder only.
      accessSync(binPath, constants.R_OK);
      return true;
    }
    const folder = statSync(dir);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if ((folder.mode & 0o1000) !== 0 && uid !== 0) {
      if (folder.uid !== uid && bin.uid !== uid) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const hostSelfUpdateProbe: SelfUpdateProbe = {
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  main: typeof Bun === "undefined" ? undefined : Bun.main,
  realpath: (path) => realpathSync(path),
  hash: hashFile,
  canReplace: canReplaceBinary,
};

let cachedSelfUpdate: Promise<SelfUpdateInfo> | undefined;

/**
 * What this node can do about its own binary (NU-01), worked out once per process: the
 * binary's digest costs a full read of ~80 MB, and none of it changes while the node runs.
 * Never rejects: anything that can't be read reads as "no".
 */
export function collectSelfUpdateInfo(
  probe: SelfUpdateProbe = hostSelfUpdateProbe,
  options: { cache?: boolean } = {},
): Promise<SelfUpdateInfo> {
  const useCache = options.cache ?? probe === hostSelfUpdateProbe;
  if (useCache && cachedSelfUpdate) return cachedSelfUpdate;
  const work = inspectSelfUpdate(probe).catch(
    (): SelfUpdateInfo => ({
      compiled: false,
      targetName: undefined,
      binPath: undefined,
      sha256: undefined,
      supported: false,
      writable: false,
      reason: "not_compiled",
    }),
  );
  if (useCache) cachedSelfUpdate = work;
  return work;
}

async function inspectSelfUpdate(
  probe: SelfUpdateProbe,
): Promise<SelfUpdateInfo> {
  const os = OS_NAMES[probe.platform];
  const cpu = ARCH_NAMES[probe.arch];
  const targetName =
    os && cpu ? nodeBinaryNameFor(os, cpu) : (undefined as undefined);
  const compiled = isCompiledMain(probe.main, probe.execPath);
  if (!compiled) {
    return {
      compiled,
      targetName,
      binPath: undefined,
      sha256: undefined,
      supported: false,
      writable: false,
      reason: "not_compiled",
    };
  }
  let binPath: string | undefined;
  try {
    binPath = probe.realpath(probe.execPath);
  } catch {
    binPath = undefined;
  }
  const sha256 = binPath ? await probe.hash(binPath) : undefined;
  if (!targetName) {
    return {
      compiled,
      targetName,
      binPath,
      sha256,
      supported: false,
      writable: false,
      reason: "unsupported_os",
    };
  }
  const writable =
    binPath !== undefined && probe.canReplace(dirname(binPath), binPath);
  return {
    compiled,
    targetName,
    binPath,
    sha256,
    supported: writable,
    writable,
    reason: writable ? "ok" : "not_writable",
  };
}

/** How the device report is built. Everything defaults to this process's real host. */
export interface DeviceInfoOptions {
  /**
   * Test seam for `os` and the shell candidates only. `osVersion`, `arch`, `hostname` and the
   * probe's OS semantics always come from this real host, so `platform: "win32"` on Linux
   * describes a Windows *shape* with Linux facts.
   */
  platform?: NodeJS.Platform;
  /** The environment read for `$SHELL`. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Host lookups. Default: the real filesystem and child processes. */
  probe?: DeviceProbe;
  /** Per-probe deadline in milliseconds. Default: 2000. */
  probeTimeoutMs?: number;
  /** The monotonic clock behind the report's total deadline. Default: `performance.now`. */
  now?: () => number;
  /** Desktop discovery (RA-20). Default: the real `systemctl --user show-environment`. */
  desktop?: DesktopSessionOptions;
  /**
   * NU-01: what the node reports about replacing its own binary. Default: this process,
   * worked out once. `false` leaves it out of the report.
   */
  selfUpdate?: SelfUpdateProbe | false;
}

/**
 * What the node reports about its host in `node.hello`: OS, arch, hostname, user, home
 * directory, the shells that exist and the tools we can find (N-04). This is the single place
 * that builds a `DeviceInfo`, so the Node needn't change.
 *
 * Everything here is self-reported and untrusted by the Hub, but the node still keeps it
 * within the schema's limits so `node.hello` is never rejected over a weird hostname. Only a
 * genuinely unsupported platform throws; an unsupported shell or tool is simply left out.
 */
export async function collectDeviceInfo(
  options: DeviceInfoOptions = {},
): Promise<DeviceInfo> {
  const platform = options.platform ?? process.platform;
  const os = platformFor(platform);
  if (!os) {
    throw new Error(`unsupported platform: ${cleanLabel(platform)}`);
  }
  const env = options.env ?? process.env;
  const probe = options.probe ?? hostProbe;
  const desktop = await desktopSession({
    platform,
    env,
    ...options.desktop,
  });
  const self =
    options.selfUpdate === false
      ? undefined
      : await collectSelfUpdateInfo(options.selfUpdate ?? hostSelfUpdateProbe);
  const shells = detectShells(shellCandidates(platform, env), probe);
  const detectedTools = await detectTools(
    TOOL_SPECS,
    probe,
    options.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
    options.now ?? monotonicNow,
  );
  const hasPodman = detectedTools.some((t) => t.name === "podman");
  const hasDocker = detectedTools.some((t) => t.name === "docker");
  const containerRuntime: "podman" | "docker" | null = hasPodman
    ? "podman"
    : hasDocker
      ? "docker"
      : null;
  return DeviceInfo.parse({
    os,
    osVersion: cleanLabel(release()),
    arch: cleanLabel(arch()) || "unknown",
    hostname: cleanLabel(hostname()),
    username: cleanLabel(username()),
    homeDir: cleanLabel(homedir(), 1024),
    shells,
    tools: detectedTools,
    nodeVersion: cleanLabel(NODE_VERSION),
    containerRuntime,
    desktop: {
      session: desktop.session,
      ...(desktop.name ? { name: cleanLabel(desktop.name, 64) } : {}),
    },
    ...(NODE_COMMIT ? { nodeCommit: NODE_COMMIT } : {}),
    ...(self
      ? {
          ...(self.sha256 && /^[0-9a-f]{64}$/.test(self.sha256)
            ? { nodeBinarySha256: self.sha256 }
            : {}),
          selfUpdate: {
            supported: self.supported,
            writable: self.writable,
            reason: self.reason,
          },
        }
      : {}),
  });
}
