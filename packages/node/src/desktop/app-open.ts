/**
 * The `app_open` tool (RA-20): put something on the signed-in user's desktop, where they can
 * see it. The node runs as a background user service, so the environment it starts with does
 * not reach a screen; the session environment from `desktop/session.ts` does.
 *
 * What it opens, in the user's terms:
 * - `app`: a desktop entry id, found under the XDG application directories and launched with
 *   `gio launch`, `gtk-launch` or `kioclient exec` — never by running the entry's own command.
 * - `url`: an http(s) or `file://` URL, or an absolute/home-relative path, handed to
 *   `xdg-open`. Other schemes are refused before any program sees them.
 * - `command`: an **argv**, spawned directly or inside the user's terminal emulator. It is
 *   never joined into a shell line; the only shell this tool starts is the fixed, constant
 *   hold wrapper below (`sh -c '…' sh "$@"`), whose script comes from this file.
 *
 * Everything that touches the machine — which, spawn, the desktop-file lookup and session
 * discovery — is injectable, so tests never depend on what is installed here.
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, posix } from "node:path";
import type { ErrorInfo } from "@bokybot/protocol";
import { cleanLabel, whichFor } from "../device.ts";
import { resolveToolPath } from "../files/paths.ts";
import type { Node } from "../node.ts";
import type { ToolContext, ToolOutput } from "../registry.ts";
import { childEnv } from "../shell/env.ts";
import { appOpenTool } from "./def.ts";
import {
  type DesktopSession,
  type DesktopSessionOptions,
  desktopSession,
} from "./session.ts";

/** Where the launcher looks for desktop entries, in order, for this environment. */
export function desktopEntryDirs(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const dataHome = env.XDG_DATA_HOME || posix.join(home, ".local", "share");
  const dataDirs = env.XDG_DATA_DIRS || "/usr/local/share:/usr/share";
  return [
    posix.join(dataHome, "applications"),
    ...dataDirs
      .split(":")
      .filter((dir) => dir.length > 0)
      .map((dir) => posix.join(dir, "applications")),
    "/var/lib/flatpak/exports/share/applications",
    posix.join(
      home,
      ".local",
      "share",
      "flatpak",
      "exports",
      "share",
      "applications",
    ),
  ];
}

/** The terminal emulators tried after `$TERMINAL`, most common first. */
export const TERMINALS = [
  "x-terminal-emulator",
  "kgx",
  "ptyxis",
  "gnome-terminal",
  "konsole",
  "xfce4-terminal",
  "alacritty",
  "kitty",
  "wezterm",
  "foot",
  "xterm",
] as const;

/** The fixed script a held terminal runs: argv is positional, never interpolated. */
export const HOLD_SCRIPT =
  '"$@"; status=$?; echo; echo "[exited with $status — press Enter to close]"; read _';

/** Wraps `argv` so a terminal keeps its window open afterwards (RA-20). */
export function holdWrapper(argv: readonly string[]): string[] {
  return ["sh", "-c", HOLD_SCRIPT, "sh", ...argv];
}

/** The argv a named terminal needs to run `argv`. */
export function terminalArgs(
  terminal: string,
  argv: readonly string[],
): string[] {
  switch (terminal) {
    case "gnome-terminal":
    case "kgx":
    case "ptyxis":
      return ["--", ...argv];
    case "xfce4-terminal":
      return ["-x", ...argv];
    case "konsole":
    case "alacritty":
    case "foot":
    case "xterm":
    case "x-terminal-emulator":
      return ["-e", ...argv];
    case "kitty":
      return [...argv];
    case "wezterm":
      return ["start", "--", ...argv];
    default:
      // A `$TERMINAL` outside the list: `-e` is the common convention.
      return ["-e", ...argv];
  }
}

export interface SpawnedChild {
  readonly pid?: number | undefined;
  readonly stderr?:
    | {
        setEncoding?(encoding: string): unknown;
        on(
          event: "data",
          listener: (chunk: string | Uint8Array) => void,
        ): unknown;
      }
    | null
    | undefined;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  unref(): void;
}

export interface DesktopSpawnOptions {
  cwd: string;
  env: Record<string, string>;
  detached: boolean;
  stdio: ["ignore", "ignore", "pipe"];
  windowsHide: boolean;
}

export type DesktopSpawn = (
  file: string,
  args: readonly string[],
  options: DesktopSpawnOptions,
) => SpawnedChild;

