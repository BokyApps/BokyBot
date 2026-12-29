/**
 * OB-92: is this terminal's foreground program really `sudo`, waiting for its password, and
 * is it the only thing that will read what is typed next?
 *
 * The node is the trusted consumer of a password typed on the secure card: the Hub sees only
 * the screen, which any program can draw (`read -p '[sudo] password for sarel: '`). This
 * check reads the kernel's own view in `/proc` and is made in the same turn as the write,
 * so no await sits between them. All of it must hold:
 *
 * 1. **Our session.** The session leader's `stat` names this PTY (`tty_nr`) and its
 *    foreground process group (`tpgid`). Only with a controlling terminal (`setsid -c`);
 *    without one there is no foreground group to trust.
 * 2. **One process in the foreground**, in our session, on our PTY, named `sudo`, asleep
 *    (not stopped, not a zombie) and with no children: sudo asks before it forks the
 *    command, so a sudo that is relaying keystrokes to a command it already started (the
 *    `use_pty` relay of a cached sudo) has a child and is refused.
 * 3. **Setuid root, started by us:** real uid this node's user, effective uid 0. Only a
 *    root-installed setuid binary produces that pair; a script named `sudo` runs as the user
 *    and fails here, and so does a command that sudo already started (real uid 0).
 *    An unprivileged node can't read `/proc/<pid>/exe` of a setuid process (EACCES, by
 *    design of the kernel), so the binary itself is not compared; its `argv[0]` must end in
 *    `sudo` as well as its `comm`. What remains (an accepted residual, decisions.md OB-92)
 *    is that a symlink named `sudo` to another setuid-root program (su, passwd) would pass:
 *    such a program is root's, reads the value with echo off and does not hand it back.
 * 4. **Echo off** on the terminal (`ECHO` in the line discipline's local flags, read live
 *    from the PTY): what is typed is not drawn on the screen the bot reads.
 * 5. **No other reader.** No process outside the session holds the PTY open. A program of
 *    the user's in another session could open `/dev/pts/N` and read the next line before
 *    sudo does; within the session the kernel stops a background reader (SIGTTIN or EIO),
 *    and the foreground is sudo alone. A process outside the session whose open files the
 *    node can't list is refused if any of its uids (real, effective, saved, fs) is this
 *    node's: a program of the user's that made itself non-dumpable hides its fds this way
 *    (Sol's re-review of #556). Only a process of another user entirely is let pass, and
 *    that user can't open this user's terminal. `/proc` mounted with `hidepid` would hide
 *    such a process from the listing itself, so the check refuses to run there.
 * 6. **The whole command line, untruncated:** at most `MAX_SUDO_ARGS` arguments of at most
 *    `MAX_SUDO_ARG_CHARS` each. A longer one is refused, never clipped: the card shows,
 *    and submit compares, exactly what sudo was started with.
 *
 * `enterSudoPassword` then writes, with a cheap re-check of the foreground group and the
 * echo flag right before the write and of the foreground right after it (item 5 of the
 * re-review). What it can't close is the kernel's window between the last read of `/proc`
 * and sudo's own `read`: an accepted residual (decisions.md OB-92).
 *
 * Linux only: the check needs `/proc` and a controlling terminal. Anywhere else it refuses.
 */

import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";

/** The `/proc` reads the check makes, injectable so a test can stage any process table. */
export interface ProcFs {
  /** A file's text, or null if it can't be read (gone, or not ours to read). */
  read(path: string): string | null;
  /** A symlink's target, or null. */
  readlink(path: string): string | null;
  /** A directory's entries, or null. */
  list(path: string): string[] | null;
  /** The device number a path is, or null: compared with `tty_nr`. */
  rdev(path: string): number | null;
}

export interface SudoProcessInfo {
  pid: number;
  startTime: string;
  cmdline: string[];
}

