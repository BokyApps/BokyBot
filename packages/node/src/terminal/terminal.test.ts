/**
 * RA-19: interactive terminal sessions on the node.
 *
 * These tests drive a real PTY. The program under it is Bun itself (`process.execPath`) running
 * a small inline script, so nothing here depends on bash, vim or any other interactive program
 * being installed: the point is that a process sees a terminal, reads a line from it and its
 * escape sequences are rendered, exactly as a person would see them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BotId,
  DeviceId,
  ToolCallId,
  ToolCallSandbox,
  ToolDef,
} from "@bokybot/protocol";
import type { Node } from "../node.ts";
import type { ToolContext, ToolHandler, ToolOutput } from "../registry.ts";
import {
  registerTerminalTools,
  type TerminalToolOptions,
  type TerminalTools,
} from "./terminal.ts";

const POSIX = process.platform !== "win32";

let home: string;
let handles: TerminalTools[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-terminal-"));
  handles = [];
});

afterEach(() => {
  for (const handle of handles.splice(0)) handle.closeAll();
  rmSync(home, { recursive: true, force: true });
});

/** Quotes a path for a POSIX shell. */
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Writes a Bun script into the session's home and returns its path. */
function scriptFile(source: string): string {
  const path = join(home, `script-${crypto.randomUUID()}.js`);
  writeFileSync(path, source);
  return path;
}

/** Writes a Bun script into the session's home and returns a command line that runs it. */
function script(source: string): string {
  return `${quote(process.execPath)} ${quote(scriptFile(source))}`;
}

interface CallOptions {
  bot?: string;
  sandbox?: ToolCallSandbox;
  signal?: AbortSignal;
}

function terminal(options: TerminalToolOptions = {}) {
  const tools = new Map<
    string,
    { def: ToolDef; handler: ToolHandler<unknown> }
  >();
  const handle = registerTerminalTools(
    {
      registerTool(def: ToolDef, handler: ToolHandler<unknown>) {
        tools.set(def.spec.name, { def, handler });
      },
      // OB-92's `terminal.secret` is the Hub's, not a tool; these tests don't send it.
      onHubRequest() {},
    } as unknown as Node,
    {
      home,
      // Fast, deterministic settles: the behaviour they gate is the same as the defaults.
      settleMs: 100,
      openSettleMs: 2000,
      ...options,
    },
  );
  handles.push(handle);
  return (
    name: string,
    args: Record<string, unknown>,
    call: CallOptions = {},
  ): Promise<ToolOutput> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`${name} is not registered`);
    const ctx: ToolContext = {
      callId: "call_terminal01" as ToolCallId,
      deviceId: "dev_terminal01" as DeviceId,
      risk: name === "terminal_read" ? "read" : "exec",
      signal: call.signal ?? new AbortController().signal,
      progress: () => {},
      registerSecret: () => {},
      registerDigits: () => {},
      ...(call.bot === undefined ? {} : { bot: call.bot as BotId }),
      ...(call.sandbox === undefined ? {} : { sandbox: call.sandbox }),
    };
    return Promise.resolve(tool.handler(tool.def.params.parse(args), ctx));
  };
}

