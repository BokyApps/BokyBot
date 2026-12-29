/**
 * OB-92: the node's check that a terminal's foreground program is the system's sudo,
 * waiting for its password with echo off and no other reader, before a password from the
 * secure card is written to it.
 *
 * The rules are tested against a staged `/proc` (any process table, on any OS). A real PTY
 * then shows the cheap fake — a bash script named `sudo` drawing sudo's prompt — refused on
 * Linux. A real sudo can't run unattended in CI; `BOKY_TEST_REAL_SUDO=1` runs the probe
 * against one (it only reads, and types nothing).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallId, ToolDef } from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ToolContext, ToolHandler, ToolOutput } from "../registry.ts";
import {
  checkSudoPrompt,
  createSudoWatcher,
  enterSudoPassword,
  MAX_SUDO_ARG_CHARS,
  MAX_SUDO_ARGS,
  type ProcFs,
  parseStat,
  type SudoCheckInput,
  type SudoWatchEvent,
  sameSudo,
  stillWaiting,
} from "./sudo.ts";
import {
  registerTerminalTools,
  SYSTEM_PROC,
  type TerminalTools,
} from "./terminal.ts";

const TTY = 34819; // /dev/pts/3
const PTS = "/dev/pts/3";
const UID = 1000;

interface Proc {
  pid: number;
  comm: string;
  state?: string;
  ppid: number;
  pgrp: number;
  session: number;
  tty?: number;
  tpgid?: number;
  start?: string;
  uid?: [number, number];
  /** Saved and fs uid, when they differ from the effective one. */
  savedFs?: [number, number];
  /** Open fds' targets; null for a process the node may not inspect (EACCES). */
  fds?: string[] | null;
  cmdline?: string[];
}

function why(r: ReturnType<typeof checkSudoPrompt>): string {
  return r.ok ? "ok" : r.why;
}

function stat(p: Proc): string {
  const rest = Array.from({ length: 12 }, () => "0").join(" ");
  return `${p.pid} (${p.comm}) ${p.state ?? "S"} ${p.ppid} ${p.pgrp} ${p.session} ${p.tty ?? TTY} ${p.tpgid ?? -1} 4194560 ${rest} ${p.start ?? "5000"} 0 0`;
}

const PROC_MOUNT = "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\n";

function procFs(
  procs: readonly Proc[],
  mounts: string | null = `sysfs /sys sysfs rw 0 0\n${PROC_MOUNT}`,
): ProcFs {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const pidOf = (path: string) => Number(/^\/proc\/(\d+)/.exec(path)?.[1]);
  return {
    read(path) {
      if (path === "/proc/mounts") return mounts;
      const p = by.get(pidOf(path));
      if (!p) return null;
      if (path.endsWith("/stat")) return stat(p);
      if (path.endsWith("/status")) {
        const [real, eff] = p.uid ?? [UID, UID];
        const [saved, fs] = p.savedFs ?? [eff, eff];
        return `Name:\t${p.comm}\nUid:\t${real}\t${eff}\t${saved}\t${fs}\n`;
      }
      if (path.endsWith("/cmdline")) {
        return `${(p.cmdline ?? [p.comm]).join("\u0000")}\u0000`;
      }
      return null;
    },
    readlink(path) {
      const m = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path);
      const p = by.get(Number(m?.[1]));
      return p?.fds?.[Number(m?.[2])] ?? null;
    },
    list(path) {
      if (path === "/proc") return [...by.keys()].map(String).concat("self");
      const p = by.get(pidOf(path));
      if (!p || p.fds === null) return null;
      return (p.fds ?? []).map((_, i) => String(i));
    },
    rdev: (path) => (path === PTS ? TTY : path === "/dev/null" ? 259 : null),
  };
}

/** A shell (100) whose foreground is sudo (200), as `sudo apt remove mattermost` leaves it. */
const SHELL: Proc = {
  pid: 100,
  comm: "bash",
  ppid: 50,
  pgrp: 100,
  session: 100,
  tpgid: 200,
  fds: [PTS, PTS, PTS, "/dev/null"],
};
const SUDO: Proc = {
  pid: 200,
  comm: "sudo",
  ppid: 100,
  pgrp: 200,
  session: 100,
  tpgid: 200,
  uid: [UID, 0],
  fds: null,
  cmdline: ["sudo", "apt", "remove", "mattermost"],
};
const NODE_PID = 50;