export type SudoCheck =
  | {
      ok: true;
      sudo: SudoProcessInfo;
      /** The foreground process group sudo is in: what the re-checks compare `tpgid` with. */
      pgrp: number;
    }
  | {
      ok: false;
      code: "not_at_sudo_prompt" | "unsupported";
      message: string;
      /**
       * OB-95: what kind of refusal, for a caller that types without a card. `no_prompt`:
       * nothing is asking (benign). `pipeline`: the system's sudo is asking, but it shares
       * the foreground with another program (a pipeline, a subshell, a command
       * substitution). `suspicious`: something only tampering explains (a sudo that isn't
       * the setuid one, a foreground from another session, a reader outside the session).
       * `unsupported`: the check can't run here.
       */
      why: SudoRefusal;
    };

/** OB-95: see `SudoCheck`'s `why`. */
export type SudoRefusal =
  | "no_prompt"
  | "pipeline"
  | "suspicious"
  | "unsupported";

/** The protocol's caps on a command line (`SudoProcess`): beyond them a card is refused. */
export const MAX_SUDO_ARGS = 256;
export const MAX_SUDO_ARG_CHARS = 4096;

export interface SudoCheckInput {
  platform: NodeJS.Platform;
  /** The session leader's pid: `setsid -c` made it the session and its group. */
  leaderPid: number;
  /** The PTY is the session's controlling terminal (`setsid -c` was used). */
  ctty: boolean;
  /** `ECHO` in the terminal's local flags, read live. */
  echo: boolean;
  /** This node process's real uid and pid. */
  uid: number;
  pid: number;
  proc: ProcFs;
}

/** `ECHO` in termios `c_lflag` (Linux, and every POSIX system Bun runs on). */
export const TERMIOS_ECHO = 0o10;

interface Stat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  pgrp: number;
  session: number;
  ttyNr: number;
  tpgid: number;
  startTime: string;
}

/** Parses `/proc/<pid>/stat`. `comm` may hold spaces and `)`, so fields follow the last `)`. */
export function parseStat(text: string): Stat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // Field 3 (state) is fields[0]; field 22 (starttime) is fields[19].
  if (fields.length < 20 || !Number.isInteger(pid)) return null;
  const num = (i: number) => Number(fields[i]);
  return {
    pid,
    comm: text.slice(open + 1, close),
    state: fields[0] ?? "",
    ppid: num(1),
    pgrp: num(2),
    session: num(3),
    ttyNr: num(4),
    tpgid: num(5),
    startTime: fields[19] ?? "",
  };
}

/** The real, effective, saved and fs uid from `/proc/<pid>/status`'s `Uid:` line. */
export function parseUids(status: string): {
  real: number;
  effective: number;
  saved: number;
  fs: number;
} | null {
  const line = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
  if (!line) return null;
  return {
    real: Number(line[1]),
    effective: Number(line[2]),
    saved: Number(line[3]),
    fs: Number(line[4]),
  };
}

/**
 * Whether `/proc` hides other processes (`hidepid=1|2|noaccess|invisible|ptraceable`).
 * Null when the mount table can't be read: the caller refuses then (fail closed).
 */
export function procHidesPids(mounts: string | null): boolean | null {
  if (mounts === null) return null;
  for (const line of mounts.split("\n")) {
    const [, where, type, opts] = line.split(" ");
    if (type !== "proc" || where !== "/proc") continue;
    const hidepid = /(?:^|,)hidepid=([^,]+)/.exec(opts ?? "")?.[1];
    if (hidepid !== undefined && hidepid !== "0" && hidepid !== "off") {
      return true;
    }
  }
  return false;
}

const refuse = (
  message: string,
  why: Exclude<SudoRefusal, "unsupported"> = "no_prompt",
): SudoCheck => ({
  ok: false,
  code: "not_at_sudo_prompt",
  message,
  why,
});

/** States a process waiting in `read` can be in: sleeping, or briefly running. */
const AWAKE = new Set(["S", "R"]);