const SESSION_ID = /\[terminal (term_[a-z2-7]{26}) ·/;

function sessionId(out: ToolOutput): string {
  const id = SESSION_ID.exec(out.output)?.[1];
  if (id === undefined) throw new Error(`no session id in: ${out.output}`);
  return id;
}

/** Polls `terminal_read` until the screen matches, so a slow Bun start cannot flake a test. */
async function untilScreen(
  read: () => Promise<ToolOutput>,
  pattern: RegExp,
  timeoutMs = 5000,
): Promise<ToolOutput> {
  const deadline = Date.now() + timeoutMs;
  let out = await read();
  while (!pattern.test(out.output) && Date.now() < deadline) {
    out = await read();
  }
  return out;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (check: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
};

/**
 * Opens a session whose leader exits on SIGHUP while a grandchild in the same process
 * group ignores it: the case a SIGKILL escalation cancelled by the leader's exit leaves
 * running (RA-19). The grandchild is spawned without `detached`, so it stays in the group.
 */
async function stubbornGrandchild(
  call: ReturnType<typeof terminal>,
): Promise<{ id: string; pid: number; grandchild: number }> {
  const child = scriptFile(`
    process.on("SIGHUP", () => {});
    setInterval(() => {}, 1000);
  `);
  const leader = scriptFile(`
    const { spawn } = require("node:child_process");
    process.on("SIGHUP", () => process.exit(0));
    const grandchild = spawn(process.execPath, [${JSON.stringify(child)}], {
      stdio: "ignore",
    });
    process.stdout.write("pids=" + process.pid + "," + grandchild.pid + "\\n");
    setInterval(() => {}, 1000);
  `);
  const opened = await call("terminal_open", {
    command: `${quote(process.execPath)} ${quote(leader)}`,
  });
  const id = sessionId(opened);
  const ready = await untilScreen(
    () => call("terminal_read", { session: id, waitMs: 200 }),
    /pids=\d+,\d+/,
  );
  const [pid, grandchild] = (/pids=(\d+),(\d+)/.exec(ready.output) ?? [])
    .slice(1)
    .map(Number);
  if (pid === undefined || grandchild === undefined) {
    throw new Error(`no pids in: ${ready.output}`);
  }
  return { id, pid, grandchild };
}

describe.skipIf(!POSIX)("RA-19 a real PTY", () => {
  test("an interactive program shows its prompt, and a send reaches its stdin", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script(`
        process.stdout.write("prompt> ");
        process.stdin.on("data", (data) => {
          const line = data.toString().split("\\n")[0].replace(/\\r/g, "");
          process.stdout.write("echo:" + line + "\\n");
          process.exit(0);
        });
      `),
    });
    expect(opened.status).toBe("ok");
    const id = sessionId(opened);
    const ready = opened.output.includes("prompt>")
      ? opened
      : await untilScreen(
          () => call("terminal_read", { session: id, waitMs: 200 }),
          /prompt>/,
        );
    expect(ready.output).toContain("prompt>");

    const sent = await call("terminal_send", {
      session: id,
      text: "hello\r",
      waitMs: 3000,
    });
    expect(sent.output).toContain("echo:hello");
    expect(sent.output).toMatch(/exited \(code 0\)/);

    const read = await call("terminal_read", { session: id });
    expect(read.output).toContain("echo:hello");
  });

  test("escape sequences are rendered: the screen shows the result, not the codes", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script('process.stdout.write("abc\\x1b[2DX");'),
    });
    const id = sessionId(opened);
    const read = await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 200 }),
      /aXc/,
    );
    expect(read.output).toContain("aXc");
    expect(read.output).not.toContain("\x1b");
  });

  test.skipIf(process.platform !== "linux" || !Bun.which("setsid"))(
    "the terminal is the program's controlling terminal, so /dev/tty opens for a password prompt",
    async () => {
      const call = terminal();
      // Through `sh`: bash happens to take a terminal it opens as its controlling one, so
      // only a shell that doesn't (dash, Ubuntu's sh) shows whether the node gave it one.
      const opened = await call("terminal_open", {
        shell: "sh",
        command: script(
          // Built at run time: a failure prints the source line, which must not match.
          'require("node:fs").openSync("/dev/tty", "r+"); process.stdout.write(["TTY", "OK"].join("-"));',
        ),
      });
      const id = sessionId(opened);
      const read = await untilScreen(
        () => call("terminal_read", { session: id, waitMs: 200 }),
        /TTY-OK|exited/,
      );
      expect(read.output).toContain("TTY-OK");
    },
  );

  test("ctrl+c ends a cooked program waiting on stdin, and the screen says it exited", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script(
        'process.stdout.write("waiting> "); setInterval(() => {}, 1000);',
      ),
    });
    const id = sessionId(opened);
    const ready = await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 200 }),
      /waiting>/,
    );
    expect(ready.output).toMatch(/· running ·/);

    const sent = await call("terminal_send", {
      session: id,
      keys: ["ctrl+c"],
      waitMs: 3000,
    });
    expect(sent.output).toMatch(/exited \(code 130\)/);
    expect(sent.output).toContain("waiting>");
  });

  test("scrollback returns lines above the viewport, and only when asked", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script('for (let i = 1; i <= 20; i++) console.log("line" + i);'),
      rows: 5,
      cols: 60,
    });
    const id = sessionId(opened);
    const exited = await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 200 }),
      /exited \(code 0\)/,
    );
    expect(exited.output).toContain("line20");

    const viewport = await call("terminal_read", { session: id });
    expect(viewport.output).not.toContain("line1\n");
    expect(viewport.output).toContain("line20");

    const history = await call("terminal_read", {
      session: id,
      scrollback: 20,
    });
    expect(history.output).toContain("line1\n");
    expect(history.output).toContain("line20");
  });

  test("the header names the size and the cursor, and control bytes are stripped", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script('process.stdout.write("hi\\x07\\x07");'),
      cols: 60,
      rows: 10,
    });
    expect(opened.output).toMatch(
      /^\[terminal term_[a-z2-7]{26} · (running|exited \(code 0\)) · 60x10 · cursor row \d+ col \d+\]/,
    );
    expect(opened.output).not.toContain("\x07");
  });
});

