/**
 * Interactive terminal sessions on the node (RA-19).
 *
 * `shell` closes stdin and gives the child pipes, not a terminal, so anything interactive
 * fails: Claude Code's interface, `ssh`, a `sudo` prompt, an installer that asks questions,
 * `top`. A session here is a real PTY (`Bun.Terminal`) with a headless terminal emulator
 * (`@xterm/headless`) in front, so the bot reads the *rendered screen* — the same characters a
 * person would see — and writes keys the way a terminal sends them.
 *
 * The boundaries this file keeps:
 *
 * - **Whose session (RA-19).** A session is bound to the calling bot (`ctx.bot`, or one fixed
 *   key when a call names none). A call from another bot and an unknown id return the same
 *   `no_session` error, so an id is not an oracle for what exists.
 * - **Not in a sandbox (RA-19, INV-26).** A session runs as the device's own user on the host,
 *   never in the container, so every terminal tool refuses a confined call (`sandboxed`).
 *   The node's call manager refuses it first (`CONFINABLE_TOOLS`); this is the second check.
 * - **The environment (INV-24).** The child gets `shell/env.ts`'s allowlist and the call's own
 *   `env`, plus `TERM`/`COLORTERM`. The node's `BOKY_*` secrets never enter it.
 * - **Bounded.** At most 8 live sessions per node and 4 per bot (`too_many_sessions`); idle
 *   sessions die after 30 minutes, no session lives past 8 hours, and an exited session stays
 *   readable for 10 minutes. A session's PTY is closed as soon as its process ends: an
 *   unclosed `Bun.Terminal` keeps this process alive.
 * - **One operation at a time.** A send while another send is settling waits its turn.
 *
 * Output is redacted where every tool's output is (`calls.ts`'s `buildResult`, INV-07): nothing
 * here has to know about the node's token.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { type ErrorInfo, LIMITS, maskSecret } from "@bokybot/protocol";
import { Terminal as XtermTerminal } from "@xterm/headless";
import { whichFor } from "../device.ts";
import { resolveToolPath } from "../files/paths.ts";
import type { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import { childEnv } from "../shell/env.ts";
import {
  interactiveShellCommand,
  type ShellName,
  shellCommand,
} from "../shell/shell.ts";
import {
  type TerminalKey,
  terminalCloseTool,
  terminalOpenTool,
  terminalReadTool,
  terminalSendTool,
} from "./def.ts";
import { openPty, setExclusive } from "./pty.ts";
import {
  checkSudoPrompt,
  createSudoWatcher,
  enterSudoPassword,
  type ProcFs,
  type SudoCheck,
  type SudoEntry,
  type SudoProcessInfo,
  SYSTEM_PROC,
  sameSudo,
  stillWaiting,
  TERMIOS_ECHO,
} from "./sudo.ts";

export {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_READ_WAIT_MS,
  DEFAULT_TERMINAL_ROWS,
  DEFAULT_TERMINAL_SEND_WAIT_MS,
  MAX_SCROLLBACK_LINES,
  MAX_TERMINAL_COMMAND_CHARS,
  MAX_TERMINAL_KEYS,
  MAX_TERMINAL_TEXT_CHARS,
  TERMINAL_KEYS,
  TERMINAL_SHELL_NAMES,
  type TerminalKey,
  type TerminalShellName,
  terminalCloseTool,
  terminalOpenTool,
  terminalReadTool,
  terminalSendTool,
} from "./def.ts";
export { SYSTEM_PROC };

const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_MAX_SESSIONS_PER_BOT = 4;
/** Past this many exited sessions, the oldest is forgotten before its 10 minutes are up. */
const DEFAULT_MAX_RETAINED = 32;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_LIFETIME_MS = 8 * 60 * 60_000;
const DEFAULT_EXITED_RETENTION_MS = 10 * 60_000;
/** How long the screen must be quiet before a send/read calls it settled. */
const DEFAULT_SETTLE_MS = 300;
/** `terminal_open` has no `waitMs`; this bounds a command that never stops printing. */
const DEFAULT_OPEN_SETTLE_MS = 2000;
const DEFAULT_KILL_GRACE_MS = 2000;
/** Bytes the emulator keeps above the viewport (the most `scrollback` can ask for). */
const SCREEN_SCROLLBACK = 2000;
/** Characters allowed to queue for the emulator before a flooding program's output is dropped. */
const MAX_PENDING_CHARS = 4_000_000;
/** `ISIG` from termios: the line discipline would turn Ctrl-C into SIGINT. */
const ISIG = 0x0001;

type TimerHandle = ReturnType<typeof setTimeout>;

/** The clock and timers a test may replace (AGENTS.md §4: inject what a test controls). */
export interface TerminalTimers {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

const SYSTEM_TIMERS: TerminalTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

/** The part of `Bun.Subprocess` a session uses. Narrow, so the session type names no generics. */
interface PtyProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
}

