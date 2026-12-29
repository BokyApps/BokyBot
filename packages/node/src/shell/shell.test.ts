import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeviceId,
  LIMITS,
  type ToolCallId,
  type ToolDef,
} from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ProgressStream, ToolHandler, ToolOutput } from "../registry.ts";
import { childEnv } from "./env.ts";
import {
  interactiveShellCommand,
  killSession,
  killTree,
  OutputBuffer,
  registerShellTool,
  type ShellToolOptions,
  shellCommand,
  shellTool,
} from "./shell.ts";

const POSIX = process.platform !== "win32";

interface Run {
  out: ToolOutput;
  progress: [ProgressStream, string][];
}

/** The shell tool on a stand-in node, called the way the node calls it. */
function shell(options: ShellToolOptions = {}) {
  let handler: ToolHandler<unknown> | undefined;
  let def: ToolDef | undefined;
  const node = {
    registerTool(d: ToolDef, h: ToolHandler<unknown>) {
      def = d;
      handler = h;
    },
  };
  registerShellTool(node as unknown as Node, options);
  return async (
    args: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Run> => {
    if (!handler || !def) throw new Error("not registered");
    const progress: [ProgressStream, string][] = [];
    const out = await handler(def.params.parse(args), {
      callId: "call_shell0001" as ToolCallId,
      deviceId: "dev_shell0001" as DeviceId,
      risk: "exec",
      signal,
      progress: (stream, data) => progress.push([stream, data]),
      registerSecret: () => {},
      registerDigits: () => {},
    });
    return { out, progress };
  };
}

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-shell-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("N-02 spec", () => {
  test("shell is an exec-risk, targetable tool", () => {
    expect(shellTool.spec).toMatchObject({
      name: "shell",
      risk: "exec",
      targetable: true,
    });
  });

  test("a call may not set the node's own BOKY_* variables", () => {
    expect(() =>
      shellTool.params.parse({ command: "x", env: { BOKY_NODE_TOKEN: "x" } }),
    ).toThrow();
    expect(() =>
      shellTool.params.parse({ command: "x", env: { boky_hub_url: "x" } }),
    ).toThrow();
    expect(() =>
      shellTool.params.parse({ command: "x", env: { "BAD NAME": "x" } }),
    ).toThrow();
  });
});

describe("N-02 picking the shell", () => {
  const found =
    (...have: string[]) =>
    (name: string) =>
      have.find(
        (p) => p === name || p.replace(/\.exe$/, "").endsWith(`/${name}`),
      );

  test("POSIX prefers the user's bash or zsh, then bash, then sh", () => {
    const which = found("/usr/bin/zsh", "/bin/bash", "/bin/sh");
    expect(
      shellCommand("ls", undefined, "linux", { SHELL: "/usr/bin/zsh" }, (n) =>
        n === "/usr/bin/zsh" ? n : which(n),
      ),
    ).toEqual({ file: "/usr/bin/zsh", args: ["-c", "ls"] });
    expect(
      shellCommand("ls", undefined, "linux", { SHELL: "/usr/bin/fish" }, which),
    ).toEqual({ file: "/bin/bash", args: ["-c", "ls"] });
    expect(
      shellCommand("ls", undefined, "linux", {}, found("/bin/sh")),
    ).toEqual({ file: "/bin/sh", args: ["-c", "ls"] });
  });

  test("Windows prefers PowerShell 7, then Windows PowerShell, with no profile and UTF-8 output", () => {
    const cmd = shellCommand(
      "Get-Date",
      undefined,
      "win32",
      {},
      found("/c/pf/powershell.exe"),
    );
    if (!("args" in cmd)) throw new Error("no shell");
    expect(cmd.file).toBe("/c/pf/powershell.exe");
    expect(cmd.args.slice(0, 4)).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ]);
    expect(cmd.args[4]).toContain("UTF8; Get-Date");
  });

  test("a requested shell that is not installed is an error, not a silent fallback", () => {
    expect(
      shellCommand("ls", "zsh", "linux", {}, found("/bin/bash")),
    ).toMatchObject({ code: "shell_not_found" });
  });

  test("an interactive session gets the same shell choice, with -i and no -c", () => {
    const which = found("/usr/bin/zsh", "/bin/bash", "/bin/sh");
    expect(
      interactiveShellCommand(
        undefined,
        "linux",
        { SHELL: "/usr/bin/zsh" },
        which,
      ),
    ).toEqual({ file: "/usr/bin/zsh", args: ["-i"] });
    expect(interactiveShellCommand(undefined, "linux", {}, which)).toEqual({
      file: "/bin/bash",
      args: ["-i"],
    });
    expect(
      interactiveShellCommand("zsh", "linux", {}, found("/bin/bash")),
    ).toMatchObject({ code: "shell_not_found" });
  });
});

