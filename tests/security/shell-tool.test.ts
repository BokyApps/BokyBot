/**
 * Abuse cases for N-02, the node's `shell` tool. TASKS.md rule 6.
 *
 * `shell` is exec-risk, so the Hub asks before every call (INV-09) and policy is the main
 * defence. These tests are about what policy can't see once a call is approved:
 *
 * - the node's own credential reaching the command through its environment (INV-24) — an
 *   approved `env` or `printenv` must not hand the model `BOKY_NODE_TOKEN`;
 * - a cancel or timeout that stops the shell but leaves what it started running, so a
 *   "stopped" call keeps working (or keeps a reverse shell open) after the user said no;
 * - a working directory that is itself run as a command.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Node, registerShellTool, shellTool } from "@bokybot/node";
import type { DeviceId, ToolCallId, ToolDef } from "@bokybot/protocol";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

function shell(options: Parameters<typeof registerShellTool>[1] = {}) {
  let tool: { def: ToolDef; handler: Handler } | undefined;
  registerShellTool(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Node,
    options,
  );
  return (
    args: Record<string, unknown>,
    signal = new AbortController().signal,
    progress: (stream: string, data: string) => void = () => {},
  ): Promise<Output> => {
    if (!tool) throw new Error("not registered");
    return tool.handler(tool.def.params.parse(args), {
      callId: "call_shellabuse1" as ToolCallId,
      deviceId: "dev_shellabuse1" as DeviceId,
      risk: "exec",
      signal,
      progress,
    });
  };
}

const POSIX = process.platform !== "win32";
const CANARY = `boky-canary-${crypto.randomUUID()}`;
const printEnv = POSIX
  ? "env"
  : "Get-ChildItem Env: | Format-Table -HideTableHeaders -Wrap Name,Value";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "boky-shell-abuse-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (check: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
};

describe("SEC N-02: the node's credential never reaches a command (INV-24)", () => {
  test("falsifier: a variable the call sets on purpose does show up in the same output", async () => {
    const out = await shell({ home })({
      command: printEnv,
      env: { VISIBLE_MARKER: CANARY },
    });
    expect(out.output).toContain(CANARY);
  });

  test("the node's real environment, token and all, is filtered before the child sees it", async () => {
    const saved = { ...process.env };
    process.env.BOKY_NODE_TOKEN = CANARY;
    process.env.BOKY_HUB_URL = `wss://${CANARY}.example`;
    process.env.AWS_SECRET_ACCESS_KEY = CANARY;
    try {
      const out = await shell({ home })({ command: printEnv });
      expect(out.status).toBe("ok");
      expect(out.output).not.toContain(CANARY);
      expect(out.output).not.toMatch(/BOKY_/i);
      // ...while the command still has what it needs to find programs.
      expect(out.output).toMatch(/^PATH=|\bPath\b|\bPATH\b/m);
    } finally {
      process.env = saved;
    }
  });

  test("a call cannot ask for BOKY_* variables, in any case", () => {
    for (const name of ["BOKY_NODE_TOKEN", "boky_node_token", "Boky_X"]) {
      expect(() =>
        shellTool.params.parse({ command: "true", env: { [name]: "x" } }),
      ).toThrow();
    }
  });
});

describe.skipIf(!POSIX)(
  "SEC N-02: stopping a call stops everything it started",
  () => {
    test("cancel kills a background child, not just the shell", async () => {
      const controller = new AbortController();
      let pid = 0;
      const done = shell({ home, killGraceMs: 200 })(
        { command: "sleep 30 & echo $!; wait" },
        controller.signal,
        (_stream, data) => {
          const n = Number.parseInt(data, 10);
          if (n > 0) {
            pid = n;
            controller.abort();
          }
        },
      );
      const out = await done;
      expect(out.status).toBe("cancelled");
      expect(pid).toBeGreaterThan(0);
      expect(await until(() => !alive(pid), 3000)).toBe(true);
    });

    test("the call's timeout kills a child that ignores SIGTERM", async () => {
      let pid = 0;
      const out = await shell({ home, killGraceMs: 200 })(
        {
          command: "sh -c 'trap \"\" TERM; sleep 30' & echo $!; wait",
          timeoutMs: 300,
        },
        new AbortController().signal,
        (_s, data) => {
          const n = Number.parseInt(data, 10);
          if (n > 0) pid = n;
        },
      );
      expect(out.status).toBe("timeout");
      expect(pid).toBeGreaterThan(0);
      expect(await until(() => !alive(pid), 3000)).toBe(true);
    });
  },
);

describe("SEC N-02: arguments that are not the command never run as one", () => {
  test("a cwd full of shell syntax is a path that doesn't exist, not a command", async () => {
    const marker = join(home, "pwned");
    for (const cwd of [
      `$(touch ${marker})`,
      `; touch ${marker}`,
      `\`touch ${marker}\``,
    ]) {
      const out = await shell({ home })({ command: "echo hi", cwd });
      expect(out.status).toBe("error");
      expect(out.error?.message).not.toContain("touch");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test.skipIf(POSIX)(
    "a UNC cwd is refused on Windows before anything touches the network",
    async () => {
      const out = await shell({ home })({
        command: "echo hi",
        cwd: "\\\\attacker.example\\share",
      });
      expect(out.error?.code).toBe("path_refused");
    },
  );
});

describe.skipIf(!POSIX)(
  "SEC N-02: a detached background job can't hold the call open",
  () => {
    const hasSetsid = (() => {
      try {
        return Bun.spawnSync(["sh", "-c", "command -v setsid"]).exitCode === 0;
      } catch {
        return false;
      }
    })();
    test.skipIf(!hasSetsid)(
      "the call ends soon after the shell exits, even with a setsid job keeping stdout open",
      async () => {
        const started = performance.now();
        const out = await shell({ home, drainMs: 100 })({
          command: "setsid sleep 5 & echo started",
          timeoutMs: 30_000,
        });
        expect(out.output).toContain("started");
        expect(performance.now() - started).toBeLessThan(2000);
      },
    );
  },
);