export function checkSudoPrompt(input: SudoCheckInput): SudoCheck {
  if (input.platform !== "linux") {
    return {
      ok: false,
      code: "unsupported",
      message:
        "a password from the secure card can be typed only into a terminal on a Linux device",
      why: "unsupported",
    };
  }
  if (!input.ctty) {
    return {
      ok: false,
      code: "unsupported",
      message:
        "this terminal has no controlling terminal (setsid is missing), so its foreground program can't be checked",
      why: "unsupported",
    };
  }
  const { proc } = input;
  const hidden = procHidesPids(proc.read("/proc/mounts"));
  if (hidden !== false) {
    return {
      ok: false,
      code: "unsupported",
      message:
        hidden === null
          ? "the device's process table can't be checked (its mounts can't be read)"
          : "this device mounts /proc with hidepid, so other programs holding the terminal open can't be seen",
      why: "unsupported",
    };
  }
  const leaderText = proc.read(`/proc/${input.leaderPid}/stat`);
  const leader = leaderText === null ? null : parseStat(leaderText);
  if (!leader || leader.session !== input.leaderPid || leader.ttyNr <= 0) {
    return refuse("the terminal session is not running");
  }
  const tty = leader.ttyNr;
  const sid = leader.session;
  if (leader.tpgid <= 0)
    return refuse("nothing is in the terminal's foreground");

  const pids = (proc.list("/proc") ?? []).filter((d) => /^\d+$/.test(d));
  const stats = new Map<number, Stat>();
  for (const d of pids) {
    const text = proc.read(`/proc/${d}/stat`);
    const stat = text === null ? null : parseStat(text);
    if (stat) stats.set(stat.pid, stat);
  }
  const foreground = [...stats.values()].filter((s) => s.pgrp === leader.tpgid);
  if (foreground.length !== 1) {
    // OB-95: the system's sudo asking while it shares the foreground with something that
    // isn't its own command (`sudo x | tail`, `( sudo x )`, `$(sudo x)`) never gets the
    // password; the caller can say why instead of waiting for a timeout.
    const asking = foreground.find(
      (s) => s.comm === "sudo" && AWAKE.has(s.state),
    );
    const shared =
      asking !== undefined &&
      foreground.some((s) => s !== asking && s.ppid !== asking.pid);
    return refuse(
      "the terminal's foreground is not a single program",
      shared ? "pipeline" : "no_prompt",
    );
  }
  const sudo = foreground[0] as Stat;
  // Exiting (a zombie's terminal reads as none): gone, not foreign. Checked first so a
  // sudo that just finished never reads as tampering (OB-95 drops the password on that).
  if (!AWAKE.has(sudo.state)) {
    return refuse("sudo is stopped or gone");
  }
  if (sudo.session !== sid || sudo.ttyNr !== tty) {
    return refuse(
      "the foreground program is not this terminal's",
      "suspicious",
    );
  }
  if (sudo.comm !== "sudo") {
    return refuse("the terminal's foreground program is not sudo");
  }
  // Mid-exec: the kernel names the new program (comm) before it commits a setuid
  // program's credentials, and the command line reads empty until the new image is set
  // up. Starting, not asking, and never tampering (an OB-95 gate flake under load).
  const starting = proc.read(`/proc/${sudo.pid}/cmdline`);
  if (starting === null || starting.replaceAll("\u0000", "") === "") {
    return refuse("sudo is still starting");
  }
  const status = proc.read(`/proc/${sudo.pid}/status`);
  if (status === null) return refuse("sudo is stopped or gone");
  const uids = parseUids(status);
  // A script named sudo runs as the user (effective uid not 0): tampering. A command sudo
  // already started, or sudo itself on its way to it, runs as root through and through
  // (real uid 0): not asking, and nothing the user's programs could have arranged.
  if (uids?.effective !== 0) {
    return refuse(
      "the foreground sudo is not the system's setuid sudo",
      "suspicious",
    );
  }
  if (uids.real !== input.uid) {
    return refuse(
      "sudo has already started its command, so it isn't asking for a password",
    );
  }
  for (const s of stats.values()) {
    if (s.ppid === sudo.pid) {
      return refuse(
        "sudo has already started its command, so it isn't asking for a password",
      );
    }
  }
  if (input.echo) {
    return refuse(
      "the terminal echoes what is typed, so sudo isn't reading a password",
    );
  }
  // 6. The command line, whole: read before the reader scan so a refusal costs no scan.
  const raw = proc.read(`/proc/${sudo.pid}/cmdline`);
  // Sol's final review of #556: Linux argv is bytes, and decoding it as UTF-8 turns every
  // invalid sequence into U+FFFD, so two different command lines would read, show and
  // compare as one (the probe's and the enter's `sameSudo`). Any U+FFFD refuses: the card
  // must show exactly what the password lets run.
  if (raw?.includes("\ufffd")) {
    return refuse(
      "sudo's command line has bytes that aren't plain text (UTF-8), so the card can't show it exactly; run the command with plain text arguments",
    );
  }
  const cmdline = (raw ?? "").split("\u0000");
  if (cmdline.at(-1) === "") cmdline.pop();
  if (cmdline.length === 0) return refuse("sudo's command line can't be read");
  if (
    cmdline.length > MAX_SUDO_ARGS ||
    cmdline.some((a) => a.length > MAX_SUDO_ARG_CHARS)
  ) {
    return refuse(
      `sudo's command line is longer than the card can show in full (at most ${MAX_SUDO_ARGS} arguments of ${MAX_SUDO_ARG_CHARS} characters); run a shorter command`,
    );
  }
  // 3, narrowed: argv[0] names sudo too (a setuid binary's `exe` can't be read).
  if (cmdline[0]?.split("/").at(-1) !== "sudo") {
    return refuse(
      "the foreground sudo is not the system's setuid sudo",
      "suspicious",
    );
  }
  // 5. No reader outside the session.
  const reader = scanReaders(proc, pids, stats, {
    sid,
    tty,
    uid: input.uid,
    pid: input.pid,
    sessionStart: leader.startTime,
  });
  if (reader !== null) return refuse(reader, "suspicious");
  return {
    ok: true,
    sudo: { pid: sudo.pid, startTime: sudo.startTime, cmdline },
    pgrp: sudo.pgrp,
  };
}

