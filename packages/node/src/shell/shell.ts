/**
 * The `shell` tool (N-02): runs one command line in the platform's shell, streaming stdout and
 * stderr to the Hub as it goes.
 *
 * - **Which shell:** POSIX uses the user's `$SHELL` when it is bash, zsh or sh-compatible, else
 *   bash, else `/bin/sh`; Windows uses PowerShell 7 (`pwsh`), else Windows PowerShell. A call
 *   may name one (`bash`, `zsh`, `sh`, `pwsh`, `powershell`, `cmd`) if it is installed.
 * - **Environment:** an allowlist, never the node's own (INV-24, `env.ts`).
 * - **Where:** `cwd` follows the files tools' path rules (`files/paths.ts`): relative to home,
 *   `~` expands, UNC refused on Windows.
 * - **Stopping:** a cancel, the Hub's timeout or the call's own `timeoutMs` kills the whole
 *   process tree, not just the shell: on POSIX the command runs in its own process group, on
 *   Windows `taskkill /T` takes the tree. Output so far is kept.
 * - **Output:** stdout and stderr merged in arrival order. A long run keeps its head and its
 *   tail (where errors usually are) and says how much was left out in between.
 * - stdin is closed, so a command that waits for input ends instead of hanging the call.
 * - **sudo (OB-95):** a host-mode Linux command that names `sudo`, sent with the run's sudo
 *   password, runs with a PTY as its controlling terminal and nothing else: stdin is still
 *   /dev/null, stdout and stderr are still pipes, TERM is unchanged. The shell runs with job
 *   control (`-m`), so each foreground command has a process group of its own and the
 *   prompt check (`checkSudoPrompt`) finds sudo alone in the foreground; the PTY is in
 *   exclusive mode (`TIOCEXCL`), so only setuid-root sudo can open it. The password is typed
 *   at most once per command, and a stop ends the whole session, background jobs included.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import type { Readable } from "node:stream";
import {
  createSecretMasker,
  defineTool,
  type ErrorInfo,
  LIMITS,
  mentionsSudo,
  NODE_FEATURE_SHELL_SUDO,
} from "@bokybot/protocol";
import { z } from "zod";
import { whichFor } from "../device.ts";
import { resolveToolPath } from "../files/paths.ts";
import type { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import { openPty, type Pty, setExclusive } from "../terminal/pty.ts";
import {
  createSudoWatcher,
  MAX_SUDO_ATTEMPTS,
  type ProcFs,
  parseStat,
  type SudoWatcher,
  SYSTEM_PROC,
  TERMIOS_ECHO,
} from "../terminal/sudo.ts";
import { childEnv, ENV_NAME, isReservedName } from "./env.ts";

export const SHELL_NAMES = [
  "bash",
  "zsh",
  "sh",
  "pwsh",
  "powershell",
  "cmd",
] as const;
export type ShellName = (typeof SHELL_NAMES)[number];

export const MAX_COMMAND_CHARS = 100_000;
export const DEFAULT_SHELL_TIMEOUT_MS = 300_000;
export const MAX_SHELL_TIMEOUT_MS = 3_600_000;
export const DEFAULT_SHELL_HEARTBEAT_MS = 15_000;

export const shellTool = defineTool({
  name: "shell",
  description:
    "Run a command line in the device's shell (bash/zsh on Linux, PowerShell on Windows) and return its output and exit code (default timeout 300s / 5 min; pass timeoutSeconds or timeoutMs up to 1800s for long builds and test suites). Streams progress heartbeats while running and kills the full process group on timeout or cancel. stdin is closed. When this run holds a sudo password for the device (secret_request with use: { kind: \"sudo\", device }), BokyBot types it once per command whenever sudo itself asks. sudo must run on its own, not inside a pipeline, ( … ) or $( … ): wrap those as sudo sh -c '…'. If a result says sudo_password_rejected or sudo_anomaly, the password is forgotten: ask the user again. Always use this tool (not a local/harness shell) for device commands that need sudo.",
  params: z.object({
    command: z
      .string()
      .min(1)
      .max(MAX_COMMAND_CHARS)
      .describe("The command line to run."),
    cwd: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Working directory: absolute, or relative to home. Default home.",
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
    shell: z.enum(SHELL_NAMES).optional().describe("Which shell to use."),
    timeoutSeconds: z
      .number()
      .int()
      .positive()
      .max(3600)
      .optional()
      .describe("Command timeout in seconds (default 300s / 5 min)."),
    timeoutMs: z.number().int().positive().max(MAX_SHELL_TIMEOUT_MS).optional(),
  }),
  targetable: true,
  risk: "exec",
});

export interface ShellToolOptions {
  /** Default: the OS home directory. */
  home?: string;
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** Where the allowlist reads from. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Finds an executable. Default: a PATH walk over `env`. */
  which?: (command: string) => string | undefined;
  /** How long a killed tree gets between the polite and the hard kill. Default 2 s. */
  killGraceMs?: number;
  /** After the shell exits, how long its pipes may stay open before the call ends. Default 250 ms. */
  drainMs?: number;
  /** Interval between quiet-period `"status"` heartbeats in ms (0 disables). Default 15 s. */
  heartbeatMs?: number;
  /** OB-95: where the sudo check reads `/proc`. Default: real `/proc`. */
  proc?: ProcFs;
  /** OB-95: this node's real uid for the sudo check. Default: `process.getuid()`. */
  uid?: number;
  /** OB-95: maximum automatic sudo password entries per command. Default 1. */
  maxSudoAttempts?: number;
  /**
   * OB-95: put the sudo path's PTY in exclusive mode (`TIOCEXCL`). Default true. Only a
   * test turns it off: its stand-in sudo is not root, so it couldn't open the terminal.
   */
  ttyExclusive?: boolean;
}