interface Session {
  readonly id: string;
  /** `ctx.bot`, or one fixed key when the call names no bot. */
  readonly bot: string;
  readonly cols: number;
  readonly rows: number;
  readonly createdAt: number;
  lastUsedAt: number;
  exitedAt: number | undefined;
  exitCode: number | undefined;
  readonly screen: XtermTerminal;
  readonly decoder: TextDecoder;
  readonly proc: PtyProcess;
  /**
   * The process group to signal (RA-19). The leader's pid leads the group: `setsid -c`
   * makes it the session and group leader, and without `setsid` the child was spawned
   * `detached`, which also makes its pid the group. Kept here so a kill can still reach the
   * group after the leader exits and `proc` is gone.
   */
  readonly pgid: number;
  /**
   * The PTY is the child's controlling terminal (`setsid -c`), so the line discipline turns
   * Ctrl-C into SIGINT itself and `/dev/tty` opens (sudo's and ssh's password prompts).
   */
  readonly ctty: boolean;
  readonly terminal: Bun.Terminal;
  /**
   * Resolves once every byte received so far has been parsed by the emulator. `xterm`'s
   * `write` is asynchronous, so a render must await this or it reads a half-applied screen.
   */
  writes: Promise<void>;
  /** The PTY is closed: no more output or echo will arrive. */
  ptyClosed: boolean;
  /**
   * A kill has started (close, idle/lifetime expiry, or shutdown): SIGHUP went out and the
   * SIGKILL escalation is owed to the group, even if the leader exits first.
   */
  killing: boolean;
  killTimer: TimerHandle | undefined;
  /** Settle watchers: each is told about every chunk so it can restart its quiet window. */
  readonly quiet: Set<() => void>;
  /** OB-95: active run-scoped sudo watcher for the current `settle`, if any. */
  onChunk: ((text: string) => void) | undefined;
  /** OB-95: the PTY slave this process holds, for `TIOCEXCL` around an entry. */
  readonly slaveFd: number | undefined;
  /**
   * OB-95: the sudo processes (`pid:starttime`) the run's password was typed into, and
   * whether output came since: a sudo that asks again is never typed into twice, whichever
   * call is settling.
   */
  readonly sudoTyped: Map<string, boolean>;
  /** Serialises operations on this session (RA-19: a send waits for a settling send). */
  queue: Promise<unknown>;
  /** Characters queued for the emulator but not parsed yet; bounds a flooding program. */
  pendingChars: number;
  /** True once output was dropped because the emulator could not keep up. */
  droppedOutput: boolean;
}

export interface TerminalToolOptions {
  /** Default: the OS home directory. */
  home?: string;
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** Where the allowlist reads from. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Finds an executable. Default: a PATH walk over `env`. */
  which?: (command: string) => string | undefined;
  /** Live sessions per node. Default 8. */
  maxSessions?: number;
  /** Live sessions per bot. Default 4. */
  maxSessionsPerBot?: number;
  /** Exited sessions kept before the oldest is forgotten. Default 32. */
  maxRetained?: number;
  /** No send/read for this long kills the session. Default 30 minutes. */
  idleTimeoutMs?: number;
  /** No session lives longer than this. Default 8 hours. */
  lifetimeMs?: number;
  /** An exited session stays readable this long. Default 10 minutes. */
  exitedRetentionMs?: number;
  /** Quiet time that settles a send/read. Default 300 ms. */
  settleMs?: number;
  /** The ceiling on `terminal_open`'s first settle. Default 2 s. */
  openSettleMs?: number;
  /** SIGHUP to SIGKILL. Default 2 s. */
  killGraceMs?: number;
  /** Default: `Date.now`. */
  now?: () => number;
  /** Default: the system timers. */
  timers?: TerminalTimers;
  /** Session-id randomness. Default: 16 bytes from `crypto`. */
  randomBytes?: (size: number) => Uint8Array;
  /** OB-92: where the sudo check reads the process table. Default: the real `/proc`. */
  proc?: ProcFs;
  /** OB-92: this node's real uid, for the sudo check. Default: `process.getuid()`. */
  uid?: number;
}

/** What `registerTerminalTools` hands back so the node can stop every session on shutdown. */
export interface TerminalTools {
  closeAll(): void;
}

interface Runtime {
  readonly deps: Required<
    Omit<TerminalToolOptions, "env" | "which" | "randomBytes" | "proc" | "uid">
  > & {
    env: Readonly<Record<string, string | undefined>>;
    which: (command: string) => string | undefined;
    randomBytes: (size: number) => Uint8Array;
    proc: ProcFs;
    uid: number;
  };
  readonly sessions: Map<string, Session>;
  sweepTimer: TimerHandle | undefined;
  shuttingDown: boolean;
}

const noSession = (): ToolOutput => ({
  status: "error",
  output: "",
  error: { code: "no_session", message: "no such terminal session" },
});

const tooManySessions = (): ToolOutput => ({
  status: "error",
  output: "",
  error: {
    code: "too_many_sessions",
    message: "terminal session limit reached",
  },
});

const sandboxed = (): ToolOutput => ({
  status: "error",
  output: "",
  error: {
    code: "sandboxed",
    message:
      "terminal sessions run as the device user and are not offered in a sandboxed run",
  },
});

const fail = (error: ErrorInfo): ToolOutput => ({
  status: "error",
  output: "",
  error,
});

/** True where a PTY can exist and Bun exposes one. Windows has no `Bun.Terminal`. */
function ptySupported(platform: NodeJS.Platform): boolean {
  if (platform === "win32") return false;
  if (typeof Bun === "undefined") return false;
  return typeof Bun.Terminal === "function";
}