/**
 * Item 5: why a program outside the session might read the terminal, or null. Device
 * numbers per link target are cached: a shell holds the same `/dev/pts/N` three or four
 * times.
 */
function scanReaders(
  proc: ProcFs,
  pids: readonly string[],
  stats: ReadonlyMap<number, Stat>,
  at: {
    sid: number;
    tty: number;
    uid: number;
    pid: number;
    sessionStart: string;
  },
): string | null {
  const rdevOf = new Map<string, number | null>();
  for (const d of pids) {
    const pid = Number(d);
    if (pid === at.pid) continue;
    const fds = proc.list(`/proc/${d}/fd`);
    if (fds === null) {
      const hiding = hiddenReader(
        proc,
        d,
        stats,
        at.sid,
        at.uid,
        at.sessionStart,
      );
      if (hiding) return hiding;
      continue;
    }
    let holds = false;
    for (const fd of fds) {
      const target = proc.readlink(`/proc/${d}/fd/${fd}`);
      if (target === null || !target.startsWith("/dev/")) continue;
      let rdev = rdevOf.get(target);
      if (rdev === undefined) {
        rdev = proc.rdev(target);
        rdevOf.set(target, rdev);
      }
      if (rdev === at.tty) {
        holds = true;
        break;
      }
    }
    if (!holds) continue;
    const stat = stats.get(pid);
    if (!stat || stat.session !== at.sid) {
      return "a program outside this terminal session has the terminal open and could read the password";
    }
  }
  return null;
}

/**
 * OB-95: item 5 again, on its own, for right after a password was typed: a reader that
 * appeared outside the session since the check may have read it. Null when there is none.
 * A process table that can't be read at all counts as a reader (fail closed).
 */