interface ShellCommand {
  file: string;
  args: string[];
}

/** The POSIX shells to try, in order: the user's `$SHELL` when it is one, then bash, then sh. */
function posixCandidates(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const user = env.SHELL;
  const fromUser =
    user && ["bash", "zsh", "sh", "dash"].includes(basename(user))
      ? [user]
      : [];
  return [...fromUser, "bash", "sh"];
}

/** The program and arguments that run `command` in the chosen shell, or an error. */
export function shellCommand(
  command: string,
  requested: ShellName | undefined,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  which: (command: string) => string | undefined,
): ShellCommand | ErrorInfo {
  const windows = platform === "win32";
  // `which` applies PATHEXT on Windows, so bare names find `pwsh.exe` and `cmd.exe` there.
  const candidates: string[] = requested
    ? [requested]
    : windows
      ? ["pwsh", "powershell"]
      : posixCandidates(env);
  for (const candidate of candidates) {
    const file = which(candidate);
    if (!file) continue;
    const name = basename(file)
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (name === "pwsh" || name === "powershell") {
      // UTF-8 out, so the Hub gets text rather than the console code page; no profile, so a
      // user's profile script can't change what a command means or stall on a prompt.
      return {
        file,
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`,
        ],
      };
    }
    if (name === "cmd") return { file, args: ["/d", "/s", "/c", command] };
    return { file, args: ["-c", command] };
  }
  return {
    code: "shell_not_found",
    message: requested
      ? "shell: the requested shell is not installed on this device"
      : "shell: no usable shell was found on this device",
  };
}

/**
 * The program and arguments for an interactive session (`terminal_open`, RA-19): the same
 * shell choice as {@link shellCommand}, started without `-c` and without the flags that make
 * a Windows shell non-interactive (`-NonInteractive` would break every prompt). POSIX gets
 * `-i`, so the shell reads the PTY and shows its prompt.
 */
export function interactiveShellCommand(
  requested: ShellName | undefined,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  which: (command: string) => string | undefined,
): ShellCommand | ErrorInfo {
  const windows = platform === "win32";
  const candidates: string[] = requested
    ? [requested]
    : windows
      ? ["pwsh", "powershell"]
      : posixCandidates(env);
  for (const candidate of candidates) {
    const file = which(candidate);
    if (!file) continue;
    const name = basename(file)
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (name === "pwsh" || name === "powershell") {
      return { file, args: ["-NoLogo", "-NoProfile"] };
    }
    if (name === "cmd") return { file, args: ["/d"] };
    return { file, args: ["-i"] };
  }
  return {
    code: "shell_not_found",
    message: requested
      ? "shell: the requested shell is not installed on this device"
      : "shell: no usable shell was found on this device",
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Keeps the first and last part of a long output, counting what fell in between. */
export class OutputBuffer {
  #head = "";
  #headFull = false;
  #tail = "";
  #dropped = 0;
  constructor(
    private readonly headMax: number,
    private readonly tailMax: number,
  ) {
    if (headMax <= 0) this.#headFull = true;
  }
  push(text: string): void {
    if (!this.#headFull && this.#head.length < this.headMax) {
      let room = this.headMax - this.#head.length;
      if (room < text.length) {
        if (
          room > 0 &&
          isHighSurrogate(text.charCodeAt(room - 1)) &&
          isLowSurrogate(text.charCodeAt(room))
        ) {
          room -= 1;
        }
        this.#headFull = true;
      }
      if (room > 0) {
        this.#head += text.slice(0, room);
        text = text.slice(room);
      }
      if (this.#head.length >= this.headMax) {
        this.#headFull = true;
      }
    }
    if (text === "") return;
    this.#tail += text;
    if (this.#tail.length > this.tailMax) {
      let cut = this.#tail.length - this.tailMax;
      if (
        cut > 0 &&
        cut < this.#tail.length &&
        isHighSurrogate(this.#tail.charCodeAt(cut - 1)) &&
        isLowSurrogate(this.#tail.charCodeAt(cut))
      ) {
        cut += 1;
      }
      this.#dropped += cut;
      this.#tail = this.#tail.slice(cut);
    }
  }
  get truncated(): boolean {
    return this.#dropped > 0;
  }
  toString(): string {
    if (this.#dropped === 0) return this.#head + this.#tail;
    return `${this.#head}\n[… ${this.#dropped} characters left out …]\n${this.#tail}`;
  }
}

export interface ChildEvents {
  on(event: "error", listener: () => void): void;
  on(
    event: "close" | "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
}

/** Ends `child` and everything it started. Shared with the coding-CLI tool (N-21). */
export function killTree(
  child: ChildProcess,
  windows: boolean,
  graceMs: number,
): () => void {
  const pid = child.pid;
  if (pid === undefined) return () => {};
  if (windows) {
    // No process groups on Windows; taskkill walks the tree from the shell down.
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return () => {};
  }
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig); // the negative pid is the whole group
    } catch {
      // Already gone.
    }
  };
  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), graceMs);
  timer.unref();
  return () => clearTimeout(timer);
}