function resolveRuntime(options: TerminalToolOptions): Runtime {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  return {
    deps: {
      home: options.home ?? homedir(),
      platform,
      env,
      which:
        options.which ??
        ((command: string) => whichFor(command, env, platform === "win32")),
      maxSessions: options.maxSessions ?? DEFAULT_MAX_SESSIONS,
      maxSessionsPerBot:
        options.maxSessionsPerBot ?? DEFAULT_MAX_SESSIONS_PER_BOT,
      maxRetained: options.maxRetained ?? DEFAULT_MAX_RETAINED,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      lifetimeMs: options.lifetimeMs ?? DEFAULT_LIFETIME_MS,
      exitedRetentionMs:
        options.exitedRetentionMs ?? DEFAULT_EXITED_RETENTION_MS,
      settleMs: options.settleMs ?? DEFAULT_SETTLE_MS,
      openSettleMs: options.openSettleMs ?? DEFAULT_OPEN_SETTLE_MS,
      killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      now: options.now ?? Date.now,
      timers: options.timers ?? SYSTEM_TIMERS,
      randomBytes:
        options.randomBytes ??
        ((size: number) => crypto.getRandomValues(new Uint8Array(size))),
      proc: options.proc ?? SYSTEM_PROC,
      uid: options.uid ?? process.getuid?.() ?? -1,
    },
    sessions: new Map(),
    sweepTimer: undefined,
    shuttingDown: false,
  };
}

export function registerTerminalTools(
  node: Node,
  options: TerminalToolOptions = {},
): TerminalTools {
  const rt = resolveRuntime(options);
  const closeAll = (): void => {
    rt.shuttingDown = true;
    clearSweep(rt);
    const sessions = [...rt.sessions.values()];
    for (const session of sessions) {
      // Shutdown does not wait per session: SIGHUP all groups, one bounded grace, then
      // SIGKILL every group. A leader that exits first must not cancel the escalation, or
      // a grandchild that ignores SIGHUP outlives the node (RA-19).
      clearKillTimer(rt, session);
      signalGroup(session, "SIGHUP");
    }
    if (sessions.length > 0) sleepSync(Math.min(rt.deps.killGraceMs, 2000));
    for (const session of sessions) signalGroup(session, "SIGKILL");
    for (const session of sessions) closePty(session);
    rt.sessions.clear();
  };

  if (!ptySupported(rt.deps.platform)) {
    // Bun.Terminal is POSIX-only. A Windows node simply does not advertise these tools;
    // there is no fallback to pipes, because that is exactly what `shell` already offers.
    return { closeAll };
  }

  node.registerTool(terminalOpenTool, (args, ctx) =>
    openSession(rt, args, ctx),
  );
  node.registerTool(terminalSendTool, (args, ctx) =>
    sendToSession(rt, args, ctx),
  );
  node.registerTool(terminalReadTool, (args, ctx) =>
    readSession(rt, args, ctx),
  );
  node.registerTool(terminalCloseTool, (args, ctx) =>
    closeSession(rt, args, ctx),
  );
  // OB-92: the secure card's password. Not a tool: only the Hub sends it, for a card the
  // user answered, and the model is never offered it.
  node.onHubRequest("terminal.secret", (params) => terminalSecret(rt, params));

  return { closeAll };
}

// ── OB-92: a password from the secure card ──────────────────────────────────────

type TerminalSecretParams =
  | { op: "probe"; session: string; bot?: string | undefined }
  | {
      op: "enter";
      session: string;
      bot?: string | undefined;
      expect: { pid: number; startTime: string; cmdline: string[] };
      secret: string;
    };

/** `ECHO` in the session's terminal, read live; unreadable reads as on (fail closed). */
function echoOf(session: Session): boolean {
  try {
    return (session.terminal.localFlags & TERMIOS_ECHO) !== 0;
  } catch {
    return true;
  }
}

/** The sudo check for one live session: its leader, its controlling terminal, its echo. */
function checkSession(rt: Runtime, session: Session): SudoCheck {
  return checkSudoPrompt({
    platform: rt.deps.platform,
    leaderPid: session.pgid,
    ctty: session.ctty,
    echo: echoOf(session),
    uid: rt.deps.uid,
    pid: process.pid,
    proc: rt.deps.proc,
  });
}

/** OB-95: what one settle did with the run's sudo password. */
interface RunSudoReport {
  entered: number;
  drop?: "rejected" | "anomaly";
  error?: ErrorInfo;
}

/**
 * OB-95: while a `terminal_open`/`terminal_send`/`terminal_read` call from a run holding
 * a sudo credential is settling, auto-type the password if `checkSudoPrompt` passes: at
 * most once per settle and never twice into one sudo, with the PTY exclusive (`TIOCEXCL`)
 * from the check until the settle ends.
 */
