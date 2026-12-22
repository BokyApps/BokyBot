#!/usr/bin/env bun
/**
 * The GUI helper's entry point (N-20): the process in the user's desktop session that
 * answers the node's `gui_*` requests over a local socket.
 *
 * It runs where the screen is: in the user's own session, started by the user (the
 * desktop app will start it, U-20). The node finds it at the platform's default
 * address, or wherever `BOKY_GUI_SOCKET` points, and refuses to talk to anything else:
 * the socket must belong to this uid alone (`helper.ts`'s `checkGuiEndpoint`).
 *
 * The desktop it can drive is X11 through `xdotool`, ImageMagick's `import` and
 * `wmctrl` (`helper-backend.ts`), or Wayland through the XDG desktop portals and the
 * compositor's window list (`wayland-backend.ts`, RA-11). Wayland wins when the session
 * has one, even if `DISPLAY` is also set: on Ubuntu GNOME that variable is XWayland,
 * whose windows are not the ones the user sees.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { consoleLogger } from "../log.ts";
import { DarwinBackend } from "./darwin-backend.ts";
import {
  callHelper,
  defaultGuiEndpoint,
  type HelperTransport,
  socketTransport,
} from "./helper.ts";
import type { GuiBackend } from "./helper-backend.ts";
import { X11Backend } from "./helper-backend.ts";
import { startHelperServer } from "./helper-server.ts";
import { OverrideMonitor } from "./override.ts";
import { WaylandBackend } from "./wayland-backend.ts";
import { Win32Backend } from "./win32-backend.ts";
import {
  inspectWin32PipeEndpoint,
  WIN32_PIPE_RE,
  type Win32PipeSecurityOps,
} from "./win32-endpoint.ts";

type Env = Record<string, string | undefined>;

const HELP = `bokybot-gui-helper: answer a BokyBot node's GUI control requests

Usage:
  bokybot-gui-helper [--socket <path>]
  bokybot-gui-helper --panic [--socket <path>]
  bokybot-gui-helper --resume [--socket <path>]

Options:
  --socket <path>  Where to listen or connect (env: BOKY_GUI_SOCKET). Default: the
                    per-user address for this platform.
  --panic          Latch the emergency kill switch on the running helper.
  --resume         Clear the kill switch / override latch on the running helper.
  -h, --help       Show this help.

Environment:
  WAYLAND_DISPLAY  The Wayland session to drive through the XDG desktop portals.
  XDG_SESSION_TYPE "wayland" also selects the portals when WAYLAND_DISPLAY is not set.
  DISPLAY          The X11 display to drive (default: the one this shell has).

A Wayland session wins over DISPLAY: on GNOME, DISPLAY is XWayland, which only sees
the X11 windows, not the ones the user is looking at. The socket is created for this
user alone (mode 0600, in a 0700 directory) and only the node that shares this uid may
talk to it. The node asks a person before every call.
`;

export interface HelperCliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface HelperCliOptions {
  env?: Env;
  io?: HelperCliIo;
  platform?: NodeJS.Platform;
  /** This user's uid, for the socket's owner check. Default: `process.getuid()`. */
  uid?: number;
  /** Stops the helper when the call returns. Defaults to running until a signal. */
  waitFor?: (stop: () => void) => Promise<void>;
  /** Injectable transport for `--panic` / `--resume` subcommands. */
  transport?: HelperTransport;
  /** Injectable Windows named-pipe ownership checker (for tests). */
  win32PipeOps?: Win32PipeSecurityOps | null;
  /** Injectable backend override (for tests). */
  backend?: GuiBackend;
}

