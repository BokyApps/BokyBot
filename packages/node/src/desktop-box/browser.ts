/**
 * RD-04: the bot's `browser` inside the desktop box — the box's own Chromium, driven over
 * CDP, so the bot and the person share one window, one profile and one set of logins.
 *
 * One call:
 * 1. pick the box: the only running one; else the device's only box (or its oldest),
 *    started and awaited through the manager like Settings → Devices does; no box at all
 *    is a fixed sentence naming the `desktop` tool's `start` action;
 * 2. find the browser: `DevToolsActivePort` in the box's profile names its port. If it
 *    doesn't answer, the old one is ended, its locks removed, and a fresh one started
 *    detached on the desktop (`argv.ts`, `boxBrowserLaunchArgv`), so it outlives the call;
 * 3. connect through `cdp-bridge.ts` (a 0700 Unix socket on the host, `podman exec` into
 *    the box: the endpoint is never published) and hand `browser.ts` a context on the
 *    bot's own tab.
 *
 * Every step counts as use of the box (the 30-minute idle stop), and every failure is a
 * fixed sentence: the runtime's stderr and the page's text never reach the model.
 */
import type { DesktopBoxId } from "@bokybot/protocol";
import {
  adaptBoxBrowser,
  type BrowserContext,
  type DesktopBrowser,
  DesktopBrowserError,
} from "../browser/browser.ts";
import {
  boxBrowserLaunchArgv,
  boxBrowserPortArgv,
  boxBrowserResetArgv,
  boxForwardArgv,
  hubOrigin,
} from "./argv.ts";
import { openCdpBridge, parseDevToolsActivePort } from "./cdp-bridge.ts";
import { DesktopError, type DesktopManager } from "./manager.ts";

/** What the bot is told when the device has no box. RD-05 adds the action it names. */
export const NO_DESKTOP_BOX =
  "There is no desktop box on this device yet. Start one with the desktop tool's start action, then try again.";
const NO_RUNTIME =
  "This device has no container runtime (podman or Docker), so it can't run a desktop box.";
const SEVERAL_RUNNING =
  "More than one desktop box is running on this device; stop the ones you don't need, then try again.";
const BROWSER_DIDNT_START =
  "browser: the desktop box's browser did not start; try again";
const BROWSER_UNREACHABLE =
  "browser: the desktop box's browser did not answer; try again";

/** The slice of Playwright's `Browser` a box connection returns. */
type PlaywrightBrowser = import("playwright").Browser;

export interface BoxBrowserOptions {
  manager: DesktopManager;
  /** The box's X display. Default `:1`. */
  display?: string;
  /** Extra Chromium flags for the gated live test only (`argv.ts` validates each). */
  chromiumFlags?: readonly string[];
  /** Connects Playwright to a CDP endpoint. Default `chromium.connectOverCDP`. */
  connect?: (endpoint: string, timeoutMs: number) => Promise<PlaywrightBrowser>;
  /** Wraps the connected browser for `browser.ts`. Default `adaptBoxBrowser`. */
  adapt?: typeof adaptBoxBrowser;
  /** How long a fresh browser gets to write its port file. Default 30 s. */
  launchTimeoutMs?: number;
  /** Where the bridge's 0700 socket directory is made. Default the OS temp dir. */
  socketParentDir?: string;
  /**
   * RD-06: called while a hand-off from the bot's tab waits, exactly like the desktop
   * tool's (`tools.ts`): the idle sweep treats the box as watched, so it is not stopped
   * while the person has it.
   */
  onHandoffActive?: (boxId: DesktopBoxId, active: boolean) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

async function defaultConnect(
  endpoint: string,
  timeoutMs: number,
): Promise<PlaywrightBrowser> {
  let chromium: typeof import("playwright").chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new DesktopBrowserError({
      code: "no_playwright",
      message:
        "the browser tool needs Playwright on this device: npm install -g playwright",
    });
  }
  return chromium.connectOverCDP(endpoint, { timeout: timeoutMs });
}