const NODE: Proc = {
  pid: NODE_PID,
  comm: "bun",
  ppid: 1,
  pgrp: 50,
  session: 50,
  tty: 0,
  fds: [PTS],
};

function check(
  procs: readonly Proc[],
  over: Partial<SudoCheckInput> = {},
  mounts?: string | null,
): ReturnType<typeof checkSudoPrompt> {
  return checkSudoPrompt({
    platform: "linux",
    leaderPid: 100,
    ctty: true,
    echo: false,
    uid: UID,
    pid: NODE_PID,
    proc:
      mounts === undefined
        ? procFs([NODE, ...procs])
        : procFs([NODE, ...procs], mounts),
    ...over,
  });
}

const refused = (r: ReturnType<typeof checkSudoPrompt>) =>
  r.ok ? "ok" : r.code;

describe("OB-92: the node types a card's password only into the system's sudo", () => {
  test("sudo in the foreground, setuid root, asking with echo off: found, with its real command line", () => {
    const r = check([SHELL, SUDO]);
    expect(r).toEqual({
      ok: true,
      sudo: {
        pid: 200,
        startTime: "5000",
        cmdline: ["sudo", "apt", "remove", "mattermost"],
      },
      pgrp: 200,
    });
  });

  test("a script named sudo, drawing sudo's prompt as the user, is refused", () => {
    expect(
      refused(check([SHELL, { ...SUDO, uid: [UID, UID], fds: [PTS] }])),
    ).toBe("not_at_sudo_prompt");
  });

  test("a command sudo already started (root through and through) is refused", () => {
    expect(
      refused(check([SHELL, { ...SUDO, comm: "sudo", uid: [0, 0] }])),
    ).toBe("not_at_sudo_prompt");
  });

  test("a sudo that already has a child (relaying to its command) is refused", () => {
    const child: Proc = {
      pid: 201,
      comm: "tee",
      ppid: 200,
      pgrp: 201,
      session: 201,
      tty: 0,
      uid: [0, 0],
      fds: null,
    };
    expect(refused(check([SHELL, SUDO, child]))).toBe("not_at_sudo_prompt");
  });

  test("echo on is refused: what is typed would be drawn on the screen", () => {
    expect(refused(check([SHELL, SUDO], { echo: true }))).toBe(
      "not_at_sudo_prompt",
    );
  });

  test("another program named anything else, or a pipeline, in the foreground is refused", () => {
    expect(refused(check([SHELL, { ...SUDO, comm: "bash" }]))).toBe(
      "not_at_sudo_prompt",
    );
    const cat: Proc = { ...SUDO, pid: 202, comm: "cat", uid: [UID, UID] };
    expect(refused(check([SHELL, SUDO, cat]))).toBe("not_at_sudo_prompt");
  });

  test("a stopped or exiting sudo is refused", () => {
    for (const state of ["T", "t", "Z", "X"]) {
      expect(refused(check([SHELL, { ...SUDO, state }]))).toBe(
        "not_at_sudo_prompt",
      );
    }
  });

  test("a sudo from another session or terminal is refused", () => {
    expect(refused(check([SHELL, { ...SUDO, session: 300 }]))).toBe(
      "not_at_sudo_prompt",
    );
    expect(refused(check([SHELL, { ...SUDO, tty: 34820 }]))).toBe(
      "not_at_sudo_prompt",
    );
    expect(refused(check([{ ...SHELL, tpgid: -1 }, SUDO]))).toBe(
      "not_at_sudo_prompt",
    );
  });

  test("a reader of the terminal in another session is refused; one inside the session is not", () => {
    const thief: Proc = {
      pid: 400,
      comm: "cat",
      ppid: 1,
      pgrp: 400,
      session: 400,
      tty: 0,
      fds: ["/dev/null", PTS],
    };
    expect(refused(check([SHELL, SUDO, thief]))).toBe("not_at_sudo_prompt");
    // A background job of the same session: the kernel stops it if it reads.
    const job: Proc = { ...thief, session: 100, pgrp: 150 };
    expect(check([SHELL, SUDO, job]).ok).toBe(true);
    // Another user's process can't be inspected, and can't open this user's terminal.
    expect(
      check([SHELL, SUDO, { ...thief, fds: null, uid: [1001, 1001] }]).ok,
    ).toBe(true);
  });

  test("a program of the user's outside the session that hides its fds (non-dumpable) is refused (Sol's re-review of #556)", () => {
    // `prctl(PR_SET_DUMPABLE, 0)` makes /proc/<pid>/fd root's; its status stays readable.
    const hidden: Proc = {
      pid: 400,
      comm: "agent",
      ppid: 1,
      pgrp: 400,
      session: 400,
      tty: 0,
      fds: null,
    };
    expect(refused(check([SHELL, SUDO, hidden]))).toBe("not_at_sudo_prompt");
    // Any of its uids being ours is enough: real, effective, saved or fs.
    for (const uids of [
      { uid: [UID, 1001] as [number, number] },
      { uid: [1001, UID] as [number, number] },
      {
        uid: [1001, 1001] as [number, number],
        savedFs: [UID, 1001] as [number, number],
      },
      {
        uid: [1001, 1001] as [number, number],
        savedFs: [1001, UID] as [number, number],
      },
    ]) {
      expect(refused(check([SHELL, SUDO, { ...hidden, ...uids }]))).toBe(
        "not_at_sudo_prompt",
      );
    }
    // One started before the terminal session (a rootless container, systemd's (sd-pam),
    // ssh-agent) is let pass: nothing in the session can have started it. One started with
    // or after the session's leader (start 5000) could be the bot's, and is refused.
    expect(check([SHELL, SUDO, { ...hidden, start: "4999" }]).ok).toBe(true);
    expect(
      check([SHELL, SUDO, { ...hidden, comm: "(sd-pam)", start: "595" }]).ok,
    ).toBe(true);
    for (const start of ["5000", "5001", "900000", "not-a-number"]) {
      expect(refused(check([SHELL, SUDO, { ...hidden, start }]))).toBe(
        "not_at_sudo_prompt",
      );
    }
    // Inside our session it is fine: the kernel keeps a background reader off the PTY.
    expect(
      check([SHELL, SUDO, { ...hidden, session: 100, pgrp: 150 }]).ok,
    ).toBe(true);
  });

  test("OB-95: a zombie outside the session (its fds read EACCES too) holds nothing and is let pass", () => {
    const zombie: Proc = {
      pid: 400,
      comm: "make",
      state: "Z",
      ppid: 1,
      pgrp: 400,
      session: 400,
      tty: 0,
      fds: null,
    };
    expect(check([SHELL, SUDO, zombie]).ok).toBe(true);
  });

  test("OB-95: a sudo that is exiting or already root is benign, not tampering", () => {
    expect(why(check([SHELL, { ...SUDO, state: "Z", tty: 0 }]))).toBe(
      "no_prompt",
    );
    // On its way to its command: real uid already 0.
    expect(why(check([SHELL, { ...SUDO, uid: [0, 0] }]))).toBe("no_prompt");
  });

  test("a /proc that hides processes (hidepid), or an unreadable mount table, is unsupported", () => {
    for (const opt of [
      "hidepid=2",
      "hidepid=invisible",
      "hidepid=1",
      "hidepid=ptraceable",
    ]) {
      const mounts = `proc /proc proc rw,nosuid,${opt} 0 0\n`;
      expect(refused(check([SHELL, SUDO], {}, mounts))).toBe("unsupported");
    }
    expect(refused(check([SHELL, SUDO], {}, null))).toBe("unsupported");
    expect(
      check([SHELL, SUDO], {}, "proc /proc proc rw,hidepid=0 0 0\n").ok,
    ).toBe(true);
  });

  test("a setuid program whose argv[0] isn't sudo is refused", () => {
    expect(refused(check([SHELL, { ...SUDO, cmdline: ["su", "-"] }]))).toBe(
      "not_at_sudo_prompt",
    );
    expect(
      check([SHELL, { ...SUDO, cmdline: ["/usr/bin/sudo", "-v"] }]).ok,
    ).toBe(true);
  });

  test("a command line beyond the caps is refused, never truncated (Sol's re-review of #556)", () => {
    const many = ["sudo", ...Array.from({ length: MAX_SUDO_ARGS }, () => "x")];
    const r = check([SHELL, { ...SUDO, cmdline: many }]);
    expect(refused(r)).toBe("not_at_sudo_prompt");
    expect(r.ok ? "" : r.message).toContain("shorter command");
    const long = ["sudo", "rm", "y".repeat(MAX_SUDO_ARG_CHARS + 1)];
    expect(refused(check([SHELL, { ...SUDO, cmdline: long }]))).toBe(
      "not_at_sudo_prompt",
    );
    // At the caps exactly, the whole line comes back.
    const full = ["sudo", "y".repeat(MAX_SUDO_ARG_CHARS)];
    const ok = check([SHELL, { ...SUDO, cmdline: full }]);
    expect(ok.ok ? ok.sudo.cmdline : []).toEqual(full);
  });

  test("a command line that isn't valid UTF-8 is refused: distinct invalid bytes would read as one (Sol's final review of #556)", () => {
    const dir = mkdtempSync(join(tmpdir(), "boky-scratch-argv-"));
    try {
      // Two different argvs: `rm` of \xff and of \xfe. Decoded as the node reads /proc
      // (SYSTEM_PROC), both would be the same U+FFFD.
      const read = (bytes: number[]) => {
        const path = join(dir, "cmdline");
        writeFileSync(
          path,
          Buffer.concat([
            Buffer.from("sudo\u0000rm\u0000/tmp/"),
            Buffer.from(bytes),
            Buffer.from([0]),
          ]),
        );
        return SYSTEM_PROC.read(path) ?? "";
      };
      const a = read([0xff]);
      const b = read([0xfe]);
      expect(a).toBe(b);
      for (const raw of [a, b, read([0xc3, 0x28]), read([0xed, 0xa0, 0x80])]) {
        const cmdline = raw.split("\u0000").slice(0, -1);
        const r = check([SHELL, { ...SUDO, cmdline }]);
        expect(refused(r)).toBe("not_at_sudo_prompt");
        expect(r.ok ? "" : r.message).toContain("plain text arguments");
      }
      // Valid UTF-8 beyond ASCII still passes, read the same way.
      const ok = read([0xc3, 0xa9]).split("\u0000").slice(0, -1);
      expect(ok).toEqual(["sudo", "rm", "/tmp/\u00e9"]);
      expect(check([SHELL, { ...SUDO, cmdline: ok }]).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("off Linux, or with no controlling terminal, it is unsupported", () => {
    expect(refused(check([SHELL, SUDO], { platform: "darwin" }))).toBe(
      "unsupported",
    );
    expect(refused(check([SHELL, SUDO], { platform: "win32" }))).toBe(
      "unsupported",
    );
    expect(refused(check([SHELL, SUDO], { ctty: false }))).toBe("unsupported");
  });

  test("a comm holding ')' doesn't shift the fields", () => {
    const parsed = parseStat(stat({ ...SUDO, comm: "a) R 1 1 1 1 1" }));
    expect(parsed?.comm).toBe("a) R 1 1 1 1 1");
    expect(parsed?.pgrp).toBe(200);
    expect(parsed?.startTime).toBe("5000");
  });

  test("the re-check around the write: the foreground group, sudo itself, and echo before", () => {
    const found = {
      sudo: { pid: 200, startTime: "5000", cmdline: ["sudo"] },
      pgrp: 200,
    };
    const at = (procs: Proc[], echo?: boolean) =>
      stillWaiting({
        proc: procFs([NODE, ...procs]),
        leaderPid: 100,
        found,
        echo,
      });
    expect(at([SHELL, SUDO], false)).toBeNull();
    expect(at([{ ...SHELL, tpgid: 300 }, SUDO], false)).toContain("foreground");
    expect(at([SHELL, { ...SUDO, state: "T" }], false)).toContain("stopped");
    expect(at([SHELL, { ...SUDO, start: "5001" }], false)).toContain("gone");
    expect(at([SHELL], false)).toContain("gone");
    expect(at([SHELL, SUDO], true)).toContain("echoes");
    // After the write echo is sudo's to turn back on: left out.
    expect(at([SHELL, SUDO], undefined)).toBeNull();
  });

  test("the write: nothing if the re-check fails first; unknown, never entered, on a short write or a changed foreground after", () => {
    const found = {
      sudo: { pid: 200, startTime: "5000", cmdline: ["sudo"] },
      pgrp: 200,
    };
    const run = (o: {
      before?: string | null;
      after?: string | null;
      short?: boolean;
    }) => {
      const written: string[] = [];
      const r = enterSudoPassword({
        found,
        before: () => o.before ?? null,
        after: () => o.after ?? null,
        write: (d) => {
          written.push(d);
          return Buffer.byteLength(d) - (o.short ? 1 : 0);
        },
        secret: "pässword",
      });
      return { r, written };
    };
    const good = run({});
    expect(good.r).toEqual({ ok: true, sudo: found.sudo });
    expect(good.written).toEqual(["pässword\r"]);

    const before = run({ before: "the terminal's foreground changed" });
    expect(before.r).toMatchObject({ ok: false, code: "not_at_sudo_prompt" });
    expect(before.written).toEqual([]);

    expect(run({ short: true }).r).toMatchObject({
      ok: false,
      code: "delivery_unknown",
    });
    expect(run({ after: "sudo is stopped or gone" }).r).toMatchObject({
      ok: false,
      code: "delivery_unknown",
    });
  });

  test("the same sudo means the same pid, start time and command line", () => {
    const a = { pid: 200, startTime: "5000", cmdline: ["sudo", "id"] };
    expect(sameSudo(a, { ...a })).toBe(true);
    expect(sameSudo(a, { ...a, startTime: "5001" })).toBe(false);
    expect(sameSudo(a, { ...a, pid: 201 })).toBe(false);
    expect(sameSudo(a, { ...a, cmdline: ["sudo", "id", "-u"] })).toBe(false);
    expect(sameSudo(a, { ...a, cmdline: ["sudo", "ls"] })).toBe(false);
  });
});

// ── OB-95: typing the run's password without a card ──────────────────────────────

describe("OB-95: what kind of refusal (benign, pipeline, or tampering)", () => {
  test("nothing asking, or sudo's own command in the foreground, is benign", () => {
    expect(
      why(check([SHELL, { ...SUDO, comm: "bash", uid: [UID, UID] }])),
    ).toBe("no_prompt");
    // sudo without use_pty: its command shares sudo's process group.
    const cmd: Proc = {
      ...SUDO,
      pid: 201,
      comm: "apt",
      ppid: 200,
      uid: [0, 0],
    };
    expect(why(check([SHELL, SUDO, cmd]))).toBe("no_prompt");
    expect(why(check([SHELL, SUDO], { echo: true }))).toBe("no_prompt");
  });

  test("the system's sudo sharing the foreground with another program is a pipeline", () => {
    const tail: Proc = { ...SUDO, pid: 202, comm: "tail", uid: [UID, UID] };
    expect(why(check([SHELL, SUDO, tail]))).toBe("pipeline");
  });

  test("a fake sudo, another session's foreground, or an outside reader is suspicious", () => {
    expect(why(check([SHELL, { ...SUDO, uid: [UID, UID] }]))).toBe(
      "suspicious",
    );
    expect(why(check([SHELL, { ...SUDO, session: 300 }]))).toBe("suspicious");
    expect(
      why(check([SHELL, { ...SUDO, cmdline: ["mount.cifs", "//x/y", "/m"] }])),
    ).toBe("suspicious");
    const thief: Proc = {
      pid: 400,
      comm: "cat",
      ppid: 1,
      pgrp: 400,
      session: 400,
      tty: 0,
      fds: ["/dev/null", PTS],
    };
    expect(why(check([SHELL, SUDO, thief]))).toBe("suspicious");
  });
});

/** A mutable staged process table plus a terminal whose echo flag the test sets. */
function staged(initial: Proc[]) {
  let procs = initial;
  const writes: string[] = [];
  const events: SudoWatchEvent[] = [];
  const interrupted: number[] = [];
  const exclusive: boolean[] = [];
  let echo = false;
  let clock = 0;
  let afterWrite: (() => void) | undefined;
  const proc: ProcFs = {
    read: (p) => procFs([NODE, ...procs]).read(p),
    readlink: (p) => procFs([NODE, ...procs]).readlink(p),
    list: (p) => procFs([NODE, ...procs]).list(p),
    rdev: (p) => procFs([NODE, ...procs]).rdev(p),
  };
  const make = (
    over: { maxAttempts?: number; typed?: Map<string, boolean> } = {},
  ) =>
    createSudoWatcher({
      platform: "linux",
      leaderPid: 100,
      ctty: true,
      uid: UID,
      pid: NODE_PID,
      proc,
      echo: () => echo,
      write: (data) => {
        writes.push(data);
        afterWrite?.();
        return Buffer.byteLength(data);
      },
      secret: "pw-ob95",
      exclusive: (on) => exclusive.push(on),
      interrupt: (pid) => interrupted.push(pid),
      onEvent: (e) => events.push(e),
      pipelineMs: 1000,
      now: () => clock,
      ...over,
    });
  return {
    make,
    writes,
    events,
    interrupted,
    exclusive,
    set procs(next: Proc[]) {
      procs = next;
    },
    set echo(on: boolean) {
      echo = on;
    },
    set afterWrite(fn: (() => void) | undefined) {
      afterWrite = fn;
    },
    tick(ms: number) {
      clock += ms;
    },
  };
}

describe("OB-95: the run-scoped watcher types at most once, and gives up loudly", () => {
  test("types once into a real prompt, exclusive from the check on; nothing while echo is on", () => {
    const t = staged([SHELL, SUDO]);
    t.echo = true;
    const w = t.make();
    expect(w.onChunk("$ ")).toBe(false);
    expect(t.writes).toEqual([]);
    t.echo = false;
    expect(w.onChunk("[sudo] password for sarel: ")).toBe(true);
    expect(t.writes).toEqual(["pw-ob95\r"]);
    expect(t.events.map((e) => e.kind)).toEqual(["entered"]);
    expect(t.exclusive).toEqual([true]);
    w.stop();
    expect(t.exclusive).toEqual([true, false]);
  });

  test("the same sudo asking again after output (a wrong password) is interrupted, never typed twice", () => {
    const t = staged([SHELL, SUDO]);
    const w = t.make();
    expect(w.onChunk("[sudo] password for sarel: ")).toBe(true);
    // Not read yet: whitespace only, and still asking. Nothing happens.
    expect(w.onChunk("\r\n")).toBe(false);
    expect(t.events.map((e) => e.kind)).toEqual(["entered"]);
    // "Sorry, try again." and the prompt again: rejected, sudo interrupted.
    expect(w.onChunk("Sorry, try again.\r\n[sudo] password for sarel: ")).toBe(
      false,
    );
    expect(t.writes).toHaveLength(1);
    expect(t.interrupted).toEqual([200]);
    expect(t.events.map((e) => e.kind)).toEqual(["entered", "rejected"]);
    expect(w.stopped).toBe(true);
  });

  test("a second sudo asking in the same command is not typed into either", () => {
    const t = staged([SHELL, SUDO]);
    const w = t.make();
    expect(w.checkNow()).toBe(true);
    t.procs = [SHELL, { ...SUDO, pid: 210, pgrp: 210, start: "6000" }].map(
      (p) => (p.pid === 100 ? { ...p, tpgid: 210 } : p),
    );
    expect(w.checkNow()).toBe(false);
    expect(t.writes).toHaveLength(1);
    expect(t.interrupted).toEqual([210]);
    expect(t.events.at(-1)?.kind).toBe("rejected");
  });

  test("a terminal session's sudo typed into by one watcher is never typed into by the next", () => {
    const t = staged([SHELL, SUDO]);
    const typed = new Map<string, boolean>();
    const first = t.make({ typed });
    expect(first.checkNow()).toBe(true);
    first.stop();
    const second = t.make({ typed });
    second.onChunk("Sorry, try again.\r\n[sudo] password for sarel: ");
    expect(t.writes).toHaveLength(1);
    expect(t.events.at(-1)?.kind).toBe("rejected");
  });

  test("a pipeline is reported once it has lasted, and nothing is typed", () => {
    const tail: Proc = { ...SUDO, pid: 202, comm: "tail", uid: [UID, UID] };
    const t = staged([SHELL, SUDO, tail]);
    const w = t.make();
    expect(w.checkNow()).toBe(false);
    t.tick(500);
    expect(w.checkNow()).toBe(false);
    expect(t.events).toEqual([]);
    t.tick(600);
    w.checkNow();
    expect(t.events.map((e) => e.kind)).toEqual(["pipeline"]);
    expect(t.writes).toEqual([]);
    expect(t.exclusive.at(-1)).toBe(false);
  });

  test("a fake sudo is an anomaly before anything is typed", () => {
    const t = staged([SHELL, { ...SUDO, uid: [UID, UID] }]);
    const w = t.make();
    expect(w.checkNow()).toBe(false);
    expect(t.writes).toEqual([]);
    expect(t.events).toEqual([
      expect.objectContaining({ kind: "anomaly", typed: false }),
    ]);
  });

  test("a reader that appears outside the session as the password is typed is an anomaly", () => {
    const t = staged([SHELL, SUDO]);
    const thief: Proc = {
      pid: 400,
      comm: "cat",
      ppid: 1,
      pgrp: 400,
      session: 400,
      tty: 0,
      fds: [PTS],
    };
    t.afterWrite = () => {
      t.procs = [SHELL, SUDO, thief];
    };
    const w = t.make();
    expect(w.checkNow()).toBe(true);
    expect(t.events.map((e) => e.kind)).toEqual(["entered", "anomaly"]);
    expect(t.events[1]).toEqual(
      expect.objectContaining({ kind: "anomaly", typed: true }),
    );
  });

  test("the foreground changing between the check and the write is an anomaly; nothing is typed", () => {
    const t = staged([SHELL, SUDO]);
    // The before-write re-check reads the leader's tpgid: make echo flip on right then.
    let reads = 0;
    const w = createSudoWatcher({
      platform: "linux",
      leaderPid: 100,
      ctty: true,
      uid: UID,
      pid: NODE_PID,
      proc: procFs([NODE, SHELL, SUDO]),
      // fast path, check, then the re-check before the write: on by then.
      echo: () => ++reads > 2,
      write: (data) => {
        t.writes.push(data);
        return Buffer.byteLength(data);
      },
      secret: "pw-ob95",
      onEvent: (e) => t.events.push(e),
    });
    expect(w.checkNow()).toBe(false);
    expect(t.writes).toEqual([]);
    expect(t.events).toEqual([
      expect.objectContaining({ kind: "anomaly", typed: false }),
    ]);
  });

  test("releases TIOCEXCL immediately when echo flips back to true after sudo entry", () => {
    const t = staged([SHELL, SUDO]);
    const w = t.make();
    expect(w.onChunk("[sudo] password for sarel: ")).toBe(true);
    expect(t.exclusive).toEqual([true]);
    // Sudo turns ECHO back on after reading the password: exclusive lock must release right away.
    t.echo = true;
    expect(w.checkNow()).toBe(false);
    expect(t.exclusive).toEqual([true, false]);
  });

  test("hiddenReader checks freshly parsed now.startTime instead of stale stat.startTime on PID reuse", () => {
    // Leader starts at tick 1000. PID 777 had stale startTime 500 (< 1000) during the initial
    // /proc scan, then got recycled to a new non-dumpable process with startTime 2000 (> 1000).
    let reads777 = 0;
    const base = procFs([
      NODE,
      { ...SHELL, start: "1000" },
      { ...SUDO, start: "1100" },
    ]);
    const statLine = (pid: number, startTime: string) =>
      `${pid} (evil) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTime} 0 0`;
    const proc: ProcFs = {
      list(p) {
        if (p === "/proc") return [...(base.list(p) ?? []), "777"];
        if (p === "/proc/777/fd") return null; // non-dumpable: triggers hiddenReader
        return base.list(p);
      },
      read(p) {
        if (p === "/proc/777/stat") {
          reads777++;
          return reads777 === 1 ? statLine(777, "500") : statLine(777, "2000");
        }
        if (p === "/proc/777/status") {
          return `Uid:\t${UID}\t${UID}\t${UID}\t${UID}\n`;
        }
        return base.read(p);
      },
      readlink: (p) => base.readlink(p),
      rdev: (p) => base.rdev(p),
    };
    const res = checkSudoPrompt({
      platform: "linux",
      leaderPid: 100,
      ctty: true,
      echo: false,
      uid: UID,
      pid: NODE_PID,
      proc,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.why).toBe("suspicious");
      expect(res.message).toContain("pid 777");
    }
  });

  test("default pipelineSince timer uses monotonic clock and is immune to backward wall-clock jumps", async () => {
    const origDateNow = Date.now;
    let fakeWall = origDateNow();
    Date.now = () => fakeWall;
    try {
      const events: SudoWatchEvent[] = [];
      const w = createSudoWatcher({
        platform: "linux",
        leaderPid: 100,
        ctty: true,
        uid: UID,
        pid: NODE_PID,
        proc: procFs([
          NODE,
          SHELL,
          SUDO,
          { ...SUDO, pid: 300, comm: "tail", uid: [UID, UID] },
        ]),
        echo: () => false,
        write: () => 0,
        secret: "pw-ob95",
        onEvent: (e) => events.push(e),
        pipelineMs: 30,
      });
      w.checkNow();
      expect(events).toEqual([]);
      // Wall clock jumps backward by 1 hour while monotonic time advances 45ms.
      fakeWall -= 3_600_000;
      await new Promise((r) => setTimeout(r, 45));
      w.checkNow();
      expect(events.map((e) => e.kind)).toEqual(["pipeline"]);
    } finally {
      Date.now = origDateNow;
    }
  });
});

// ── A real PTY ───────────────────────────────────────────────────────────────────

const LINUX = process.platform === "linux" && Bun.which("setsid") !== null;

let home: string;
let handles: TerminalTools[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-sudo-"));
  handles = [];
});
afterEach(() => {
  for (const handle of handles.splice(0)) handle.closeAll();
  rmSync(home, { recursive: true, force: true });
});

type Secret = (params: Record<string, unknown>) => Promise<unknown>;

function terminal(path?: string) {
  const tools = new Map<
    string,
    { def: ToolDef; handler: ToolHandler<unknown> }
  >();
  let secret: Secret | undefined;
  const handle = registerTerminalTools(
    {
      registerTool(def: ToolDef, handler: ToolHandler<unknown>) {
        tools.set(def.spec.name, { def, handler });
      },
      onHubRequest(_method: string, handler: Secret) {
        secret = handler;
      },
    } as unknown as Node,
    {
      home,
      settleMs: 100,
      openSettleMs: 1500,
      ...(path ? { env: { ...process.env, PATH: path } } : {}),
    },
  );
  handles.push(handle);
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`${name} is not registered`);
    const ctx = {
      callId: "call_sudo0001" as ToolCallId,
      risk: "exec",
      signal: new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
    } as unknown as ToolContext;
    return Promise.resolve(
      tool.handler(tool.def.params.parse(args), ctx),
    ) as Promise<ToolOutput>;
  };
  return {
    call,
    secret: (params: Record<string, unknown>) => {
      if (!secret) throw new Error("terminal.secret is not registered");
      return secret(params);
    },
  };
}

const sessionOf = (out: ToolOutput) =>
  /\[terminal (term_[a-z2-7]{26}) ·/.exec(out.output)?.[1] ?? "";

async function untilPrompt(
  t: ReturnType<typeof terminal>,
  session: string,
  pattern: RegExp,
) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const out = await t.call("terminal_read", { session, waitMs: 200 });
    if (pattern.test(out.output) || Date.now() > deadline) return out;
  }
}

