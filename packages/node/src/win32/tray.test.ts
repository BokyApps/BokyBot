import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceId, UserId } from "@bokybot/protocol";
import { isCompiledMain } from "../device.ts";
import type { DeviceIdentity } from "../identity.ts";
import { fileLogger } from "../log.ts";
import type { NodeExit, NodeState } from "../node.ts";
import {
  buildAutoStartArguments,
  disableAutoStart,
  enableAutoStart,
  installBinaryIfNeeded,
  isAutoStartEnabled,
  type PsCommandResult,
  sameWindowsPath,
  WIN32_ENABLE_AUTOSTART_SCRIPT,
  WIN32_NODE_TASK_NAME,
  windowsBinaryPath,
  windowsLogFile,
} from "./autostart.ts";
import {
  ATTACH_PARENT_PROCESS,
  FILE_TYPE_UNKNOWN,
  INVALID_HANDLE_VALUE,
  prepareWindowsConsole,
  STD_ERROR_HANDLE,
  STD_OUTPUT_HANDLE,
  type Win32ConsoleNative,
} from "./console.ts";
import { getBokyBotIconPng, isValidPng } from "./icon.ts";
import {
  acquireSingleInstance,
  isSingleInstanceRunning,
  WAIT_OBJECT_0,
  WAIT_TIMEOUT,
  type Win32MutexNative,
  win32MutexName,
} from "./single-instance.ts";
import { runWindowsTray, type TrayNodeHandle } from "./tray.ts";
import {
  encodeNotifyIconDataW,
  encodeWndClassExW,
  isSafeBrowserUrl,
  isSafeLocalOpenPath,
  NIF_INFO,
  NIF_MESSAGE,
  NIF_TIP,
  NIIF_INFO,
  NOTIFYICONDATAW_SIZE,
  parseSafeBrowserUrl,
  type TrayHostHandlers,
  type Win32TrayHost,
  WM_TRAYICON,
  WNDCLASSEXW_SIZE,
} from "./tray-native.ts";
import {
  buildTrayMenuItems,
  formatStatusHeader,
  formatTrayTooltip,
  hubWebUrl,
  MAX_TRAY_TOOLTIP_CHARS,
  normalizeEnteredHubUrl,
  respawnArgsFor,
  TRAY_CMD_AUTOSTART,
  TRAY_CMD_OPEN_HUB,
  TRAY_CMD_PAIR,
  TRAY_CMD_QUIT,
  TRAY_CMD_RESTART,
  TRAY_CMD_STATUS,
  TRAY_CMD_VIEW_LOGS,
  trayStateFromNode,
} from "./tray-state.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "boky-win32-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function fakeIdentity(overrides: Partial<DeviceIdentity> = {}): DeviceIdentity {
  return {
    deviceId: "dev_win123" as DeviceId,
    userId: "usr_1" as UserId,
    deviceName: "ZorianaLaptop",
    hub: "https://hub.example.com",
    hubKeyId: "hub_key_1",
    hubPublicKey: "pub_key_1",
    publicKey: "dev_pub_1",
    privateKey: {} as CryptoKey,
    certificate: {
      v: 0,
      serial: "ser_1",
      deviceId: "dev_win123" as DeviceId,
      userId: "usr_1" as UserId,
      publicKey: "dev_pub_1",
      issuedAt: 1,
      hubKeyId: "hub_key_1",
      sig: "sig_1",
    },
    ...overrides,
  };
}

