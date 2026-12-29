import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceId,
  NODE_FEATURE_SHELL_SUDO,
  type ToolCallId,
} from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ToolContext, ToolHandler, ToolOutput } from "../registry.ts";
import { type ProcFs, parseStat, SYSTEM_PROC } from "../terminal/sudo.ts";
import {
  registerTerminalTools,
  type TerminalTools,
} from "../terminal/terminal.ts";
import {
  registerShellTool,
  type ShellToolOptions,
  shellTool,
} from "./shell.ts";

const LINUX = process.platform === "linux";

let home: string;
const termHandles: TerminalTools[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-shell-sudo-"));
});

afterEach(() => {
  while (termHandles.length > 0) termHandles.pop()?.closeAll();
  rmSync(home, { recursive: true, force: true });
});

/**
 * Wraps the real `/proc` so a test bash script at `fakeSudoPath` appears as setuid-root
 * `/usr/bin/sudo` (ruid = current uid, euid = 0, argv[0] = "sudo") while every other check
 * (session, foreground tpgid, live ECHO, children, outside readers) runs against the real
 * kernel process table.
 */
function fakeSetuidProc(fakeSudoPath: string, uid: number): ProcFs {
  const isFakeSudo = (pid: string): boolean => {
    const raw = SYSTEM_PROC.read(`/proc/${pid}/cmdline`);
    return raw?.includes(fakeSudoPath) ?? false;
  };
  return {
    read(path) {
      const m = /^\/proc\/(\d+)\/(status|cmdline)$/.exec(path);
      if (m && isFakeSudo(m[1] as string)) {
        const kind = m[2];
        if (kind === "status") {
          const real = SYSTEM_PROC.read(path);
          if (real === null) return null;
          return real.replace(
            /^Uid:\s+\d+\s+\d+\s+\d+\s+\d+/m,
            `Uid:\t${uid}\t0\t0\t0`,
          );
        }
        if (kind === "cmdline") {
          return `sudo\u0000whoami\u0000`;
        }
      }
      return SYSTEM_PROC.read(path);
    },
    readlink: (path) => SYSTEM_PROC.readlink(path),
    list: (path) => SYSTEM_PROC.list(path),
    rdev: (path) => SYSTEM_PROC.rdev(path),
  };
}

function makeShell(options: ShellToolOptions = {}) {
  let handler: ToolHandler<unknown> | undefined;
  const advertised: string[] = [];
  const fakeNode = {
    registerTool(_def: unknown, h: ToolHandler<unknown>) {
      handler = h;
    },
    advertiseFeature(f: string) {
      advertised.push(f);
    },
  };
  registerShellTool(fakeNode as unknown as Node, { home, ...options });
  const run = async (
    args: Record<string, unknown>,
    opts: {
      sudoSecret?: string;
      sandbox?: ToolContext["sandbox"];
      signal?: AbortSignal;
    } = {},
  ) => {
    const progress: { stream: string; data: string }[] = [];
    const ctx: ToolContext = {
      callId: "call_shellsudo1" as ToolCallId,
      deviceId: "dev_shellsudo1" as DeviceId,
      risk: "exec",
      ...(opts.sudoSecret === undefined ? {} : { sudoSecret: opts.sudoSecret }),
      ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
      signal: opts.signal ?? new AbortController().signal,
      progress: (stream, data) => progress.push({ stream, data }),
      registerSecret: () => {},
      registerDigits: () => {},
    };
    const parsed = shellTool.params.parse(args);
    if (!handler) throw new Error("shell tool missing");
    const out = await handler(parsed, ctx);
    return { out, progress };
  };
  return { run, advertised };
}

describe("OB-95: shell.sudo feature advertisement", () => {
  test("advertises shell.sudo on Linux when setsid is present, and not on non-Linux", () => {
    const linux = makeShell({
      platform: "linux",
      which: (c) => (c === "setsid" ? "/usr/bin/setsid" : undefined),
    });
    expect(linux.advertised).toContain(NODE_FEATURE_SHELL_SUDO);

    const noSetsid = makeShell({
      platform: "linux",
      which: () => undefined,
    });
    expect(noSetsid.advertised).not.toContain(NODE_FEATURE_SHELL_SUDO);

    const mac = makeShell({
      platform: "darwin",
      which: () => "/usr/bin/setsid",
    });
    expect(mac.advertised).not.toContain(NODE_FEATURE_SHELL_SUDO);
  });
});