describe.skipIf(!POSIX)("RA-19 keys, abort and serialisation", () => {
  test("aborting a call stops the wait but leaves the session alive", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script(
        'process.stdout.write("idle> "); setInterval(() => {}, 1000);',
      ),
    });
    const id = sessionId(opened);
    await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 100 }),
      /idle>/,
    );

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = performance.now();
    const read = await call(
      "terminal_read",
      { session: id, waitMs: 10_000 },
      { signal: controller.signal },
    );
    expect(performance.now() - started).toBeLessThan(2000);
    expect(read.output).toMatch(/· running ·/);

    const again = await call("terminal_read", { session: id });
    expect(again.output).toMatch(/· running ·/);
    expect(again.status).toBe("ok");
  });

  test("a send cancelled while it waits for the queue writes nothing", async () => {
    const call = terminal({ settleMs: 50, openSettleMs: 200 });
    const opened = await call("terminal_open", {
      command: script(`
        process.stdout.write("ready> ");
        setInterval(() => process.stdout.write("."), 20);
        process.stdin.on("data", (data) => {
          process.stdout.write("\\ngot:" + data.toString().replace(/\\r/g, "") + "\\n");
        });
      `),
    });
    const id = sessionId(opened);
    await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 100 }),
      /ready>/,
    );

    // The dots keep resetting this read's quiet window, so it holds the queue for its cap.
    const reading = call("terminal_read", { session: id, waitMs: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const controller = new AbortController();
    const started = performance.now();
    const sending = call(
      "terminal_send",
      { session: id, text: "MARKER\r", waitMs: 2000 },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);
    await sending;
    // It returned on the abort, not after the 2 s read it was queued behind.
    expect(performance.now() - started).toBeLessThan(500);

    await reading;
    const after = await call("terminal_read", {
      session: id,
      waitMs: 100,
      scrollback: 100,
    });
    // The queued work ran after the read and still wrote nothing.
    expect(after.output).not.toContain("got:MARKER");
    expect(after.output).toMatch(/· running ·/);
  });

  test("a send while another send settles waits its turn and both land", async () => {
    const call = terminal();
    const opened = await call("terminal_open", {
      command: script(`
        process.stdout.write("ready> ");
        let n = 0;
        process.stdin.on("data", (data) => {
          const line = data.toString().split("\\n")[0].replace(/\\r/g, "");
          n++;
          const mine = n;
          setTimeout(() => process.stdout.write("done" + mine + ":" + line + "\\n"), 50);
        });
      `),
    });
    const id = sessionId(opened);
    await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 100 }),
      /ready>/,
    );

    const [first, second] = await Promise.all([
      call("terminal_send", { session: id, text: "one\r", waitMs: 2000 }),
      call("terminal_send", { session: id, text: "two\r", waitMs: 2000 }),
    ]);
    expect(first.output).toContain("done1:one");
    expect(second.output).toContain("done1:one");
    expect(second.output).toContain("done2:two");
  });

  test("terminal_send needs text or keys, and the schemas keep the documented bounds", () => {
    const call = terminal();
    // The handler is reached only through a parsed schema; parsing is what the node does first.
    const send = (
      name: string,
      args: Record<string, unknown>,
    ): Promise<ToolOutput> => call(name, args);
    expect(() => send("terminal_send", { session: "term_x" })).toThrow();
    expect(() =>
      send("terminal_open", { command: "true", cols: 19 }),
    ).toThrow();
    expect(() =>
      send("terminal_open", { command: "true", rows: 201 }),
    ).toThrow();
    expect(() =>
      send("terminal_send", { session: "term_x", keys: ["ctrl+alt+del"] }),
    ).toThrow();
  });
});