export function outsideReader(input: {
  proc: ProcFs;
  leaderPid: number;
  uid: number;
  pid: number;
}): string | null {
  const { proc } = input;
  const leaderText = proc.read(`/proc/${input.leaderPid}/stat`);
  const leader = leaderText === null ? null : parseStat(leaderText);
  // The session ended since the write (sudo read the password and the command finished):
  // nothing of it is left to read from.
  if (!leader) return null;
  const listed = proc.list("/proc");
  if (listed === null) return "the device's process table can't be read";
  const pids = listed.filter((d) => /^\d+$/.test(d));
  const stats = new Map<number, Stat>();
  for (const d of pids) {
    const text = proc.read(`/proc/${d}/stat`);
    const stat = text === null ? null : parseStat(text);
    if (stat) stats.set(stat.pid, stat);
  }
  return scanReaders(proc, pids, stats, {
    sid: leader.session,
    tty: leader.ttyNr,
    uid: input.uid,
    pid: input.pid,
    sessionStart: leader.startTime,
  });
}

/**
 * Why a process whose open files can't be listed might be reading the terminal, or null.
 * One in our session is fine (sudo itself, setuid, is one): the kernel keeps a background
 * reader off the terminal. Outside it, a process with any uid of this node's user hid its
 * fds by making itself non-dumpable, and could hold `/dev/pts/N`; one gone since the
 * listing (no `stat`, no `status`) holds nothing.
 *
 * One that started before this terminal session's leader is let pass: nothing in the
 * session, the bot included, can have started it, and a start time can't be set after the
 * fact. Without this, every rootless container, systemd's `(sd-pam)`, ssh-agent and
 * flatpak app (all non-dumpable, all this user's) would refuse every card on an ordinary
 * desktop or server. What it leaves is a hidden reader left running by something earlier,
 * such as a previous session: an accepted narrowing (decisions.md OB-92).
 */
function hiddenReader(
  proc: ProcFs,
  d: string,
  stats: ReadonlyMap<number, Stat>,
  sid: number,
  uid: number,
  sessionStart: string,
): string | null {
  const stat = stats.get(Number(d));
  if (stat && stat.session === sid) return null;
  // Exited since the listing (any short-lived program of the user's, or the command sudo
  // ran right after the password): a zombie's fds can't be listed either (EACCES), but a
  // process that is gone or a zombie holds no files at all.
  const nowText = proc.read(`/proc/${d}/stat`);
  const now = nowText === null ? null : parseStat(nowText);
  if (!now || now.state === "Z" || now.state === "X") return null;
  const status = proc.read(`/proc/${d}/status`);
  if (status === null) {
    if (proc.read(`/proc/${d}/stat`) === null) return null;
    return "a program outside this terminal session can't be checked for whether it holds the terminal open";
  }
  const uids = parseUids(status);
  if (!uids || [uids.real, uids.effective, uids.saved, uids.fs].includes(uid)) {
    if (startedBefore(now.startTime, sessionStart)) return null;
    return `a program of this user's outside the terminal session (pid ${Number(d)}) hides its open files, so it could be reading the terminal`;
  }
  return null;
}

/** Whether a `/proc` start time (clock ticks since boot) is strictly before another. */
function startedBefore(a: string, b: string): boolean {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && x < y;
}

/**
 * The cheap re-check around the write: the session leader's foreground group is still
 * sudo's, and sudo is the same process, still awake. `echo` (read live) must be off before
 * the write; after it sudo turns echo back on as soon as it has read the line, so the
 * after-check leaves it out. Null when it all holds, else why not.
 */