/** Every live process whose command line contains `marker`. */
function survivors(marker: string): number[] {
  const found: number[] = [];
  for (const d of SYSTEM_PROC.list("/proc") ?? []) {
    if (!/^\d+$/.test(d)) continue;
    const cmdline = SYSTEM_PROC.read(`/proc/${d}/cmdline`);
    if (!cmdline?.includes(marker)) continue;
    const stat = SYSTEM_PROC.read(`/proc/${d}/stat`);
    const parsed = stat === null ? null : parseStat(stat);
    if (parsed && parsed.state !== "Z") found.push(Number(d));
  }
  return found;
}

async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await Bun.sleep(25);
  }
  return fn();
}

describe.if(LINUX)("OB-95: shell sudo terminal path", () => {
  const uid = process.getuid?.() ?? 0;

  /**
   * A fake `sudo` that asks the way the real one does: on `/dev/tty`, with echo off. The
   * tests turn `TIOCEXCL` off for it, since only setuid root may open an exclusive terminal.
   */
  function fakeSudo(body: string, options: { real?: boolean } = {}) {
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const path = join(bin, "sudo");
    writeFileSync(
      path,
      `#!/bin/bash
ask() {
  exec 4<>/dev/tty || exit 97
  stty -echo <&4
  printf '[sudo] password for sarel: ' >&4
  IFS= read -r \${1:+-t "$1"} pw <&4
  local rc=$?
  stty echo <&4
  printf '\\n' >&4
  exec 4>&-
  return $rc
}
${body}
`,
    );
    chmodSync(path, 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    return {
      path,
      env,
      shell: (extra: ShellToolOptions = {}) =>
        makeShell({
          env,
          proc: options.real ? SYSTEM_PROC : fakeSetuidProc(path, uid),
          uid,
          ttyExclusive: false,
          ...extra,
        }),
    };
  }

  test("types the password once, hides the prompt and the password, and reports one entry", async () => {
    const secret = "s3cr3t-ob95-pw";
    const sudo = fakeSudo(`ask
if [ "$pw" = "${secret}" ]; then echo AUTH_OK; else echo AUTH_BAD; exit 1; fi`);
    const { run } = sudo.shell();
    const { out, progress } = await run(
      { command: "echo before; sudo whoami; echo after" },
      { sudoSecret: secret },
    );
    expect(out.status).toBe("ok");
    expect(out.exitCode).toBe(0);
    expect(out.output).toBe("before\nAUTH_OK\nafter\n");
    expect(out.sudo).toEqual({ entered: 1 });
    const streamed = progress.map((p) => p.data).join("");
    for (const text of [out.output, streamed]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain("[sudo] password");
      expect(text).not.toContain("\r");
    }
  });

  test("a wrong password is typed once: sudo asking again is stopped and reported rejected", async () => {
    const log = join(home, "typed.log");
    const sudo = fakeSudo(`for i in 1 2 3; do
  ask 3 || { echo NO_SECOND_ENTRY; exit 1; }
  echo line >> ${log}
  printf 'Sorry, try again.\\n' >/dev/tty
done
echo THREE_TRIES; exit 1`);
    const { run } = sudo.shell();
    const started = Date.now();
    const { out } = await run(
      { command: "sudo whoami" },
      { sudoSecret: "wrong-pw" },
    );
    expect(Date.now() - started).toBeLessThan(2500);
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sudo_password_rejected");
    expect(out.sudo).toEqual({ entered: 1, drop: "rejected" });
    expect(out.output).not.toContain("THREE_TRIES");
    expect(out.output).not.toContain("wrong-pw");
    expect(require("node:fs").readFileSync(log, "utf8")).toBe("line\n");
  });

  test("a second sudo asking in the same command is stopped, not typed into", async () => {
    const secret = "two-sudos-pw";
    const sudo = fakeSudo(`ask 3 || { echo SECOND_WAITED; exit 1; }
[ "$pw" = "${secret}" ] && echo AUTH_OK`);
    const { run } = sudo.shell();
    const { out } = await run(
      { command: "sudo a; sudo b" },
      { sudoSecret: secret },
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sudo_password_rejected");
    expect(out.sudo).toEqual({ entered: 1, drop: "rejected" });
    expect(out.output.match(/AUTH_OK/g)).toHaveLength(1);
    expect(out.output).not.toContain("SECOND_WAITED");
  });

  test("a script posing as sudo (not setuid) is an anomaly: nothing typed, stopped at once", async () => {
    const secret = "never-type-this-pw";
    const sudo = fakeSudo(
      `ask 5 && echo "GOT:$pw" || { echo TIMED_OUT; exit 1; }`,
      { real: true },
    );
    const { run } = sudo.shell();
    const started = Date.now();
    const { out } = await run(
      { command: "sudo whoami" },
      { sudoSecret: secret },
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sudo_anomaly");
    expect(out.sudo).toEqual({ entered: 0, drop: "anomaly" });
    expect(out.output).not.toContain("GOT:");
    expect(out.output).not.toContain(secret);
  });

  test("an outsideReader anomaly after typing (typed: true) kills the command immediately", async () => {
    const secret = "[redacted]";
    const sudo = fakeSudo(`ask 5 && sleep 20 && echo SHOULD_NOT_FINISH`);
    const baseProc = fakeSetuidProc(sudo.path, uid);
    // `checkSudoPrompt` reads `/proc/<sudo>/cmdline` right before returning ok.
    // Once we have seen the fake sudo pass that check, the very next `/proc` scan is the
    // post-write `outsideReader` scan: inject a rogue outside-session reader on the PTY.
    let sawFakeSudoCheck = false;
    let rogueActive = false;
    const anomalyProc: ProcFs = {
      list(p) {
        if (p === "/proc") {
          const entries = baseProc.list(p) ?? [];
          if (sawFakeSudoCheck) {
            rogueActive = true;
            return [...entries, "999999"];
          }
          return entries;
        }
        // Return null so `outsideReader` detects pid 999999 as a hidden outside-session reader.
        if (rogueActive && p === "/proc/999999/fd") return null;
        return baseProc.list(p);
      },
      read(p) {
        if (rogueActive && p === "/proc/999999/stat") {
          return "999999 (snooper) S 1 999999 999999 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999999999 0 0";
        }
        if (rogueActive && p === "/proc/999999/status") {
          return `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
        }
        if (/^\/proc\/\d+\/cmdline$/.test(p)) {
          const raw = SYSTEM_PROC.read(p);
          if (raw?.includes(sudo.path)) {
            sawFakeSudoCheck = true;
          }
        }
        return baseProc.read(p);
      },
      readlink: (p) => baseProc.readlink(p),
      rdev: (p) => baseProc.rdev(p),
    };

    const { run } = sudo.shell({
      proc: anomalyProc,
      killGraceMs: 100,
      drainMs: 50,
    });
    const started = performance.now();
    const { out } = await run(
      { command: "sudo whoami", timeoutMs: 15_000 },
      { sudoSecret: secret },
    );
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sudo_anomaly");
    expect(out.sudo).toEqual({ entered: 1, drop: "anomaly" });
    expect(out.output).not.toContain("SHOULD_NOT_FINISH");
    expect(out.output).not.toContain(secret);
  });

  test("sudo with a child (its command already running) and a prompt with echo on get nothing, and keep the credential", async () => {
    const relay = fakeSudo(`sleep 2 &
child=$!
ask 0.5 && echo GOT_RELAY || echo RELAY_REFUSED
kill $child 2>/dev/null; exit 1`);
    const relayRun = await relay
      .shell()
      .run({ command: "sudo whoami" }, { sudoSecret: "never-relay" });
    expect(relayRun.out.output).toContain("RELAY_REFUSED");
    expect(relayRun.out.sudo).toEqual({ entered: 0 });
    expect(relayRun.out.error?.code).toBe("exit_nonzero");

    const echo = fakeSudo(`exec 4<>/dev/tty
printf '[sudo] password for sarel: ' >&4
IFS= read -t 0.5 -r pw <&4 && echo GOT_ECHO || echo ECHO_REFUSED
exit 1`);
    const echoRun = await echo
      .shell()
      .run({ command: "sudo whoami" }, { sudoSecret: "never-echo" });
    expect(echoRun.out.output).toContain("ECHO_REFUSED");
    expect(echoRun.out.sudo).toEqual({ entered: 0 });
  });

  test("sudo inside a pipeline fails fast with how to wrap it; nothing is typed", async () => {
    const sudo = fakeSudo(`ask 20 && echo "GOT:$pw"`);
    const { run } = sudo.shell();
    const started = Date.now();
    const { out } = await run(
      { command: "sudo apt update | tail -n 1" },
      { sudoSecret: "pipeline-pw" },
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sudo_in_pipeline");
    expect(out.error?.message).toContain("sudo sh -c");
    expect(out.sudo).toEqual({ entered: 0 });
    expect(out.output).not.toContain("GOT:");
  });

  test("an explicit zsh (or other) shell is refused on the sudo path, with how to run it", async () => {
    const { run } = makeShell({
      which: (c) =>
        c === "zsh"
          ? "/usr/bin/zsh"
          : c === "setsid"
            ? "/usr/bin/setsid"
            : undefined,
    });
    const { out } = await run(
      { command: "sudo whoami", shell: "zsh" },
      { sudoSecret: "zsh-pw" },
    );
    expect(out.error?.code).toBe("sudo_needs_bash");
  });

  for (const how of ["timeout", "cancel"] as const) {
    test(`${how} ends everything the command started, background jobs in their own groups included`, async () => {
      const marker = `boky-ob95-${how}-${process.pid}-${Date.now()}`;
      const sudo = fakeSudo(`ask 30`);
      const { run } = sudo.shell({ killGraceMs: 200 });
      const abort = new AbortController();
      const pending = run(
        {
          command: `(exec -a ${marker} sleep 1000) & (exec -a ${marker} sleep 1000 &); sudo true; wait`,
          ...(how === "timeout" ? { timeoutMs: 800 } : {}),
        },
        { sudoSecret: "kill-pw", signal: abort.signal },
      );
      expect(await until(() => survivors(marker).length >= 1, 3000)).toBe(true);
      if (how === "cancel") abort.abort();
      const { out } = await pending;
      expect(out.status).toBe(how === "timeout" ? "timeout" : "cancelled");
      expect(await until(() => survivors(marker).length === 0, 3000)).toBe(
        true,
      );
    });
  }
});

/**
 * With a credential held, a command that takes the sudo path must behave like the plain
 * path for everything but sudo: no terminal on stdin/stdout/stderr, the same TERM, stdin at
 * EOF, the same exit codes, output and timeouts.
 */
describe.if(LINUX)("OB-95: the sudo path matches the plain path", () => {
  const uid = process.getuid?.() ?? 0;
  const SECRET = "parity-pw";
  // `: sudo` names sudo without running it, so the credential sends the command down the
  // terminal path; the same command without the credential takes the plain one.
  const cases: { name: string; command: string; timeoutMs?: number }[] = [
    {
      name: "isatty and TERM (a pager decides on these)",
      command:
        ': sudo; for fd in 0 1 2; do [ -t $fd ] && echo "tty$fd" || echo "notty$fd"; done; echo "TERM=[$TERM]"',
    },
    {
      name: "read from stdin gets EOF",
      command: ": sudo; read -r line; echo rc=$?",
    },
    {
      name: "opening /dev/tty fails",
      command:
        ": sudo; if (exec 9<>/dev/tty) 2>/dev/null; then echo opened; else echo no-tty; fi",
    },
    {
      name: "exit code",
      command: ": sudo; echo out; echo err >&2; exit 7",
    },
    { name: "large output", command: ": sudo; seq 1 20000" },
    { name: "a pager", command: ": sudo; seq 1 50 | less -FX; echo rc=$?" },
    {
      name: "timeout",
      command: ": sudo; echo started; sleep 5",
      timeoutMs: 500,
    },
  ];

  for (const c of cases) {
    test(c.name, async () => {
      const shell = makeShell({ proc: SYSTEM_PROC, uid });
      const args = {
        command: c.command,
        ...(c.timeoutMs === undefined ? {} : { timeoutMs: c.timeoutMs }),
      };
      const plain = await shell.run(args);
      const sudo = await shell.run(args, { sudoSecret: SECRET });
      expect(plain.out.sudo).toBeUndefined();
      expect(sudo.out.sudo).toEqual({ entered: 0 });
      const { sudo: _report, ...rest } = sudo.out;
      expect(rest).toEqual(plain.out);
    });
  }

  test("a command that doesn't name sudo takes the plain path even with a credential", async () => {
    const shell = makeShell({ proc: SYSTEM_PROC, uid });
    const { out } = await shell.run(
      { command: "[ -t 0 ] && echo TTY || echo NO_TTY; echo pseudo" },
      { sudoSecret: SECRET },
    );
    expect(out.output).toBe("NO_TTY\npseudo\n");
    expect(out.sudo).toBeUndefined();
  });

  test("the run's password in the command's own output is masked, in any case and across a wrap", async () => {
    const shell = makeShell({ proc: SYSTEM_PROC, uid });
    const { out, progress } = await shell.run(
      {
        command: `: sudo; echo "a ${SECRET.toUpperCase()} b"; printf 'c parity\\r\\n-pw d\\n'`,
      },
      { sudoSecret: SECRET },
    );
    const streamed = progress.map((p) => p.data).join("");
    for (const text of [out.output, streamed]) {
      expect(text.toLowerCase()).not.toContain(SECRET);
      expect(text).toContain("a [REDACTED] b");
      expect(text).toContain("c [REDACTED] d");
    }
  });
});

describe.if(LINUX)("OB-95: terminal sessions", () => {
  const uid = process.getuid?.() ?? 0;

  function terminalTools(
    fakeSudoPath: string,
    env: Record<string, string | undefined>,
  ) {
    const tools = new Map<
      string,
      {
        def: { params: { parse(v: unknown): unknown } };
        handler: ToolHandler<unknown>;
      }
    >();
    const handle = registerTerminalTools(
      {
        registerTool(
          def: {
            spec: { name: string };
            params: { parse(v: unknown): unknown };
          },
          handler: ToolHandler<unknown>,
        ) {
          tools.set(def.spec.name, { def, handler });
        },
        onHubRequest() {},
      } as unknown as Node,
      {
        home,
        settleMs: 150,
        openSettleMs: 1500,
        env,
        proc: fakeSetuidProc(fakeSudoPath, uid),
        uid,
      },
    );
    termHandles.push(handle);
    return (
      name: string,
      args: Record<string, unknown>,
      sudoSecret?: string,
    ) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`missing tool ${name}`);
      const ctx = {
        callId: "call_termsudo1" as ToolCallId,
        risk: "exec",
        ...(sudoSecret === undefined ? {} : { sudoSecret }),
        signal: new AbortController().signal,
        progress: () => {},
        registerSecret: () => {},
        registerDigits: () => {},
      } as unknown as ToolContext;
      return Promise.resolve(
        tool.handler(tool.def.params.parse(args), ctx),
      ) as Promise<ToolOutput>;
    };
  }

  function install(script: string) {
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const path = join(bin, "sudo");
    writeFileSync(path, script);
    chmodSync(path, 0o755);
    return {
      path,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
    };
  }

  test("terminal_open types the run's password once and reports it", async () => {
    const secret = "term-auto-ob95";
    const { path, env } = install(`#!/bin/bash
stty -echo
printf '[sudo] password for sarel: '
IFS= read -r pw
stty echo
printf '\\n'
[ "$pw" = "${secret}" ] && echo TERM_AUTH_OK || echo TERM_AUTH_BAD
`);
    const call = terminalTools(path, env);
    const opened = await call(
      "terminal_open",
      { command: "sudo whoami" },
      secret,
    );
    expect(opened.status).toBe("ok");
    expect(opened.output).toContain("TERM_AUTH_OK");
    expect(opened.output).not.toContain(secret);
    expect(opened.sudo).toEqual({ entered: 1 });
  });

  test("the same sudo asking again (wrong password) is never typed into twice, across calls", async () => {
    const log = join(home, "term-typed.log");
    const { path, env } = install(`#!/bin/bash
while :; do
  stty -echo
  printf '[sudo] password for sarel: '
  IFS= read -r pw || exit 1
  echo line >> ${log}
  stty echo
  printf '\\nSorry, try again.\\n'
done
`);
    const call = terminalTools(path, env);
    const opened = await call(
      "terminal_open",
      { command: "sudo whoami" },
      "wrong",
    );
    const read = await call(
      "terminal_read",
      { session: opened.output.match(/^\[terminal (\S+) /)?.[1], waitMs: 500 },
      "wrong",
    ).catch(() => undefined);
    const outs = [opened, read].filter((o): o is ToolOutput => o !== undefined);
    expect(outs.some((o) => o.error?.code === "sudo_password_rejected")).toBe(
      true,
    );
    expect(outs.find((o) => o.sudo?.drop)?.sudo?.drop).toBe("rejected");
    expect(require("node:fs").readFileSync(log, "utf8")).toBe("line\n");
    for (const o of outs) expect(o.output).not.toContain("wrong");
  });
});

/**
 * Against the system's real sudo (`BOKY_TEST_REAL_SUDO=1`). Prompt-only: nothing is ever
 * typed (`maxSudoAttempts: 0`), so no password is needed and no PAM failure is logged.
 */
describe.if(LINUX && process.env.BOKY_TEST_REAL_SUDO === "1")(
  "OB-95: against the system's real sudo",
  () => {
    test("real sudo asks on an exclusive terminal, passes the check, and is stopped without a word typed", async () => {
      const { run } = makeShell({ maxSudoAttempts: 0 });
      const started = Date.now();
      const { out } = await run(
        { command: "sudo -k; sudo -v", timeoutMs: 10_000 },
        { sudoSecret: "unused-placeholder" },
      );
      expect(Date.now() - started).toBeLessThan(8000);
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("sudo_password_rejected");
      expect(out.sudo).toEqual({ entered: 0, drop: "rejected" });
      expect(out.output).not.toContain("no tty present");
      expect(out.output).not.toContain("a terminal is required");
      expect(out.output).not.toContain("unused-placeholder");
    });
  },
);