export interface DesktopToolOptions {
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default: the OS home directory. */
  home?: string;
  /** The node's environment (with `$TERMINAL`, `XDG_DATA_*`). Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Finds an executable. Default: a PATH walk over `env`. */
  which?: (command: string) => string | undefined;
  /** Starts the launcher. Default: `node:child_process.spawn`. */
  spawn?: DesktopSpawn;
  /** Whether a file exists. Default: `statSync(...).isFile()`. */
  exists?: (path: string) => boolean;
  /** Session discovery. Default: `desktopSession` with this package's options. */
  session?: () => Promise<DesktopSession>;
  /** Extra options for the default `desktopSession`. */
  sessionOptions?: DesktopSessionOptions;
  /** How long a launcher may run before it counts as started. Default 500 ms. */
  launchGraceMs?: number;
}

/**
 * How long a launcher may run before it counts as started. A launcher that fails (a bad
 * .desktop file, no display) exits within a few hundred ms; waiting longer only delays every
 * successful launch (Skydive latency), and the caller verifies the window anyway.
 */
export const DEFAULT_LAUNCH_GRACE_MS = 500;

interface LaunchSpec {
  file: string;
  args: string[];
}

interface OpenArgs {
  app?: string | undefined;
  command?: readonly string[] | undefined;
  url?: string | undefined;
  terminal?: boolean | undefined;
  hold?: boolean | undefined;
  cwd?: string | undefined;
}

const realExists = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const realSpawn: DesktopSpawn = (file, args, options) =>
  spawn(file, [...args], options) as unknown as SpawnedChild;

/** The desktop's label for a tool result: "GNOME on Wayland", "X11", "Windows". */
export function sessionLabel(session: DesktopSession): string {
  switch (session.session) {
    case "wayland":
      return session.name ? `${session.name} on Wayland` : "Wayland";
    case "x11":
      return session.name ? `${session.name} on X11` : "X11";
    case "windows":
      return "Windows";
    case "macos":
      return "macOS";
    case "none":
      return "no desktop";
  }
}

/** The launcher for a desktop entry, or an error naming what is missing. */
export function appLauncher(
  id: string,
  desktopFile: string,
  which: (command: string) => string | undefined,
): LaunchSpec | ErrorInfo {
  // Flatpak desktop entries often set `DBusActivatable=true` pointing at a
  // `--gapplication-service` D-Bus service that exits without opening a window
  // under Wayland compositors (e.g. Stremio on Umbriel). Running `flatpak run <id>`
  // directly launches the app inside the live desktop session environment.
  if (desktopFile.includes("/flatpak/exports/share/applications/")) {
    const flatpak = which("flatpak");
    if (flatpak) return { file: flatpak, args: ["run", id] };
  }
  const gio = which("gio");
  if (gio) return { file: gio, args: ["launch", desktopFile] };
  const gtk = which("gtk-launch");
  if (gtk) return { file: gtk, args: [id] };
  const kio = which("kioclient");
  if (kio) return { file: kio, args: ["exec", desktopFile] };
  return {
    code: "no_launcher",
    message:
      "app_open: no desktop launcher (gio, gtk-launch or kioclient) is installed on this device",
  };
}