export function stillWaiting(input: {
  proc: ProcFs;
  leaderPid: number;
  found: { sudo: SudoProcessInfo; pgrp: number };
  /** `ECHO` read live, or undefined to leave it out. */
  echo?: boolean | undefined;
}): string | null {
  const { proc, found } = input;
  const leaderText = proc.read(`/proc/${input.leaderPid}/stat`);
  const leader = leaderText === null ? null : parseStat(leaderText);
  if (!leader || leader.tpgid !== found.pgrp) {
    return "the terminal's foreground changed";
  }
  const sudoText = proc.read(`/proc/${found.sudo.pid}/stat`);
  const sudo = sudoText === null ? null : parseStat(sudoText);
  if (
    !sudo ||
    sudo.startTime !== found.sudo.startTime ||
    sudo.pgrp !== found.pgrp ||
    !AWAKE.has(sudo.state)
  ) {
    return "sudo is stopped or gone";
  }
  if (input.echo === true) return "the terminal echoes what is typed";
  return null;
}

/** What `enterSudoPassword` answers: `delivery_unknown` when it may have been typed. */
export type SudoEntry =
  | { ok: true; sudo: SudoProcessInfo }
  | {
      ok: false;
      code: "not_at_sudo_prompt" | "delivery_unknown";
      message: string;
    };

/**
 * Writes `secret` and Enter for the sudo `found` named, in one synchronous turn: the
 * cheap re-check (`before`), the write, and the re-check again (`after`).
 * - A failed `before`: nothing is written (`not_at_sudo_prompt`).
 * - A write that accepted fewer bytes than it was given, or a failed `after`: it may or
 *   may not have reached sudo (`delivery_unknown`), never "entered".
 * Bun's `Terminal.write` buffers what the PTY can't take at once and flushes it later
 * (bun-types `Terminal.write`): a password of a few bytes fits the PTY's buffer, and what
 * a later flush would reach is the accepted residual decisions.md names.
 */
export function enterSudoPassword(input: {
  found: { sudo: SudoProcessInfo; pgrp: number };
  before: () => string | null;
  after: () => string | null;
  write: (data: string) => number;
  secret: string;
}): SudoEntry {
  const before = input.before();
  if (before !== null) {
    return {
      ok: false,
      code: "not_at_sudo_prompt",
      message: `${before} just before typing; nothing was typed`,
    };
  }
  const data = `${input.secret}\r`;
  const accepted = input.write(data);
  if (accepted !== Buffer.byteLength(data, "utf8")) {
    return {
      ok: false,
      code: "delivery_unknown",
      message:
        "the terminal took only part of the password, so it may be incomplete or typed later",
    };
  }
  const after = input.after();
  if (after !== null) {
    return {
      ok: false,
      code: "delivery_unknown",
      message: `${after} as the password was typed, so sudo may or may not have read it`,
    };
  }
  return { ok: true, sudo: input.found.sudo };
}

/** Whether two checks found the same sudo: pid, start time and command line. */
export function sameSudo(a: SudoProcessInfo, b: SudoProcessInfo): boolean {
  return (
    a.pid === b.pid &&
    a.startTime === b.startTime &&
    a.cmdline.length === b.cmdline.length &&
    a.cmdline.every((arg, i) => arg === b.cmdline[i])
  );
}

/**
 * The real `/proc`, read synchronously so the check and the write share one turn. Text is
 * decoded as UTF-8 with every invalid sequence as U+FFFD, which `checkSudoPrompt` refuses
 * in a command line (Sol's final review of #556): lossy argv never reaches the card.
 */
export const SYSTEM_PROC: ProcFs = {
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  readlink: (path) => {
    try {
      return readlinkSync(path);
    } catch {
      return null;
    }
  },
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return null;
    }
  },
  rdev: (path) => {
    try {
      return statSync(path).rdev;
    } catch {
      return null;
    }
  },
};

/**
 * OB-95: automatic entries per `shell` command (and per terminal `settle`): one. A sudo
 * that asks again after the password was typed (a wrong password, or sudo's caching
 * turned off) is not typed into again: it is interrupted, and the Hub forgets the run's
 * password, so one wrong password costs one failed attempt (pam_faillock counts them).
 */