async function withRunSudo<T>(
  rt: Runtime,
  session: Session,
  secret: string | undefined,
  work: () => Promise<T>,
): Promise<{ value: T; report: RunSudoReport | undefined }> {
  if (secret === undefined) return { value: await work(), report: undefined };
  const report: RunSudoReport = { entered: 0 };
  const forgot =
    'BokyBot forgot this run\'s sudo password; if you still need sudo here, ask the user for it again with secret_request (use: { kind: "sudo", device })';
  const watcher = createSudoWatcher({
    platform: rt.deps.platform,
    leaderPid: session.pgid,
    ctty: session.ctty,
    uid: rt.deps.uid,
    pid: process.pid,
    proc: rt.deps.proc,
    echo: () => echoOf(session),
    write: (data) => session.terminal.write(data),
    secret,
    typed: session.sudoTyped,
    exclusive: (on) => {
      setExclusive(session.slaveFd, on);
    },
    onEvent: (event) => {
      if (event.kind === "entered") {
        report.entered++;
      } else if (event.kind === "rejected" || event.kind === "anomaly") {
        report.drop = event.kind;
        report.error = {
          code:
            event.kind === "rejected"
              ? "sudo_password_rejected"
              : "sudo_anomaly",
          message: `${event.message}. ${forgot}.`,
        };
      }
      // `pipeline`: nothing is typed and the session stays as it is; the bot reads the
      // prompt on the screen.
    },
  });
  session.onChunk = (chunk) => {
    watcher.onChunk(chunk);
  };
  watcher.checkNow();
  // Catch a prompt printed before `onChunk` was attached (or a process that flips ECHO
  // off after writing its prompt without emitting another chunk). Fast path skips `/proc`
  // whenever ECHO is on.
  const poll = setInterval(() => {
    watcher.checkNow();
  }, 50);
  poll.unref?.();
  try {
    return { value: await work(), report };
  } finally {
    clearInterval(poll);
    watcher.stop();
    session.onChunk = undefined;
  }
}

/**
 * OB-95: masks the run's sudo password in a terminal result (the render included: case
 * and line wraps don't hide it) and adds what the settle did with it.
 */
function scrubOutput(
  out: ToolOutput,
  secret: string | undefined,
  report: RunSudoReport | undefined,
): ToolOutput {
  if (secret === undefined) return out;
  const error = report?.error ?? out.error;
  return {
    ...out,
    ...(report?.error ? { status: "error" as const } : {}),
    output: maskSecret(out.output, secret),
    ...(error
      ? { error: { ...error, message: maskSecret(error.message, secret) } }
      : {}),
    ...(report
      ? {
          sudo: {
            entered: report.entered,
            ...(report.drop ? { drop: report.drop } : {}),
          },
        }
      : {}),
  };
}

type SecretAnswer =
  | { ok: true; sudo: SudoProcessInfo }
  | Exclude<SudoCheck, { ok: true }>
  | Exclude<SudoEntry, { ok: true }>
  | { ok: false; code: "no_session"; message: string };

function terminalSecret(
  rt: Runtime,
  params: TerminalSecretParams,
): Promise<SecretAnswer> {
  sweep(rt);
  const missing = {
    ok: false as const,
    code: "no_session" as const,
    message: "no such terminal session",
  };
  // RA-19: the same bot binding as every terminal tool, and the same answer for another
  // bot's session as for a missing one.
  const session = findSession(rt, params.session, params.bot);
  if (!session) return Promise.resolve(missing);
  // Queued behind any send still settling, so nothing the bot typed lands after the value.
  return serial(session, async (): Promise<SecretAnswer> => {
    if (
      rt.sessions.get(session.id) !== session ||
      session.exitedAt !== undefined
    ) {
      return missing;
    }
    // Nothing between this check and the write yields: the program that reads next is the
    // one just checked, as far as user space can know.
    const found = checkSession(rt, session);
    if (!found.ok) return found;
    // The wire answer names the sudo only; the group stays here.
    if (params.op === "probe") return { ok: true, sudo: found.sudo };
    if (!sameSudo(found.sudo, params.expect)) {
      return {
        ok: false,
        code: "not_at_sudo_prompt",
        message:
          "the sudo waiting now is not the one the card named (it ended, or another started)",
      };
    }
    const recheck = (echo: boolean | undefined) =>
      stillWaiting({
        proc: rt.deps.proc,
        leaderPid: session.pgid,
        found,
        echo,
      });
    let entry: SudoEntry;
    try {
      entry = enterSudoPassword({
        found,
        before: () => recheck(echoOf(session)),
        after: () => recheck(undefined),
        write: (data) => session.terminal.write(data),
        secret: params.secret,
      });
    } catch {
      // The PTY closed under the check: nothing was written.
      return missing;
    }
    session.lastUsedAt = rt.deps.now();
    return entry;
  });
}

// ── Opening ─────────────────────────────────────────────────────────────────────

