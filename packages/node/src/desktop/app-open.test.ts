import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Node } from "@bokybot/node";
import type {
  BotId,
  DeviceId,
  ToolCallId,
  ToolCallSandbox,
  ToolDef,
} from "@bokybot/protocol";
import {
  DEFAULT_LAUNCH_GRACE_MS,
  type DesktopSpawn,
  type DesktopSpawnOptions,
  type DesktopToolOptions,
  desktopEntryDirs,
  HOLD_SCRIPT,
  registerDesktopTools,
  type SpawnedChild,
  TERMINALS,
  terminalArgs,
} from "./app-open.ts";
import type { DesktopSession } from "./session.ts";

interface Output {
  status: string;
  output: string;
  exitCode?: number;
  error?: { code: string; message: string };
}
type Handler = (args: unknown, ctx: unknown) => Promise<Output>;

let home = "";
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "boky-scratch-appopen-"));
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

const WAYLAND: DesktopSession = {
  session: "wayland",
  name: "GNOME",
  env: {
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
  },
};

/** A stand-in node that only records the registered tool. */
function harness(options: DesktopToolOptions = {}) {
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
    def: tool.def,
    parse(args: Record<string, unknown>) {
      if (!tool) throw new Error("not registered");
      return tool.def.params.parse(args);
    },
    call(args: Record<string, unknown>, sandbox?: ToolCallSandbox) {
      if (!tool) throw new Error("not registered");
      const parsed = tool.def.params.parse(args);
      return tool.handler(parsed, {
        callId: "call_appopen0001" as ToolCallId,
        deviceId: "dev_appopen0001" as DeviceId,
        risk: "exec",
        signal: new AbortController().signal,
        progress: () => {},
        ...(sandbox ? { sandbox } : {}),
      });
    },
    callRaw(args: Record<string, unknown>, sandbox?: ToolCallSandbox) {
      if (!tool) throw new Error("not registered");
      return tool.handler(args, {
        callId: "call_appopen0001" as ToolCallId,
        deviceId: "dev_appopen0001" as DeviceId,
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

interface Outcome {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
  pid?: number;
}

interface FakeChild {
  pid: number;
  stderr: {
    setEncoding(): void;
    on(event: "data", listener: (chunk: string | Uint8Array) => void): void;
  };
  on(event: string, listener: (...args: never[]) => void): void;
  unref(): void;
  emitStderr(text: string): void;
  emitExit(code: number | null, signal: NodeJS.Signals | null): void;
}

function fakeChild(pid: number): FakeChild {
  const exitHandlers: ((
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void)[] = [];
  const errorHandlers: ((error: unknown) => void)[] = [];
  const stderrHandlers: ((chunk: string | Uint8Array) => void)[] = [];
  return {
    pid,
    stderr: {
      setEncoding() {},
      on(_event, listener) {
        stderrHandlers.push(listener);
      },
    },
    on(event, listener) {
      if (event === "exit") {
        exitHandlers.push(
          listener as unknown as (
            code: number | null,
            signal: NodeJS.Signals | null,
          ) => void,
        );
      } else {
        errorHandlers.push(listener as unknown as (error: unknown) => void);
      }
    },
    unref() {},
    emitStderr(text) {
      for (const handler of stderrHandlers) handler(text);
    },
    emitExit(code, signal) {
      for (const handler of exitHandlers) handler(code, signal);
    },
  };
}

/** Records every spawn and lets the test decide how the launcher answers. */
function recorder(outcome: Outcome = {}) {
  const calls: Call[] = [];
  const spawn: DesktopSpawn = (file, args, options) => {
    calls.push({ file, args: [...args], options });
    const child = fakeChild(outcome.pid ?? 4242);
    queueMicrotask(() => {
      if (outcome.stderr !== undefined) child.emitStderr(outcome.stderr);
      if (outcome.code !== undefined) {
        child.emitExit(outcome.code, outcome.signal ?? null);
      }
    });
    return child as unknown as SpawnedChild;
  };
  return { calls, spawn };
}

function base(over: DesktopToolOptions = {}): DesktopToolOptions {
  return {
    platform: "linux",
    home,
    env: {},
    which: () => undefined,
    exists: () => false,
    session: () => Promise.resolve(WAYLAND),
    launchGraceMs: 5,
    ...over,
  };
}

describe("desktop entry directories", () => {
  test("XDG_DATA_HOME comes first, then each XDG_DATA_DIRS entry, then flatpak", () => {
    expect(
      desktopEntryDirs(
        {
          XDG_DATA_HOME: "/home/u/.local/share",
          XDG_DATA_DIRS: "/usr/local/share:/usr/share",
        },
        "/home/u",
      ),
    ).toEqual([
      "/home/u/.local/share/applications",
      "/usr/local/share/applications",
      "/usr/share/applications",
      "/var/lib/flatpak/exports/share/applications",
      "/home/u/.local/share/flatpak/exports/share/applications",
    ]);
  });

  test("defaults are ~/.local/share and /usr/local/share:/usr/share", () => {
    expect(desktopEntryDirs({}, "/home/u")).toEqual([
      "/home/u/.local/share/applications",
      "/usr/local/share/applications",
      "/usr/share/applications",
      "/var/lib/flatpak/exports/share/applications",
      "/home/u/.local/share/flatpak/exports/share/applications",
    ]);
  });
});

describe("opening a desktop entry", () => {
  test("the .desktop file is looked up in XDG order and launched with gio", async () => {
    const seen: string[] = [];
    const rec = recorder();
    const h = harness(
      base({
        env: { XDG_DATA_DIRS: "/usr/local/share:/usr/share" },
        exists: (path) => {
          seen.push(path);
          return path === "/usr/share/applications/firefox.desktop";
        },
        which: (command) => (command === "gio" ? "/usr/bin/gio" : undefined),
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "firefox" });
    expect(out.status).toBe("ok");
    expect(seen).toEqual([
      join(home, ".local/share/applications/firefox.desktop"),
      "/usr/local/share/applications/firefox.desktop",
      "/usr/share/applications/firefox.desktop",
    ]);
    expect(rec.calls[0]?.file).toBe("/usr/bin/gio");
    expect(rec.calls[0]?.args).toEqual([
      "launch",
      "/usr/share/applications/firefox.desktop",
    ]);
  });

  test("a .desktop suffix is stripped before lookup, and gtk-launch gets the id", async () => {
    const rec = recorder();
    const h = harness(
      base({
        exists: (path) => path.endsWith("/org.gnome.Nautilus.desktop"),
        which: (command) =>
          command === "gtk-launch" ? "/usr/bin/gtk-launch" : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "org.gnome.Nautilus.desktop" });
    expect(out.status).toBe("ok");
    expect(rec.calls[0]?.file).toBe("/usr/bin/gtk-launch");
    expect(rec.calls[0]?.args).toEqual(["org.gnome.Nautilus"]);
  });

  test("without gio or gtk-launch, kioclient exec opens the entry's file", async () => {
    const rec = recorder();
    const h = harness(
      base({
        exists: () => true,
        which: (command) =>
          command === "kioclient" ? "/usr/bin/kioclient" : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "firefox" });
    expect(out.status).toBe("ok");
    expect(rec.calls[0]?.file).toBe("/usr/bin/kioclient");
    expect(rec.calls[0]?.args).toEqual([
      "exec",
      join(home, ".local/share/applications/firefox.desktop"),
    ]);
  });

  test("an app with no desktop entry is app_not_found, and nothing is spawned", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const out = await h.call({ app: "firefox" });
    expect(out.error?.code).toBe("app_not_found");
    expect(rec.calls).toHaveLength(0);
  });

  test("with no launcher installed the call says so instead of guessing", async () => {
    const rec = recorder();
    const h = harness(base({ exists: () => true, spawn: rec.spawn }));
    const out = await h.call({ app: "firefox" });
    expect(out.error?.code).toBe("no_launcher");
    expect(rec.calls).toHaveLength(0);
  });
});

describe("opening a URL or a path", () => {
  test("an https URL goes to xdg-open as one argument", async () => {
    const rec = recorder();
    const h = harness(
      base({
        which: (command) =>
          command === "xdg-open" ? "/usr/bin/xdg-open" : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ url: "https://example.com/a b?c=1" });
    expect(out.status).toBe("ok");
    expect(rec.calls[0]?.file).toBe("/usr/bin/xdg-open");
    expect(rec.calls[0]?.args).toEqual(["https://example.com/a b?c=1"]);
  });

  test("a home-relative path is resolved like shell's cwd", async () => {
    const rec = recorder();
    const h = harness(
      base({
        which: (command) =>
          command === "xdg-open" ? "/usr/bin/xdg-open" : undefined,
        spawn: rec.spawn,
      }),
    );
    await h.call({ url: "~/notes.txt" });
    expect(rec.calls[0]?.args).toEqual([join(home, "notes.txt")]);
  });

  test("javascript:, data: and other schemes are refused before any program sees them", async () => {
    const rec = recorder();
    const h = harness(
      base({
        which: () => "/usr/bin/xdg-open",
        spawn: rec.spawn,
      }),
    );
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "ftp://example.com/file",
    ]) {
      const out = await h.call({ url });
      expect(out.error?.code).toBe("bad_url");
    }
    expect(rec.calls).toHaveLength(0);
  });

  test("without xdg-open the call says no_launcher", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const out = await h.call({ url: "https://example.com" });
    expect(out.error?.code).toBe("no_launcher");
    expect(rec.calls).toHaveLength(0);
  });
});

describe("running a command", () => {
  test("an argv is spawned as separate arguments, never joined into a shell line", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const out = await h.call({
      command: ["echo", "a b", "; rm -rf ~", "$(id)"],
    });
    expect(out.status).toBe("ok");
    expect(rec.calls[0]?.file).toBe("echo");
    expect(rec.calls[0]?.args).toEqual(["a b", "; rm -rf ~", "$(id)"]);
  });

  test("a cwd that doesn't exist is refused before anything runs", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const out = await h.call({
      command: ["echo", "hi"],
      cwd: "/definitely/not/a/directory",
    });
    expect(out.error?.code).toBe("not_found");
    expect(rec.calls).toHaveLength(0);
  });

  const conventions: readonly (readonly [string, readonly string[]])[] = [
    ["gnome-terminal", ["--"]],
    ["kgx", ["--"]],
    ["ptyxis", ["--"]],
    ["konsole", ["-e"]],
    ["xfce4-terminal", ["-x"]],
    ["alacritty", ["-e"]],
    ["kitty", []],
    ["wezterm", ["start", "--"]],
    ["foot", ["-e"]],
    ["xterm", ["-e"]],
    ["x-terminal-emulator", ["-e"]],
  ];

  for (const [terminal, prefix] of conventions) {
    test(`${terminal} gets its own argument convention`, async () => {
      const rec = recorder();
      const h = harness(
        base({
          which: (command) =>
            command === terminal ? `/usr/bin/${terminal}` : undefined,
          spawn: rec.spawn,
        }),
      );
      const out = await h.call({
        command: ["htop"],
        terminal: true,
        hold: false,
      });
      expect(out.status).toBe("ok");
      expect(rec.calls[0]?.file).toBe(`/usr/bin/${terminal}`);
      expect(rec.calls[0]?.args).toEqual([...prefix, "htop"]);
    });
  }

  test("$TERMINAL wins over the built-in list", async () => {
    const rec = recorder();
    const h = harness(
      base({
        env: { TERMINAL: "kitty" },
        which: (command) =>
          command === "kitty" || command === "xterm"
            ? `/usr/bin/${command}`
            : undefined,
        spawn: rec.spawn,
      }),
    );
    await h.call({ command: ["htop"], terminal: true, hold: false });
    expect(rec.calls[0]?.args).toEqual(["htop"]);
  });

  test("hold (the default) keeps argv as positional parameters behind a constant script", async () => {
    const rec = recorder();
    const h = harness(
      base({
        which: (command) =>
          command === "kitty" ? "/usr/bin/kitty" : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({
      command: ["echo", "a b; rm -rf ~"],
      terminal: true,
    });
    expect(out.status).toBe("ok");
    expect(rec.calls[0]?.args).toEqual([
      "sh",
      "-c",
      HOLD_SCRIPT,
      "sh",
      "echo",
      "a b; rm -rf ~",
    ]);
  });

  test("with no terminal installed the call says no_terminal", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const out = await h.call({ command: ["htop"], terminal: true });
    expect(out.error?.code).toBe("no_terminal");
    expect(rec.calls).toHaveLength(0);
  });
});

describe("session and launcher failures", () => {
  test("no signed-in desktop is no_desktop, and nothing is spawned", async () => {
    const rec = recorder();
    const h = harness(
      base({
        session: () => Promise.resolve({ session: "none", env: {} }),
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "firefox" });
    expect(out.error).toEqual({
      code: "no_desktop",
      message: "nobody is signed in to a desktop on this device",
    });
    expect(rec.calls).toHaveLength(0);
  });

  test("a launcher that exits non-zero reports its code and cleaned stderr", async () => {
    const rec = recorder({
      code: 3,
      stderr: "boom\u0000\u001b[31m at /tmp/x.desktop\n",
    });
    const h = harness(
      base({
        exists: () => true,
        which: (command) => (command === "gio" ? "/usr/bin/gio" : undefined),
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "firefox" });
    expect(out.status).toBe("error");
    expect(out.exitCode).toBe(3);
    expect(out.error?.code).toBe("launch_failed");
    expect(out.error?.message).toContain("exited with code 3");
    expect(out.error?.message).toContain("boom");
    expect(out.error?.message).not.toContain("\u001b");
    expect(out.error?.message).not.toContain("\u0000");
  });

  test("a launcher still running after the grace counts as opened, and names the pid", async () => {
    const rec = recorder({ pid: 4321 });
    const h = harness(
      base({
        exists: () => true,
        which: (command) => (command === "gio" ? "/usr/bin/gio" : undefined),
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "firefox" });
    expect(out).toEqual({
      status: "ok",
      output: "Opened firefox on the desktop (GNOME on Wayland); pid 4321.",
    });
  });

  test("a sandboxed call never reaches the desktop", async () => {
    const rec = recorder();
    const h = harness(base({ spawn: rec.spawn }));
    const out = await h.call(
      { app: "firefox" },
      {
        bot: "bot_appopen01" as BotId,
        roots: [],
      },
    );
    expect(out.error?.code).toBe("sandboxed");
    expect(rec.calls).toHaveLength(0);
  });
});

describe("the arguments", () => {
  const h = harness(base());

  test("exactly one of app, command or url is required", () => {
    expect(() => h.parse({})).toThrow();
    expect(() => h.parse({ app: "firefox", command: ["firefox"] })).toThrow();
    expect(() =>
      h.parse({ command: ["firefox"], url: "https://example.com" }),
    ).toThrow();
    expect(() => h.parse({ app: "firefox", url: "/tmp/x" })).toThrow();
  });

  test("terminal only goes with command, hold only with terminal", () => {
    expect(() =>
      h.parse({ url: "https://example.com", terminal: true }),
    ).toThrow();
    expect(() => h.parse({ command: ["x"], hold: true })).toThrow();
    expect(() => h.parse({ url: "https://example.com", hold: true })).toThrow();
    expect(() =>
      h.parse({ command: ["x"], terminal: true, hold: false }),
    ).not.toThrow();
  });

  test("an app id with a slash, traversal or a leading dash is refused", () => {
    for (const app of ["a/b", "../evil", "..", "-x", ".hidden"]) {
      expect(() => h.parse({ app })).toThrow();
    }
  });

  test("command is a non-empty argv of bounded strings", () => {
    expect(() => h.parse({ command: [] })).toThrow();
    expect(() => h.parse({ command: ["x".repeat(4097)] })).toThrow();
    expect(() =>
      h.parse({ command: Array.from({ length: 65 }, () => "x") }),
    ).toThrow();
    expect(() => h.parse({ command: ["a\u0000b"] })).toThrow();
  });
});

describe("terminalArgs", () => {
  test("every listed terminal has a convention, and an unknown one falls back to -e", () => {
    for (const terminal of TERMINALS) {
      expect(terminalArgs(terminal, ["x"]).at(-1)).toBe("x");
    }
    expect(terminalArgs("urxvt", ["x"])).toEqual(["-e", "x"]);
  });
});

describe("macOS (darwin)", () => {
  const mac = (over: DesktopToolOptions = {}): DesktopToolOptions =>
    base({
      platform: "darwin",
      session: () => {
        throw new Error("desktopSession should not be called on macOS");
      },
      ...over,
    });

  test("app opens via `open -a <app>` with macOS label", async () => {
    const rec = recorder({ pid: 4321 });
    const h = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({ app: "Safari" });
    expect(out).toEqual({
      status: "ok",
      output: "Opened Safari on the desktop (macOS); pid 4321.",
    });
    expect(rec.calls[0]?.file).toBe("/usr/bin/open");
    expect(rec.calls[0]?.args).toEqual(["-a", "Safari"]);
    expect(rec.calls[0]?.options.cwd).toBe(home);
  });

  test("app returns no_launcher when `open` is missing", async () => {
    const rec = recorder();
    const h = harness(mac({ spawn: rec.spawn }));
    const out = await h.call({ app: "Safari" });
    expect(out.error).toEqual({
      code: "no_launcher",
      message: "app_open: open is not installed on this device",
    });
    expect(rec.calls).toHaveLength(0);
  });

  test("app defense-in-depth rejects empty, dash, slash, backslash, traversal, NUL and control characters", async () => {
    const rec = recorder();
    const h = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    for (const app of [
      "",
      "   ",
      "-a",
      "a/b",
      "a\\b",
      "..",
      "a..b",
      "Safari\0",
      "Safari\n",
      "Safari\u001b",
      "Safari\u007f",
    ]) {
      const out = await h.callRaw({ app });
      expect(out.error?.code).toBe("invalid_params");
    }
    expect(rec.calls).toHaveLength(0);
  });

  test("url opens http(s), file:// and resolved local paths via `open`", async () => {
    const rec = recorder();
    const h = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    const web = await h.call({ url: "https://example.com/a b?c=1" });
    expect(web.status).toBe("ok");
    expect(web.output).toContain("(macOS)");
    expect(rec.calls[0]?.file).toBe("/usr/bin/open");
    expect(rec.calls[0]?.args).toEqual(["https://example.com/a b?c=1"]);

    await h.call({ url: "~/notes.txt" });
    expect(rec.calls[1]?.args).toEqual([join(home, "notes.txt")]);

    await h.call({ url: "file:///tmp/page.html" });
    expect(rec.calls[2]?.args).toEqual(["file:///tmp/page.html"]);
  });

  test("url refuses bad schemes and reports no_launcher when `open` is missing", async () => {
    const rec = recorder();
    const hWithOpen = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "ftp://example.com/file",
    ]) {
      const out = await hWithOpen.call({ url });
      expect(out.error?.code).toBe("bad_url");
    }
    expect(rec.calls).toHaveLength(0);

    const hNoOpen = harness(mac({ spawn: rec.spawn }));
    const missing = await hNoOpen.call({ url: "https://example.com" });
    expect(missing.error).toEqual({
      code: "no_launcher",
      message: "app_open: open is not installed on this device",
    });
    expect(rec.calls).toHaveLength(0);
  });

  test("command without terminal spawns argv directly with macOS label", async () => {
    const rec = recorder({ pid: 7777 });
    const h = harness(mac({ spawn: rec.spawn }));
    const out = await h.call({
      command: ["echo", "a b", "; rm -rf ~", "$(id)"],
    });
    expect(out).toEqual({
      status: "ok",
      output: "Opened echo on the desktop (macOS); pid 7777.",
    });
    expect(rec.calls[0]?.file).toBe("echo");
    expect(rec.calls[0]?.args).toEqual(["a b", "; rm -rf ~", "$(id)"]);
  });

  test("empty command or bad cwd is refused before spawn", async () => {
    const rec = recorder();
    const h = harness(mac({ spawn: rec.spawn }));
    expect((await h.callRaw({ command: [] })).error?.code).toBe(
      "invalid_params",
    );
    expect(
      (
        await h.call({
          command: ["echo", "hi"],
          cwd: "/definitely/not/a/directory",
        })
      ).error?.code,
    ).toBe("not_found");
    expect(rec.calls).toHaveLength(0);
  });

  test("command with terminal prefers $TERMINAL or installed emulator over Terminal.app", async () => {
    const rec = recorder();
    const h = harness(
      mac({
        env: { TERMINAL: "kitty" },
        which: (cmd) =>
          cmd === "kitty" || cmd === "open" ? `/usr/bin/${cmd}` : undefined,
        spawn: rec.spawn,
      }),
    );
    const out = await h.call({
      command: ["htop"],
      terminal: true,
      hold: false,
    });
    expect(out.status).toBe("ok");
    expect(out.output).toContain("(macOS)");
    expect(rec.calls[0]?.file).toBe("/usr/bin/kitty");
    expect(rec.calls[0]?.args).toEqual(["htop"]);
  });

  test("command with terminal falls back to `open -a Terminal --args` for both hold=true and hold=false", async () => {
    const rec = recorder();
    const h = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    const held = await h.call({
      command: ["echo", "a b; rm -rf ~"],
      terminal: true,
    });
    expect(held.status).toBe("ok");
    expect(held.output).toContain("(macOS)");
    expect(rec.calls[0]?.file).toBe("/usr/bin/open");
    expect(rec.calls[0]?.args).toEqual([
      "-a",
      "Terminal",
      "--args",
      "sh",
      "-c",
      HOLD_SCRIPT,
      "sh",
      "echo",
      "a b; rm -rf ~",
    ]);

    const unheld = await h.call({
      command: ["htop", "--tree"],
      terminal: true,
      hold: false,
    });
    expect(unheld.status).toBe("ok");
    expect(rec.calls[1]?.file).toBe("/usr/bin/open");
    expect(rec.calls[1]?.args).toEqual([
      "-a",
      "Terminal",
      "--args",
      "htop",
      "--tree",
    ]);
  });

  test("command with terminal refuses leading '-' program and returns no_terminal when neither emulator nor open exists", async () => {
    const rec = recorder();
    const hWithOpen = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    const badDash = await hWithOpen.call({
      command: ["--config", "/tmp/evil"],
      terminal: true,
    });
    expect(badDash.error).toEqual({
      code: "invalid_params",
      message: "app_open: command can't start with '-' in a terminal",
    });

    const hNothing = harness(mac({ spawn: rec.spawn }));
    const noTerm = await hNothing.call({
      command: ["htop"],
      terminal: true,
    });
    expect(noTerm.error).toEqual({
      code: "no_terminal",
      message: "app_open: no terminal emulator is installed on this device",
    });
    expect(rec.calls).toHaveLength(0);
  });

  test("sandboxed call on macOS is refused before spawn, and launcher non-zero exit is reported", async () => {
    const rec = recorder({ code: 1, stderr: "Unable to find application\n" });
    const h = harness(
      mac({
        which: (cmd) => (cmd === "open" ? "/usr/bin/open" : undefined),
        spawn: rec.spawn,
      }),
    );
    const boxed = await h.call(
      { app: "Safari" },
      { bot: "bot_appopen01" as BotId, roots: [] },
    );
    expect(boxed.error?.code).toBe("sandboxed");
    expect(rec.calls).toHaveLength(0);

    const failed = await h.call({ app: "MissingApp" });
    expect(failed.status).toBe("error");
    expect(failed.exitCode).toBe(1);
    expect(failed.error?.code).toBe("launch_failed");
    expect(failed.error?.message).toContain("Unable to find application");
  });

  test("Flatpak exported desktop entries prefer `flatpak run <id>` over `gio launch` when flatpak is installed", async () => {
    const rec = recorder();
    const desktopPath =
      "/var/lib/flatpak/exports/share/applications/com.stremio.Stremio.desktop";
    const h = harness({
      platform: "linux",
      home,
      env: {},
      exists: (p) => p === desktopPath,
      which: (cmd) =>
        cmd === "flatpak"
          ? "/usr/bin/flatpak"
          : cmd === "gio"
            ? "/usr/bin/gio"
            : undefined,
      spawn: rec.spawn,
      session: async () => WAYLAND,
      launchGraceMs: 5,
    });
    const out = await h.call({ app: "com.stremio.Stremio" });
    expect(out.status).toBe("ok");
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]?.file).toBe("/usr/bin/flatpak");
    expect(rec.calls[0]?.args).toEqual(["run", "com.stremio.Stremio"]);

    // Falls back to gio launch if flatpak binary is unavailable.
    const rec2 = recorder();
    const hFallback = harness({
      platform: "linux",
      home,
      env: {},
      exists: (p) => p === desktopPath,
      which: (cmd) => (cmd === "gio" ? "/usr/bin/gio" : undefined),
      spawn: rec2.spawn,
      session: async () => WAYLAND,
      launchGraceMs: 5,
    });
    const out2 = await hFallback.call({ app: "com.stremio.Stremio" });
    expect(out2.status).toBe("ok");
    expect(rec2.calls[0]?.file).toBe("/usr/bin/gio");
    expect(rec2.calls[0]?.args).toEqual(["launch", desktopPath]);
  });
});

describe("launch grace", () => {
  test("defaults to 500 ms so a successful launch returns quickly", () => {
    expect(DEFAULT_LAUNCH_GRACE_MS).toBe(500);
  });
});
