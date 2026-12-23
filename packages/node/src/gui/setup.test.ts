/**
 * RA-11c: `gui-setup` is the person's explicit opt-in. These tests drive the real file
 * writes in a throw-away home and an injected command runner, so no systemd and no
 * GNOME Shell is touched.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type SetupRunner, systemdQuote } from "./setup.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "boky-gui-setup-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function io() {
  const lines: string[] = [];
  return {
    out: (text: string) => lines.push(text),
    err: (text: string) => lines.push(text),
    text: () => lines.join(""),
  };
}

function recorder(fail: Record<string, number> = {}) {
  const calls: string[][] = [];
  const run: SetupRunner = async (cmd) => {
    calls.push([...cmd]);
    const code = fail[cmd.join(" ")] ?? 0;
    return { code, stderr: code === 0 ? "" : "the command failed" };
  };
  return { run, calls };
}

const EXE = "/opt/bokybot/bokybot-node";

function unitPath(root: string): string {
  return join(root, ".config/systemd/user/bokybot-gui-helper.service");
}

function dropInPath(root: string): string {
  return join(root, ".config/systemd/user/bokybot-node.service.d/gui.conf");
}

function extensionDir(root: string): string {
  return join(
    root,
    ".local/share/gnome-shell/extensions/bokybot-windows@myburgh.rocks",
  );
}

describe("RA-11 gui-setup writes the opt-in", () => {
  test("it explains itself and writes nothing with --help", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main(["--help"], { home: root, env: {}, io: out, run: runner.run }),
    ).toBe(0);
    expect(out.text()).toContain("bokybot-node gui-setup");
    expect(runner.calls).toEqual([]);
    expect(existsSync(unitPath(root))).toBe(false);
  });

  test("on GNOME it installs the extension, the helper unit and the BOKY_GUI drop-in", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    const code = await main([], {
      home: root,
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
      io: out,
      run: runner.run,
      execPath: EXE,
      platform: "linux",
    });
    expect(code).toBe(0);

    expect(readFileSync(unitPath(root), "utf8")).toBe(
      `[Unit]
Description=BokyBot GUI helper
PartOf=graphical-session.target
After=graphical-session.target

[Service]
ExecStart="${EXE}" gui-helper
Restart=on-failure

[Install]
WantedBy=graphical-session.target
`,
    );
    expect(readFileSync(dropInPath(root), "utf8")).toBe(
      "[Service]\nEnvironment=BOKY_GUI=on\n",
    );

    const files = join(
      import.meta.dir,
      "../../desktop/gnome/bokybot-windows@myburgh.rocks",
    );
    for (const name of ["extension.js", "metadata.json", "windows.js"]) {
      expect(readFileSync(join(extensionDir(root), name), "utf8")).toBe(
        readFileSync(join(files, name), "utf8"),
      );
    }
    // Type-only, and GNOME Shell cannot load it: it must not go into the extension dir.
    expect(existsSync(join(extensionDir(root), "windows.d.ts"))).toBe(false);

    expect(runner.calls).toEqual([
      ["gnome-extensions", "enable", "bokybot-windows@myburgh.rocks"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "--now", "bokybot-gui-helper.service"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "restart", "bokybot-node.service"],
    ]);
    // GNOME on Wayland only loads a new extension at the next sign-in.
    expect(out.text()).toContain("sign out and in again");
  });

  test("on KDE it skips the GNOME extension and says KWin needs no install", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        io: out,
        run: runner.run,
        execPath: EXE,
        platform: "linux",
      }),
    ).toBe(0);
    expect(existsSync(extensionDir(root))).toBe(false);
    expect(existsSync(unitPath(root))).toBe(true);
    expect(runner.calls.map((cmd) => cmd[0])).toEqual([
      "systemctl",
      "systemctl",
      "systemctl",
      "systemctl",
    ]);
    expect(out.text()).toContain("KWin");
  });

  test("on Umbriel it skips the GNOME extension and reports Umbriel IPC", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "umbriel" },
        io: out,
        run: runner.run,
        execPath: EXE,
        platform: "linux",
      }),
    ).toBe(0);
    expect(existsSync(extensionDir(root))).toBe(false);
    expect(existsSync(unitPath(root))).toBe(true);
    expect(runner.calls.map((cmd) => cmd[0])).toEqual([
      "systemctl",
      "systemctl",
      "systemctl",
      "systemctl",
    ]);
    expect(out.text()).toContain("Umbriel IPC socket");
  });

  test("on Hyprland / Omarchy it skips the GNOME extension and reports Hyprland IPC", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main([], {
        home: root,
        env: {
          XDG_CURRENT_DESKTOP: "Hyprland",
          HYPRLAND_INSTANCE_SIGNATURE: "omarchy_sig",
        },
        io: out,
        run: runner.run,
        execPath: EXE,
        platform: "linux",
      }),
    ).toBe(0);
    expect(existsSync(extensionDir(root))).toBe(false);
    expect(existsSync(unitPath(root))).toBe(true);
    expect(runner.calls.map((cmd) => cmd[0])).toEqual([
      "systemctl",
      "systemctl",
      "systemctl",
      "systemctl",
    ]);
    expect(out.text()).toContain("Hyprland IPC socket");
  });

  test("a failed gnome-extensions prints the exact command and keeps going", async () => {
    const root = home();
    const out = io();
    const runner = recorder({
      "gnome-extensions enable bokybot-windows@myburgh.rocks": 1,
    });
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "GNOME" },
        io: out,
        run: runner.run,
        execPath: EXE,
        platform: "linux",
      }),
    ).toBe(0);
    expect(out.text()).toContain(
      "gnome-extensions enable bokybot-windows@myburgh.rocks",
    );
    expect(existsSync(unitPath(root))).toBe(true);
  });

  test("a source checkout has no installed binary to put in the unit", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "GNOME" },
        io: out,
        run: runner.run,
        compiled: false,
        platform: "linux",
      }),
    ).toBe(2);
    expect(out.text()).toContain("installed binary");
    expect(existsSync(unitPath(root))).toBe(false);
    expect(runner.calls).toEqual([]);
  });

  test("a failing systemctl is reported and makes the command fail", async () => {
    const root = home();
    const out = io();
    const runner = recorder({
      "systemctl --user enable --now bokybot-gui-helper.service": 1,
    });
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        io: out,
        run: runner.run,
        execPath: EXE,
        platform: "linux",
      }),
    ).toBe(1);
    expect(out.text()).toContain(
      "systemctl --user enable --now bokybot-gui-helper.service",
    );
    // The drop-in is still written: a failed helper must not also hide the opt-out.
    expect(existsSync(dropInPath(root))).toBe(true);
  });

  test("--off removes the unit and drop-in, disables the extension and restarts the node", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    mkdirSync(join(root, ".config/systemd/user/bokybot-node.service.d"), {
      recursive: true,
    });
    writeFileSync(unitPath(root), "old unit", { mode: 0o644 });
    writeFileSync(dropInPath(root), "old drop-in", { mode: 0o644 });

    expect(
      await main(["--off"], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "GNOME" },
        io: out,
        run: runner.run,
        platform: "linux",
      }),
    ).toBe(0);
    expect(existsSync(unitPath(root))).toBe(false);
    expect(existsSync(dropInPath(root))).toBe(false);
    expect(runner.calls).toEqual([
      ["systemctl", "--user", "disable", "--now", "bokybot-gui-helper.service"],
      ["gnome-extensions", "disable", "bokybot-windows@myburgh.rocks"],
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "restart", "bokybot-node.service"],
    ]);
    expect(out.text()).toContain("turned off GUI control");
  });

  test("an unknown argument is a usage error", async () => {
    const out = io();
    expect(
      await main(["--sometimes"], {
        home: home(),
        env: {},
        io: out,
        run: recorder().run,
        platform: "linux",
      }),
    ).toBe(2);
    expect(out.text()).toContain("unexpected argument");
  });
});

describe("RA-11 gui-setup escapes the unit's values for systemd", () => {
  test("quotes, backslashes, specifiers and variables are escaped", () => {
    expect(systemdQuote('/opt/my "x"/bin')).toBe('"/opt/my \\"x\\"/bin"');
    expect(systemdQuote("/a%qb")).toBe('"/a%%qb"');
    expect(systemdQuote("/a$HOME")).toBe('"/a$$HOME"');
    expect(systemdQuote("/a\\b")).toBe('"/a\\\\b"');
  });

  test("the written unit carries the escaped path", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "KDE" },
        io: out,
        run: runner.run,
        execPath: '/opt/my "x"/bin',
        platform: "linux",
      }),
    ).toBe(0);
    expect(readFileSync(unitPath(root), "utf8")).toContain(
      'ExecStart="/opt/my \\"x\\"/bin" gui-helper',
    );
  });

  test("a binary path with a control character is refused and nothing is written", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    expect(
      await main([], {
        home: root,
        env: { XDG_CURRENT_DESKTOP: "GNOME" },
        io: out,
        run: runner.run,
        execPath: "/opt/boky\nbot",
        platform: "linux",
      }),
    ).toBe(2);
    expect(out.text()).toContain("control character");
    expect(existsSync(unitPath(root))).toBe(false);
    expect(existsSync(extensionDir(root))).toBe(false);
    expect(runner.calls).toEqual([]);
  });
});

describe("Windows and macOS gui-setup", () => {
  test("Windows gui-setup passes executable over stdin JSON to EncodedCommand PowerShell (zero interpolation)", async () => {
    const out = io();
    const calls: Array<{ cmd: readonly string[]; stdin?: string }> = [];
    const code = await main([], {
      home: home(),
      env: {},
      io: out,
      platform: "win32",
      execPath: "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
      run: async (cmd, opts) => {
        calls.push({
          cmd,
          ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
        });
        return { code: 0 };
      },
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd[0]).toBe("powershell.exe");
    expect(calls[0]?.cmd).toContain("-EncodedCommand");
    expect(JSON.parse(calls[0]?.stdin ?? "{}")).toEqual({
      executable: "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
    });
    expect(out.text()).toContain("BokyBotGuiHelper");

    const offCalls: (readonly string[])[] = [];
    const offCode = await main(["--off"], {
      home: home(),
      env: {},
      io: io(),
      platform: "win32",
      run: async (cmd) => {
        offCalls.push(cmd);
        return { code: 0 };
      },
    });
    expect(offCode).toBe(0);
    expect(offCalls[0]?.[0]).toBe("powershell.exe");

    const noRestartCalls: Array<{ cmd: readonly string[]; stdin?: string }> =
      [];
    const noRestartCode = await main(["--no-restart-node"], {
      home: home(),
      env: {},
      io: io(),
      platform: "win32",
      execPath: "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
      run: async (cmd, opts) => {
        noRestartCalls.push({
          cmd,
          ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
        });
        return { code: 0 };
      },
    });
    expect(noRestartCode).toBe(0);
    expect(noRestartCalls[0]?.cmd).toContain("-WindowStyle");
    expect(noRestartCalls[0]?.cmd).toContain("Hidden");
    expect(JSON.parse(noRestartCalls[0]?.stdin ?? "{}")).toEqual({
      executable: "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
      restartNode: false,
    });
  });

  test("macOS gui-setup writes XML-escaped LaunchAgent plist and supports --off", async () => {
    const root = home();
    const out = io();
    const runner = recorder();
    const code = await main([], {
      home: root,
      env: {},
      io: out,
      platform: "darwin",
      execPath: "/Applications/BokyBot & Co/bokybot-node",
      run: runner.run,
    });
    expect(code).toBe(0);
    const plist = join(
      root,
      "Library",
      "LaunchAgents",
      "rocks.myburgh.bokybot.gui-helper.plist",
    );
    expect(existsSync(plist)).toBe(true);
    const xml = readFileSync(plist, "utf8");
    expect(xml).toContain("/Applications/BokyBot &amp; Co/bokybot-node");
    expect(xml).toContain("<string>gui-helper</string>");
    expect(runner.calls).toEqual([
      ["launchctl", "setenv", "BOKY_GUI", "on"],
      ["launchctl", "load", "-w", plist],
    ]);

    const offRunner = recorder();
    const offCode = await main(["--off"], {
      home: root,
      env: {},
      io: io(),
      platform: "darwin",
      run: offRunner.run,
    });
    expect(offCode).toBe(0);
    expect(existsSync(plist)).toBe(false);
    expect(offRunner.calls).toEqual([
      ["launchctl", "unload", "-w", plist],
      ["launchctl", "unsetenv", "BOKY_GUI"],
    ]);
  });
});