async function openSession(
  rt: Runtime,
  args: {
    command?: string | undefined;
    cwd?: string | undefined;
    shell?: ShellName | undefined;
    env?: Record<string, string> | undefined;
    cols: number;
    rows: number;
  },
  ctx: ToolContext,
): Promise<ToolOutput> {
  if (ctx.sandbox) return sandboxed();
  const deps = rt.deps;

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

  // The same shell selection as `shell`, but interactive (no `-NonInteractive`, `-i` when
  // there is no command line) so a prompt is possible (RA-19).
  const cmd =
    args.command === undefined
      ? interactiveShellCommand(args.shell, deps.platform, deps.env, deps.which)
      : shellCommand(
          args.command,
          args.shell,
          deps.platform,
          deps.env,
          deps.which,
        );
  if ("code" in cmd) return fail(cmd);

  const bot = ctx.bot ?? "none";
  sweep(rt);
  const live = [...rt.sessions.values()].filter(
    (session) => session.exitedAt === undefined,
  );
  if (
    live.length >= deps.maxSessions ||
    live.filter((session) => session.bot === bot).length >=
      deps.maxSessionsPerBot
  ) {
    return tooManySessions();
  }

  const childEnvironment = {
    ...childEnv(deps.env, args.env ?? {}, deps.platform),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };

  const screen = new XtermTerminal({
    cols: args.cols,
    rows: args.rows,
    scrollback: SCREEN_SCROLLBACK,
    allowProposedApi: true,
  });
  let session: Session | undefined;
  const { terminal, slaveFd } = openPty({
    cols: args.cols,
    rows: args.rows,
    name: "xterm-256color",
    data(_terminal, bytes) {
      if (session) feed(session, bytes);
    },
    exit() {
      // The PTY is at EOF: closing the master here is what lets this process exit.
      if (!session) return;
      session.ptyClosed = true;
      // A pending SIGKILL still owes the group: the leader exiting is exactly the case a
      // grandchild that ignored SIGHUP would otherwise survive (RA-19).
      flushDecoder(session);
      notifyOutput(session);
    },
  });

  // Bun gives the child the PTY but not as its controlling terminal (no TIOCSCTTY), so
  // `/dev/tty` fails and sudo or ssh can't ask for a password. util-linux's `setsid -c`
  // makes a new session with the PTY as its terminal; it execs in place when it isn't a
  // group leader (so not `detached`), keeping the pid, which leads the new process group.
  const setsid = deps.platform === "linux" ? deps.which("setsid") : undefined;
  let proc: PtyProcess;
  try {
    proc = Bun.spawn(
      setsid ? [setsid, "-c", cmd.file, ...cmd.args] : [cmd.file, ...cmd.args],
      {
        cwd: where.path,
        env: childEnvironment,
        terminal,
        detached: !setsid,
      },
    );
  } catch {
    // An unclosed Bun.Terminal keeps this process alive, even when no child started.
    try {
      terminal.close();
    } catch {
      // Nothing to close.
    }
    return fail({
      code: "spawn_failed",
      message: "the terminal could not be started",
    });
  }

  const now = deps.now();
  const created: Session = {
    id: newSessionId(rt),
    bot,
    cols: args.cols,
    rows: args.rows,
    createdAt: now,
    lastUsedAt: now,
    exitedAt: undefined,
    exitCode: undefined,
    screen,
    decoder: new TextDecoder(),
    proc,
    pgid: proc.pid,
    ctty: setsid !== undefined,
    terminal,
    writes: Promise.resolve(),
    ptyClosed: false,
    killing: false,
    killTimer: undefined,
    quiet: new Set(),
    onChunk: undefined,
    slaveFd,
    sudoTyped: new Map(),
    queue: Promise.resolve(),
    pendingChars: 0,
    droppedOutput: false,
  };
  session = created;
  rt.sessions.set(created.id, created);
  void proc.exited.then(
    (code) => exited(rt, created, code),
    () => exited(rt, created, undefined),
  );
  scheduleSweep(rt);

  const { report } = await withRunSudo(rt, created, ctx.sudoSecret, () =>
    settle(rt, created, deps.openSettleMs, ctx.signal),
  );
  const rendered = await render(created, 0);
  return scrubOutput(okOutput(rendered, created), ctx.sudoSecret, report);
}

// ── Sending, reading, closing ───────────────────────────────────────────────────

function sendToSession(
  rt: Runtime,
  args: {
    session: string;
    text?: string | undefined;
    keys?: readonly TerminalKey[] | undefined;
    waitMs: number;
  },
  ctx: ToolContext,
): Promise<ToolOutput> {
  if (ctx.sandbox) return Promise.resolve(sandboxed());
  sweep(rt);
  const session = findSession(rt, args.session, ctx.bot);
  if (!session) return Promise.resolve(noSession());
  return serialAbortable(
    session,
    ctx.signal,
    async () => {
      // A call cancelled while it waited for the queue writes nothing (RA-19): the bytes
      // would run after the caller gave up.
      if (ctx.signal.aborted) return screenOnly(session);
      if (rt.sessions.get(session.id) !== session) return noSession();
      if (session.exitedAt !== undefined) {
        const rendered = await render(session, 0);
        return {
          status: "error",
          output: rendered.text,
          ...(rendered.truncated || session.droppedOutput
            ? { truncated: true }
            : {}),
          error: {
            code: "exited",
            message: `the terminal session has exited${
              session.exitCode === undefined
                ? ""
                : ` with code ${session.exitCode}`
            }`,
          },
        };
      }
      session.lastUsedAt = rt.deps.now();
      if (args.text !== undefined) writePty(session, args.text);
      for (const key of args.keys ?? []) sendKey(session, key);
      const { report } = await withRunSudo(rt, session, ctx.sudoSecret, () =>
        settle(rt, session, args.waitMs, ctx.signal),
      );
      const rendered = await render(session, 0);
      return scrubOutput(okOutput(rendered, session), ctx.sudoSecret, report);
    },
    () => screenOnly(session),
  );
}