export const MAX_SUDO_ATTEMPTS = 1;

/** OB-95: how long sudo may share the foreground before a `shell` call stops waiting. */
export const SUDO_PIPELINE_MS = 1000;

/** What a run-scoped sudo watcher saw, for its caller to act on and report. */
export type SudoWatchEvent =
  | { kind: "entered"; sudo: SudoProcessInfo }
  /** sudo asked again after the password was typed: it was interrupted, not typed into. */
  | { kind: "rejected"; message: string }
  /**
   * Something only tampering explains, or a write whose delivery isn't sure. `typed`: the
   * password may have been read by sudo or by someone else.
   */
  | { kind: "anomaly"; message: string; typed: boolean }
  /** The system's sudo is asking, but not alone in the foreground. Nothing was typed. */
  | { kind: "pipeline"; message: string };

export interface SudoWatcherOptions {
  platform: NodeJS.Platform;
  leaderPid: number;
  ctty: boolean;
  uid: number;
  pid: number;
  proc: ProcFs;
  /** Live `ECHO` flag on the PTY; unreadable must return true (fail closed). */
  echo: () => boolean;
  /** Writes bytes to the PTY and returns the accepted byte count. */
  write: (data: string) => number;
  /** The run-scoped sudo password. */
  secret: string;
  /** Automatic entries this watcher may make. Default `MAX_SUDO_ATTEMPTS` (one). */
  maxAttempts?: number;
  /**
   * The sudo processes (`pid:starttime`) this credential was typed into, and whether any
   * output came since: shared by every watcher of one terminal session, so a sudo that
   * asks again is never typed into twice, whichever call is reading.
   */
  typed?: Map<string, boolean>;
  /**
   * Sets (`true`) or clears (`false`) `TIOCEXCL` on the PTY, so no other program of the
   * user's can open it. Called right before a check that may type, and cleared again when
   * nothing was typed or the watcher stops. Absent: the caller holds it itself.
   */
  exclusive?: (on: boolean) => void;
  /** Interrupts a sudo that asks again. Default `SIGINT` to its pid. */
  interrupt?: (pid: number) => void;
  /** Told of everything worth reporting; the watcher stops itself after all but `entered`. */
  onEvent?: (event: SudoWatchEvent) => void;
  /** How long sudo may share the foreground before `pipeline`. Default `SUDO_PIPELINE_MS`. */
  pipelineMs?: number;
  now?: () => number;
}

export interface SudoWatcher {
  /** Called on each output chunk. Returns true iff the password was typed on this chunk. */
  onChunk(text: string): boolean;
  /** Checks immediately (a poll, or a sudo prompt already waiting before a read). */
  checkNow(): boolean;
  /** Prevents any further typing and releases `exclusive`. */
  stop(): void;
  /** Automatic entries made so far. */
  readonly attempts: number;
  readonly stopped: boolean;
}

/**
 * OB-95: shared PTY watcher for both `shell` and `terminal_*`. Types the run-scoped sudo
 * password ONLY when `checkSudoPrompt` and `enterSudoPassword` pass, at most `maxAttempts`
 * times and never twice into one sudo; re-scans for outside readers right after a write.
 */
