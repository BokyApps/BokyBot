/**
 * RD-02: a desktop box on this node — the `desktop` tool, the Hub's start/stop/delete and
 * list methods, and the HTTP + WebSocket tunnel to the box's loopback port.
 *
 * `registerDesktopBox` is called before `node.start()` like the other built-ins. It:
 * - registers the `desktop` tool (unless `tools: false`), which is advertised normally so
 *   a model sees it on a device that has a container runtime and gets one plain sentence
 *   when it doesn't (the runtime is probed on the first call, not in `node.hello`);
 * - serves `desktop.list`, `desktop.start`, `desktop.stop`, `desktop.delete` and the three
 *   `desktop.tunnel.*` methods through `node.onHubRequest`, so the Hub's requests are
 *   validated and bound to the authenticated link like every other method;
 * - pushes the box list on every change (`desktop.boxes`), so Devices and chat see a pull
 *   progress without polling.
 */
import {
  type DesktopBoxId,
  type DesktopBoxView,
  ErrorCode,
  isSandboxDesktopBoxId,
  NODE_FEATURE_SANDBOX_DESKTOP,
  RpcError,
} from "@bokybot/protocol";
import type { DesktopBrowser } from "../browser/browser.ts";
import type { Node, NodeLink } from "../node.ts";
import { httpOriginOf, hubOrigin } from "./argv.ts";
import { type BoxBrowserOptions, createBoxBrowser } from "./browser.ts";
import {
  createDesktopManager,
  type DesktopManager,
  type DesktopManagerOptions,
} from "./manager.ts";
import { registerDesktopTool } from "./tools.ts";
import { DesktopTunnels, type TunnelSink } from "./tunnel.ts";

export * from "./actions.ts";
export * from "./argv.ts";
export * from "./box-a11y.ts";
export * from "./browser.ts";
export * from "./cdp-bridge.ts";
export * from "./def.ts";
export * from "./handoff.ts";
export * from "./manager.ts";
export * from "./runtime.ts";
export * from "./tools.ts";
export * from "./tunnel.ts";

export interface DesktopBoxOptions
  extends Omit<DesktopManagerOptions, "hubOrigin" | "onChanged"> {
  /** Default: the origin of this node's own Hub URL (`ws://` → `http://`). */
  hubOrigin?: string;
  /** Where a screenshot's PNG is written before upload. Default a 0700 temp dir. */
  screenshotDir?: string;
  /** Register the bot tool. Default true. */
  tools?: boolean;
  /** A manager for a test (then nothing is detected or spawned). */
  manager?: DesktopManager;
  /** A WebSocket for a test's fake box. */
  webSocket?: (url: string) => import("./tunnel.ts").UpstreamSocket;
  /** How often a change may be pushed to the Hub. Default 400 ms. */
  pushEveryMs?: number;
  /** RD-04: options for the bot's browser inside the box (`browser` `desktop: true`). */
  browser?: Omit<BoxBrowserOptions, "manager">;
  /** Optional redactor hook forwarded to `desktop` snapshots. */
  redact?: (text: string) => string;
  /** Home directory for confined per-(userId, botId) sandbox scratch folders. */
  home?: string;
  /** Platform for sandbox scratch path resolution. */
  platform?: NodeJS.Platform;
  /** Protected node credential paths that a sandbox scratch folder may never overlap. */
  protectedPaths?: readonly string[];
  /** Strict descendants of protected paths carved out for workspaces. */
  allowedSubpaths?: readonly string[];
}

export interface DesktopBoxHandle {
  manager: DesktopManager;
  tunnels: DesktopTunnels;
  /** RD-04: the box's own browser, for the `browser` tool's `desktop: true`. */
  browser: DesktopBrowser;
  /** The last list pushed (for a test). */
  pushed(): DesktopBoxView[];
  close(): void;
}