export function registerShellTool(
  node: Node,
  options: ShellToolOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const source = options.env ?? process.env;
  const windows = platform === "win32";
  const which =
    options.which ?? ((command: string) => whichFor(command, source, windows));
  const killGraceMs = options.killGraceMs ?? 2000;
  const drainMs = options.drainMs ?? 250;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_SHELL_HEARTBEAT_MS;
  const proc = options.proc ?? SYSTEM_PROC;
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const maxSudoAttempts = options.maxSudoAttempts ?? MAX_SUDO_ATTEMPTS;
  const ttyExclusive = options.ttyExclusive ?? true;

  // OB-95: advertise `shell.sudo` only when this node can run a Linux PTY with a
  // controlling terminal (`setsid -c`) so `checkSudoPrompt` can verify foreground sudo.
  const canSudoPty =
    platform === "linux" &&
    typeof Bun !== "undefined" &&
    typeof Bun.Terminal === "function" &&
    which("setsid") !== undefined;
  if (canSudoPty && typeof node.advertiseFeature === "function") {
    node.advertiseFeature(NODE_FEATURE_SHELL_SUDO);
  }

  node.registerTool(shellTool, (args, ctx) =>
    runShell(args, ctx, {
      platform,
      home,
      source,
      which,
      killGraceMs,
      drainMs,
      heartbeatMs,
      proc,
      uid,
      maxSudoAttempts,
      ttyExclusive,
    }),
  );
}

interface RunDeps {
  platform: NodeJS.Platform;
  home: string;
  source: Readonly<Record<string, string | undefined>>;
  which: (command: string) => string | undefined;
  killGraceMs: number;
  drainMs: number;
  heartbeatMs: number;
  proc: ProcFs;
  uid: number;
  maxSudoAttempts: number;
  ttyExclusive: boolean;
}