describe("N-02 the child's environment (INV-24)", () => {
  test("only allowlisted variables pass; BOKY_* never does, even when asked for", () => {
    const env = childEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/u",
        LC_ALL: "C.UTF-8",
        BOKY_NODE_TOKEN: "secret",
        AWS_SECRET_ACCESS_KEY: "nope",
        RANDOM_THING: "x",
      },
      { MY_FLAG: "1", BOKY_SNEAKY: "x" },
      "linux",
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      LC_ALL: "C.UTF-8",
      MY_FLAG: "1",
      TERM: "dumb",
    });
  });

  test("Windows matches names case-insensitively and keeps what the OS needs", () => {
    const env = childEnv(
      { Path: "C:\\Windows", SystemRoot: "C:\\Windows", boky_node_token: "x" },
      {},
      "win32",
    );
    expect(env).toEqual({
      Path: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      TERM: "dumb",
    });
  });
});

describe.skipIf(!POSIX)("N-02 running commands (POSIX)", () => {
  test("streams stdout and stderr as progress and returns them merged, exit 0 is ok", async () => {
    const { out, progress } = await shell({ home })({
      command: "echo out; echo err >&2",
    });
    expect(out).toMatchObject({ status: "ok", exitCode: 0 });
    expect(out.output).toContain("out\n");
    expect(out.output).toContain("err\n");
    expect(progress).toContainEqual(["stdout", "out\n"]);
    expect(progress).toContainEqual(["stderr", "err\n"]);
  });

  test("a non-zero exit is an error that carries the exit code and the output", async () => {
    const { out } = await shell({ home })({ command: "echo nope; exit 3" });
    expect(out).toMatchObject({
      status: "error",
      exitCode: 3,
      output: "nope\n",
      error: { code: "exit_nonzero" },
    });
  });

  test("runs in home by default, and in cwd relative to home when given", async () => {
    mkdirSync(join(home, "proj"));
    const run = shell({ home });
    expect((await run({ command: "pwd" })).out.output.trim()).toBe(home);
    expect((await run({ command: "pwd", cwd: "proj" })).out.output.trim()).toBe(
      join(home, "proj"),
    );
    expect(
      (await run({ command: "pwd", cwd: "~/proj" })).out.output.trim(),
    ).toBe(join(home, "proj"));
  });

  test("a missing cwd is an error that does not echo the path", async () => {
    const { out } = await shell({ home })({
      command: "pwd",
      cwd: "nowhere-x1",
    });
    expect(out.error?.code).toBe("not_found");
    expect(out.error?.message).not.toContain("nowhere-x1");
  });

  test("extra env reaches the command", async () => {
    const { out } = await shell({ home })({
      command: 'echo "$GREETING"',
      env: { GREETING: "hello" },
    });
    expect(out.output).toBe("hello\n");
  });

  test("stdin is closed, so a command waiting for input ends instead of hanging", async () => {
    const { out } = await shell({ home })({ command: "cat; echo done" });
    expect(out.output).toBe("done\n");
  });

  test("the call's own timeout stops the command and keeps its output", async () => {
    const started = performance.now();
    const { out } = await shell({ home, killGraceMs: 100 })({
      command: "echo started; sleep 10",
      timeoutMs: 200,
    });
    expect(out).toMatchObject({
      status: "timeout",
      output: "started\n",
      error: { code: "timeout" },
    });
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test("a huge output keeps its head and tail and says what was left out", async () => {
    const { out } = await shell({ home })({
      command:
        "echo FIRST; head -c 2000000 /dev/zero | tr '\\0' 'x'; echo; echo LAST",
    });
    expect(out.output.length).toBeLessThanOrEqual(LIMITS.toolOutput);
    expect(out.output.startsWith("FIRST\n")).toBe(true);
    expect(out.output.trimEnd().endsWith("LAST")).toBe(true);
    expect(out.output).toMatch(/\[… \d+ characters left out …\]/);
    expect(out.truncated).toBe(true);
  });

  test("supports timeoutSeconds, streams quiet-period status heartbeats, and cleans up process tree on cancel", async () => {
    // timeoutSeconds works cleanly and reports exact timeout
    const { out: timedOut } = await shell({ home, killGraceMs: 100 })({
      command: "echo start; sleep 5",
      timeoutSeconds: 1,
    });
    expect(timedOut).toMatchObject({
      status: "timeout",
      error: { code: "timeout" },
    });
    expect(timedOut.output).toContain("start");

    // Quiet-period status heartbeats stream on "status" without polluting stdout/stderr
    const { out: hbOut, progress: hbProgress } = await shell({
      home,
      heartbeatMs: 40,
    })({
      command: "sleep 0.14; echo done",
    });
    expect(hbOut).toMatchObject({ status: "ok", exitCode: 0 });
    expect(hbOut.output.trim()).toBe("done");
    expect(
      hbProgress.some(
        ([stream, data]) => stream === "status" && data === "running",
      ),
    ).toBe(true);

    // Abort signal cancels running shell and cleans up child process tree
    const ac = new AbortController();
    const running = shell({ home, killGraceMs: 100, heartbeatMs: 0 })(
      { command: "echo running; sleep 10" },
      ac.signal,
    );
    setTimeout(() => ac.abort(), 80);
    const { out: cancelled } = await running;
    expect(cancelled.status).toBe("cancelled");
  });

  test("killTree and killSession cancel handles stop delayed SIGKILL after clean SIGTERM exit", async () => {
    const signals: Array<{ pid: number; sig: string | number | undefined }> =
      [];
    const origKill = process.kill;
    process.kill = ((pid: number, sig?: string | number) => {
      signals.push({ pid, sig });
      return true;
    }) as typeof process.kill;
    try {
      const cancelTree = killTree(
        { pid: 4242 } as unknown as Parameters<typeof killTree>[0],
        false,
        30,
      );
      cancelTree();
      const cancelSess = killSession(
        5252,
        {
          list: () => [],
          read: () => null,
          readlink: () => null,
          rdev: () => null,
        },
        30,
      );
      cancelSess();
      await new Promise((r) => setTimeout(r, 70));
      expect(signals).toEqual([
        { pid: -4242, sig: "SIGTERM" },
        { pid: -5252, sig: "SIGTERM" },
      ]);
    } finally {
      process.kill = origKill;
    }
  });

  test("hard-settle fallback settles as timeout/cancelled even when a detached grandchild holds stdout open", async () => {
    // Detached `setsid sleep 5` escapes the shell's process group and keeps stdout open
    // past killGraceMs, simulating an unkillable root sudo grandchild holding the pipe.
    const startedTimeout = performance.now();
    const { out: timedOut } = await shell({
      home,
      killGraceMs: 80,
      drainMs: 40,
      heartbeatMs: 0,
    })({
      command: "echo before; setsid sh -c 'sleep 5' </dev/null & wait",
      timeoutMs: 120,
    });
    expect(timedOut.status).toBe("timeout");
    expect(timedOut.error?.code).toBe("timeout");
    expect(timedOut.output).toContain("before");
    expect(performance.now() - startedTimeout).toBeLessThan(2000);

    const ac = new AbortController();
    const startedCancel = performance.now();
    const pending = shell({
      home,
      killGraceMs: 80,
      drainMs: 40,
      heartbeatMs: 0,
    })(
      { command: "echo running; setsid sh -c 'sleep 5' </dev/null & wait" },
      ac.signal,
    );
    setTimeout(() => ac.abort(), 80);
    const { out: cancelled } = await pending;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.output).toContain("running");
    expect(performance.now() - startedCancel).toBeLessThan(2000);
  });

  test("OutputBuffer never splits UTF-16 surrogate pairs at head or tail truncation boundaries", () => {
    // Head cut falls right in the middle of an emoji (4 ASCII + 2-unit emoji vs headMax = 5).
    const buf = new OutputBuffer(5, 5);
    buf.push("abcd😀");
    buf.push("efgh😀ij");
    const out = buf.toString();
    expect(out.isWellFormed()).toBe(true);
    expect(out.startsWith("abcd\n[…")).toBe(true);
    expect(out.endsWith("😀ij")).toBe(true);

    // Tail cut falls right in the middle of an emoji (tailMax = 5, tail has "x😀1234" -> length 7, cut = 2 lands on low surrogate).
    const tailBuf = new OutputBuffer(2, 5);
    tailBuf.push("ab");
    tailBuf.push("x😀1234");
    const tailOut = tailBuf.toString();
    expect(tailOut.isWellFormed()).toBe(true);
    expect(tailOut.endsWith("1234")).toBe(true);
  });
});

describe.skipIf(POSIX)("N-02 running commands (Windows)", () => {
  test("PowerShell runs the command and reports exit codes", async () => {
    const run = shell({ home });
    const ok = await run({ command: "Write-Output 'héllo'" });
    expect(ok.out).toMatchObject({ status: "ok", exitCode: 0 });
    expect(ok.out.output.trim()).toBe("héllo");
    const bad = await run({ command: "exit 4" });
    expect(bad.out).toMatchObject({ status: "error", exitCode: 4 });
  });

  test("cmd can be asked for by name", async () => {
    const { out } = await shell({ home })({ command: "echo hi", shell: "cmd" });
    expect(out.output.trim()).toBe("hi");
  });
});