/** Picks `$TERMINAL` if it exists, else the first installed terminal from {@link TERMINALS}. */
export function chooseTerminal(
  which: (command: string) => string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { name: string; file: string } | undefined {
  const preferred = env.TERMINAL?.trim();
  if (preferred) {
    const file = which(preferred);
    if (file) return { name: terminalName(file), file };
  }
  for (const name of TERMINALS) {
    const file = which(name);
    if (file) return { name, file };
  }
  return undefined;
}

function terminalName(file: string): string {
  return basename(file)
    .toLowerCase()
    .replace(/\.exe$/, "");
}

interface RunDeps {
  platform: NodeJS.Platform;
  home: string;
  source: Readonly<Record<string, string | undefined>>;
  which: (command: string) => string | undefined;
  spawn: DesktopSpawn;
  exists: (path: string) => boolean;
  session: () => Promise<DesktopSession>;
  launchGraceMs: number;
}

function fail(error: ErrorInfo): ToolOutput {
  return { status: "error", output: "", error };
}

function cleanCwd(
  cwd: string | undefined,
  deps: RunDeps,
): { path: string } | { error: ErrorInfo } {
  const where = resolveToolPath(cwd ?? "~", {
    home: deps.home,
    platform: deps.platform,
    pid: process.pid,
    protectedPaths: [],
  });
  if (!where.ok) return { error: where.error };
  try {
    if (!statSync(where.path).isDirectory()) {
      return {
        error: { code: "not_a_directory", message: "cwd: not a directory" },
      };
    }
  } catch {
    return { error: { code: "not_found", message: "cwd: no such directory" } };
  }
  return { path: where.path };
}

/**
 * The launcher's early fate. It is detached and unreferenced, so a program that keeps running
 * (a browser) does not hold the call; for {@link DesktopToolOptions.launchGraceMs} its stderr
 * is kept so a launcher that exits at once (a bad .desktop file, a missing display) is
 * reported instead of pretending success.
 */
function startLauncher(
  spec: LaunchSpec,
  deps: RunDeps,
  cwd: string,
  env: Record<string, string>,
  label: string,
  session: DesktopSession,
  desktopLabel = sessionLabel(session),
): Promise<ToolOutput> {
  return new Promise((resolve) => {
    let child: SpawnedChild;
    try {
      child = deps.spawn(spec.file, spec.args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: false,
      });
    } catch {
      resolve(
        fail({
          code: "spawn_failed",
          message: "app_open: the launcher could not be started",
        }),
      );
      return;
    }

    let stderr = "";
    let settled = false;
    const finish = (output: ToolOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(output);
    };
    const ok = (): ToolOutput => {
      const pid = child.pid;
      return {
        status: "ok",
        output: `Opened ${label} on the desktop (${desktopLabel})${
          typeof pid === "number" && pid > 0 ? `; pid ${pid}` : ""
        }.`,
      };
    };

    const timer = setTimeout(() => {
      child.unref();
      finish(ok());
    }, deps.launchGraceMs);

    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr +=
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      // Only the tail is ever shown, so an endless launcher can't grow this without bound.
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });
    child.on("error", () =>
      finish(
        fail({
          code: "spawn_failed",
          message: "app_open: the launcher could not be started",
        }),
      ),
    );
    child.on("exit", (code, signal) => {
      child.unref();
      if (code === 0) {
        finish(ok());
        return;
      }
      const detail = cleanLabel(stderr.replace(/\s+/g, " ").trim(), 500);
      const reason =
        code === null
          ? `was ended by ${signal ?? "a signal"}`
          : `exited with code ${code}`;
      finish({
        status: "error",
        output: "",
        ...(code === null ? {} : { exitCode: code }),
        error: {
          code: "launch_failed",
          message: `app_open: the launcher ${reason}${
            detail ? `: ${detail}` : ""
          }`,
        },
      });
    });
  });
}

/** Refuses every scheme but http(s) and file; a plain path is resolved like `shell`'s cwd. */
function urlTarget(
  input: string,
  deps: RunDeps,
): { target: string } | { error: ErrorInfo } {
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(input);
  if (scheme) {
    let protocol: string;
    try {
      protocol = new URL(input).protocol;
    } catch {
      return {
        error: { code: "bad_url", message: "url: that is not a URL" },
      };
    }
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "file:") {
      return {
        error: {
          code: "bad_url",
          message: "url: only http, https and file URLs can be opened",
        },
      };
    }
    return { target: input };
  }
  const where = resolveToolPath(input, {
    home: deps.home,
    platform: deps.platform,
    pid: process.pid,
    protectedPaths: [],
  });
  return where.ok ? { target: where.path } : { error: where.error };
}

function openCommand(
  args: OpenArgs,
  deps: RunDeps,
  cwd: string,
  env: Record<string, string>,
  session: DesktopSession,
  options: {
    terminalEnv?: Readonly<Record<string, string | undefined>>;
    desktopLabel?: string;
    fallbackTerminal?: (inner: string[]) => LaunchSpec | ErrorInfo;
  } = {},
): Promise<ToolOutput> {
  const argv = args.command ?? [];
  const [program, ...rest] = argv;
  if (program === undefined) {
    return Promise.resolve(
      fail({
        code: "invalid_params",
        message: "app_open: command is empty",
      }),
    );
  }
  if (args.terminal === true) {
    // Every emulator parses its own options up to the program, so a program that looks
    // like an option (`--config …` for kitty) would configure the terminal instead (Sol,
    // PR #429). A real program never needs a leading dash.
    if (program.startsWith("-")) {
      return Promise.resolve(
        fail({
          code: "invalid_params",
          message: "app_open: command can't start with '-' in a terminal",
        }),
      );
    }
    const inner = (args.hold ?? true) ? holdWrapper(argv) : [...argv];
    const terminal = chooseTerminal(
      deps.which,
      options.terminalEnv ?? deps.source,
    );
    let spec: LaunchSpec | ErrorInfo;
    if (terminal) {
      spec = {
        file: terminal.file,
        args: terminalArgs(terminal.name, inner),
      };
    } else if (options.fallbackTerminal) {
      spec = options.fallbackTerminal(inner);
    } else {
      spec = {
        code: "no_terminal",
        message: "app_open: no terminal emulator is installed on this device",
      };
    }
    if ("code" in spec) return Promise.resolve(fail(spec));
    return startLauncher(
      spec,
      deps,
      cwd,
      env,
      cleanLabel(program, 200),
      session,
      options.desktopLabel,
    );
  }
  return startLauncher(
    { file: program, args: rest },
    deps,
    cwd,
    env,
    cleanLabel(program, 200),
    session,
    options.desktopLabel,
  );
}