function readSession(
  rt: Runtime,
  args: { session: string; waitMs: number; scrollback: number },
  ctx: ToolContext,
): Promise<ToolOutput> {
  if (ctx.sandbox) return Promise.resolve(sandboxed());
  sweep(rt);
  const session = findSession(rt, args.session, ctx.bot);
  if (!session) return Promise.resolve(noSession());
  return serialAbortable(
    session,
    ctx.signal,
    async () => {
      if (ctx.signal.aborted) return screenOnly(session);
      if (rt.sessions.get(session.id) !== session) return noSession();
      session.lastUsedAt = rt.deps.now();
      const { report } = await withRunSudo(rt, session, ctx.sudoSecret, () =>
        settle(rt, session, args.waitMs, ctx.signal),
      );
      const rendered = await render(
        session,
        Math.max(0, Math.min(args.scrollback, SCREEN_SCROLLBACK)),
      );
      return scrubOutput(okOutput(rendered, session), ctx.sudoSecret, report);
    },
    () => screenOnly(session),
  );
}

function closeSession(
  rt: Runtime,
  args: { session: string },
  ctx: ToolContext,
): Promise<ToolOutput> {
  if (ctx.sandbox) return Promise.resolve(sandboxed());
  sweep(rt);
  const session = findSession(rt, args.session, ctx.bot);
  if (!session) return Promise.resolve(noSession());
  return serial(session, async () => {
    if (rt.sessions.get(session.id) !== session) return noSession();
    if (session.exitedAt === undefined) {
      requestKill(rt, session);
      await waitForExit(rt, session, rt.deps.killGraceMs + 250);
    }
    if (session.exitedAt === undefined) {
      // SIGHUP and the grace's SIGKILL both missed (e.g. the group was already orphaned):
      // never leave a caller thinking a closed session stopped.
      signalGroup(session, "SIGKILL");
      await waitForExit(rt, session, 250);
    }
    const rendered = await render(session, 0);
    forget(rt, session);
    scheduleSweep(rt);
    return okOutput(rendered, session);
  });
}

// ── Session mechanics ───────────────────────────────────────────────────────────

function findSession(
  rt: Runtime,
  id: string,
  bot: string | undefined,
): Session | undefined {
  const session = rt.sessions.get(id);
  // Another bot's session and an unknown id are the same answer (RA-19): no oracle.
  if (!session || session.bot !== (bot ?? "none")) return undefined;
  return session;
}

function newSessionId(rt: Runtime): string {
  for (;;) {
    const id = `term_${base32(rt.deps.randomBytes(16))}`;
    if (!rt.sessions.has(id)) return id;
  }
}

/** Lowercase base32 (RFC 4648 alphabet, no padding): 16 bytes give exactly 26 characters. */
function base32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31] as string;
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31] as string;
  return out;
}

function serial<T>(session: Session, work: () => Promise<T>): Promise<T> {
  const run = session.queue.then(work, work);
  session.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Runs `work` once the session is free, and returns as soon as the call is aborted even
 * while it is still waiting for the queue (RA-19). The queued work runs later and checks
 * the signal itself, so a cancelled send writes nothing.
 */
function serialAbortable<T>(
  session: Session,
  signal: AbortSignal,
  work: () => Promise<T>,
  onAbort: () => Promise<T>,
): Promise<T> {
  const run = serial(session, () => (signal.aborted ? onAbort() : work()));
  return abortable(run, signal, onAbort);
}

/** Races a queued operation with the call's abort; `onAbort` answers the cancelled call. */
function abortable<T>(
  run: Promise<T>,
  signal: AbortSignal,
  onAbort: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) return onAbort();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", aborted);
      settle();
    };
    const aborted = () => {
      void onAbort().then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    };
    signal.addEventListener("abort", aborted, { once: true });
    run.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}
/** The screen as it is now, with nothing written: how a cancelled call returns (RA-19). */
async function screenOnly(session: Session): Promise<ToolOutput> {
  const rendered = await render(session, 0);
  return okOutput(rendered, session);
}

function feed(session: Session, bytes: Uint8Array): void {
  if (session.ptyClosed) return;
  const text = session.decoder.decode(bytes, { stream: true });
  if (text !== "") {
    queueWrite(session, text);
    session.onChunk?.(text);
  }
  notifyOutput(session);
}

function flushDecoder(session: Session): void {
  const rest = session.decoder.decode();
  if (rest !== "") queueWrite(session, rest);
}

function queueWrite(session: Session, text: string): void {
  if (session.pendingChars >= MAX_PENDING_CHARS) {
    // `yes` cannot run the node out of memory: the screen shows what the emulator kept up with.
    session.droppedOutput = true;
    return;
  }
  session.pendingChars += text.length;
  const done = (): void => {
    session.pendingChars = Math.max(0, session.pendingChars - text.length);
  };
  session.writes = session.writes
    .then(
      () =>
        new Promise<void>((resolve) => {
          session.screen.write(text, resolve);
        }),
    )
    .then(done, done);
}

function notifyOutput(session: Session): void {
  for (const listener of [...session.quiet]) listener();
}