/**
 * Starts the helper and returns its exit code: 0 when it stopped cleanly, 2 when it
 * could not start (no display, no socket it may own, a platform it cannot drive).
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  options: HelperCliOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const io = options.io ?? {
    out: (text: string) => process.stdout.write(text),
    err: (text: string) => process.stderr.write(text),
  };
  const platform = options.platform ?? process.platform;
  const uid =
    options.uid ??
    (typeof process.getuid === "function" ? process.getuid() : undefined);

  if (argv.includes("-h") || argv.includes("--help")) {
    io.out(HELP);
    return 0;
  }

  const isPanic = argv.includes("--panic");
  const isResume = argv.includes("--resume");
  if (isPanic && isResume) {
    io.err("bokybot-gui-helper: pass either --panic or --resume, not both\n");
    return 2;
  }
  if (isPanic || isResume) {
    const socket = socketPath(argv, env, platform, uid);
    const op = isPanic ? "panic" : "resume";
    const res = await callHelper(
      { id: randomUUID(), op },
      {
        endpoint: socket,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        transport: options.transport ?? socketTransport,
      },
    );
    if (!res.ok) {
      io.err(`bokybot-gui-helper: ${res.error.message}\n`);
      return 2;
    }
    io.out(
      isPanic
        ? "bokybot-gui-helper: kill switch latched\n"
        : "bokybot-gui-helper: GUI control resumed\n",
    );
    return 0;
  }

  const override = new OverrideMonitor();
  const backend = options.backend ?? backendFor(env, override, platform);
  if (backend === null) {
    io.err(
      "bokybot-gui-helper: no display session: set WAYLAND_DISPLAY (Wayland) or DISPLAY (X11)\n",
    );
    return 2;
  }

  const socket = socketPath(argv, env, platform, uid);
  const isWin32Pipe = platform === "win32";
  if (isWin32Pipe) {
    if (!WIN32_PIPE_RE.test(socket)) {
      io.err(
        `bokybot-gui-helper: cannot use ${socket}: Windows endpoint must be a local named pipe (\\\\.\\pipe\\...)\n`,
      );
      return 2;
    }
    const existing = inspectWin32PipeEndpoint(socket, options.win32PipeOps);
    if (existing !== "missing") {
      const reason =
        existing === "other"
          ? "that pipe belongs to another user"
          : existing === "self"
            ? "a helper is already listening on that pipe"
            : "unable to verify pipe ownership";
      io.err(`bokybot-gui-helper: cannot use ${socket}: ${reason}\n`);
      return 2;
    }
  } else {
    try {
      prepare(socket, uid);
    } catch (e) {
      io.err(`bokybot-gui-helper: cannot use ${socket}: ${message(e)}\n`);
      return 2;
    }
  }

  const logger = consoleLogger("info");
  if (backend instanceof X11Backend) backend.start();
  if (backend instanceof Win32Backend) backend.start();
  if (backend instanceof DarwinBackend) backend.start();
  const server = startHelperServer({
    endpoint: socket,
    backend,
    override,
  });
  // On POSIX, the node's own check refuses a socket anyone but this uid may open.
  if (!isWin32Pipe) {
    chmodSync(socket, 0o600);
  }
  io.out(`bokybot-gui-helper: listening on ${socket}\n`);
  logger.info("gui helper started", {
    socket,
    backend:
      backend instanceof WaylandBackend
        ? "wayland"
        : backend instanceof Win32Backend
          ? "win32"
          : backend instanceof DarwinBackend
            ? "darwin"
            : "x11",
  });

  const stop = () => {
    unsubTrip();
    server.stop();
    if (backend instanceof WaylandBackend) backend.close();
    if (backend instanceof X11Backend) backend.stop();
    if (backend instanceof Win32Backend) backend.stop();
    if (backend instanceof DarwinBackend) backend.stop();
    if (!isWin32Pipe) {
      rmSync(socket, { force: true });
    }
  };
  const unsubTrip = override.addTripListener(() => {
    // Release active capture streams / SHM segments immediately on physical override
    // or panic while keeping the helper socket AND the kill-switch watcher
    // alive for `--resume` and subsequent trips.
    if (backend instanceof WaylandBackend) backend.releaseCapture();
    if (backend instanceof X11Backend) backend.releaseCapture();
    if (backend instanceof Win32Backend) backend.releaseCapture();
    if (backend instanceof DarwinBackend) backend.releaseCapture();
  });
  const wait = options.waitFor ?? defaultWait;
  await wait(stop);
  return 0;
}

/**
 * The backend for this session: native Win32 on Windows, native CoreGraphics/AX on macOS,
 * Wayland whenever a Linux session has one (even with `DISPLAY` set — on GNOME that is
 * XWayland), then X11, then nothing.
 */
export function backendFor(
  env: Env,
  override?: OverrideMonitor,
  platform: NodeJS.Platform = process.platform,
): GuiBackend | null {
  if (platform === "win32") {
    return new Win32Backend({
      ...(override !== undefined ? { override } : {}),
    });
  }
  if (platform === "darwin") {
    return new DarwinBackend({
      ...(override !== undefined ? { override } : {}),
    });
  }
  const wayland =
    (env.WAYLAND_DISPLAY !== undefined && env.WAYLAND_DISPLAY !== "") ||
    (env.XDG_SESSION_TYPE ?? "").toLowerCase() === "wayland";
  if (wayland) {
    return new WaylandBackend({
      env,
      ...(override !== undefined ? { override } : {}),
    });
  }
  const display = env.DISPLAY;
  if (display !== undefined && display !== "") {
    return new X11Backend({
      display,
      env,
      ...(override !== undefined ? { override } : {}),
    });
  }
  return null;
}

/** The socket's path: the flag, the environment, or the platform's default. */
export function socketPath(
  argv: readonly string[],
  env: Env,
  platform: NodeJS.Platform,
  uid: number | undefined = typeof process.getuid === "function"
    ? process.getuid()
    : undefined,
): string {
  const flag = flagValue(argv, "--socket");
  if (flag !== undefined) return flag;
  const fromEnv = env.BOKY_GUI_SOCKET;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return defaultGuiEndpoint({ platform, uid, home: homedir(), env });
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

/**
 * The socket's directory, created for this user alone, and a stale socket from a
 * helper that died removed. A socket another uid owns is left alone: the helper
 * refuses to take over somebody else's address.
 */
function prepare(socket: string, uid: number | undefined): void {
  const dir = dirname(socket);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(socket);
  } catch {
    return;
  }
  if (!info.isSocket()) {
    throw new Error("that path is not a socket");
  }
  // A socket another uid owns is left alone: the helper refuses to take over somebody
  // else's address.
  if (uid !== undefined && info.uid !== uid) {
    throw new Error("that socket belongs to another user");
  }
  rmSync(socket, { force: true });
}

/** Waits for a signal, then stops the helper. */
function defaultWait(stop: () => void): Promise<void> {
  return new Promise<void>((resolve) => {
    const onSignal = () => {
      stop();
      resolve();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

if (import.meta.main) {
  process.exitCode = await main();
}