describe.if(LINUX)("OB-92: on a real PTY", () => {
  test("a bash script named sudo that draws sudo's prompt gets nothing, echo on or off", async () => {
    const bin = join(home, "bin");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "sudo"),
      `#!/bin/bash\nif [ "$1" = quiet ]; then stty -echo; fi\nread -r -p '[sudo] password for sarel: ' pw\necho "got:$pw"\nsleep 5\n`,
    );
    chmodSync(join(bin, "sudo"), 0o755);
    for (const mode of ["loud", "quiet"]) {
      const t = terminal(`${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`);
      const open = await t.call("terminal_open", { command: `sudo ${mode}` });
      const session = sessionOf(open);
      await untilPrompt(t, session, /password for sarel:/);
      const probe = await t.secret({ op: "probe", session });
      expect(probe).toMatchObject({ ok: false, code: "not_at_sudo_prompt" });
      const entered = await t.secret({
        op: "enter",
        session,
        expect: { pid: 1, startTime: "1", cmdline: ["sudo"] },
        secret: "ob92-node-canary",
      });
      expect(entered).toMatchObject({ ok: false });
      const after = await t.call("terminal_read", { session, waitMs: 300 });
      expect(after.output).not.toContain("ob92-node-canary");
      expect(after.output).not.toContain("got:");
    }
  });

  test("an unknown session, or another bot's, is no_session", async () => {
    const t = terminal();
    expect(await t.secret({ op: "probe", session: "term_nope" })).toMatchObject(
      {
        ok: false,
        code: "no_session",
      },
    );
    const open = await t.call("terminal_open", {});
    const session = sessionOf(open);
    expect(
      await t.secret({ op: "probe", session, bot: "bot_someoneelse" }),
    ).toMatchObject({ ok: false, code: "no_session" });
  });
});

/**
 * Manual check against the system's real sudo (it types nothing, so no failed attempt is
 * logged): `BOKY_TEST_REAL_SUDO=1 bun test packages/node/src/terminal/sudo.test.ts`.
 */
describe.if(LINUX && process.env.BOKY_TEST_REAL_SUDO === "1")(
  "OB-92: against the system's sudo",
  () => {
    test("sudo -v waiting for its password is found, with its command line", async () => {
      const t = terminal();
      const open = await t.call("terminal_open", {
        command: "sudo -k; sudo -v",
      });
      const session = sessionOf(open);
      await untilPrompt(t, session, /[Pp]assword/);
      const probe = (await t.secret({ op: "probe", session })) as {
        ok: boolean;
        sudo?: { cmdline: string[] };
      };
      expect(probe.ok).toBe(true);
      expect(probe.sudo?.cmdline).toEqual(["sudo", "-v"]);
    });
  },
);