describe("win32 icon & struct encoders", () => {
  test("embedded BokyBot PNG icon is valid and ArrayBuffer-backed", () => {
    const png = getBokyBotIconPng();
    expect(isValidPng(png)).toBe(true);
    expect(png.byteOffset).toBe(0);
    expect(png.byteLength).toBeGreaterThan(100);
  });

  test("encodeWndClassExW encodes exact 80-byte 64-bit layout", () => {
    const buf = encodeWndClassExW({
      wndProcPtr: 0x112233445566n,
      hInstance: 0x778899aabbccn,
      classNamePtr: 0x123456789abcn,
      hIcon: 0xfedcba98n,
    });
    expect(buf.byteLength).toBe(WNDCLASSEXW_SIZE);
    const v = new DataView(buf.buffer);
    expect(v.getUint32(0, true)).toBe(80);
    expect(v.getBigInt64(8, true)).toBe(0x112233445566n);
    expect(v.getBigInt64(24, true)).toBe(0x778899aabbccn);
    expect(v.getBigInt64(32, true)).toBe(0xfedcba98n);
    expect(v.getBigInt64(64, true)).toBe(0x123456789abcn);
    expect(v.getBigInt64(72, true)).toBe(0xfedcba98n);
  });

  test("encodeNotifyIconDataW encodes exact 976-byte layout and sanitizes UTF-16LE strings", () => {
    const buf = encodeNotifyIconDataW({
      hwnd: 0x4242n,
      flags: NIF_MESSAGE | NIF_TIP | NIF_INFO,
      hIcon: 0x99n,
      tooltip: "BokyBot\r\n · Connected",
      infoTitle: "Pair\x07Title",
      infoText: "Verify code 1234",
      infoFlags: NIIF_INFO,
    });
    expect(buf.byteLength).toBe(NOTIFYICONDATAW_SIZE);
    const v = new DataView(buf.buffer);
    expect(v.getUint32(0, true)).toBe(976);
    expect(v.getBigInt64(8, true)).toBe(0x4242n);
    expect(v.getUint32(20, true)).toBe(NIF_MESSAGE | NIF_TIP | NIF_INFO);
    expect(v.getUint32(24, true)).toBe(WM_TRAYICON);
    expect(v.getBigInt64(32, true)).toBe(0x99n);
    expect(v.getUint32(948, true)).toBe(NIIF_INFO);
    const tip = Buffer.from(buf.subarray(40, 40 + 42)).toString("utf16le");
    expect(tip).toContain("BokyBot · Connected");
    expect(tip).not.toContain("\r");
    expect(tip).not.toContain("\n");
  });

  test("isSafeBrowserUrl/parseSafeBrowserUrl enforces INV-18 and isSafeLocalOpenPath blocks UNC/relative/exe", () => {
    expect(isSafeBrowserUrl("https://bokybot.example.com/pair?code=ABC")).toBe(
      true,
    );
    expect(parseSafeBrowserUrl('https://bokybot.example.com/p?x="a b"')).toBe(
      "https://bokybot.example.com/p?x=%22a%20b%22",
    );
    expect(isSafeBrowserUrl("http://127.0.0.1:8080/")).toBe(true);
    expect(isSafeBrowserUrl("http://localhost:8080/")).toBe(true);
    expect(isSafeBrowserUrl("http://192.168.1.5:8080/")).toBe(false);
    expect(isSafeBrowserUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeBrowserUrl("file:///C:/Windows/calc.exe")).toBe(false);

    const dir = makeTempDir();
    const log = join(dir, "node.log");
    const exe = join(dir, "evil.exe");
    writeFileSync(log, "ok\n");
    writeFileSync(exe, "MZ");
    expect(isSafeLocalOpenPath(dir)).toBe(true);
    expect(isSafeLocalOpenPath(log)).toBe(true);
    expect(isSafeLocalOpenPath(exe)).toBe(false);
    expect(isSafeLocalOpenPath("relative.log")).toBe(false);
    expect(isSafeLocalOpenPath("\\\\attacker\\share\\node.log")).toBe(false);
    expect(isSafeLocalOpenPath(join(dir, "missing.log"))).toBe(false);
    expect(isSafeLocalOpenPath(`${log}\n`)).toBe(false);
  });

  test("isCompiledMain recognizes Windows backslash Bun.main paths", () => {
    expect(
      isCompiledMain(
        "B:\\~BUN\\root\\bokybot-node.exe",
        "C:\\Users\\Alice\\Downloads\\bokybot-node-windows-x64.exe",
      ),
    ).toBe(true);
  });
});