describe.skipIf(!POSIX)("RA-19 limits and lifetime", () => {
  test("8 live sessions on a node and 4 per bot are the limits", async () => {
    const call = terminal({ settleMs: 5, openSettleMs: 500 });
    const wait = "setInterval(() => {}, 1000);";
    const command = script(wait);
    for (let i = 0; i < 4; i++) {
      const opened = await call(
        "terminal_open",
        { command },
        { bot: "bot_alpha" },
      );
      expect(opened.status).toBe("ok");
    }
    const refusedAlpha = await call(
      "terminal_open",
      { command },
      { bot: "bot_alpha" },
    );
    expect(refusedAlpha.error?.code).toBe("too_many_sessions");

    for (let i = 0; i < 4; i++) {
      const opened = await call(
        "terminal_open",
        { command },
        { bot: "bot_beta" },
      );
      expect(opened.status).toBe("ok");
    }
    const refusedBeta = await call(
      "terminal_open",
      { command },
      { bot: "bot_beta" },
    );
    expect(refusedBeta.error?.code).toBe("too_many_sessions");
    const refusedGamma = await call(
      "terminal_open",
      { command },
      { bot: "bot_gamma" },
    );
    expect(refusedGamma.error?.code).toBe("too_many_sessions");
  });

  test("idle and lifetime kills use the injected clock, and an exited session expires", async () => {
    let now = 0;
    const call = terminal({
      now: () => now,
      idleTimeoutMs: 1000,
      lifetimeMs: 100_000,
      exitedRetentionMs: 2000,
      settleMs: 20,
    });
    const opened = await call("terminal_open", {
      command: script(
        'process.stdout.write("pid=" + process.pid + "\\n"); setInterval(() => {}, 1000);',
      ),
    });
    const id = sessionId(opened);
    const ready = await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 200 }),
      /pid=\d+/,
    );
    const pid = Number(/pid=(\d+)/.exec(ready.output)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(true);

    now = 1500;
    const killed = await call("terminal_read", { session: id, waitMs: 1000 });
    expect(killed.output).toMatch(/exited \(code 129\)/);
    expect(await until(() => !alive(pid), 3000)).toBe(true);

    now = 4000;
    const gone = await call("terminal_read", { session: id });
    expect(gone.error?.code).toBe("no_session");
  });

  test("the hard lifetime kills a session that is read often with the injected clock", async () => {
    let now = 0;
    const call = terminal({
      now: () => now,
      idleTimeoutMs: 100_000,
      lifetimeMs: 1000,
      settleMs: 20,
    });
    const opened = await call("terminal_open", {
      command: script(
        'process.stdout.write("pid=" + process.pid + "\\n"); setInterval(() => {}, 1000);',
      ),
    });
    const id = sessionId(opened);
    const ready = await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 200 }),
      /pid=\d+/,
    );
    const pid = Number(/pid=(\d+)/.exec(ready.output)?.[1]);
    now = 500;
    expect(
      (await call("terminal_read", { session: id, waitMs: 100 })).output,
    ).toMatch(/· running ·/);
    now = 1200;
    const killed = await call("terminal_read", { session: id, waitMs: 1000 });
    expect(killed.output).toMatch(/exited \(code 129\)/);
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  });

  test("closing kills the process group: the program and its grandchild are gone", async () => {
    const call = terminal({ killGraceMs: 200 });
    const opened = await call("terminal_open", {
      command: script(`
        const { spawn } = require("node:child_process");
        const grandchild = spawn("sleep", ["30"], { stdio: "ignore" });
        process.stdout.write("pids=" + process.pid + "," + grandchild.pid + "\\n");
        setInterval(() => {}, 1000);
      `),
    });
    const id = sessionId(opened);
    const ready = await untilScreen(
      () => call("terminal_read", { session: id, waitMs: 200 }),
      /pids=\d+,\d+/,
    );
    const [pid, grandchild] = (
      /pids=(\d+),(\d+)/.exec(ready.output) ?? []
    ).slice(1);
    expect(Number(pid)).toBeGreaterThan(0);
    expect(Number(grandchild)).toBeGreaterThan(0);

    const closed = await call("terminal_close", { session: id });
    expect(closed.output).toMatch(/exited \(code \d+\)/);
    expect(await until(() => !alive(Number(pid)), 5000)).toBe(true);
    expect(await until(() => !alive(Number(grandchild)), 5000)).toBe(true);

    const after = await call("terminal_read", { session: id });
    expect(after.error?.code).toBe("no_session");
  });

  test("a close still SIGKILLs the group after the leader exited: a grandchild that ignored SIGHUP dies", async () => {
    const call = terminal({ killGraceMs: 100, settleMs: 20 });
    const { id, pid, grandchild } = await stubbornGrandchild(call);

    const closed = await call("terminal_close", { session: id });
    expect(closed.output).toMatch(/exited \(code \d+\)/);
    // The leader exits on SIGHUP; the escalation must not be cancelled with it.
    expect(await until(() => !alive(pid), 5000)).toBe(true);
    expect(await until(() => !alive(grandchild), 5000)).toBe(true);
  });

  test("closeAll SIGKILLs a group whose leader exited while its grace was still pending", async () => {
    // An idle kill sends SIGHUP; the leader exits, the grandchild ignores it, and the
    // SIGKILL is still on its grace timer when the node shuts down.
    let now = 0;
    const call = terminal({
      now: () => now,
      idleTimeoutMs: 1000,
      lifetimeMs: 100_000,
      exitedRetentionMs: 100_000,
      killGraceMs: 600,
      settleMs: 20,
    });
    const first = await stubbornGrandchild(call);
    const second = await stubbornGrandchild(call);

    now = 2000;
    await call("terminal_read", { session: first.id, waitMs: 500 });
    expect(await until(() => !alive(first.pid), 2000)).toBe(true);

    const started = performance.now();
    handles.at(-1)?.closeAll();
    // One grace for all sessions, not one after another (two would be 1200 ms).
    expect(performance.now() - started).toBeLessThan(1100);

    expect(await until(() => !alive(first.grandchild), 5000)).toBe(true);
    expect(await until(() => !alive(second.grandchild), 5000)).toBe(true);
  });
});
