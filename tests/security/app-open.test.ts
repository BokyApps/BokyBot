/**
 * Abuse cases for RA-20, the `app_open` tool. TASKS.md rule 6, threat model T4.13/T6.05.
 *
 * The Hub may auto-approve an exec call (the default `smart` policy has `exec: "auto"`), so the
 * node must hold the line itself:
 *
 * - a `command` is an argv and stays one: shell metacharacters are literal elements, and no
 *   shell is ever spawned except the fixed, constant hold wrapper;
 * - an `app` id can't traverse (`..`), name a path (`/`) or look like an option (`-`);
 * - a `url` can't use a scheme that runs code (`javascript:`, `data:`);
 * - a `sandboxed` run never reaches the desktop;
 * - the node's own credential (INV-24) never reaches the child environment.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Node } from "@bokybot/node";
import {
  type DesktopSpawn,
  type DesktopSpawnOptions,
  type DesktopToolOptions,
  HOLD_SCRIPT,
  registerDesktopTools,
  type SpawnedChild,
} from "@bokybot/node";
import type {
  BotId,
  DeviceId,
  ToolCallId,
  ToolCallSandbox,
  ToolDef,
} from "@bokybot/protocol";

const CANARY = "canary-app-open-0123456789";

interface Output {
  status: string;
  output: string;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

let home = "";
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "boky-scratch-appopen-sec-"));
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

function harness(options: DesktopToolOptions) {
  let tool: { def: ToolDef; handler: Handler } | undefined;
  registerDesktopTools(
    {
      registerTool(def: ToolDef, handler: Handler) {
        tool = { def, handler };
      },
    } as unknown as Node,
    options,
  );
  if (!tool) throw new Error("not registered");
  return {
    parse(args: Record<string, unknown>) {
      if (!tool) throw new Error("not registered");
      return tool.def.params.parse(args);
    },
    call(args: Record<string, unknown>, sandbox?: ToolCallSandbox) {
      if (!tool) throw new Error("not registered");
      const parsed = tool.def.params.parse(args);
      return tool.handler(parsed, {
        callId: "call_appsec000001" as ToolCallId,
        deviceId: "dev_appsec000001" as DeviceId,
        risk: "exec",
        signal: new AbortController().signal,
        progress: () => {},
        ...(sandbox ? { sandbox } : {}),
      });
    },
    callRaw(args: Record<string, unknown>, sandbox?: ToolCallSandbox) {
      if (!tool) throw new Error("not registered");
      return tool.handler(args, {
        callId: "call_appsec000001" as ToolCallId,
        deviceId: "dev_appsec000001" as DeviceId,
        risk: "exec",
        signal: new AbortController().signal,
        progress: () => {},
        ...(sandbox ? { sandbox } : {}),
      });
    },
  };
}

interface Call {
  file: string;
  args: string[];
  options: DesktopSpawnOptions;
}

function fakeChild(): SpawnedChild {
  const noop = () => {};
  return {
    pid: 5555,
    stderr: {
      setEncoding: noop,
      on: noop,
    },
    on: noop,
    unref: noop,
  } as unknown as SpawnedChild;
}

function recorder() {
  const calls: Call[] = [];
  const spawn: DesktopSpawn = (file, args, options) => {
    calls.push({ file, args: [...args], options });
    return fakeChild();
  };
  return { calls, spawn };
}

const SESSION = {
  session: "wayland" as const,
  name: "GNOME",
  env: {
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DISPLAY: ":0",
  },
};

function base(over: DesktopToolOptions = {}): DesktopToolOptions {
  return {
    platform: "linux",
    home,
    env: {},
    which: () => undefined,
    exists: () => false,
    session: () => Promise.resolve(SESSION),
    launchGraceMs: 5,
    ...over,
  };
}

const SHELLS = new Set([
  "sh",
  "bash",
  "dash",
  "zsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "pwsh",
]);

describe("SEC RA-20: an argv is never a shell line", () => {
  test("metacharacters reach spawn as literal elements, and no shell is started", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const argv = ["echo", "; rm -rf ~", "$(id)", "`id`", "a && b | c"];
    const out = await h.call({ command: argv });
    expect(out.status).toBe("ok");
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.file).toBe("echo");
    expect(rec.calls[0]?.args).toEqual(argv.slice(1));
    for (const call of rec.calls) {
      expect(SHELLS.has(call.file.split("/").at(-1) ?? "")).toBe(false);
    }
  });

  test("the hold wrapper is constant, and the argv rides behind it as positional parameters", async () => {
    const rec = recorder();
    const h = harness(
      base({
        which: (command) =>
          command === "kitty" ? "/usr/bin/kitty" : undefined,
        spawn: rec.spawn,
      }),
    );
    const argv = ["echo", "; rm -rf ~", "$(id)"];
    const out = await h.call({ command: argv, terminal: true });
    expect(out.status).toBe("ok");
    const call = rec.calls[0];
    expect(call?.file).toBe("/usr/bin/kitty");
    expect(call?.args.slice(0, 4)).toEqual(["sh", "-c", HOLD_SCRIPT, "sh"]);
    expect(call?.args.slice(4)).toEqual(argv);
    expect(HOLD_SCRIPT).not.toContain("rm -rf");
    expect(HOLD_SCRIPT).not.toContain("$(");
    // The only shell process is that fixed wrapper; everything else is the argv itself.
    expect(SHELLS.has(call?.file.split("/").at(-1) ?? "")).toBe(false);
  });
});

describe("SEC RA-20: a terminal never reads the command as its own options or syntax", () => {
  test("a program that looks like an option is refused before any terminal starts (kitty --config)", async () => {
    const rec = recorder();
    const h = harness(
      base({
        which: (command) =>
          command === "kitty" ? "/usr/bin/kitty" : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({
      command: ["--config", "/tmp/attacker.conf"],
      terminal: true,
      hold: false,
    });
    expect(out.status).not.toBe("ok");
    expect(out.error?.code).toBe("invalid_params");
    expect(rec.calls).toHaveLength(0);
  });

  test("on Windows a terminal command never reaches cmd.exe or wt, whose parsers would split it", async () => {
    const rec = recorder();
    const h = harness(
      base({
        platform: "win32",
        which: (command) => `C:\\Windows\\System32\\${command}`,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({
      command: ["echo", "safe&calc.exe"],
      terminal: true,
    });
    expect(out.status).not.toBe("ok");
    expect(out.error?.code).toBe("unsupported");
    expect(rec.calls).toHaveLength(0);
  });

  test("on Windows a batch file is refused, since cmd.exe would parse its arguments", async () => {
    const rec = recorder();
    const h = harness(base({ platform: "win32", spawn: rec.spawn }));
    const out = await h.call({ command: ["run.CMD", "a&calc.exe"] });
    expect(out.error?.code).toBe("unsupported");
    expect(rec.calls).toHaveLength(0);
  });
});

describe("SEC RA-20: an app id is an id, never a path or an option", () => {
  test("slashes, traversal, hidden names and leading dashes are refused before a lookup", () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn, exists: () => true }));
    for (const app of ["a/b", "../evil", "..", "-x", ".hidden", "x/../../y"]) {
      expect(() => h.parse({ app })).toThrow();
    }
    expect(rec.calls).toHaveLength(0);
  });
});

describe("SEC RA-20: a URL scheme that runs code is refused", () => {
  test("javascript: and data: never reach xdg-open", async () => {
    const rec = recorder();
    const h = harness(
      base({ which: () => "/usr/bin/xdg-open", spawn: rec.spawn }),
    );
    for (const url of [
      "javascript:alert(document.cookie)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
    ]) {
      const out = await h.call({ url });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("bad_url");
    }
    expect(rec.calls).toHaveLength(0);
  });
});

describe("SEC RA-20: a confined run cannot open a window on the host desktop", () => {
  test("a sandboxed call is refused before session discovery or spawn", async () => {
    const rec = recorder();
    let asked = false;
    const h = harness(
      base({
        spawn: rec.spawn,
        session: () => {
          asked = true;
          return Promise.resolve(SESSION);
        },
      }),
    );
    const out = await h.call(
      { command: ["xterm"] },
      { bot: "bot_appsec00001" as BotId, roots: [] },
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sandboxed");
    expect(asked).toBe(false);
    expect(rec.calls).toHaveLength(0);
  });
});

describe("SEC RA-20: the node's own environment never reaches the child", () => {
  test("BOKY_* variables are absent from what the launcher runs with", async () => {
    const rec = recorder();
    const h = harness(
      base({
        env: {
          BOKY_NODE_TOKEN: CANARY,
          BOKY_HUB_URL: `wss://${CANARY}.example`,
          boky_node_token: CANARY,
          AWS_SECRET_ACCESS_KEY: CANARY,
          PATH: "/usr/bin",
        },
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ command: ["echo", "hi"] });
    expect(out.status).toBe("ok");
    const env = rec.calls[0]?.options.env ?? {};
    for (const name of Object.keys(env)) {
      expect(name.toUpperCase().startsWith("BOKY_")).toBe(false);
    }
    expect(JSON.stringify(env)).not.toContain(CANARY);
    // The desktop's own variables still arrive, or nothing would reach a screen.
    expect(env.DISPLAY).toBe(":0");
    expect(env.WAYLAND_DISPLAY).toBe("wayland-0");
  });
});

describe("SEC RA-20: macOS launcher boundaries", () => {
  const macBase = (over: DesktopToolOptions = {}): DesktopToolOptions =>
    base({
      platform: "darwin",
      which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
      ...over,
    });

  test("command and Terminal.app fallback keep argv literal with zero shell interpolation", async () => {
    const rec = recorder();
    const h = harness(macBase({ spawn: rec.spawn }));
    const argv = ["echo", "; rm -rf ~", "$(id)", "`id`", "a && b | c"];

    const direct = await h.call({ command: argv });
    expect(direct.status).toBe("ok");
    expect(rec.calls[0]?.file).toBe("echo");
    expect(rec.calls[0]?.args).toEqual(argv.slice(1));

    const held = await h.call({ command: argv, terminal: true });
    expect(held.status).toBe("ok");
    expect(rec.calls[1]?.file).toBe("/usr/bin/open");
    expect(rec.calls[1]?.args).toEqual([
      "-a",
      "Terminal",
      "--args",
      "sh",
      "-c",
      HOLD_SCRIPT,
      "sh",
      ...argv,
    ]);

    const unheld = await h.call({
      command: argv,
      terminal: true,
      hold: false,
    });
    expect(unheld.status).toBe("ok");
    expect(rec.calls[2]?.file).toBe("/usr/bin/open");
    expect(rec.calls[2]?.args).toEqual(["-a", "Terminal", "--args", ...argv]);

    for (const call of rec.calls) {
      expect(SHELLS.has(call.file.split("/").at(-1) ?? "")).toBe(false);
    }
  });

  test("a leading-dash program is refused in terminal mode before open or any emulator starts", async () => {
    const rec = recorder();
    const h = harness(
      macBase({
        which: (cmd) =>
          cmd === "open" || cmd === "kitty" ? `/usr/bin/${cmd}` : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({
      command: ["--config", "/tmp/attacker.conf"],
      terminal: true,
      hold: false,
    });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("invalid_params");
    expect(rec.calls).toHaveLength(0);
  });

  test("app defense-in-depth refuses traversal, paths, leading dashes, NUL and control characters", async () => {
    const rec = recorder();
    const h = harness(macBase({ spawn: rec.spawn }));
    for (const app of [
      "",
      "-a",
      "--args",
      "a/b",
      "a\\b",
      "../Safari",
      "Safari..App",
      "Safari\0",
      "Safari\r\n",
      "Safari\u001b[2J",
      "Safari\u007f",
    ]) {
      const out = await h.callRaw({ app });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("invalid_params");
    }
    expect(rec.calls).toHaveLength(0);
  });

  test("bad URL schemes never reach open, and resolved URL targets never pass option flags", async () => {
    const rec = recorder();
    const h = harness(macBase({ spawn: rec.spawn }));
    for (const url of [
      "javascript:alert(document.cookie)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
    ]) {
      const out = await h.call({ url });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("bad_url");
    }
    expect(rec.calls).toHaveLength(0);

    // Even a filename starting with '-' resolves under home rather than passing '-a' to `open`.
    const dashFile = await h.call({ url: "-a" });
    expect(dashFile.status).toBe("ok");
    expect(rec.calls[0]?.args[0]?.startsWith("-")).toBe(false);
    expect(rec.calls[0]?.args[0]).toBe(join(home, "-a"));
  });

  test("a sandboxed call never reaches open on macOS", async () => {
    const rec = recorder();
    const h = harness(macBase({ spawn: rec.spawn }));
    const out = await h.call(
      { app: "Safari" },
      { bot: "bot_appsec00001" as BotId, roots: [] },
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("sandboxed");
    expect(rec.calls).toHaveLength(0);
  });

  test("BOKY_* and non-allowlisted variables are stripped from child env on macOS", async () => {
    const rec = recorder();
    const h = harness(
      macBase({
        env: {
          BOKY_NODE_TOKEN: CANARY,
          BOKY_HUB_URL: `wss://${CANARY}.example`,
          boky_node_token: CANARY,
          AWS_SECRET_ACCESS_KEY: CANARY,
          PATH: "/usr/bin:/bin",
          HOME: home,
        },
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "Safari" });
    expect(out.status).toBe("ok");
    const env = rec.calls[0]?.options.env ?? {};
    for (const name of Object.keys(env)) {
      expect(name.toUpperCase().startsWith("BOKY_")).toBe(false);
    }
    expect(JSON.stringify(env)).not.toContain(CANARY);
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe(home);
    expect(env.TERM).toBe("dumb");
  });
});