describe("tray state, tooltips, context menu & respawn args", () => {
  test("maps NodeState accurately and clamps tooltips within Win32 127-char limit", () => {
    expect(trayStateFromNode("ready")).toBe("connected");
    expect(trayStateFromNode("connecting")).toBe("connecting");
    expect(trayStateFromNode("handshaking")).toBe("connecting");
    expect(trayStateFromNode("backoff")).toBe("disconnected");
    expect(trayStateFromNode("failed")).toBe("disconnected");

    expect(formatTrayTooltip("connected", "ZorianaLaptop")).toBe(
      "BokyBot Node · Connected (ZorianaLaptop)",
    );
    expect(formatTrayTooltip("connecting")).toBe("BokyBot Node · Connecting…");
    expect(formatTrayTooltip("disconnected")).toBe(
      "BokyBot Node · Disconnected",
    );
    expect(formatTrayTooltip("needs_setup", "Ignored")).toBe(
      "BokyBot Node · Needs Setup",
    );
    expect(
      formatTrayTooltip("connected", "A".repeat(200)).length,
    ).toBeLessThanOrEqual(MAX_TRAY_TOOLTIP_CHARS);
    expect(formatStatusHeader("connected", "ZorianaLaptop")).toBe(
      "Connected · ZorianaLaptop",
    );
    expect(formatStatusHeader("connected", "R&D Laptop")).toBe(
      "Connected · R&&D Laptop",
    );
  });

  test("buildTrayMenuItems builds required menu entries and respects state", () => {
    const connected = buildTrayMenuItems({
      state: "connected",
      deviceName: "ZorianaLaptop",
      hubUrl: "wss://hub.example.com/ws/node",
      autoStartEnabled: true,
    });
    const labels = connected
      .filter((i) => i.kind === "item")
      .map((i) => ({
        id: i.id,
        label: i.label,
        disabled: i.disabled,
        checked: i.checked,
      }));
    expect(labels).toEqual([
      {
        id: TRAY_CMD_STATUS,
        label: "Connected · ZorianaLaptop",
        disabled: true,
        checked: undefined,
      },
      {
        id: TRAY_CMD_OPEN_HUB,
        label: "Open BokyBot",
        disabled: false,
        checked: undefined,
      },
      {
        id: TRAY_CMD_RESTART,
        label: "Restart Node",
        disabled: false,
        checked: undefined,
      },
      {
        id: TRAY_CMD_AUTOSTART,
        label: "Launch at login",
        disabled: undefined,
        checked: true,
      },
      {
        id: TRAY_CMD_VIEW_LOGS,
        label: "View Logs",
        disabled: undefined,
        checked: undefined,
      },
      {
        id: TRAY_CMD_QUIT,
        label: "Quit",
        disabled: undefined,
        checked: undefined,
      },
    ]);

    const setup = buildTrayMenuItems({
      state: "needs_setup",
      autoStartEnabled: false,
    });
    expect(setup.some((i) => i.kind === "item" && i.id === TRAY_CMD_PAIR)).toBe(
      true,
    );
    expect(
      setup.find((i) => i.kind === "item" && i.id === TRAY_CMD_OPEN_HUB),
    ).toMatchObject({ disabled: true });
    expect(
      setup.find((i) => i.kind === "item" && i.id === TRAY_CMD_RESTART),
    ).toMatchObject({ disabled: true });
  });

  test("hubWebUrl converts wss/ws to safe web origins and refuses non-loopback http", () => {
    expect(hubWebUrl("wss://hub.example.com/ws/node")).toBe(
      "https://hub.example.com",
    );
    expect(hubWebUrl("http://127.0.0.1:8080/ws/node")).toBe(
      "http://127.0.0.1:8080",
    );
    expect(hubWebUrl("http://192.168.1.10:8080")).toBeUndefined();
    expect(hubWebUrl("not-a-url")).toBeUndefined();

    expect(
      normalizeEnteredHubUrl("https://https://hub.example.com/devices#add"),
    ).toBe("https://hub.example.com");
    expect(normalizeEnteredHubUrl("hub.example.com")).toBe(
      "https://hub.example.com",
    );
    expect(normalizeEnteredHubUrl("http://127.0.0.1:8080/login")).toBe(
      "http://127.0.0.1:8080",
    );
    expect(normalizeEnteredHubUrl("http://192.168.1.10:8080")).toBeUndefined();
  });

  test("respawnArgsFor preserves tray mode on Windows, strips --foreground/--token, and keeps --home run", () => {
    expect(
      respawnArgsFor(["--hub", "https://hub.example.com"], {
        platform: "win32",
        trayMode: true,
      }),
    ).toEqual(["--hub", "https://hub.example.com", "--tray", "--respawn"]);

    expect(
      respawnArgsFor(
        [
          "run",
          "--home",
          "run",
          "--token",
          "secret-tok",
          "--token=secret2",
          "--foreground",
          "--tray",
          "--respawn",
        ],
        {
          platform: "win32",
          trayMode: true,
        },
      ),
    ).toEqual(["--home", "run", "--tray", "--respawn"]);

    expect(
      respawnArgsFor(["--hub", "https://hub.example.com", "--foreground"], {
        platform: "win32",
        trayMode: false,
      }),
    ).toEqual(["--hub", "https://hub.example.com", "--foreground"]);

    expect(
      respawnArgsFor(["--hub", "https://hub.example.com"], {
        platform: "linux",
        trayMode: false,
      }),
    ).toEqual(["--hub", "https://hub.example.com"]);
  });
});