export function createSudoWatcher(options: SudoWatcherOptions): SudoWatcher {
  const maxAttempts = options.maxAttempts ?? MAX_SUDO_ATTEMPTS;
  const pipelineMs = options.pipelineMs ?? SUDO_PIPELINE_MS;
  const now = options.now ?? (() => performance.now());
  const typed = options.typed ?? new Map<string, boolean>();
  const interrupt =
    options.interrupt ??
    ((pid: number) => {
      try {
        process.kill(pid, "SIGINT");
      } catch {
        // Already gone.
      }
    });
  let attempts = 0;
  let stopped = false;
  let exclusiveHeld = false;
  let pipelineSince: number | undefined;

  const setExclusive = (on: boolean) => {
    if (!options.exclusive || exclusiveHeld === on) return;
    try {
      options.exclusive(on);
    } catch {
      // Best effort: the check and the post-write scan still run.
    }
    exclusiveHeld = on;
  };

  const stop = () => {
    stopped = true;
    setExclusive(false);
  };

  const emit = (event: SudoWatchEvent) => {
    if (event.kind !== "entered") stop();
    try {
      options.onEvent?.(event);
    } catch {
      // The watcher's own state is already settled.
    }
  };

  const tryEnter = (): boolean => {
    if (stopped) return false;
    // Fast path: normal non-password output has ECHO on, so skip `/proc` completely.
    if (options.echo()) {
      setExclusive(false);
      pipelineSince = undefined;
      return false;
    }
    setExclusive(true);
    const found = checkSudoPrompt({
      platform: options.platform,
      leaderPid: options.leaderPid,
      ctty: options.ctty,
      echo: options.echo(),
      uid: options.uid,
      pid: options.pid,
      proc: options.proc,
    });
    if (!found.ok) {
      setExclusive(false);
      if (found.why === "suspicious") {
        emit({ kind: "anomaly", message: found.message, typed: false });
      } else if (found.why === "pipeline") {
        pipelineSince ??= now();
        if (now() - pipelineSince >= pipelineMs) {
          emit({
            kind: "pipeline",
            message:
              "sudo asked for its password inside a pipeline, a subshell or a command substitution, where it can't get the password; run it on its own, or wrap the whole pipeline: sudo sh -c '…'",
          });
        }
      } else {
        pipelineSince = undefined;
      }
      return false;
    }
    pipelineSince = undefined;
    const id = `${found.sudo.pid}:${found.sudo.startTime}`;
    const seenSince = typed.get(id);
    if (seenSince === false) {
      // Typed into this sudo and nothing has come out since: it hasn't read it yet.
      return false;
    }
    if (seenSince === true || attempts >= maxAttempts) {
      // sudo asks again after the password was typed: never a second time (OB-95).
      interrupt(found.sudo.pid);
      emit({
        kind: "rejected",
        message:
          "sudo asked for the password again after BokyBot typed it (the password is wrong, or sudo doesn't remember it between commands), so BokyBot stopped it instead of typing it again",
      });
      return false;
    }
    const recheck = (echo: boolean | undefined) =>
      stillWaiting({
        proc: options.proc,
        leaderPid: options.leaderPid,
        found,
        echo,
      });
    let entry: SudoEntry;
    try {
      entry = enterSudoPassword({
        found,
        before: () => recheck(options.echo()),
        after: () => recheck(undefined),
        write: options.write,
        secret: options.secret,
      });
    } catch {
      entry = {
        ok: false,
        code: "delivery_unknown",
        message: "writing to the terminal failed",
      };
    }
    if (!entry.ok) {
      const typedMaybe = entry.code === "delivery_unknown";
      if (typedMaybe) {
        attempts++;
        typed.set(id, false);
      }
      emit({ kind: "anomaly", message: entry.message, typed: typedMaybe });
      return false;
    }
    attempts++;
    typed.set(id, false);
    // Right after the write: a reader that appeared outside the session since the check
    // may have read the password (OB-95).
    const reader = outsideReader({
      proc: options.proc,
      leaderPid: options.leaderPid,
      uid: options.uid,
      pid: options.pid,
    });
    emit({ kind: "entered", sudo: entry.sudo });
    if (reader !== null) {
      emit({
        kind: "anomaly",
        message: `${reader}, and the password was just typed`,
        typed: true,
      });
    }
    return true;
  };

  return {
    get attempts() {
      return attempts;
    },
    get stopped() {
      return stopped;
    },
    onChunk(text) {
      if (stopped) return false;
      if (text.trim() !== "") {
        for (const key of typed.keys()) typed.set(key, true);
      }
      return tryEnter();
    },
    checkNow() {
      return tryEnter();
    },
    stop,
  };
}
