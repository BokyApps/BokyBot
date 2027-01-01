/**
 * RD-02: the desktop boxes one node holds — start, stop, delete, idle stop.
 *
 * The node is the only place a box's loopback port is known, so this manager owns it: a
 * box view never carries a port, and every tunnel asks this map for the port of a box the
 * node itself recorded. The runtime is injected (`runtime.ts`), so the whole life cycle,
 * including the 3.75 GB pull and the idle timer, is tested without podman or Docker.
 *
 * Rules the card fixes:
 * - at most four boxes per device, and `start` on an id it doesn't hold is `not_found`,
 *   never a new box (an id is not a name a caller may choose);
 * - the image is pulled once and pinned by digest (`argv.ts`);
 * - a box that has had no viewer and no bot action for 30 minutes stops, and its named
 *   volume stays: a login inside the desktop survives a stop;
 * - delete removes the container, the volume and the network, and is the only action that
 *   loses what is inside;
 * - a failure is one fixed sentence: the runtime's stderr is never shown to a person or a
 *   model, and never logged above debug by this module.
 */
import {
  DESKTOP_IDLE_STOP_MS,
  DESKTOP_IMAGE,
  DESKTOP_MAX_BOXES,
  DESKTOP_MAX_SANDBOX_BOXES,
  type DesktopBoxId,
  type DesktopBoxState,
  type DesktopBoxView,
  type DesktopRuntime,
  isSandboxDesktopBoxId,
  newId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import {
  boxName,
  desktopNetworkArgv,
  desktopRemoveArgv,
  desktopRunArgv,
  httpOriginOf,
  hubOrigin,
} from "./argv.ts";
import {
  detectRuntime,
  imageExistsArgv,
  pullImage,
  type RunResult,
  Runtime,
  type RuntimeProbe,
  type StreamProcess,
} from "./runtime.ts";

/** Why a box action failed, in a fixed code. The message is a sentence for a person. */
export type DesktopErrorCode =
  | "no_runtime"
  | "not_found"
  | "too_many_boxes"
  | "busy"
  | "runtime_failed"
  | "timeout"
  | "no_port"
  | "offline";

export class DesktopError extends Error {
  constructor(readonly code: DesktopErrorCode) {
    super(ERROR_TEXT[code]);
    this.name = "DesktopError";
  }
}

const ERROR_TEXT: Record<DesktopErrorCode, string> = {
  no_runtime:
    "This device has no container runtime. Install podman or Docker on it, then try again.",
  not_found: "There is no desktop with that name on this device.",
  too_many_boxes: "This device already has as many desktops as it can hold.",
  busy: "That desktop is already busy starting or stopping. Try again in a moment.",
  runtime_failed: "The container runtime refused that. Nothing changed.",
  timeout: "The desktop did not come up in time. Try again.",
  no_port: "The desktop did not get a port to listen on. Try again.",
  offline: "This device is not online.",
};

/** What the tunnel layer needs from a box: its port, and a way to say "in use". */
export interface BoxTarget {
  id: DesktopBoxId;
  port: number;
}

export interface DesktopTimers {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

const SYSTEM_TIMERS: DesktopTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle),
};

export interface DesktopManagerOptions {
  /** The Hub's page origin, computed from this node's own Hub address (RD-02). */
  hubOrigin: string;
  /** A runtime to use, or null for "none". Default: detect podman, then Docker. */
  runtime?: Runtime | null;
  /** A probe for tests; default `detectRuntime` over `which`, then a `version` check. */
  detect?: () => Promise<Runtime | null>;
  /** Finds the chosen runtime's binary. Default: `whichFor` on this machine. */
  which?: (command: string) => string | undefined;
  now?: () => number;
  timers?: DesktopTimers;
  /** Idle window. Default `DESKTOP_IDLE_STOP_MS` (30 min). */
  idleMs?: number;
  /** Default 4. */
  maxBoxes?: number;
  /** Maximum isolated sandbox desktop boxes on this node. Default 16. */
  maxSandboxBoxes?: number;
  /** Box-id randomness. Default 16 bytes from `crypto`. */
  randomBytes?: (size: number) => Uint8Array;
  /** A free loopback port. Default: bind 127.0.0.1:0 and read the port. */
  freePort?: () => Promise<number>;
  /** Is the box answering yet? Default: one HTTP request to `127.0.0.1:<port>/`. */
  probe?: (port: number) => Promise<boolean>;
  /** Sleep between readiness probes. Default real sleep; tests pass an immediate one. */
  sleep?: (ms: number) => Promise<void>;
  /** How long a fresh box may take to answer. Default 90 s. */
  startTimeoutMs?: number;
  /** The node user's ids, so files in the volume belong to them. Default this process. */
  uid?: number;
  gid?: number;
  /** The X display the image runs the desktop on. */
  display?: string;
  /** A different image reference (tests only). */
  image?: string;
  logger?: Logger;
  /** Called when any box's view changed: the node pushes the new list to the Hub. */
  onChanged?: () => void;
  /** True while someone is watching a box: idle stop waits (RD-02: "no viewer"). */
  hasViewer?: (id: DesktopBoxId) => boolean;
}