function runShell(
  args: z.output<typeof shellTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
): Promise<ToolOutput> {
  const fail = (error: ErrorInfo): Promise<ToolOutput> =>
    Promise.resolve({ status: "error", output: "", error });
  const windows = deps.platform === "win32";

  const where = resolveToolPath(args.cwd ?? "~", {
    home: deps.home,
    platform: deps.platform,
    pid: process.pid,
    protectedPaths: [],
  });
  if (!where.ok) return fail(where.error);
  try {
    if (!statSync(where.path).isDirectory()) {
      return fail({ code: "not_a_directory", message: "cwd: not a directory" });
    }
  } catch {
    return fail({ code: "not_found", message: "cwd: no such directory" });
  }

  const cmd = shellCommand(
    args.command,
    args.shell,
    deps.platform,
    deps.source,
    deps.which,
  );
  if ("code" in cmd) return fail(cmd);

  // OB-95: only a host-mode Linux command that names `sudo`, sent with the run's sudo
  // password, gets a terminal; every other command takes the plain path below unchanged.
  const plan = sudoPlan(args, ctx, deps, cmd);
  if (plan !== undefined && "code" in plan) return fail(plan);
  let pty: SudoPty | undefined;
  if (plan !== undefined) {
    const opened = openSudoPty(args, ctx, deps, plan);
    if ("code" in opened) return fail(opened);
    pty = opened;
  }

  return new Promise((resolve) => {
    const output = new OutputBuffer(
      Math.floor(LIMITS.toolOutput / 4),
      Math.floor(LIMITS.toolOutput / 2),
    );
    let child: ChildProcess;
    try {
      child = pty
        ? spawn(pty.file, pty.args, {
            cwd: where.path,
            env: childEnv(deps.source, args.env ?? {}, deps.platform),
            // The PTY is only the controlling terminal: `setsid -c` takes it from fd 0,
            // the shell keeps a dup of fd 2 for job control, and the command's own first
            // words (`pty.args`) point 0 at /dev/null and 2 back at the stderr pipe (fd 3).
            stdio: [pty.slaveFd, "pipe", pty.slaveFd, "pipe"],
            // `setsid` makes it a session and group leader of its own; spawned detached it
            // would already lead a group and fork, and its exit code would be lost.
            detached: false,
            windowsHide: true,
          })
        : spawn(cmd.file, cmd.args, {
            cwd: where.path,
            env: childEnv(deps.source, args.env ?? {}, deps.platform),
            stdio: ["ignore", "pipe", "pipe"],
            // Its own process group on POSIX, so a kill reaches everything it started.
            detached: !windows,
            windowsHide: true,
          });
    } catch {
      pty?.close();
      resolve({
        status: "error",
        output: "",
        error: {
          code: "spawn_failed",
          message: "the shell could not be started",
        },
      });
      return;
    }
    const stderr = pty
      ? (child.stdio[3] as Readable | null | undefined)
      : child.stderr;

    let timedOut = false;
    let killed = false;
    let cancelKill: (() => void) | undefined;
    let hardSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (killed) return;
      killed = true;
      if (pty && child.pid !== undefined) {
        cancelKill = killSession(child.pid, deps.proc, deps.killGraceMs);
      } else {
        cancelKill = killTree(child, windows, deps.killGraceMs);
      }
      // Hard-settle fallback: if an unkillable child (such as a root sudo grandchild)
      // holds stdout/stderr open past killGraceMs, destroy pipes and settle cleanly.
      hardSettleTimer = setTimeout(() => {
        child.stdout?.destroy();
        stderr?.destroy();
        settle(null, "SIGKILL");
      }, deps.killGraceMs + deps.drainMs);
      hardSettleTimer.unref?.();
    };
    const effectiveTimeoutMs =
      args.timeoutMs ??
      (args.timeoutSeconds !== undefined
        ? args.timeoutSeconds * 1000
        : DEFAULT_SHELL_TIMEOUT_MS);
    const heartbeatMs = deps.heartbeatMs ?? DEFAULT_SHELL_HEARTBEAT_MS;
    let hadOutputSinceBeat = false;
    const heartbeat =
      heartbeatMs > 0
        ? setInterval(() => {
            if (settled || ctx.signal.aborted) return;
            if (!hadOutputSinceBeat) {
              ctx.progress("status", "running");
            }
            hadOutputSinceBeat = false;
          }, heartbeatMs)
        : undefined;
    heartbeat?.unref?.();
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, effectiveTimeoutMs);
    const onAbort = () => stop();
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    for (const [stream, readable] of [
      ["stdout", child.stdout],
      ["stderr", stderr],
    ] as const) {
      readable?.setEncoding("utf8");
      readable?.on("data", (text: string) => {
        hadOutputSinceBeat = true;
        if (pty) {
          pty.emit(stream, text, output);
          return;
        }
        output.push(text);
        ctx.progress(stream, text);
      });
    }
    if (pty && child.pid !== undefined) {
      pty.watch(child.pid, output, stop);
    }

    let settled = false;
    const finish = (result: ToolOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (heartbeat !== undefined) clearInterval(heartbeat);
      cancelKill?.();
      cancelKill = undefined;
      if (hardSettleTimer !== undefined) {
        clearTimeout(hardSettleTimer);
        hardSettleTimer = undefined;
      }
      if (exitDrainTimer !== undefined) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = undefined;
      }
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(pty ? pty.finish(result) : result);
    };
    // The installed @types/node leaves EventEmitter's methods off ChildProcess (its streams
    // keep theirs), so the two events this needs are named through a narrow local type.
    const events = child as unknown as ChildEvents;
    events.on("error", () => {
      pty?.flush(output);
      finish({
        status: "error",
        output: output.toString(),
        error: {
          code: "spawn_failed",
          message: "the shell could not be started",
        },
      });
    });
    // `close`, not `exit`: it waits for stdout and stderr to drain, so no output is lost.
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      pty?.flush(output);
      const text = output.toString();
      const truncated = output.truncated;
      if (ctx.signal.aborted) {
        // The node reports this as cancelled or timed out; just hand back what ran.
        finish({ status: "cancelled", output: text, truncated });
      } else if (timedOut) {
        finish({
          status: "timeout",
          output: text,
          truncated,
          error: {
            code: "timeout",
            message: `the command ran past ${effectiveTimeoutMs} ms and was stopped`,
          },
        });
      } else if (code === 0) {
        finish({ status: "ok", output: text, exitCode: 0, truncated });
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
    // Bun's `close` waits for stdout and stderr but not for an extra pipe: on the PTY path
    // stderr is fd 3, so wait for it to end too (the exit timer below still bounds this).
    const stderrDone =
      pty && stderr
        ? new Promise<void>((done) => {
            if (stderr.readableEnded || stderr.destroyed) return done();
            stderr.once("end", () => done());
            stderr.once("close", () => done());
            stderr.once("error", () => done());
          })
        : undefined;
    events.on("close", (code, signal) => {
      if (stderrDone) void stderrDone.then(() => settle(code, signal));
      else settle(code, signal);
    });
    // `close` waits for every holder of the pipes. A background job that kept stdout open
    // (`setsid server &`) would hold the call forever, past any timeout: once the shell
    // itself has exited, give the pipes a moment to drain and then let go of them.
    events.on("exit", (code, signal) => {
      exitDrainTimer = setTimeout(() => {
        child.stdout?.destroy();
        stderr?.destroy();
        settle(code, signal);
      }, deps.drainMs);
      exitDrainTimer.unref?.();
    });
  });
}