/** The `desktop: true` half of the `browser` tool, over one node's box manager. */
export function createBoxBrowser(options: BoxBrowserOptions): DesktopBrowser {
  const manager = options.manager;
  const display = options.display ?? ":1";
  const connect = options.connect ?? defaultConnect;
  const adapt = options.adapt ?? adaptBoxBrowser;
  const launchTimeoutMs = options.launchTimeoutMs ?? 30_000;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  /** The bot's own tab per box, by CDP target id: the person's other tabs stay theirs. */
  const botTabs = new Map<DesktopBoxId, string>();
  /**
   * RD-06: the box the last `open` picked. Set the moment a call connects, read by the
   * `browser` tool's `ask_person` so its hand-off card names the box the bot's tab is in.
   */
  let lastBoxId: DesktopBoxId | undefined;

  const fail = (code: string, message: string): never => {
    throw new DesktopBrowserError({ code, message });
  };

  const pickBox = async (sandbox?: {
    boxId: DesktopBoxId;
    workDir: string;
    publicOrigin?: string | undefined;
  }): Promise<DesktopBoxId> => {
    if ((await manager.runtime()) === null) fail("no_runtime", NO_RUNTIME);
    await manager.reconcile();
    if (sandbox !== undefined) {
      if (sandbox.publicOrigin !== undefined) {
        try {
          manager.setHubOrigin(hubOrigin(sandbox.publicOrigin));
        } catch {
          // Ignore invalid origin; manager keeps its own safe Hub origin.
        }
      }
      const existing = manager.sandboxView(sandbox.boxId);
      if (existing?.state === "running") {
        manager.touch(sandbox.boxId);
        return sandbox.boxId;
      }
      try {
        await manager.startSandbox(sandbox.boxId, sandbox.workDir);
      } catch (error) {
        if (error instanceof DesktopError) {
          fail(`desktop_${error.code}`, error.message);
        }
        fail(
          "desktop_failed",
          "The sandbox desktop box could not start. Try again.",
        );
      }
      return sandbox.boxId;
    }
    const boxes = manager.views();
    const running = boxes.filter((box) => box.state === "running");
    if (running.length > 1) fail("ambiguous_desktop", SEVERAL_RUNNING);
    const only = running[0];
    if (only !== undefined) return only.id;
    // A stopped box is started and awaited, exactly as Settings → Devices starts it: the
    // manager pulls nothing new, keeps the named volume, and waits for readiness.
    const oldest = boxes[0];
    if (oldest === undefined) fail("no_desktop", NO_DESKTOP_BOX);
    const id = (oldest as { id: DesktopBoxId }).id;
    try {
      await manager.start(id);
    } catch (error) {
      if (error instanceof DesktopError)
        fail(`desktop_${error.code}`, error.message);
      fail("desktop_failed", "The desktop box could not start. Try again.");
    }
    return id;
  };

  const readPort = async (
    id: DesktopBoxId,
    signal: AbortSignal,
  ): Promise<{ port: number; wsPath: string } | null> => {
    try {
      const result = await manager.exec(id, boxBrowserPortArgv(id), signal);
      if (result.code !== 0) return null;
      return parseDevToolsActivePort(new TextDecoder().decode(result.stdout));
    } catch {
      return null;
    }
  };

  const launch = async (
    id: DesktopBoxId,
    signal: AbortSignal,
  ): Promise<{ port: number; wsPath: string }> => {
    // A browser of this profile that stopped answering (or the locks a stopped box left)
    // would make the new one hand off to nothing; both are cleared first. A miss is fine.
    for (const argv of boxBrowserResetArgv(id)) {
      await manager.exec(id, argv, signal).catch(() => undefined);
    }
    let started: Awaited<ReturnType<DesktopManager["exec"]>>;
    try {
      started = await manager.exec(
        id,
        boxBrowserLaunchArgv(id, display, options.chromiumFlags ?? []),
        signal,
      );
    } catch {
      return fail("browser_start_failed", BROWSER_DIDNT_START);
    }
    if (started.code !== 0) fail("browser_start_failed", BROWSER_DIDNT_START);
    const deadline = now() + launchTimeoutMs;
    while (now() < deadline) {
      if (signal.aborted) fail("cancelled", "browser: cancelled");
      const found = await readPort(id, signal);
      if (found !== null) return found;
      await sleep(250);
    }
    return fail("browser_start_failed", BROWSER_DIDNT_START);
  };

  /** A cancel, in the same words wherever it is noticed. */
  const cancelled = (): never => fail("cancelled", "browser: cancelled");

  /**
   * One bridge and one Playwright connection; null when the browser didn't answer. A cancel
   * while connecting closes the bridge (which fails the connect at once) and throws; a cancel
   * that lands just as the connect succeeds disconnects again before returning, so a stopped
   * run never leaves a connection or a forwarder behind.
   */
  const attach = async (
    id: DesktopBoxId,
    target: { port: number; wsPath: string },
    timeoutMs: number,
    signal: AbortSignal,
    downloadPath?: string,
  ): Promise<BrowserContext | null> => {
    if (signal.aborted) cancelled();
    let bridge: Awaited<ReturnType<typeof openCdpBridge>>;
    try {
      bridge = await openCdpBridge({
        wsPath: target.wsPath,
        port: target.port,
        upstream: () => manager.stream(id, boxForwardArgv(id, target.port)),
        onActivity: () => manager.touch(id),
        ...(options.socketParentDir === undefined
          ? {}
          : { parentDir: options.socketParentDir }),
      });
    } catch {
      return null;
    }
    // Sol's #525 round 2: a cancel that landed while the bridge was opening refuses here,
    // before the bounded CDP connect, rather than after it.
    if (signal.aborted) {
      await bridge.close();
      cancelled();
    }
    const onAbort = (): void => {
      void bridge.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let browser: PlaywrightBrowser;
    try {
      browser = await connect(bridge.endpoint, timeoutMs);
    } catch (error) {
      await bridge.close();
      if (signal.aborted) cancelled();
      if (error instanceof DesktopBrowserError) throw error;
      return null;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    if (signal.aborted) {
      await browser.close().catch(() => {});
      await bridge.close();
      cancelled();
    }
    if (downloadPath !== undefined) {
      try {
        const cdp = await (
          browser as unknown as {
            newBrowserCDPSession?: () => Promise<{
              send(
                method: string,
                params?: Record<string, unknown>,
              ): Promise<unknown>;
              detach?: () => Promise<void>;
            }>;
          }
        ).newBrowserCDPSession?.();
        if (cdp) {
          await cdp.send("Browser.setDownloadBehavior", {
            behavior: "allow",
            downloadPath,
            eventsEnabled: false,
          });
          await cdp.detach?.().catch(() => {});
        }
      } catch {
        // Best effort: XDG_DOWNLOAD_DIR=/work is also configured on the sandbox container.
      }
    }
    const adapted = adapt(browser, {
      tabId: botTabs.get(id),
      onTab: (tabId) => {
        botTabs.set(id, tabId);
      },
      release: () => bridge.close(),
    });
    adapted.boxId = id;
    return adapted;
  };

  return {
    async open({ timeoutMs, signal, sandbox }) {
      if (signal.aborted) cancelled();
      const id = await pickBox(sandbox);
      lastBoxId = id;
      // Starting a stopped box isn't interrupted (the manager owns it), but nothing after it
      // runs for a cancelled call.
      if (signal.aborted) cancelled();
      manager.touch(id);
      const downloadPath = sandbox !== undefined ? "/work" : undefined;
      const existing = await readPort(id, signal);
      if (existing !== null) {
        const context = await attach(
          id,
          existing,
          Math.min(timeoutMs, 10_000),
          signal,
          downloadPath,
        );
        if (context !== null) return context;
      }
      if (signal.aborted) cancelled();
      const fresh = await launch(id, signal);
      const context = await attach(id, fresh, timeoutMs, signal, downloadPath);
      if (context === null) fail("browser_unreachable", BROWSER_UNREACHABLE);
      return context as BrowserContext;
    },
    // RD-06: the hand-off surface the `browser` tool's `ask_person` in the box uses. The
    // hold also counts as use (a touch), like the desktop tool's own ask, and forwards to
    // the same idle-sweep exemption `registerDesktopBox` wires for it.
    handoff: {
      boxId: () => lastBoxId,
      hold: (boxId, active) => {
        manager.touch(boxId);
        options.onHandoffActive?.(boxId, active);
      },
    },
  };
}