interface Box {
  id: DesktopBoxId;
  state: DesktopBoxState;
  progress: number | undefined;
  detail: string | undefined;
  createdAt: number;
  lastUsedAt: number;
  port: number | undefined;
  /**
   * RD-03: the Hub origin this container was built with. `undefined` for a box found by
   * `reconcile` (its origin is unknown), so the next start rebuilds it for the origin the
   * Hub names now. Its named volume is kept, so logins inside it survive.
   */
  origin: string | undefined;
  /** True for an isolated per-(userId, botId) sandbox desktop box (`dsb_sb...`). */
  sandbox: boolean;
  /** Verified host scratch directory mounted at `/work` (sandbox boxes only). */
  workDir: string | undefined;
}

export interface DesktopManager {
  /** The runtime found, or null; detection happens on the first call (see `runtime`). */
  readonly runtimeKind: DesktopRuntime | null;
  /** Finds and caches the runtime (podman, then Docker). */
  runtime(): Promise<DesktopRuntime | null>;
  /** The device this node is, once it has authenticated (every Hub call comes after). */
  setDevice(id: DesktopBoxView["deviceId"]): void;
  /**
   * RD-03: the origin the Hub's page is actually opened on, named by the Hub itself (its
   * configured public URL). Validated like any origin; a box built for another origin is
   * rebuilt on its next start, keeping its named volume. A node that never gets one keeps
   * its own Hub URL's origin.
   */
  setHubOrigin(origin: string): void;
  /** Rebuilds the box map from the runtime (after a node restart). Idempotent. */
  reconcile(): Promise<void>;
  /** The current non-sandbox device box views, for `desktop.boxes` and `desktop.list`. */
  views(): DesktopBoxView[];
  /** View of one isolated sandbox desktop box by its deterministic `dsb_sb…` id. */
  sandboxView(id: DesktopBoxId): DesktopBoxView | undefined;
  /** The port of a running box, for the tunnel. */
  target(id: DesktopBoxId): BoxTarget;
  start(boxId?: DesktopBoxId): Promise<DesktopBoxView>;
  /**
   * Starts (or creates) an isolated per-(userId, botId) sandbox desktop box with its
   * deterministic `dsb_sb…` id and verified `/work` scratch bind mount.
   */
  startSandbox(boxId: DesktopBoxId, workDir: string): Promise<DesktopBoxView>;
  stop(boxId: DesktopBoxId): Promise<DesktopBoxView>;
  remove(boxId: DesktopBoxId): Promise<boolean>;
  /** A viewer or a bot used the box: the idle timer restarts. */
  touch(boxId: DesktopBoxId): void;
  /** Runs a command in the box (`podman exec`), for the bot's desktop tool. */
  exec(
    boxId: DesktopBoxId,
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<RunResult>;
  /**
   * RD-04: a long-lived command in a running box whose stdin/stdout are a byte pipe (the
   * bot browser's CDP forwarder). Counts as use, like `exec`.
   */
  stream(boxId: DesktopBoxId, argv: readonly string[]): Promise<StreamProcess>;
  /** Starts the idle sweep (once). */
  sweep(): void;
  /** A box stopped or vanished under an open tunnel. */
  onStopped: (listener: (id: DesktopBoxId) => void) => void;
  dispose(): void;
}

/** The manager, and the runtime it found. */
export function createDesktopManager(
  options: DesktopManagerOptions,
): DesktopManager {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? SYSTEM_TIMERS;
  const idleMs = options.idleMs ?? DESKTOP_IDLE_STOP_MS;
  const maxBoxes = options.maxBoxes ?? DESKTOP_MAX_BOXES;
  const maxSandboxBoxes = options.maxSandboxBoxes ?? DESKTOP_MAX_SANDBOX_BOXES;
  const log = options.logger;
  const randomBytes =
    options.randomBytes ??
    ((size: number) => crypto.getRandomValues(new Uint8Array(size)));
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startTimeoutMs = options.startTimeoutMs ?? 90_000;
  const image = options.image ?? DESKTOP_IMAGE;
  // RD-03: the Hub names its own page origin on every start (a proxy's public URL); the
  // node's Hub URL is only the loopback address behind it, and is the fallback.
  let hubOriginValue = httpOriginOf(options.hubOrigin);

  const detect = options.detect ?? defaultDetect(options.which);
  // `undefined` means "not detected yet"; null means "there is none".
  let runtime: Runtime | null | undefined = options.runtime;
  const ensureRuntime = async (): Promise<Runtime | null> => {
    if (runtime === undefined) runtime = await detect();
    return runtime;
  };
  const boxes = new Map<string, Box>();
  const stoppedListeners = new Set<(id: DesktopBoxId) => void>();
  let reconciled = false;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  function fail(code: DesktopErrorCode): never {
    throw new DesktopError(code);
  }

  const notify = (): void => {
    try {
      options.onChanged?.();
    } catch (error) {
      log?.debug("desktop box change could not be pushed", {
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  let deviceId: DesktopBoxView["deviceId"] | undefined;
  const view = (box: Box): DesktopBoxView => ({
    id: box.id,
    deviceId: deviceId as DesktopBoxView["deviceId"],
    name: box.sandbox ? "Sandbox Desktop" : "Desktop",
    state: box.state,
    ...(box.sandbox ? { sandbox: true } : {}),
    ...(box.progress !== undefined && box.state === "pulling"
      ? { progress: box.progress }
      : {}),
    ...(box.detail !== undefined ? { detail: box.detail } : {}),
    createdAt: box.createdAt,
    ...(box.lastUsedAt > box.createdAt ? { lastUsedAt: box.lastUsedAt } : {}),
  });

  const list = (): DesktopBoxView[] =>
    [...boxes.values()]
      .filter((b) => !b.sandbox)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(view);

  const sandboxView = (id: DesktopBoxId): DesktopBoxView | undefined => {
    const box = boxes.get(id);
    return box?.sandbox ? view(box) : undefined;
  };

  const run = async (
    argv: readonly string[],
    extra: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onStderrLine?: (line: string) => void;
    } = {},
  ): Promise<RunResult> => {
    const found = await ensureRuntime();
    if (found === null) return Promise.reject(new DesktopError("no_runtime"));
    return found.runFull([found.bin, ...argv], {
      ...(extra.signal ? { signal: extra.signal } : {}),
      ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
      ...(extra.onStderrLine ? { onStderrLine: extra.onStderrLine } : {}),
    });
  };

  const inspected = async (
    id: string,
  ): Promise<{
    state: string;
    port?: number;
    sandbox?: boolean;
    workDir?: string;
  } | null> => {
    const result = await run(
      [
        "inspect",
        "--format",
        '{{.State.Status}}|{{json .NetworkSettings.Ports}}|{{index .Config.Labels "bokybot.sandbox"}}|{{range .Mounts}}{{if eq .Destination "/work"}}{{.Source}}{{end}}{{end}}',
        boxName(id),
      ],
      { timeoutMs: 20_000 },
    );
    if (result.code !== 0) return null;
    const text = new TextDecoder().decode(result.stdout).trim();
    const parts = text.split("|");
    if (parts.length < 2) return null;
    const state = (parts[0] ?? "").trim();
    const ports = parts[1] ?? "";
    const sandboxLabel = (parts[2] ?? "").trim();
    const workDirRaw = (parts[3] ?? "").trim();
    const port = hostPortOf(ports);
    const sandbox = sandboxLabel === "1" || isSandboxDesktopBoxId(id);
    return {
      state,
      sandbox,
      ...(port !== undefined ? { port } : {}),
      ...(workDirRaw !== "" ? { workDir: workDirRaw } : {}),
    };
  };

  const reconcile = async (): Promise<void> => {
    if (reconciled) return;
    if ((await ensureRuntime()) === null) {
      reconciled = true;
      return;
    }
    reconciled = true;
    const listed = await run(
      [
        "ps",
        "-a",
        "--filter",
        "label=bokybot.managed=1",
        "--format",
        "{{.Names}}",
      ],
      { timeoutMs: 20_000 },
    );
    if (listed.code !== 0) return;
    const names = new TextDecoder().decode(listed.stdout).split("\n");
    for (const name of names) {
      const body = name.trim().replace(/^bokybot-desktop-/, "");
      if (body === "" || body === name.trim()) continue;
      const id = `dsb_${body}` as DesktopBoxId;
      if (boxes.has(id)) continue;
      const found = await inspected(id);
      if (found === null) continue;
      const running = found.state === "running";
      boxes.set(id, {
        id,
        state: running ? "running" : "stopped",
        progress: undefined,
        detail: undefined,
        createdAt: now(),
        lastUsedAt: now(),
        port: running ? found.port : undefined,
        // Unknown: a container found after a restart may have been built for an older Hub
        // origin, so its next start rebuilds it (RD-03).
        origin: undefined,
        sandbox: found.sandbox === true,
        workDir: found.workDir,
      });
    }
  };

  /** The port a box's container already maps, retried while the runtime settles a start. */
  const readPort = async (id: DesktopBoxId): Promise<number | undefined> => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const found = await inspected(id);
      if (found?.port !== undefined) return found.port;
      // Older Docker and a just-started container may not report it in inspect yet.
      const byCli = await run(["port", boxName(id), "3000"], {
        timeoutMs: 10_000,
      });
      if (byCli.code === 0) {
        const text = new TextDecoder().decode(byCli.stdout).trim();
        const port = Number(text.slice(text.lastIndexOf(":") + 1));
        if (Number.isInteger(port) && port > 0) return port;
      }
      await sleep(250);
    }
    return undefined;
  };

  const probeDefault = async (port: number): Promise<boolean> => {
    try {
      // RD-03: the image's nginx answers at `/` seconds before Selkies is up. A page opened
      // in that window fetches `/api/status`, gets a 404 from nginx and never opens its
      // WebSocket, so the box would say "Running" and stay black. Readiness means the
      // stream can start: Selkies' own status route answers with its current mode.
      const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
        redirect: "manual",
        signal: AbortSignal.timeout(1500),
      });
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        return false;
      }
      const text = await response.text();
      if (text.length > 4096) return false;
      const body = JSON.parse(text) as { current_mode?: unknown };
      return typeof body.current_mode === "string";
    } catch {
      return false;
    }
  };
  const probe = options.probe ?? probeDefault;

  const freePortDefault = async (): Promise<number> => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() {
          // Nothing connects: the listener exists only to learn a free port.
        },
      },
    });
    const port = server.port;
    server.stop(true);
    if (port === undefined || port === 0) throw new DesktopError("no_port");
    return port;
  };
  const freePort = options.freePort ?? freePortDefault;

  const waitForReady = async (box: Box): Promise<void> => {
    const deadline = now() + startTimeoutMs;
    while (now() < deadline) {
      if (box.port !== undefined && (await probe(box.port))) return;
      await sleep(500);
      // A stop/delete while starting wins: the box is gone from the map.
      if (!boxes.has(box.id)) throw new DesktopError("not_found");
    }
    throw new DesktopError("timeout");
  };

  const setError = (box: Box): void => {
    box.state = "error";
    box.detail = ERROR_TEXT.runtime_failed;
    box.progress = undefined;
    // RD-03: the journal gets the box and the fact, never the runtime's stderr.
    log?.warn("a desktop box needs attention", { box: box.id });
    notify();
  };

  /** Make sure the box's own network exists; false when the runtime refused it. */
  const ensureNetwork = async (id: DesktopBoxId): Promise<boolean> => {
    const network = await run(["network", "exists", boxName(id)], {
      timeoutMs: 20_000,
    });
    if (network.code === 0) return true;
    const created = await run(desktopNetworkArgv(id), { timeoutMs: 20_000 });
    return created.code === 0;
  };

  /**
   * `run` the box's container on a fresh loopback port. The port is chosen before `run`, so
   * it is this box's even before the runtime's own inspect reflects it (which can lag a
   * start by a moment). Throws a `DesktopError` when the runtime refuses; the caller
   * decides whether the box is dropped or marked `error`.
   */
  const runContainer = async (box: Box): Promise<void> => {
    const port = await freePort().catch(() => fail("no_port"));
    box.port = port;
    const uid =
      options.uid ??
      (typeof process.getuid === "function" ? process.getuid() : 1000);
    const gid =
      options.gid ??
      (typeof process.getgid === "function" ? process.getgid() : 1000);
    const rtKind = runtime?.kind;
    let argv: string[];
    try {
      argv = desktopRunArgv({
        id: box.id,
        port,
        hubOrigin: hubOriginValue,
        puid: uid,
        pgid: gid,
        image,
        ...(box.sandbox ? { sandbox: true } : {}),
        ...(box.workDir !== undefined ? { workDir: box.workDir } : {}),
        ...(rtKind === "podman" && uid !== 0 ? { rootlessPodman: true } : {}),
      });
    } catch {
      fail("runtime_failed");
    }
    const started = await run(argv, { timeoutMs: 60_000 });
    if (started.code !== 0) fail("runtime_failed");
    box.origin = hubOriginValue;
  };

  const hostBoxCount = () =>
    [...boxes.values()].filter((b) => !b.sandbox).length;
  const sandboxBoxCount = () =>
    [...boxes.values()].filter((b) => b.sandbox).length;

  const start = async (id?: DesktopBoxId): Promise<DesktopBoxView> => {
    const rt = await ensureRuntime();
    if (rt === null) fail("no_runtime");
    await reconcile();
    if (id !== undefined) {
      const existing = boxes.get(id);
      if (!existing || existing.sandbox) fail("not_found");
    }
    if (id === undefined && hostBoxCount() >= maxBoxes) fail("too_many_boxes");

    let box: Box;
    if (id !== undefined) {
      box = boxes.get(id) as Box;
      // A running box is reused only when it was built for the Hub's current page origin.
      // One built for another (or an unknown) origin is rebuilt below, like a stopped one:
      // Selkies would refuse the page otherwise (Sol's review of #513). Removing its
      // container closes the box's sockets, so any open tunnel to it ends with them.
      if (
        box.state === "running" &&
        box.port !== undefined &&
        box.origin === hubOriginValue
      ) {
        return view(box);
      }
      if (box.state === "pulling" || box.state === "starting") fail("busy");
      // A stopped box restarts the same container: its volume (and logins) stay.
      box.state = "starting";
      box.detail = undefined;
      notify();
      log?.info("a desktop box is starting", { box: box.id });
      if (box.origin !== hubOriginValue) {
        // RD-03: the container was built for another Hub origin (an older build, or the
        // operator's page origin changed) and Selkies would refuse the page's Origin. The
        // container is rebuilt against the same named volume, so a login inside survives.
        log?.info("a desktop box is rebuilt for the Hub's page origin", {
          box: box.id,
        });
        await run(["rm", "-f", boxName(box.id)], {
          timeoutMs: 20_000,
        }).catch(() => undefined);
        if (!(await ensureNetwork(box.id))) {
          setError(box);
          fail("runtime_failed");
        }
        try {
          await runContainer(box);
        } catch (error) {
          setError(box);
          throw error;
        }
      } else {
        const result = await run(["start", boxName(box.id)], {
          timeoutMs: 60_000,
        });
        if (result.code !== 0) {
          setError(box);
          fail("runtime_failed");
        }
        const restored = await readPort(box.id);
        if (restored === undefined) {
          setError(box);
          fail("no_port");
        }
        box.port = restored;
      }
      try {
        await waitForReady(box);
      } catch (error) {
        setError(box);
        throw error;
      }
      box.state = "running";
      box.lastUsedAt = now();
      notify();
      log?.info("a desktop box is running", { box: box.id });
      return view(box);
    }

    const created = newId("desktopBox", randomBytes) as DesktopBoxId;
    const boxNew: Box = {
      id: created,
      state: "pulling",
      progress: undefined,
      detail: undefined,
      createdAt: now(),
      lastUsedAt: now(),
      port: undefined,
      origin: undefined,
      sandbox: false,
      workDir: undefined,
    };
    boxes.set(created, boxNew);
    notify();
    box = boxNew;
    log?.info("a desktop box is being created", { box: created });

    const exists = await run(imageExistsArgv(image), { timeoutMs: 20_000 });
    if (exists.code !== 0) {
      log?.info("the desktop image is being pulled", { box: created });
      const pulled = await pullImage(rt, image, (percent) => {
        if (percent === undefined) return;
        box.progress = percent;
        notify();
      });
      if (pulled.code !== 0) {
        boxes.delete(created);
        notify();
        log?.warn("the desktop image could not be pulled", { box: created });
        fail("runtime_failed");
      }
    }

    box.state = "starting";
    box.progress = undefined;
    notify();

    if (!(await ensureNetwork(created))) {
      boxes.delete(created);
      notify();
      fail("runtime_failed");
    }

    try {
      await runContainer(box);
    } catch (error) {
      // A container that started but whose `run` reply was lost still exists; the next
      // reconcile finds it. Either way the box is not usable now.
      await run(desktopRemoveArgv(created)[0] ?? [], {
        timeoutMs: 20_000,
      }).catch(() => undefined);
      boxes.delete(created);
      notify();
      throw error;
    }
    try {
      await waitForReady(box);
    } catch (error) {
      setError(box);
      throw error;
    }
    box.state = "running";
    box.lastUsedAt = now();
    notify();
    log?.info("a desktop box is running", { box: box.id });
    return view(box);
  };

  const sandboxStarts = new Map<DesktopBoxId, Promise<DesktopBoxView>>();

  const evictOldestStoppedSandbox = async (): Promise<boolean> => {
    const stopped = [...boxes.values()]
      .filter(
        (b) => b.sandbox && (b.state === "stopped" || b.state === "error"),
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const victim = stopped[0];
    if (!victim) return false;
    boxes.delete(victim.id);
    log?.info("evicting stopped sandbox desktop box to free a slot", {
      box: victim.id,
    });
    for (const argv of desktopRemoveArgv(victim.id)) {
      await run(argv, { timeoutMs: 60_000 }).catch(() => undefined);
    }
    return true;
  };

  const startSandbox = (
    id: DesktopBoxId,
    workDir: string,
  ): Promise<DesktopBoxView> => {
    const inFlight = sandboxStarts.get(id);
    if (inFlight) return inFlight;
    const promise = startSandboxImpl(id, workDir).finally(() => {
      if (sandboxStarts.get(id) === promise) {
        sandboxStarts.delete(id);
      }
    });
    sandboxStarts.set(id, promise);
    return promise;
  };

  const startSandboxImpl = async (
    id: DesktopBoxId,
    workDir: string,
  ): Promise<DesktopBoxView> => {
    if (!isSandboxDesktopBoxId(id)) fail("not_found");
    const rt = await ensureRuntime();
    if (rt === null) fail("no_runtime");
    await reconcile();

    const existing = boxes.get(id);
    if (existing) {
      if (!existing.sandbox) fail("not_found");
      if (
        existing.state === "running" &&
        existing.port !== undefined &&
        existing.origin === hubOriginValue &&
        existing.workDir === workDir
      ) {
        existing.lastUsedAt = now();
        return view(existing);
      }
      if (existing.state === "pulling" || existing.state === "starting") {
        fail("busy");
      }
      const needsRebuild =
        existing.origin !== hubOriginValue || existing.workDir !== workDir;
      existing.workDir = workDir;
      existing.state = "starting";
      existing.detail = undefined;
      log?.info("a sandbox desktop box is starting", { box: existing.id });
      if (needsRebuild) {
        await run(["rm", "-f", boxName(existing.id)], {
          timeoutMs: 20_000,
        }).catch(() => undefined);
        if (!(await ensureNetwork(existing.id))) {
          setError(existing);
          fail("runtime_failed");
        }
        try {
          await runContainer(existing);
        } catch (error) {
          setError(existing);
          throw error;
        }
      } else {
        const result = await run(["start", boxName(existing.id)], {
          timeoutMs: 60_000,
        });
        if (result.code !== 0) {
          setError(existing);
          fail("runtime_failed");
        }
        const restored = await readPort(existing.id);
        if (restored === undefined) {
          setError(existing);
          fail("no_port");
        }
        existing.port = restored;
      }
      try {
        await waitForReady(existing);
      } catch (error) {
        setError(existing);
        throw error;
      }
      existing.state = "running";
      existing.lastUsedAt = now();
      log?.info("a sandbox desktop box is running", { box: existing.id });
      return view(existing);
    }

    while (sandboxBoxCount() >= maxSandboxBoxes) {
      if (!(await evictOldestStoppedSandbox())) {
        fail("too_many_boxes");
      }
    }
    const boxNew: Box = {
      id,
      state: "pulling",
      progress: undefined,
      detail: undefined,
      createdAt: now(),
      lastUsedAt: now(),
      port: undefined,
      origin: undefined,
      sandbox: true,
      workDir,
    };
    boxes.set(id, boxNew);
    log?.info("a sandbox desktop box is being created", { box: id });

    const exists = await run(imageExistsArgv(image), { timeoutMs: 20_000 });
    if (exists.code !== 0) {
      log?.info("the desktop image is being pulled for sandbox", { box: id });
      const pulled = await pullImage(rt, image, (percent) => {
        if (percent === undefined) return;
        boxNew.progress = percent;
      });
      if (pulled.code !== 0) {
        boxes.delete(id);
        log?.warn("the desktop image could not be pulled", { box: id });
        fail("runtime_failed");
      }
    }

    boxNew.state = "starting";
    boxNew.progress = undefined;

    if (!(await ensureNetwork(id))) {
      boxes.delete(id);
      fail("runtime_failed");
    }

    try {
      await runContainer(boxNew);
    } catch (error) {
      await run(desktopRemoveArgv(id)[0] ?? [], {
        timeoutMs: 20_000,
      }).catch(() => undefined);
      boxes.delete(id);
      throw error;
    }
    try {
      await waitForReady(boxNew);
    } catch (error) {
      setError(boxNew);
      throw error;
    }
    boxNew.state = "running";
    boxNew.lastUsedAt = now();
    log?.info("a sandbox desktop box is running", { box: id });
    return view(boxNew);
  };

  const stop = async (id: DesktopBoxId): Promise<DesktopBoxView> => {
    if ((await ensureRuntime()) === null) fail("no_runtime");
    await reconcile();
    const box = boxes.get(id);
    if (!box) fail("not_found");
    if (box.state === "stopped") return view(box);
    const result = await run(["stop", "--time", "10", boxName(id)], {
      timeoutMs: 60_000,
    });
    // A stopped container makes the volume the only thing left; also treat "no such
    // container" as stopped, since the runtime's own GC may have taken it.
    if (result.code !== 0 && !/no such/i.test(result.stderr)) {
      setError(box);
      fail("runtime_failed");
    }
    box.state = "stopped";
    box.progress = undefined;
    box.detail = undefined;
    box.port = undefined;
    notify();
    log?.info("a desktop box stopped", { box: id });
    for (const listener of stoppedListeners) listener(id);
    return view(box);
  };

  const remove = async (id: DesktopBoxId): Promise<boolean> => {
    if ((await ensureRuntime()) === null) fail("no_runtime");
    await reconcile();
    const existed = boxes.has(id);
    if (existed) {
      boxes.delete(id);
      notify();
      for (const listener of stoppedListeners) listener(id);
    }
    log?.info("a desktop box is being deleted", { box: id });
    for (const argv of desktopRemoveArgv(id)) {
      // Every step is tried: a missing network or an already-gone container must not leave
      // the volume behind, which is the one thing a delete promises to remove.
      await run(argv, { timeoutMs: 60_000 }).catch(() => undefined);
    }
    return existed;
  };

  const touch = (id: DesktopBoxId): void => {
    const box = boxes.get(id);
    if (!box) return;
    box.lastUsedAt = now();
  };

  const target = (id: DesktopBoxId): BoxTarget => {
    const box = boxes.get(id);
    if (!box) fail("not_found");
    if (box.state !== "running") fail("not_found");
    if (box.port === undefined) fail("no_port");
    box.lastUsedAt = now();
    return { id, port: box.port };
  };

  const exec = async (
    id: DesktopBoxId,
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<RunResult> => {
    if ((await ensureRuntime()) === null) fail("no_runtime");
    await reconcile();
    const box = boxes.get(id);
    if (!box) fail("not_found");
    if (box.state !== "running") fail("not_found");
    box.lastUsedAt = now();
    return run(argv, {
      ...(signal ? { signal } : {}),
      timeoutMs: 120_000,
    });
  };

  const stream = async (
    id: DesktopBoxId,
    argv: readonly string[],
  ): Promise<StreamProcess> => {
    const found = await ensureRuntime();
    if (found === null) fail("no_runtime");
    await reconcile();
    const box = boxes.get(id);
    if (!box) fail("not_found");
    if (box.state !== "running") fail("not_found");
    box.lastUsedAt = now();
    return found.open(argv);
  };

  const sweep = (): void => {
    if (sweepTimer !== undefined || disposed) return;
    sweepTimer = timers.setInterval(() => {
      void sweepOnce();
    }, 60_000);
    sweepTimer.unref?.();
  };

  const sweepOnce = async (): Promise<void> => {
    if (disposed) return;
    const cutoff = now() - idleMs;
    for (const box of [...boxes.values()]) {
      if (box.state !== "running") continue;
      // A viewer can sit on a still screen for longer than the idle window; the tunnel
      // stays open, so the box is in use even when no frame has moved.
      if (options.hasViewer?.(box.id) === true) continue;
      if (box.lastUsedAt > cutoff) continue;
      try {
        await stop(box.id);
        log?.info("a desktop box stopped after being idle", { box: box.id });
      } catch {
        // Busy or runtime trouble: the next sweep tries again.
      }
    }
  };

  const manager: DesktopManager = {
    get runtimeKind() {
      return runtime?.kind ?? null;
    },
    runtime: async () => (await ensureRuntime())?.kind ?? null,
    setDevice: (id) => {
      deviceId = id;
    },
    setHubOrigin: (origin) => {
      hubOriginValue = hubOrigin(origin);
    },
    reconcile,
    views: () => list(),
    sandboxView,
    target,
    start,
    startSandbox,
    stop,
    remove,
    touch,
    exec,
    stream,
    sweep,
    onStopped: (listener) => {
      stoppedListeners.add(listener);
    },
    dispose: () => {
      disposed = true;
      if (sweepTimer !== undefined) timers.clearInterval(sweepTimer);
      sweepTimer = undefined;
      stoppedListeners.clear();
    },
  };

  return manager;
}

/** Extracts the host port for the container's `3000/tcp` publish from inspect JSON. */
export function hostPortOf(json: string): number | undefined {
  try {
    const parsed = JSON.parse(json) as Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    >;
    const bindings = parsed["3000/tcp"] ?? parsed[`${3000}/tcp`];
    const first = bindings?.[0];
    const port = Number(first?.HostPort);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** Default detection: podman first, then Docker, each checked with a cheap `version`. */
function defaultDetect(
  which?: (command: string) => string | undefined,
): () => Promise<Runtime | null> {
  return async () => {
    let probe: RuntimeProbe | null;
    try {
      const find =
        which ??
        ((command: string): string | undefined => {
          const path = Bun.which(command);
          return path ?? undefined;
        });
      probe = detectRuntime(find);
    } catch {
      return null;
    }
    if (probe === null) return null;
    const runtime = new Runtime(probe);
    try {
      const result = await runtime.run(
        ["version", "--format", "{{.Client.Version}}"],
        {
          timeoutMs: 10_000,
        },
      );
      return result.code === 0 ? runtime : null;
    } catch {
      return null;
    }
  };
}