// ── OB-95: a command that names sudo, with the run's sudo password ──────────────

interface SudoPlan {
  setsid: string;
  shell: string;
  secret: string;
}

/**
 * Whether this call takes the sudo terminal path, and with which shell. Undefined: the
 * plain path. Only bash and sh qualify: they take the terminal for job control from an fd
 * they already hold, which `TIOCEXCL` allows; zsh opens it again by name and would run
 * without job control (so sudo would never be alone in the foreground).
 */
function sudoPlan(
  args: z.output<typeof shellTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
  cmd: ShellCommand,
): SudoPlan | ErrorInfo | undefined {
  if (
    ctx.sudoSecret === undefined ||
    ctx.sudoSecret === "" ||
    ctx.sandbox ||
    deps.platform !== "linux" ||
    !mentionsSudo(args.command) ||
    cmd.args[0] !== "-c" ||
    typeof Bun === "undefined" ||
    typeof Bun.Terminal !== "function"
  ) {
    return undefined;
  }
  const setsid = deps.which("setsid");
  if (setsid === undefined) return undefined;
  const name = basename(cmd.file);
  if (name === "bash" || name === "sh" || name === "dash") {
    return { setsid, shell: cmd.file, secret: ctx.sudoSecret };
  }
  if (args.shell !== undefined) {
    return {
      code: "sudo_needs_bash",
      message: `sudo with the run's password runs in bash or sh, not ${name}; run it again with shell: "bash"`,
    };
  }
  const fallback = deps.which("bash") ?? deps.which("sh");
  return fallback === undefined
    ? undefined
    : { setsid, shell: fallback, secret: ctx.sudoSecret };
}