export function registerDesktopBox(
  node: Node,
  options: DesktopBoxOptions = {},
): DesktopBoxHandle {
  const origin = options.hubOrigin ?? httpOriginOf(node.hubUrl);
  const log = options.logger;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastPushed: DesktopBoxView[] = [];
  let closed = false;

  // The manager is built first and the tunnel set reads it; the idle sweep asks the tunnel
  // set back whether a viewer is still there, so `tunnels` is assigned before any sweep tick.
  let tunnels: DesktopTunnels | undefined;
  /**
   * RD-05: boxes an `ask_person` hand-off is holding. The idle sweep treats one as a
   * viewer, so the box is not stopped while the person has it.
   */
  const handoffBoxes = new Set<DesktopBoxId>();
  const manager =
    options.manager ??
    createDesktopManager({
      ...options,
      hubOrigin: origin,
      onChanged: () => schedulePush(),
      hasViewer: (id) =>
        tunnels?.hasViewer(id) === true || handoffBoxes.has(id),
    });
  tunnels = new DesktopTunnels({
    manager,
    ...(log ? { logger: log } : {}),
    ...(options.webSocket ? { webSocket: options.webSocket } : {}),
  });
  manager.onStopped((id) => tunnels.endForBox(id, "box_stopped"));

  /**
   * RD-03: the Hub names the origin the person's page is opened on (its configured public
   * URL). It is validated as a plain http(s) origin before it reaches an argv, and a bad
   * value is ignored so a start still works with the node's own Hub origin.
   */
  const adoptOrigin = (raw: string | undefined): void => {
    if (raw === undefined) return;
    try {
      manager.setHubOrigin(hubOrigin(raw));
    } catch {
      log?.warn("the Hub's desktop origin was refused (RD-03)");
    }
  };

  const push = async (): Promise<void> => {
    if (closed) return;
    lastPushed = manager.views();
    try {
      await node.requestHub("desktop.boxes", {
        boxes: lastPushed,
        runtime: manager.runtimeKind,
      });
    } catch {
      // Not connected yet (the ready event retries) or the Hub refused: the next change
      // and the next `desktop.list` carry the truth.
    }
  };

  const schedulePush = (): void => {
    if (closed || timer !== undefined) return;
    const every = options.pushEveryMs ?? 400;
    timer = setTimeout(() => {
      timer = undefined;
      void push();
    }, every);
    timer.unref?.();
  };

  node.on("ready", (identity) => {
    manager.setDevice(identity.deviceId);
    void push();
  });
  node.on("disconnected", () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    tunnels.endAll("error");
  });

  node.onHubRequest("desktop.list", async () => ({
    runtime: await manager.runtime(),
    boxes: manager.views(),
  }));
  node.onHubRequest("desktop.start", async (params) => {
    adoptOrigin(params.publicOrigin);
    return {
      box: await manager.start(
        params.boxId === undefined ? undefined : (params.boxId as DesktopBoxId),
      ),
    };
  });
  node.onHubRequest("desktop.stop", async (params) => {
    const id = params.boxId as DesktopBoxId;
    if (isSandboxDesktopBoxId(id)) {
      throw new RpcError(ErrorCode.NotFound, "no such desktop");
    }
    return { box: await manager.stop(id) };
  });
  node.onHubRequest("desktop.delete", async (params) => {
    const id = params.boxId as DesktopBoxId;
    if (isSandboxDesktopBoxId(id)) {
      throw new RpcError(ErrorCode.NotFound, "no such desktop");
    }
    return { deleted: await manager.remove(id) };
  });

  const sinkFor = (link: NodeLink): TunnelSink => ({
    data: async (params) => {
      await link.request("desktop.tunnel.data", params);
    },
    end: async (params) => {
      await link.request("desktop.tunnel.end", params);
    },
  });

  node.onHubRequest("desktop.tunnel.open", (params, link) =>
    tunnels.open(params, sinkFor(link)),
  );
  node.onHubRequest("desktop.tunnel.send", (params) => {
    tunnels.send(params.tunnelId, params.data, params.binary === true);
    return Promise.resolve({ ok: true as const });
  });
  node.onHubRequest("desktop.tunnel.end", (params) => {
    tunnels.end(params.tunnelId, params.reason);
    return Promise.resolve({ ok: true as const });
  });

  if (options.tools !== false) {
    node.advertiseFeature(NODE_FEATURE_SANDBOX_DESKTOP);
    registerDesktopTool(node, {
      manager,
      ...(options.display ? { display: options.display } : {}),
      ...(options.screenshotDir
        ? { screenshotDir: options.screenshotDir }
        : {}),
      ...(options.redact ? { redact: options.redact } : {}),
      ...(options.home ? { home: options.home } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.protectedPaths
        ? { protectedPaths: options.protectedPaths }
        : {}),
      ...(options.allowedSubpaths
        ? { allowedSubpaths: options.allowedSubpaths }
        : {}),
      // RD-05: the idle sweep reads this set through the manager's viewer check.
      onHandoffActive: (boxId, active) => {
        if (active) handoffBoxes.add(boxId);
        else handoffBoxes.delete(boxId);
      },
    });
  }
  manager.sweep();

  const browser = createBoxBrowser({
    ...options.browser,
    manager,
    ...(options.display && options.browser?.display === undefined
      ? { display: options.display }
      : {}),
    // RD-06: a hand-off from the bot's tab (the `browser` tool's `ask_person` inside the
    // box) holds the same boxes the desktop tool's does, so the idle sweep keeps the box
    // up while the person has it — one set, one rule.
    onHandoffActive: (boxId, active) => {
      if (active) handoffBoxes.add(boxId);
      else handoffBoxes.delete(boxId);
    },
  });

  return {
    manager,
    tunnels,
    browser,
    pushed: () => lastPushed,
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      tunnels.endAll("error");
      manager.dispose();
    },
  };
}
