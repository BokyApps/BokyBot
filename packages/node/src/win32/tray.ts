/**
 * Windows System Tray lifecycle controller for `bokybot-node.exe`.
 *
 * Orchestrates:
 * - Per-user single-instance mutex (prevents duplicates on double-click or logon overlap).
 * - Persistent file logging (`%LOCALAPPDATA%\BokyBot\logs\bokybot-node.log`) opened by
 *   the "View Logs" menu item.
 * - Zero-friction double-click first-run setup: prompts for Hub URL (when not passed),
 *   opens the browser pairing URL + shows a tray balloon with the verification code,
 *   saves identity, copies the binary to `%LOCALAPPDATA%\BokyBot\bokybot-node.exe`,
 *   enables battery-safe Launch at Login, runs Windows `gui-setup` for out-of-the-box
 *   Computer Use readiness, and keeps running in the System Tray!
 * - Live connection status updates (`Connected`, `Connecting…`, `Disconnected`, `Needs Setup`).
 * - Context menu actions (`Open BokyBot`, `Restart Node`, `Launch at login`, `View Logs`, `Quit`).
 * - Clean self-update respawn back into System Tray mode with zero console window flash
 *   (releasing the tray icon + mutex before spawning the new binary).
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname } from "node:path";
import { collectDeviceInfo, isCompiledMain } from "../device.ts";
import type { DeviceIdentity } from "../identity.ts";
import { loadIdentity, saveIdentity } from "../identity.ts";
import { joinHub } from "../join.ts";
import type { Logger } from "../log.ts";
import { fileLogger, teeLogger } from "../log.ts";
import type { NodeExit, NodeState } from "../node.ts";
import {
  disableAutoStart,
  enableAutoStart,
  installBinaryIfNeeded,
  isAutoStartEnabled,
  promptWindowsHubUrl,
  sameWindowsPath,
  stopWindowsGuiHelper,
  windowsBinaryPath,
  windowsLogFile,
} from "./autostart.ts";
import {
  acquireSingleInstance,
  type SingleInstanceOptions,
} from "./single-instance.ts";
import {
  createNativeWin32TrayHost,
  parseSafeBrowserUrl,
  type TrayHostHandlers,
  type Win32TrayHost,
} from "./tray-native.ts";
import {
  buildTrayMenuItems,
  formatTrayTooltip,
  hubWebUrl,
  normalizeEnteredHubUrl,
  respawnArgsFor,
  TRAY_CMD_AUTOSTART,
  TRAY_CMD_OPEN_HUB,
  TRAY_CMD_PAIR,
  TRAY_CMD_QUIT,
  TRAY_CMD_RESTART,
  TRAY_CMD_VIEW_LOGS,
  type TrayConnectionState,
  trayStateFromNode,
} from "./tray-state.ts";

/** Minimal running-node handle consumed by the tray controller (injectable for tests). */
export interface TrayNodeHandle {
  readonly hubUrl: string;
  readonly finished: Promise<NodeExit>;
  readonly installedUpdatePath?: () => string | undefined;
  onState(listener: (state: NodeState) => void): () => void;
  onReady(listener: (info: { deviceName: string }) => void): () => void;
  start(): void;
  stop(): Promise<void>;
}