/** The sudo half of one `shell` call: its terminal, its watcher, its masking, its report. */
interface SudoPty {
  readonly file: string;
  readonly args: string[];
  readonly slaveFd: number;
  /** Masks and records pipe output (stdout, stderr). */
  emit(stream: "stdout" | "stderr", text: string, output: OutputBuffer): void;
  /** Starts watching for sudo's prompt once the shell has a pid. */
  watch(leaderPid: number, output: OutputBuffer, kill: () => void): void;
  /** Writes out everything held back (masker tails, the terminal's last line). */
  flush(output: OutputBuffer): void;
  /** Adds the sudo report (and its error, if any) to the result; closes the terminal. */
  finish(result: ToolOutput): ToolOutput;
  close(): void;
}

function openSudoPty(
  args: z.output<typeof shellTool.params>,
  ctx: ToolContext,
  deps: RunDeps,
  plan: SudoPlan,
): SudoPty | ErrorInfo {
  const decoder = new TextDecoder();
  const maskers = {
    stdout: createSecretMasker(plan.secret),
    stderr: createSecretMasker(plan.secret),
    tty: createSecretMasker(plan.secret),
  };
  let out: OutputBuffer | undefined;
  /** The terminal's current, unfinished line: sudo's prompt until it is answered. */
  let ttyLine = "";
  let pendingCr = false;
  let swallowNewline = false;
  let watcher: SudoWatcher | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let entered = 0;
  let drop: "rejected" | "anomaly" | undefined;
  let override: ErrorInfo | undefined;

  const push = (
    stream: "stdout" | "stderr" | "tty",
    text: string,
    output: OutputBuffer,
  ) => {
    const safe = maskers[stream].push(text);
    if (safe === "") return;
    output.push(safe);
    ctx.progress(stream === "tty" ? "stderr" : stream, safe);
  };

  /** The terminal's text: whole lines go out as they finish; the last one waits. */
  const onTty = (raw: string) => {
    let text = raw;
    if (pendingCr) {
      pendingCr = false;
      if (!text.startsWith("\n")) text = `\r${text}`;
    }
    if (text.endsWith("\r")) {
      pendingCr = true;
      text = text.slice(0, -1);
    }
    text = text.replaceAll("\r\n", "\n");
    if (swallowNewline && text !== "") {
      swallowNewline = false;
      if (text.startsWith("\n")) text = text.slice(1);
    }
    ttyLine += text;
    const nl = ttyLine.lastIndexOf("\n");
    if (nl !== -1 && out) {
      push("tty", ttyLine.slice(0, nl + 1), out);
      ttyLine = ttyLine.slice(nl + 1);
    }
    watcher?.onChunk(raw);
  };

  let pty: Pty;
  try {
    pty = openPty({
      cols: 120,
      rows: 40,
      name: "xterm-256color",
      data(_term, bytes) {
        if (closed) return;
        const text = decoder.decode(bytes, { stream: true });
        if (text !== "") onTty(text);
      },
    });
  } catch {
    return {
      code: "sudo_unavailable",
      message: "this device couldn't open a terminal for sudo",
    };
  }
  const { terminal, slaveFd } = pty;
  if (slaveFd === undefined) {
    try {
      terminal.close();
    } catch {
      // Nothing to close.
    }
    return {
      code: "sudo_unavailable",
      message: "this device couldn't open a terminal for sudo",
    };
  }
  // Exclusive for the whole command: only setuid-root sudo (CAP_SYS_ADMIN) can open it, so
  // `ssh`, `git` or a reader elsewhere get EBUSY, as they'd get "no terminal" without one.
  if (deps.ttyExclusive) setExclusive(slaveFd, true);

  const close = () => {
    if (closed) return;
    closed = true;
    if (poll !== undefined) clearInterval(poll);
    watcher?.stop();
    try {
      terminal.close();
    } catch {
      // Already closed.
    }
  };

  const forgot =
    'BokyBot forgot this run\'s sudo password; if you still need sudo here, ask the user for it again with secret_request (use: { kind: "sudo", device })';

  return {
    file: plan.setsid,
    // `exec` first, on the command's own first line so line numbers stay the same.
    args: [
      "-c",
      plan.shell,
      "-m",
      "-c",
      `exec </dev/null 2>&3 3>&-; ${args.command}`,
    ],
    slaveFd,
    emit(stream, text, output) {
      out ??= output;
      if (!closed) push(stream, text, output);
    },
    watch(leaderPid, output, kill) {
      out ??= output;
      watcher = createSudoWatcher({
        platform: deps.platform,
        leaderPid,
        ctty: true,
        uid: deps.uid,
        pid: process.pid,
        proc: deps.proc,
        echo: () => {
          try {
            return (terminal.localFlags & TERMIOS_ECHO) !== 0;
          } catch {
            return true;
          }
        },
        write: (data) => terminal.write(data),
        secret: plan.secret,
        maxAttempts: deps.maxSudoAttempts,
        onEvent: (event) => {
          switch (event.kind) {
            case "entered":
              entered++;
              // The unfinished line was sudo's prompt; the newline it prints next goes too.
              ttyLine = "";
              swallowNewline = true;
              return;
            case "rejected":
              drop = "rejected";
              override = {
                code: "sudo_password_rejected",
                message: `${event.message}. ${forgot}.`,
              };
              return;
            case "anomaly":
              drop = "anomaly";
              override = {
                code: "sudo_anomaly",
                message: `${event.message}. ${forgot}.`,
              };
              // Stop immediately on any sudo anomaly — whether nothing was typed yet or an
              // outsideReader / delivery anomaly fired after typing.
              kill();
              return;
            case "pipeline":
              override = { code: "sudo_in_pipeline", message: event.message };
              kill();
              return;
          }
        },
      });
      poll = setInterval(() => watcher?.checkNow(), SUDO_POLL_MS);
      poll.unref?.();
    },
    flush(output) {
      if (pendingCr) {
        pendingCr = false;
        ttyLine += "\r";
      }
      if (ttyLine !== "") {
        push("tty", ttyLine, output);
        ttyLine = "";
      }
      for (const stream of ["stdout", "stderr", "tty"] as const) {
        const rest = maskers[stream].end();
        if (rest !== "") {
          output.push(rest);
          ctx.progress(stream === "tty" ? "stderr" : stream, rest);
        }
      }
    },
    finish(result) {
      close();
      const sudo = { entered, ...(drop ? { drop } : {}) };
      if (override && result.status !== "cancelled") {
        return { ...result, status: "error", error: override, sudo };
      }
      return { ...result, sudo };
    },
    close,
  };
}

/** How often a `shell` call with a sudo password looks for sudo's prompt. */
const SUDO_POLL_MS = 100;

/**
 * Ends every process in session `sid` (the sudo path's shell is its leader). With job
 * control on, background jobs run in process groups of their own, so the group kill
 * (`killTree`) alone would miss them; the session is what holds them all. A process that
 * left the session (its own `setsid`) is out of reach, as it is on the plain path.
 */
export function killSession(
  sid: number,
  proc: ProcFs,
  graceMs: number,
): () => void {
  const signal = (sig: NodeJS.Signals) => {
    for (const d of proc.list("/proc") ?? []) {
      if (!/^\d+$/.test(d)) continue;
      const text = proc.read(`/proc/${d}/stat`);
      const stat = text === null ? null : parseStat(text);
      if (stat?.session !== sid) continue;
      try {
        process.kill(stat.pid, sig);
      } catch {
        // Gone, or not ours to signal (a command sudo started runs as root).
      }
    }
    try {
      process.kill(-sid, sig);
    } catch {
      // Already gone.
    }
  };
  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), graceMs);
  timer.unref();
  return () => clearTimeout(timer);
}