function isUnsafeMacApp(app: string): boolean {
  if (app.trim().length === 0) return true;
  if (app.startsWith("-")) return true;
  if (app.includes("/") || app.includes("\\") || app.includes("..")) {
    return true;
  }
  for (let i = 0; i < app.length; i++) {
    const code = app.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const MACOS_SESSION: DesktopSession = { session: "macos", env: {} };

/**
 * macOS (RA-20): the node runs in the user's launchd GUI/background session and launches
 * apps, URLs/files, or Terminal windows via `/usr/bin/open` or an installed emulator.
 */
function openOnMacos(args: OpenArgs, deps: RunDeps): Promise<ToolOutput> {
  const cwd = cleanCwd(args.cwd, deps);
  if ("error" in cwd) return Promise.resolve(fail(cwd.error));

  const env = childEnv(deps.source, {}, "darwin");

  if (args.app !== undefined) {
    if (isUnsafeMacApp(args.app)) {
      return Promise.resolve(
        fail({
          code: "invalid_params",
          message: "app_open: invalid app name",
        }),
      );
    }
    const openBin = deps.which("open");
    if (!openBin) {
      return Promise.resolve(
        fail({
          code: "no_launcher",
          message: "app_open: open is not installed on this device",
        }),
      );
    }
    return startLauncher(
      { file: openBin, args: ["-a", args.app] },
      deps,
      cwd.path,
      env,
      cleanLabel(args.app, 200),
      MACOS_SESSION,
      "macOS",
    );
  }

  if (args.url !== undefined) {
    const target = urlTarget(args.url, deps);
    if ("error" in target) return Promise.resolve(fail(target.error));
    if (target.target.startsWith("-")) {
      return Promise.resolve(
        fail({
          code: "bad_url",
          message: "url: cannot start with '-'",
        }),
      );
    }
    const openBin = deps.which("open");
    if (!openBin) {
      return Promise.resolve(
        fail({
          code: "no_launcher",
          message: "app_open: open is not installed on this device",
        }),
      );
    }
    return startLauncher(
      { file: openBin, args: [target.target] },
      deps,
      cwd.path,
      env,
      cleanLabel(target.target, 200),
      MACOS_SESSION,
      "macOS",
    );
  }

  return openCommand(args, deps, cwd.path, env, MACOS_SESSION, {
    desktopLabel: "macOS",
    fallbackTerminal: (inner) => {
      const openBin = deps.which("open");
      if (!openBin) {
        return {
          code: "no_terminal",
          message: "app_open: no terminal emulator is installed on this device",
        };
      }
      return { file: openBin, args: ["-a", "Terminal", "--args", ...inner] };
    },
  });
}

function openOnLinux(
  args: OpenArgs,
  deps: RunDeps,
  session: DesktopSession,
): Promise<ToolOutput> {
  const cwd = cleanCwd(args.cwd, deps);
  if ("error" in cwd) return Promise.resolve(fail(cwd.error));

  const env = childEnv(deps.source, session.env, deps.platform);
  const merged = { ...deps.source, ...session.env };

  if (args.app !== undefined) {
    const id = args.app.endsWith(".desktop")
      ? args.app.slice(0, -".desktop".length)
      : args.app;
    const file = desktopEntryDirs(merged, deps.home)
      .map((dir) => posix.join(dir, `${id}.desktop`))
      .find((path) => deps.exists(path));
    if (!file) {
      return Promise.resolve(
        fail({
          code: "app_not_found",
          message: "app_open: that app has no desktop entry on this device",
        }),
      );
    }
    const launcher = appLauncher(id, file, deps.which);
    if ("code" in launcher) return Promise.resolve(fail(launcher));
    return startLauncher(launcher, deps, cwd.path, env, id, session);
  }

  if (args.url !== undefined) {
    const target = urlTarget(args.url, deps);
    if ("error" in target) return Promise.resolve(fail(target.error));
    const xdg = deps.which("xdg-open");
    if (!xdg) {
      return Promise.resolve(
        fail({
          code: "no_launcher",
          message: "app_open: xdg-open is not installed on this device",
        }),
      );
    }
    return startLauncher(
      { file: xdg, args: [target.target] },
      deps,
      cwd.path,
      env,
      cleanLabel(target.target, 200),
      session,
    );
  }

  return openCommand(args, deps, cwd.path, env, session, {
    terminalEnv: merged,
  });
}

/**
 * Windows (here untested, RA-20): the node runs in the user's interactive session (the
 * installer registers an `AtLogOn` task with `LogonType Interactive`), so a detached child is
 * visible. `app` ids have no start-menu lookup here yet, so they are refused.
 */
function openOnWindows(
  args: OpenArgs,
  deps: RunDeps,
  session: DesktopSession,
): Promise<ToolOutput> {
  const first = args.command?.[0];
  if (args.command !== undefined && args.terminal === true) {
    // Both launchers parse their own argv: `cmd /k` treats `&`, `|` and `^` as syntax, and
    // `wt` splits on `;` into new tabs, so a literal argv can't be carried through either
    // (Sol, PR #429). Until a launcher that keeps argv literal exists, refuse.
    return Promise.resolve(
      fail({
        code: "unsupported",
        message:
          "app_open: a command in a terminal window isn't supported on Windows yet; run it without terminal",
      }),
    );
  }
  // A batch file runs through cmd.exe whatever argv says (BatBadBut), so its arguments
  // would be parsed as cmd syntax.
  if (first !== undefined && /\.(bat|cmd)$/i.test(first)) {
    return Promise.resolve(
      fail({
        code: "unsupported",
        message: "app_open: batch files can't be started on Windows",
      }),
    );
  }
  const cwd = cleanCwd(args.cwd, deps);
  if ("error" in cwd) return Promise.resolve(fail(cwd.error));
  const env = childEnv(deps.source, {}, "win32");

  if (args.app !== undefined) {
    return Promise.resolve(
      fail({
        code: "unsupported",
        message:
          "app_open: opening an app by id is not supported on Windows yet",
      }),
    );
  }
  if (args.url !== undefined) {
    const target = urlTarget(args.url, deps);
    if ("error" in target) return Promise.resolve(fail(target.error));
    const explorer = deps.which("explorer.exe") ?? "explorer.exe";
    return startLauncher(
      { file: explorer, args: [target.target] },
      deps,
      cwd.path,
      env,
      cleanLabel(target.target, 200),
      session,
    );
  }
  const argv = args.command ?? [];
  const [program, ...rest] = argv;
  if (program === undefined) {
    return Promise.resolve(
      fail({ code: "invalid_params", message: "app_open: command is empty" }),
    );
  }
  return startLauncher(
    { file: program, args: rest },
    deps,
    cwd.path,
    env,
    cleanLabel(program, 200),
    session,
  );
}

async function runAppOpen(
  args: OpenArgs,
  ctx: ToolContext,
  deps: RunDeps,
): Promise<ToolOutput> {
  if (ctx.sandbox) {
    return fail({
      code: "sandboxed",
      message: "app_open: a confined run can't open a window on the desktop",
    });
  }
  if (deps.platform === "win32") {
    return openOnWindows(args, deps, {
      session: "windows",
      env: {},
    });
  }
  if (deps.platform === "darwin") {
    return openOnMacos(args, deps);
  }
  if (deps.platform !== "linux") {
    return fail({
      code: "unsupported",
      message: "app_open: this device's platform has no desktop launcher here",
    });
  }
  const session = await deps.session();
  if (session.session === "none") {
    return fail({
      code: "no_desktop",
      message: "nobody is signed in to a desktop on this device",
    });
  }
  return openOnLinux(args, deps, session);
}

export function registerDesktopTools(
  node: Node,
  options: DesktopToolOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const source = options.env ?? process.env;
  const which =
    options.which ??
    ((command: string) => whichFor(command, source, platform === "win32"));
  const deps: RunDeps = {
    platform,
    home,
    source,
    which,
    spawn: options.spawn ?? realSpawn,
    exists: options.exists ?? realExists,
    session:
      options.session ??
      (() =>
        desktopSession({
          platform,
          env: source,
          ...options.sessionOptions,
        })),
    launchGraceMs: options.launchGraceMs ?? DEFAULT_LAUNCH_GRACE_MS,
  };
  node.registerTool(appOpenTool, (args, ctx) => runAppOpen(args, ctx, deps));
}