export interface RunWindowsTrayOptions {
  readonly home: string;
  readonly customHome?: boolean;
  readonly hub: string | undefined;
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly isRespawn?: boolean;
  readonly logLevel?: "debug" | "info" | "warn" | "error";
  readonly extraLogger?: Logger;
  readonly createNode: (params: {
    device: DeviceIdentity;
    hub: string;
    log: Logger;
    env: Record<string, string | undefined>;
  }) => Promise<TrayNodeHandle>;
  readonly respawn: (binPath: string, args: readonly string[]) => void;
  /** Test / platform seams (defaults wire to real Windows APIs). */
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly compiled?: boolean;
  readonly logFilePath?: string;
  readonly singleInstanceOptions?: SingleInstanceOptions;
  readonly createTrayHost?: (
    initialTooltip: string,
    handlers: TrayHostHandlers,
  ) => Win32TrayHost | null;
  readonly loadIdentityFn?: (home: string) => Promise<DeviceIdentity | null>;
  readonly saveIdentityFn?: (
    home: string,
    identity: Omit<DeviceIdentity, "deviceId" | "userId">,
  ) => Promise<void>;
  readonly promptHubUrlFn?: () => Promise<string | null>;
  readonly joinHubFn?: typeof joinHub;
  readonly installBinaryFn?: typeof installBinaryIfNeeded;
  readonly isAutoStartEnabledFn?: () => Promise<boolean>;
  readonly enableAutoStartFn?: (params: {
    executable: string;
    hub?: string | undefined;
    home?: string | undefined;
  }) => Promise<{ ok: boolean; error?: string }>;
  readonly disableAutoStartFn?: () => Promise<{ ok: boolean; error?: string }>;
  readonly runGuiSetupFn?: (executable: string) => Promise<number>;
  readonly stopGuiHelperFn?: () => Promise<void>;
  readonly registerSignals?: boolean;
}

function ensureLogFileExists(logPath: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    if (!existsSync(logPath)) {
      writeFileSync(logPath, "", { mode: 0o600 });
    }
  } catch {
    // Best effort: View Logs will fall back to opening the parent directory.
  }
}

/**
 * Runs BokyBot Node inside the native Windows System Tray.
 * Returns process exit code: 0 on clean Quit / duplicate instance / self-update respawn,
 * 1 on fatal refusal when no tray recovery is possible.
 */