describe("single-instance mutex guard", () => {
  test("win32MutexName is deterministic and case/slash-normalized", () => {
    expect(
      win32MutexName("C:\\Users\\Alice\\AppData\\Roaming\\bokybot-node"),
    ).toBe(win32MutexName("c:/users/alice/appdata/roaming/bokybot-node/"));
    expect(win32MutexName("C:\\Users\\Alice\\a")).not.toBe(
      win32MutexName("C:\\Users\\Bob\\a"),
    );
    expect(win32MutexName("C:\\Users\\Alice")).toMatch(
      /^Local\\BokyBotNode-[0-9a-f]{16}$/,
    );
  });

  test("blocks duplicates, releases cleanly, and waits during respawn handoff", async () => {
    const active = new Set<string>();
    const handles = new Map<bigint, string>();
    let nextHandle = 10n;
    const native: Win32MutexNative = {
      createMutex: (name) => {
        const handle = nextHandle++;
        handles.set(handle, name);
        return handle;
      },
      waitForSingleObject: (handle) => {
        const name = handles.get(handle);
        if (!name) return WAIT_TIMEOUT;
        if (active.has(name)) return WAIT_TIMEOUT;
        active.add(name);
        return WAIT_OBJECT_0;
      },
      openMutex: (name) => (active.has(name) ? nextHandle++ : 0n),
      releaseMutex: (handle) => {
        const name = handles.get(handle);
        if (name) active.delete(name);
      },
      closeHandle: (handle) => {
        handles.delete(handle);
      },
    };

    const first = await acquireSingleInstance("C:\\Users\\Alice\\node", {
      platform: "win32",
      native,
    });
    expect(first.acquired).toBe(true);
    expect(
      isSingleInstanceRunning("C:\\Users\\Alice\\node", {
        platform: "win32",
        native,
      }),
    ).toBe(true);

    const dup = await acquireSingleInstance("C:\\Users\\Alice\\node", {
      platform: "win32",
      native,
    });
    expect(dup).toMatchObject({ acquired: false, alreadyRunning: true });

    // Simulate self-update respawn: first instance releases after 1 poll tick.
    let nowMs = 0;
    let sleeps = 0;
    const respawned = await acquireSingleInstance("C:\\Users\\Alice\\node", {
      platform: "win32",
      native,
      retryMs: 1000,
      pollMs: 100,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
        sleeps++;
        if (sleeps === 1 && first.acquired) first.release();
      },
    });
    expect(respawned.acquired).toBe(true);
    if (respawned.acquired) respawned.release();
    expect(
      isSingleInstanceRunning("C:\\Users\\Alice\\node", {
        platform: "win32",
        native,
      }),
    ).toBe(false);
  });
});

describe("Windows console attachment", () => {
  test("never attaches when stdout/stderr are already redirected to pipes (--self-check / --json)", () => {
    let attached = false;
    const native: Win32ConsoleNative = {
      getStdHandle: () => 42n,
      getFileType: () => 3, // FILE_TYPE_PIPE
      attachConsole: () => {
        attached = true;
        return true;
      },
      allocConsole: () => true,
      openConsoleOutput: () => 99n,
      openConsoleInput: () => 100n,
      writeConsole: () => true,
      readConsole: () => "",
      closeHandle: () => {},
    };
    const out: string[] = [];
    const res = prepareWindowsConsole(
      { out: (t) => out.push(t), err: () => {} },
      { interactive: true, platform: "win32", native },
    );
    expect(attached).toBe(false);
    expect(res.attached).toBe(false);
    res.io.out("piped");
    expect(out).toEqual(["piped"]);
  });

  test("attaches parent console and routes output to CONOUT$ when unbound interactively", () => {
    const written: string[] = [];
    let closedHandle = 0n;
    let attachPid = 0;
    const native: Win32ConsoleNative = {
      getStdHandle: (id) =>
        id === STD_OUTPUT_HANDLE || id === STD_ERROR_HANDLE
          ? 0n
          : INVALID_HANDLE_VALUE,
      getFileType: () => FILE_TYPE_UNKNOWN,
      attachConsole: (pid) => {
        attachPid = pid;
        return true;
      },
      allocConsole: () => false,
      openConsoleOutput: () => 777n,
      openConsoleInput: () => 888n,
      writeConsole: (_h, text) => {
        written.push(text);
        return true;
      },
      readConsole: () => "secret\r\n",
      closeHandle: (h) => {
        closedHandle = h;
      },
    };
    const res = prepareWindowsConsole(
      { out: () => {}, err: () => {} },
      { interactive: true, platform: "win32", native },
    );
    expect(attachPid).toBe(ATTACH_PARENT_PROCESS);
    expect(res.attached).toBe(true);
    res.io.out("v1.0.0\n");
    res.io.err("err\n");
    expect(written).toEqual(["v1.0.0\n", "err\n"]);
    res.cleanup();
    expect(closedHandle).toBe(777n);
  });
});