/** Applies the xterm byte sequences for a named key (RA-19). */
function sendKey(session: Session, key: TerminalKey): void {
  // Ctrl-C is not a byte a cooked terminal delivers: the line discipline turns it into SIGINT
  // for the foreground group. Without a controlling terminal (no `setsid` on this system)
  // that conversion never happens; emulate it while the child is cooked, and deliver the
  // byte when the child switched the terminal to raw mode (vim, a REPL).
  if (
    key === "ctrl+c" &&
    !session.ctty &&
    (session.terminal.localFlags & ISIG) !== 0
  ) {
    try {
      process.kill(-session.pgid, "SIGINT");
    } catch {
      // Already gone.
    }
    return;
  }
  const sequence = KEY_SEQUENCES[key];
  if (sequence !== undefined) writePty(session, sequence);
}

/** Writes to the PTY; a session whose process ended between the check and the write is fine. */
function writePty(session: Session, data: string): void {
  try {
    session.terminal.write(data);
  } catch {
    // The PTY closed under us (the process exited); the next render says so.
  }
}

const KEY_SEQUENCES: Readonly<Record<TerminalKey, string>> = {
  enter: "\r",
  tab: "\t",
  escape: "\x1b",
  backspace: "\x7f",
  delete: "\x1b[3~",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  "ctrl+a": "\x01",
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+e": "\x05",
  "ctrl+l": "\x0c",
  "ctrl+r": "\x12",
  "ctrl+u": "\x15",
  "ctrl+w": "\x17",
  "ctrl+z": "\x1a",
  f1: "\x1bOP",
  f2: "\x1bOQ",
  f3: "\x1bOR",
  f4: "\x1bOS",
  f5: "\x1b[15~",
  f6: "\x1b[17~",
  f7: "\x1b[18~",
  f8: "\x1b[19~",
  f9: "\x1b[20~",
  f10: "\x1b[21~",
  f11: "\x1b[23~",
  f12: "\x1b[24~",
};

/**
 * Waits for the screen to settle: quiet for `settleMs`, the process exits, `waitMs` elapses,
 * or the call is aborted (RA-19: an abort stops the wait, never the session).
 */
function settle(
  rt: Runtime,
  session: Session,
  waitMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (session.exitedAt !== undefined || waitMs <= 0) return Promise.resolve();
  const deps = rt.deps;
  return new Promise((resolve) => {
    let quietTimer: TimerHandle | undefined;
    let capTimer: TimerHandle | undefined;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (quietTimer !== undefined) deps.timers.clearTimeout(quietTimer);
      if (capTimer !== undefined) deps.timers.clearTimeout(capTimer);
      session.quiet.delete(onOutput);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const onOutput = () => {
      if (done) return;
      // The process ending is the strongest settle signal; the quiet window is only for a
      // program that is still there (RA-19).
      if (session.exitedAt !== undefined) {
        finish();
        return;
      }
      if (quietTimer !== undefined) deps.timers.clearTimeout(quietTimer);
      quietTimer = deps.timers.setTimeout(finish, deps.settleMs);
    };
    session.quiet.add(onOutput);
    // The quiet window starts now, as RA-19 defines it: a command that never speaks settles
    // after 300 ms, not only when it exits.
    onOutput();
    capTimer = deps.timers.setTimeout(finish, waitMs);
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}

function waitForExit(rt: Runtime, session: Session, ms: number): Promise<void> {
  if (session.exitedAt !== undefined) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      rt.deps.timers.clearTimeout(timer);
      resolve();
    };
    const timer = rt.deps.timers.setTimeout(finish, ms);
    void session.proc.exited.then(finish);
  });
}

// ── Lifecycle ───────────────────────────────────────────────────────────────────

function exited(rt: Runtime, session: Session, code: number | undefined): void {
  session.exitCode = code;
  session.exitedAt = rt.deps.now();
  // `killing` and the kill timer stay: the SIGKILL that ends the group is still owed even
  // though the leader is gone (RA-19). `forget` does not cancel it either.
  closePty(session);
  notifyOutput(session);
  scheduleSweep(rt);
}

function clearSweep(rt: Runtime): void {
  if (rt.sweepTimer === undefined) return;
  rt.deps.timers.clearTimeout(rt.sweepTimer);
  rt.sweepTimer = undefined;
}

function scheduleSweep(rt: Runtime): void {
  if (rt.shuttingDown || rt.sweepTimer !== undefined) return;
  if (rt.sessions.size === 0) return;
  const now = rt.deps.now();
  let next = Number.POSITIVE_INFINITY;
  for (const session of rt.sessions.values()) {
    // A live session being killed needs no expiry timer; an exited one still needs its
    // retention timer, though the group's SIGKILL may be in flight.
    if (session.killing && session.exitedAt === undefined) continue;
    next =
      session.exitedAt !== undefined
        ? Math.min(next, session.exitedAt + rt.deps.exitedRetentionMs)
        : Math.min(
            next,
            session.lastUsedAt + rt.deps.idleTimeoutMs,
            session.createdAt + rt.deps.lifetimeMs,
          );
  }
  if (!Number.isFinite(next)) return;
  rt.sweepTimer = rt.deps.timers.setTimeout(
    () => {
      rt.sweepTimer = undefined;
      sweep(rt);
    },
    Math.max(0, next - now),
  );
  rt.sweepTimer.unref?.();
}

function sweep(rt: Runtime): void {
  if (rt.shuttingDown) return;
  const now = rt.deps.now();
  for (const session of [...rt.sessions.values()]) {
    if (session.exitedAt !== undefined) continue;
    if (
      now - session.lastUsedAt >= rt.deps.idleTimeoutMs ||
      now - session.createdAt >= rt.deps.lifetimeMs
    ) {
      // Idle is a kill, not a forget: the screen stays readable for the exited window.
      requestKill(rt, session);
    }
  }
  forgetExpired(rt);
  pruneRetained(rt);
  scheduleSweep(rt);
}