export async function runWindowsTray(
  options: RunWindowsTrayOptions,
): Promise<number> {
  const platform = options.platform ?? process.platform;
  const logPath = options.logFilePath ?? windowsLogFile(options.env, homedir());
  const fLog = fileLogger(logPath, options.logLevel ?? "info");
  const log = options.extraLogger
    ? teeLogger([fLog, options.extraLogger])
    : fLog;

  const lock = await acquireSingleInstance(options.home, {
    platform,
    retryMs: options.isRespawn ? 5_000 : 500,
    ...options.singleInstanceOptions,
  });
  if (!lock.acquired) {
    log.info("another BokyBot Node tray instance is already running; exiting");
    return 0;
  }

  const loadId = options.loadIdentityFn ?? loadIdentity;
  const saveId = options.saveIdentityFn ?? saveIdentity;
  const checkAutoStart =
    options.isAutoStartEnabledFn ??
    (() => isAutoStartEnabled({ platform, env: options.env }));
  const doEnableAutoStart =
    options.enableAutoStartFn ??
    ((p: {
      executable: string;
      hub?: string | undefined;
      home?: string | undefined;
    }) =>
      enableAutoStart(
        { executable: p.executable, hub: p.hub, home: p.home },
        { platform, env: options.env },
      ));
  const doDisableAutoStart =
    options.disableAutoStartFn ??
    (() => disableAutoStart({ platform, env: options.env }));
  const doStopHelper =
    options.stopGuiHelperFn ??
    (() => stopWindowsGuiHelper({ platform, env: options.env }));
  const doPromptHub =
    options.promptHubUrlFn ??
    (() => promptWindowsHubUrl({ platform, env: options.env }));
  const doJoinHub = options.joinHubFn ?? joinHub;
  const doInstallBinary = options.installBinaryFn ?? installBinaryIfNeeded;
  const doGuiSetup =
    options.runGuiSetupFn ??
    (async (executable: string) => {
      const { main: setupMain } = await import("../gui/setup.ts");
      return setupMain(["--no-restart-node"], {
        env: options.env,
        platform,
        execPath: executable,
        compiled: true,
        io: {
          out: (t) => log.info(t.trim()),
          err: (t) => log.warn(t.trim()),
        },
      });
    });

  const execPath = options.execPath ?? process.execPath;
  const compiled = options.compiled ?? isCompiledMain(Bun.main, execPath);
  const targetBinPath = windowsBinaryPath(options.env, homedir());
  const autoStartHome = options.customHome ? options.home : undefined;

  let state: TrayConnectionState = "needs_setup";
  let deviceName: string | undefined;
  let currentHub: string | undefined = options.hub;
  let autoStartEnabled = await checkAutoStart().catch(() => false);
  let pairingInProgress = false;
  let quitting = false;
  let relocating = false;
  let nodeGen = 0;
  let currentNode: TrayNodeHandle | undefined;
  let unsubState: (() => void) | undefined;
  let unsubReady: (() => void) | undefined;
  let pairingAbort: AbortController | undefined;
  let exitCode = 0;

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const refreshTooltip = () => {
    tray?.setTooltip(formatTrayTooltip(state, deviceName));
  };

  const setTrayState = (next: TrayConnectionState) => {
    state = next;
    refreshTooltip();
  };

  const stopActiveNode = async (): Promise<void> => {
    nodeGen += 1;
    unsubState?.();
    unsubReady?.();
    unsubState = undefined;
    unsubReady = undefined;
    const active = currentNode;
    currentNode = undefined;
    if (active) {
      await active.stop().catch(() => {});
    }
  };

  const shutdownAll = async (stopHelper: boolean): Promise<void> => {
    if (quitting) return;
    quitting = true;
    pairingAbort?.abort();
    await stopActiveNode();
    if (stopHelper) {
      await doStopHelper().catch(() => {});
    }
    tray?.destroy();
    lock.release();
    resolveDone();
  };

  const startConnectedNode = async (device: DeviceIdentity): Promise<void> => {
    if (quitting) return;
    await stopActiveNode();
    const myGen = ++nodeGen;
    deviceName = device.deviceName;
    currentHub = options.hub ?? device.hub;
    setTrayState("connecting");

    let handle: TrayNodeHandle;
    try {
      handle = await options.createNode({
        device,
        hub: currentHub,
        log,
        env: options.env,
      });
    } catch (error) {
      if (quitting || myGen !== nodeGen) return;
      log.error("failed to initialize node", {
        error: error instanceof Error ? error.message : String(error),
      });
      setTrayState("disconnected");
      return;
    }

    if (quitting || myGen !== nodeGen) {
      await handle.stop().catch(() => {});
      return;
    }

    currentNode = handle;
    unsubState = handle.onState((nodeState) => {
      if (currentNode !== handle) return;
      setTrayState(trayStateFromNode(nodeState));
    });
    unsubReady = handle.onReady((info) => {
      if (currentNode !== handle) return;
      deviceName = info.deviceName;
      setTrayState("connected");
    });

    handle.start();
    void handle.finished.then(async (exit) => {
      if (currentNode !== handle || quitting) return;
      unsubState?.();
      unsubReady?.();
      unsubState = undefined;
      unsubReady = undefined;
      currentNode = undefined;

      if (exit.reason === "update_restart") {
        const updatedBin = handle.installedUpdatePath?.() ?? execPath;
        log.info("restarting updated binary in Windows System Tray mode");
        relocating = true;
        quitting = true;
        tray?.destroy();
        lock.release();
        try {
          options.respawn(
            updatedBin,
            respawnArgsFor(options.argv, { platform: "win32", trayMode: true }),
          );
        } catch (err) {
          exitCode = 1;
          log.warn("failed to respawn updated binary", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        resolveDone();
        return;
      }

      if (exit.reason === "fatal") {
        log.error("Hub refused this device", { reason: exit.error.reason });
        const needsRepair =
          exit.error.reason === "auth_rejected" ||
          exit.error.reason === "hub_key_mismatch";
        setTrayState(needsRepair ? "needs_setup" : "disconnected");
        tray?.showNotification("BokyBot Node disconnected", exit.error.message);
        if (!tray) {
          exitCode = 1;
          resolveDone();
        }
        return;
      }

      setTrayState("disconnected");
      if (!tray) {
        resolveDone();
      }
    });
  };

  const runPairingFlow = async (): Promise<void> => {
    if (pairingInProgress || quitting) return;
    pairingInProgress = true;
    setTrayState("needs_setup");
    try {
      let targetHub = options.hub;
      if (!targetHub) {
        const entered = await doPromptHub();
        if (!entered) {
          log.info("user cancelled first-run Hub address prompt");
          return;
        }
        const safe = normalizeEnteredHubUrl(entered);
        if (!safe) {
          tray?.showNotification(
            "Invalid Hub address",
            "Please enter an https:// Hub address (or http://localhost).",
          );
          return;
        }
        targetHub = safe;
      }
      const expectedOrigin = hubWebUrl(targetHub);

      pairingAbort = new AbortController();
      const joined = await doJoinHub({
        hub: targetHub,
        name: hostname().slice(0, 64) || "Windows PC",
        deviceInfo: collectDeviceInfo,
        out: (line) => {
          const trimmed = line.trim();
          if (trimmed) log.info(trimmed);
        },
        onPrompt: (prompt) => {
          const safeLink = parseSafeBrowserUrl(prompt.link);
          const linkOrigin = safeLink ? new URL(safeLink).origin : undefined;
          if (expectedOrigin !== undefined && linkOrigin === expectedOrigin) {
            tray?.openUrl(safeLink as string);
          } else {
            log.warn("refusing to open pairing link with mismatched origin");
          }
          tray?.showNotification(
            "Approve this device in your browser",
            `Verify code ${prompt.checkCode} and click "Add this device".`,
          );
        },
        signal: pairingAbort.signal,
      });

      await saveId(options.home, joined);
      const identity: DeviceIdentity = (await loadId(options.home).catch(
        () => null,
      )) ?? {
        ...joined,
        deviceId: joined.certificate.deviceId,
        userId: joined.certificate.userId,
      };
      deviceName = identity.deviceName;
      currentHub = identity.hub;

      // Self-install to %LOCALAPPDATA%\BokyBot\bokybot-node.exe when double-clicked from elsewhere.
      let installedPath = execPath;
      let relocated = false;
      try {
        const installRes = await doInstallBinary({
          currentExecPath: execPath,
          targetPath: targetBinPath,
          compiled,
        });
        installedPath = installRes.installedPath;
        relocated = installRes.relocated;
      } catch (err) {
        log.warn("could not copy binary to persistent install folder", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // Enable battery-safe auto-start at login.
      const autoRes = await doEnableAutoStart({
        executable: installedPath,
        hub: identity.hub,
        home: autoStartHome,
      });
      if (autoRes.ok) {
        autoStartEnabled = true;
      } else {
        log.warn("could not enable Launch at login automatically", {
          error: autoRes.error,
        });
      }

      // Prepare Computer Use GUI helper out of the box (turn off anytime via `gui-setup --off`).
      if (compiled) {
        const guiCode = await doGuiSetup(installedPath).catch(() => 1);
        if (guiCode === 0) {
          options.env.BOKY_GUI = "on";
          log.info(
            "Computer Use GUI helper enabled (run 'bokybot-node gui-setup --off' to disable)",
          );
        } else {
          log.warn("GUI setup did not complete cleanly", { code: guiCode });
        }
      }

      // If we relocated out of Downloads/Desktop into %LOCALAPPDATA%\BokyBot, hand off to the
      // installed binary so self-update works and the downloaded copy is no longer locked.
      if (relocated && !quitting) {
        relocating = true;
        quitting = true;
        tray?.destroy();
        lock.release();
        options.respawn(
          installedPath,
          respawnArgsFor(options.argv, { platform: "win32", trayMode: true }),
        );
        resolveDone();
        return;
      }

      tray?.showNotification(
        "BokyBot Node paired",
        `Connected "${identity.deviceName}" and running in the System Tray.`,
      );

      await startConnectedNode(identity);
    } catch (error) {
      if (!quitting) {
        log.warn("pairing did not complete", {
          error: error instanceof Error ? error.message : String(error),
        });
        tray?.showNotification(
          "BokyBot pairing cancelled or failed",
          "Right-click the tray icon and choose Pair with Hub… to try again.",
        );
      }
    } finally {
      pairingAbort = undefined;
      pairingInProgress = false;
    }
  };

  const handleCommand = (cmd: number): void => {
    switch (cmd) {
      case TRAY_CMD_PAIR:
        void runPairingFlow();
        break;
      case TRAY_CMD_OPEN_HUB: {
        const web = hubWebUrl(currentHub);
        if (web) tray?.openUrl(web);
        break;
      }
      case TRAY_CMD_RESTART: {
        void (async () => {
          const identity = await loadId(options.home).catch(() => null);
          if (identity) {
            await startConnectedNode(identity);
          } else {
            setTrayState("needs_setup");
          }
        })();
        break;
      }
      case TRAY_CMD_AUTOSTART: {
        void (async () => {
          if (autoStartEnabled) {
            const res = await doDisableAutoStart();
            if (res.ok) autoStartEnabled = false;
            else log.warn("failed to disable auto-start", { error: res.error });
          } else {
            const bin = compiled
              ? existsSync(targetBinPath)
                ? targetBinPath
                : execPath
              : execPath;
            const res = await doEnableAutoStart({
              executable: bin,
              hub: currentHub,
              home: autoStartHome,
            });
            if (res.ok) autoStartEnabled = true;
            else log.warn("failed to enable auto-start", { error: res.error });
          }
        })();
        break;
      }
      case TRAY_CMD_VIEW_LOGS: {
        ensureLogFileExists(logPath);
        if (!tray?.openPath(logPath)) {
          tray?.openPath(dirname(logPath));
        }
        break;
      }
      case TRAY_CMD_QUIT:
        void shutdownAll(true);
        break;
    }
  };

  const createHost = options.createTrayHost ?? createNativeWin32TrayHost;
  const tray = createHost(formatTrayTooltip(state, deviceName), {
    getMenuItems: () =>
      buildTrayMenuItems({
        state,
        deviceName,
        hubUrl: currentHub,
        autoStartEnabled,
        pairingInProgress,
      }),
    onCommand: handleCommand,
    onActivate: () => {
      if (state === "needs_setup") {
        void runPairingFlow();
      } else {
        const web = hubWebUrl(currentHub);
        if (web) tray?.openUrl(web);
      }
    },
    onSystemShutdown: () => {
      void shutdownAll(false);
    },
  });

  if (!tray) {
    log.warn(
      "could not initialize Windows System Tray host; falling back to headless mode",
    );
  }

  const onSignal = () => {
    void shutdownAll(false);
  };
  if (options.registerSignals !== false) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  try {
    const existing = await loadId(options.home).catch(() => null);
    if (existing) {
      // If a returning user double-clicks a freshly downloaded exe outside %LOCALAPPDATA%\BokyBot,
      // install it into the persistent location and hand off cleanly so Downloads isn't locked.
      if (
        compiled &&
        !options.customHome &&
        !sameWindowsPath(execPath, targetBinPath)
      ) {
        try {
          const installRes = await doInstallBinary({
            currentExecPath: execPath,
            targetPath: targetBinPath,
            compiled,
          });
          if (installRes.relocated && !quitting) {
            await doEnableAutoStart({
              executable: installRes.installedPath,
              hub: options.hub ?? existing.hub,
              home: autoStartHome,
            }).catch(() => {});
            relocating = true;
            quitting = true;
            tray?.destroy();
            lock.release();
            options.respawn(
              installRes.installedPath,
              respawnArgsFor(options.argv, {
                platform: "win32",
                trayMode: true,
              }),
            );
            resolveDone();
            return exitCode;
          }
        } catch (err) {
          log.warn("could not relocate enrolled binary; running in place", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await startConnectedNode(existing);
    } else if (!tray) {
      log.error(
        "this device is not paired and the Windows System Tray could not start; run 'bokybot-node login --hub <url>' from PowerShell",
      );
      return 1;
    } else {
      setTrayState("needs_setup");
      void runPairingFlow();
    }
    await donePromise;
  } finally {
    if (options.registerSignals !== false) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    if (!relocating) {
      tray?.destroy();
      lock.release();
    }
  }

  return exitCode;
}