describe("Windows battery-safe auto-start & binary self-install", () => {
  test("enableAutoStart passes battery-safe script and stdin JSON with zero interpolation", async () => {
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain("-AllowStartIfOnBatteries");
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain(
      "-DontStopIfGoingOnBatteries",
    );
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain("-StartWhenAvailable");
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain(
      "-ExecutionTimeLimit ([TimeSpan]::Zero)",
    );
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain("-RestartCount 3");
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain(
      "-RestartInterval (New-TimeSpan -Minutes 1)",
    );
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain(
      "-MultipleInstances IgnoreNew",
    );
    expect(WIN32_ENABLE_AUTOSTART_SCRIPT).toContain(
      "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
    );

    const calls: Array<{ cmd: readonly string[]; stdin?: string }> = [];
    const run = async (
      cmd: readonly string[],
      opts?: { stdin?: string },
    ): Promise<PsCommandResult> => {
      calls.push({
        cmd,
        ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
      });
      return { code: 0, stdout: "enabled\n", stderr: "" };
    };

    const res = await enableAutoStart(
      {
        executable:
          "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
        hub: "https://hub.example.com",
      },
      { platform: "win32", run },
    );
    expect(res.ok).toBe(true);
    expect(calls[0]?.cmd).toContain("-WindowStyle");
    expect(calls[0]?.cmd).toContain("Hidden");
    expect(JSON.parse(calls[0]?.stdin ?? "{}")).toEqual({
      executable: "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
      workingDir: "C:\\Users\\Alice\\AppData\\Local\\BokyBot",
      arguments: "--hub https://hub.example.com --tray",
      taskName: WIN32_NODE_TASK_NAME,
    });

    expect(await isAutoStartEnabled({ platform: "win32", run })).toBe(true);
    const dis = await disableAutoStart({ platform: "win32", run });
    expect(dis.ok).toBe(true);

    // Rejects control characters and non-loopback http URLs.
    expect(
      (
        await enableAutoStart(
          { executable: "C:\\bad\npath.exe" },
          { platform: "win32", run },
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await enableAutoStart(
          {
            executable: "C:\\ok\\bokybot-node.exe",
            hub: "http://192.168.1.9:8080",
          },
          { platform: "win32", run },
        )
      ).ok,
    ).toBe(false);
    expect(buildAutoStartArguments("wss://hub.example.com/ws/node")).toBe(
      "--hub https://hub.example.com --tray",
    );
    expect(buildAutoStartArguments(undefined)).toBe("--tray");
  });

  test("installBinaryIfNeeded copies from Downloads to %LOCALAPPDATA%\\BokyBot and skips when already there", async () => {
    const dir = makeTempDir();
    const dl = join(dir, "Downloads", "bokybot-node-windows-x64.exe");
    const target = join(dir, "LocalAppData", "BokyBot", "bokybot-node.exe");
    const copied: Array<[string, string]> = [];
    const res = await installBinaryIfNeeded({
      currentExecPath: dl,
      targetPath: target,
      compiled: true,
      mkdirFn: async () => {},
      copyFileFn: async (from, to) => {
        copied.push([from, to]);
      },
    });
    expect(res).toEqual({
      installedPath: target,
      copied: true,
      relocated: true,
    });
    expect(copied).toEqual([[dl, target]]);

    const same = await installBinaryIfNeeded({
      currentExecPath: target,
      targetPath: target,
      compiled: true,
      mkdirFn: async () => {},
      copyFileFn: async () => {
        throw new Error("should not copy");
      },
    });
    expect(same).toEqual({
      installedPath: target,
      copied: false,
      relocated: false,
    });
    expect(
      sameWindowsPath(
        "C:/Users/A/BokyBot/bokybot-node.exe",
        "c:\\users\\a\\bokybot\\bokybot-node.exe",
      ),
    ).toBe(true);
    expect(windowsBinaryPath({ LOCALAPPDATA: "C:\\Local" })).toBe(
      join("C:\\Local", "BokyBot", "bokybot-node.exe"),
    );
    expect(windowsLogFile({ LOCALAPPDATA: "C:\\Local" })).toBe(
      join("C:\\Local", "BokyBot", "logs", "bokybot-node.log"),
    );
  });

  test("fileLogger writes lines and rotates when exceeding maxBytes", () => {
    const dir = makeTempDir();
    const logPath = join(dir, "logs", "bokybot-node.log");
    const log = fileLogger(logPath, "info", 80);
    log.info("first-line-message-long-enough-to-cross-threshold-1234567890");
    log.info("second-line-triggers-rotation");
    expect(existsSync(logPath)).toBe(true);
    expect(existsSync(`${logPath}.1`)).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain(
      "second-line-triggers-rotation",
    );
  });
});

describe("runWindowsTray lifecycle", () => {
  function createFakeTrayHost() {
    let handlers!: TrayHostHandlers;
    const tooltips: string[] = [];
    const notifications: Array<{ title: string; message: string }> = [];
    const openedUrls: string[] = [];
    const openedPaths: string[] = [];
    let destroyed = false;

    const factory = (
      initialTooltip: string,
      h: TrayHostHandlers,
    ): Win32TrayHost => {
      handlers = h;
      tooltips.push(initialTooltip);
      return {
        setTooltip: (t) => tooltips.push(t),
        showNotification: (title, message) =>
          notifications.push({ title, message }),
        openUrl: (url) => {
          openedUrls.push(url);
          return true;
        },
        openPath: (p) => {
          openedPaths.push(p);
          return true;
        },
        destroy: () => {
          destroyed = true;
        },
      };
    };

    return {
      factory,
      get handlers() {
        return handlers;
      },
      tooltips,
      notifications,
      openedUrls,
      openedPaths,
      get destroyed() {
        return destroyed;
      },
    };
  }

  function createControllableNode(hubUrl = "https://hub.example.com") {
    const stateListeners = new Set<(s: NodeState) => void>();
    const readyListeners = new Set<(i: { deviceName: string }) => void>();
    let resolveFinished!: (exit: NodeExit) => void;
    const finished = new Promise<NodeExit>((r) => {
      resolveFinished = r;
    });
    let started = false;
    let stopped = false;
    let updatedPath: string | undefined;

    const handle: TrayNodeHandle = {
      hubUrl,
      finished,
      installedUpdatePath: () => updatedPath,
      onState: (l) => {
        stateListeners.add(l);
        return () => stateListeners.delete(l);
      },
      onReady: (l) => {
        readyListeners.add(l);
        return () => readyListeners.delete(l);
      },
      start: () => {
        started = true;
      },
      stop: async () => {
        stopped = true;
        resolveFinished({ reason: "stopped" });
      },
    };

    return {
      handle,
      emitState: (s: NodeState) => {
        for (const l of stateListeners) l(s);
      },
      emitReady: (deviceName: string) => {
        for (const l of readyListeners) l({ deviceName });
      },
      finishUpdate: (binPath: string) => {
        updatedPath = binPath;
        resolveFinished({ reason: "update_restart", mode: "respawn" });
      },
      get started() {
        return started;
      },
      get stopped() {
        return stopped;
      },
    };
  }

  test("connects enrolled device, handles menu actions, and cleanly quits node + GUI helper", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "logs", "bokybot-node.log");
    const fakeTray = createFakeTrayHost();
    const nodes: ReturnType<typeof createControllableNode>[] = [];
    let autoStart = true;
    let helperStopped = false;

    const runPromise = runWindowsTray({
      home: join(dir, "home"),
      hub: undefined,
      argv: [],
      env: { LOCALAPPDATA: dir },
      platform: "win32",
      logFilePath: logPath,
      registerSignals: false,
      singleInstanceOptions: { native: null },
      createTrayHost: fakeTray.factory,
      loadIdentityFn: async () => fakeIdentity(),
      isAutoStartEnabledFn: async () => autoStart,
      enableAutoStartFn: async () => {
        autoStart = true;
        return { ok: true };
      },
      disableAutoStartFn: async () => {
        autoStart = false;
        return { ok: true };
      },
      stopGuiHelperFn: async () => {
        helperStopped = true;
      },
      createNode: async () => {
        const n = createControllableNode();
        nodes.push(n);
        return n.handle;
      },
      respawn: () => {},
    });

    await Bun.sleep(20);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.started).toBe(true);

    nodes[0]?.emitReady("ZorianaLaptop");
    expect(fakeTray.tooltips.at(-1)).toBe(
      "BokyBot Node · Connected (ZorianaLaptop)",
    );

    // Open BokyBot
    fakeTray.handlers.onCommand(TRAY_CMD_OPEN_HUB);
    expect(fakeTray.openedUrls).toEqual(["https://hub.example.com"]);

    // View Logs
    fakeTray.handlers.onCommand(TRAY_CMD_VIEW_LOGS);
    expect(fakeTray.openedPaths).toEqual([logPath]);
    expect(existsSync(logPath)).toBe(true);

    // Toggle Launch at login off -> on
    fakeTray.handlers.onCommand(TRAY_CMD_AUTOSTART);
    await Bun.sleep(15);
    expect(
      fakeTray.handlers
        .getMenuItems()
        .find((i) => i.kind === "item" && i.id === TRAY_CMD_AUTOSTART),
    ).toMatchObject({ checked: false });

    // Restart Node spawns a fresh connection
    fakeTray.handlers.onCommand(TRAY_CMD_RESTART);
    await Bun.sleep(20);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]?.stopped).toBe(true);

    // Quit cleanly stops node + GUI helper + destroys tray icon
    fakeTray.handlers.onCommand(TRAY_CMD_QUIT);
    expect(await runPromise).toBe(0);
    expect(nodes[1]?.stopped).toBe(true);
    expect(helperStopped).toBe(true);
    expect(fakeTray.destroyed).toBe(true);
  });

  test("first-run double-click pairs, installs to %LOCALAPPDATA%\\BokyBot, enables auto-start & GUI, and hands off", async () => {
    const dir = makeTempDir();
    const fakeTray = createFakeTrayHost();
    const env: Record<string, string | undefined> = { LOCALAPPDATA: dir };
    const saved: Array<Omit<DeviceIdentity, "deviceId" | "userId">> = [];
    const enabledAuto: Array<{ executable: string; hub?: string | undefined }> =
      [];
    const guiSetups: string[] = [];
    const respawns: Array<{ bin: string; args: readonly string[] }> = [];
    const targetBin = join(dir, "BokyBot", "bokybot-node.exe");

    const code = await runWindowsTray({
      home: join(dir, "home"),
      hub: undefined,
      argv: [],
      env,
      platform: "win32",
      compiled: true,
      execPath: join(dir, "Downloads", "bokybot-node-windows-x64.exe"),
      logFilePath: join(dir, "logs", "bokybot-node.log"),
      registerSignals: false,
      singleInstanceOptions: { native: null },
      createTrayHost: fakeTray.factory,
      loadIdentityFn: async () => null,
      saveIdentityFn: async (_h, id) => {
        saved.push(id);
      },
      promptHubUrlFn: async () => "https://hub.example.com",
      joinHubFn: async (opts) => {
        opts.onPrompt?.({
          userCode: "ABCD-1234",
          checkCode: "7788",
          fingerprint: "fp_1",
          hubKeyId: "key_1",
          link: "https://hub.example.com/pair?code=ABCD-1234",
        });
        return fakeIdentity();
      },
      installBinaryFn: async (opts) => ({
        installedPath: opts.targetPath,
        copied: true,
        relocated: true,
      }),
      isAutoStartEnabledFn: async () => false,
      enableAutoStartFn: async (p) => {
        enabledAuto.push(p);
        return { ok: true };
      },
      runGuiSetupFn: async (exe) => {
        guiSetups.push(exe);
        return 0;
      },
      createNode: async () => createControllableNode().handle,
      respawn: (bin, args) => respawns.push({ bin, args }),
    });

    expect(code).toBe(0);
    expect(fakeTray.openedUrls).toEqual([
      "https://hub.example.com/pair?code=ABCD-1234",
    ]);
    expect(fakeTray.notifications.some((n) => n.message.includes("7788"))).toBe(
      true,
    );
    expect(saved).toHaveLength(1);
    expect(enabledAuto).toEqual([
      { executable: targetBin, hub: "https://hub.example.com" },
    ]);
    expect(guiSetups).toEqual([targetBin]);
    expect(env.BOKY_GUI).toBe("on");
    expect(fakeTray.destroyed).toBe(true);
    expect(respawns).toEqual([
      { bin: targetBin, args: ["--tray", "--respawn"] },
    ]);
  });

  test("self-update releases tray & mutex before respawning in tray mode", async () => {
    const dir = makeTempDir();
    const fakeTray = createFakeTrayHost();
    const node = createControllableNode();
    const events: string[] = [];
    const mutexNative: Win32MutexNative = {
      createMutex: () => 55n,
      waitForSingleObject: () => WAIT_OBJECT_0,
      openMutex: () => 0n,
      releaseMutex: () => events.push("mutex_release"),
      closeHandle: () => events.push("mutex_close"),
    };

    const runPromise = runWindowsTray({
      home: join(dir, "home"),
      hub: "https://hub.example.com",
      argv: ["--hub", "https://hub.example.com"],
      env: { LOCALAPPDATA: dir },
      platform: "win32",
      logFilePath: join(dir, "logs", "bokybot-node.log"),
      registerSignals: false,
      singleInstanceOptions: { native: mutexNative },
      createTrayHost: (tip, h) => {
        const host = fakeTray.factory(tip, h);
        return {
          ...host,
          destroy: () => {
            events.push("tray_destroy");
            host.destroy();
          },
        };
      },
      loadIdentityFn: async () => fakeIdentity(),
      isAutoStartEnabledFn: async () => true,
      createNode: async () => node.handle,
      respawn: (bin, args) => {
        events.push(`respawn:${bin}:${args.join(" ")}`);
      },
    });

    await Bun.sleep(20);
    node.finishUpdate(
      "C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe",
    );
    expect(await runPromise).toBe(0);
    expect(events).toEqual([
      "tray_destroy",
      "mutex_release",
      "mutex_close",
      "respawn:C:\\Users\\Alice\\AppData\\Local\\BokyBot\\bokybot-node.exe:--hub https://hub.example.com --tray --respawn",
    ]);
  });

  test("pairing retry re-prompts after mistyped Hub URL instead of locking into the broken URL", async () => {
    const dir = makeTempDir();
    const fakeTray = createFakeTrayHost();
    const node = createControllableNode();
    const prompts = ["https://typo.invalid", "hub.example.com"];
    const triedHubs: string[] = [];
    let saved: DeviceIdentity | null = null;

    const runPromise = runWindowsTray({
      home: join(dir, "home"),
      hub: undefined,
      argv: [],
      env: { LOCALAPPDATA: dir },
      platform: "win32",
      execPath: join(dir, "BokyBot", "bokybot-node.exe"),
      compiled: true,
      logFilePath: join(dir, "logs", "bokybot-node.log"),
      registerSignals: false,
      singleInstanceOptions: { native: null },
      createTrayHost: fakeTray.factory,
      loadIdentityFn: async () => saved,
      saveIdentityFn: async (_h, id) => {
        saved = {
          ...id,
          deviceId: id.certificate.deviceId,
          userId: id.certificate.userId,
        };
      },
      promptHubUrlFn: async () => prompts.shift() ?? null,
      joinHubFn: async (opts) => {
        triedHubs.push(opts.hub);
        if (opts.hub.includes("typo.invalid")) {
          throw new Error("unreachable");
        }
        return fakeIdentity({ hub: opts.hub });
      },
      installBinaryFn: async (opts) => ({
        installedPath: opts.targetPath,
        copied: false,
        relocated: false,
      }),
      isAutoStartEnabledFn: async () => false,
      enableAutoStartFn: async () => ({ ok: true }),
      runGuiSetupFn: async () => 0,
      stopGuiHelperFn: async () => {},
      createNode: async () => node.handle,
      respawn: () => {},
    });

    await Bun.sleep(30);
    expect(triedHubs).toEqual(["https://typo.invalid"]);

    // Retry via tray menu: must prompt again and succeed with normalized https://hub.example.com.
    fakeTray.handlers.onCommand(TRAY_CMD_PAIR);
    await Bun.sleep(40);
    expect(triedHubs).toEqual([
      "https://typo.invalid",
      "https://hub.example.com",
    ]);
    expect(node.started).toBe(true);

    fakeTray.handlers.onCommand(TRAY_CMD_QUIT);
    expect(await runPromise).toBe(0);
  });

  test("Quit while createNode is pending stops the stale handle instead of starting it", async () => {
    const dir = makeTempDir();
    const fakeTray = createFakeTrayHost();
    const node = createControllableNode();
    let resolveCreate!: (h: TrayNodeHandle) => void;
    const createPromise = new Promise<TrayNodeHandle>((resolve) => {
      resolveCreate = resolve;
    });

    const runPromise = runWindowsTray({
      home: join(dir, "home"),
      hub: "https://hub.example.com",
      argv: [],
      env: { LOCALAPPDATA: dir },
      platform: "win32",
      logFilePath: join(dir, "logs", "bokybot-node.log"),
      registerSignals: false,
      singleInstanceOptions: { native: null },
      createTrayHost: fakeTray.factory,
      loadIdentityFn: async () => fakeIdentity(),
      isAutoStartEnabledFn: async () => true,
      stopGuiHelperFn: async () => {},
      createNode: async () => createPromise,
      respawn: () => {},
    });

    await Bun.sleep(20);
    fakeTray.handlers.onCommand(TRAY_CMD_QUIT);
    resolveCreate(node.handle);
    expect(await runPromise).toBe(0);
    expect(node.started).toBe(false);
    expect(node.stopped).toBe(true);
  });

  test("already-enrolled double-click from Downloads relocates to %LOCALAPPDATA%\\BokyBot", async () => {
    const dir = makeTempDir();
    const fakeTray = createFakeTrayHost();
    const targetBin = join(dir, "BokyBot", "bokybot-node.exe");
    const respawns: Array<{ bin: string; args: readonly string[] }> = [];

    const code = await runWindowsTray({
      home: join(dir, "home"),
      hub: undefined,
      argv: [],
      env: { LOCALAPPDATA: dir },
      platform: "win32",
      execPath: join(dir, "Downloads", "bokybot-node-windows-x64.exe"),
      compiled: true,
      logFilePath: join(dir, "logs", "bokybot-node.log"),
      registerSignals: false,
      singleInstanceOptions: { native: null },
      createTrayHost: fakeTray.factory,
      loadIdentityFn: async () => fakeIdentity(),
      isAutoStartEnabledFn: async () => false,
      installBinaryFn: async (opts) => ({
        installedPath: opts.targetPath,
        copied: true,
        relocated: true,
      }),
      enableAutoStartFn: async () => ({ ok: true }),
      createNode: async () => {
        throw new Error("should hand off before starting node");
      },
      respawn: (bin, args) => respawns.push({ bin, args }),
    });

    expect(code).toBe(0);
    expect(respawns).toEqual([
      { bin: targetBin, args: ["--tray", "--respawn"] },
    ]);
  });

  test("falls back to headless run when tray host cannot initialize for an enrolled device", async () => {
    const dir = makeTempDir();
    const node = createControllableNode();

    const runPromise = runWindowsTray({
      home: join(dir, "home"),
      hub: "https://hub.example.com",
      argv: [],
      env: { LOCALAPPDATA: dir },
      platform: "win32",
      logFilePath: join(dir, "logs", "bokybot-node.log"),
      registerSignals: false,
      singleInstanceOptions: { native: null },
      createTrayHost: () => null,
      loadIdentityFn: async () => fakeIdentity(),
      isAutoStartEnabledFn: async () => true,
      createNode: async () => node.handle,
      respawn: () => {},
    });

    await Bun.sleep(20);
    expect(node.started).toBe(true);
    await node.handle.stop();
    expect(await runPromise).toBe(0);
  });
});