function forgetExpired(rt: Runtime): void {
  const now = rt.deps.now();
  for (const session of [...rt.sessions.values()]) {
    if (
      session.exitedAt !== undefined &&
      now - session.exitedAt >= rt.deps.exitedRetentionMs
    ) {
      forget(rt, session);
    }
  }
}

function pruneRetained(rt: Runtime): void {
  const exited = [...rt.sessions.values()]
    .filter((session) => session.exitedAt !== undefined)
    .sort((a, b) => (a.exitedAt ?? 0) - (b.exitedAt ?? 0));
  while (exited.length > rt.deps.maxRetained) {
    const oldest = exited.shift();
    if (!oldest) break;
    forget(rt, oldest);
  }
}

function forget(rt: Runtime, session: Session): void {
  rt.sessions.delete(session.id);
  // Deliberately not clearKillTimer: a kill that started still owes the group its SIGKILL
  // after the grace, even when the session was forgotten (close) in the meantime (RA-19).
  closePty(session);
}

function requestKill(rt: Runtime, session: Session): void {
  if (session.exitedAt !== undefined || session.killing) return;
  session.killing = true;
  signalGroup(session, "SIGHUP");
  session.killTimer = rt.deps.timers.setTimeout(() => {
    session.killTimer = undefined;
    // Always SIGKILL the whole group, leader or no leader: SIGHUP may have left a
    // grandchild that ignores it running (RA-19).
    signalGroup(session, "SIGKILL");
  }, rt.deps.killGraceMs);
  session.killTimer.unref?.();
  scheduleSweep(rt);
}

function clearKillTimer(rt: Runtime, session: Session): void {
  if (session.killTimer === undefined) return;
  rt.deps.timers.clearTimeout(session.killTimer);
  session.killTimer = undefined;
}

function closePty(session: Session): void {
  if (session.ptyClosed) return;
  session.ptyClosed = true;
  // An unclosed Bun.Terminal keeps this process alive (RA-19).
  try {
    session.terminal.close();
  } catch {
    // Already closed by the PTY's own exit.
  }
}

function signalGroup(session: Session, signal: NodeJS.Signals): void {
  try {
    // The child was spawned `detached` (or `setsid -c` made it a session leader), so its
    // pid is the process group: the shell and everything it started (a coding CLI, `ssh`,
    // a grandchild) go together. `pgid` outlives the leader's exit (RA-19).
    process.kill(-session.pgid, signal);
  } catch {
    // Already gone.
  }
}

/**
 * Blocks this thread for `ms`, for `closeAll` (RA-19). The node is stopping and `closeAll`
 * is synchronous, so a bounded block is how a shutdown still gives SIGHUP its grace before
 * the SIGKILL that a grandchild ignoring SIGHUP needs.
 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ── Rendering ───────────────────────────────────────────────────────────────────

interface Rendered {
  text: string;
  truncated: boolean;
}

async function render(session: Session, scrollback: number): Promise<Rendered> {
  await session.writes;
  const buffer = session.screen.buffer.active;
  const start = Math.max(0, buffer.viewportY - scrollback);
  const end = buffer.viewportY + session.rows;
  const lines: string[] = [];
  for (let row = start; row < end; row++) {
    lines.push(cleanLine(buffer.getLine(row)?.translateToString(true) ?? ""));
  }
  // Trailing empty rows are not content; a screen of `cat` output should not end in 30 blanks.
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();

  const state =
    session.exitedAt === undefined
      ? "running"
      : `exited (code ${session.exitCode ?? "?"})`;
  const header = `[terminal ${session.id} · ${state} · ${session.cols}x${session.rows} · cursor row ${buffer.cursorY} col ${buffer.cursorX}]`;
  let body = lines.join("\n");
  let truncated = false;
  if (header.length + 1 + body.length > LIMITS.toolOutput) {
    // Keep the newest lines: the screen's tail is what the bot needs to see next.
    const room = Math.max(0, LIMITS.toolOutput - header.length - 1 - 64);
    let cut = Math.max(0, body.length - room);
    const newline = body.indexOf("\n", cut);
    cut = newline === -1 ? body.length : newline + 1;
    const dropped = body.slice(0, cut).split("\n").length - 1;
    body = `[… ${dropped} lines left out …]\n${body.slice(cut)}`;
    truncated = true;
  }
  return { text: `${header}\n${body}`, truncated };
}

/** Control characters that survived the emulator; a rendered screen is text, never codes. */
function cleanLine(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // Keep printable text: drop C0 (except a newline) and DEL/C1, which have no visible glyph.
    if (
      code === 0x0a ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      out += char;
    }
  }
  return out;
}

function okOutput(rendered: Rendered, session: Session): ToolOutput {
  const truncated = rendered.truncated || session.droppedOutput;
  return {
    status: "ok",
    output: rendered.text,
    ...(truncated ? { truncated: true } : {}),
    ...(session.exitedAt !== undefined && session.exitCode !== undefined
      ? { exitCode: session.exitCode }
      : {}),
  };
}
