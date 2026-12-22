/**
 * Which desktop a signed-in user is running, and the environment needed to put a window on
 * it (RA-20).
 *
 * A Linux node installed by `install/node.sh` runs as a systemd **user** service. The service
 * may start before anyone logs in (lingering, a laptop at the login screen), so its own
 * environment has no `WAYLAND_DISPLAY`/`DISPLAY` and nothing it starts would appear on screen.
 * The user manager does know the session environment, though: `systemctl --user
 * show-environment` prints it, and that is where the values below come from. When systemd
 * answers nothing (an old or odd setup) the node's own environment is the fallback.
 *
 * Everything that touches the machine — the systemctl call and the Wayland socket check — is
 * injectable, so a test never depends on what this machine has installed. A burst of calls
 * shares one result for {@link CACHE_MS}, because a tool loop may ask several times in a row.
 */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { posix } from "node:path";
import { childEnv } from "../shell/env.ts";

/** The session variables a child on the desktop needs; everything else is left behind. */
export const DESKTOP_ENV_NAMES = [
  "WAYLAND_DISPLAY",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE",
  "XDG_SESSION_DESKTOP",
  "DESKTOP_SESSION",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_DIRS",
] as const;

export type DesktopSessionKind =
  | "wayland"
  | "x11"
  | "windows"
  | "macos"
  | "none";

export interface DesktopSession {
  /** How (and whether) a window can reach a screen. */
  session: DesktopSessionKind;
  /** `XDG_CURRENT_DESKTOP`'s first item, cleaned and cut to 64 characters. */
  name?: string;
  /** The allowlisted variables a child on that desktop needs. */
  env: Record<string, string>;
}

/** Runs one command without a shell and resolves its stdout, or undefined when it failed. */
export type SystemctlRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string | undefined>;

export interface DesktopSessionOptions {
  /** Default: `process.platform`. */
  platform?: NodeJS.Platform;
  /** Where the fallback reads from, and what systemctl runs with. Default: `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The systemctl seam. Default: a real `systemctl --user show-environment`. */
  run?: SystemctlRunner;
  /** Whether a path is a socket (the Wayland fallback). Default: `statSync`. */
  isSocket?: (path: string) => boolean;
  /** The clock behind the cache. Default: `Date.now`. */
  now?: () => number;
  /** How long one answer is shared. Default: {@link CACHE_MS}. */
  cacheMs?: number;
}

/** How long a cached answer is reused. A burst of tool calls shares one systemctl run. */
export const CACHE_MS = 10_000;

/** How long `systemctl --user show-environment` may take. */
const SYSTEMCTL_TIMEOUT_MS = 2000;

let cache:
  | {
      at: number;
      platform: NodeJS.Platform;
      value: DesktopSession;
    }
  | undefined;

/** Drops the cached answer. Tests use it; runtime never needs to. */
export function clearDesktopSessionCache(): void {
  cache = undefined;
}

/** The real runner: `systemctl --user show-environment`, found on `PATH`, no shell. */
const runSystemctl: SystemctlRunner = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: 256 * 1024,
        // Same allowlist as every other node child (INV-24): systemctl needs PATH and
        // XDG_RUNTIME_DIR, never a BOKY_* credential.
        env: childEnv(process.env, {}, process.platform),
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });

function realIsSocket(path: string): boolean {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
}

/**
 * Parses systemd's `KEY=VALUE` lines, keeping only {@link DESKTOP_ENV_NAMES}. A value systemd
 * quotes the POSIX `$'…'` way is skipped rather than handed on half-decoded: a wrong display
 * name is worse than no desktop at all (the caller can fall back).
 */
export function parseShowEnvironment(output: string): Record<string, string> {
  const wanted = new Set<string>(DESKTOP_ENV_NAMES);
  const out: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq);
    if (!wanted.has(name)) continue;
    const value = line.slice(eq + 1);
    if (value === "" || value.startsWith("$'")) continue;
    out[name] = value;
  }
  return out;
}

function fromEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of DESKTOP_ENV_NAMES) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

/** Strips control characters and cuts to 64 characters, without splitting a surrogate pair. */
function cleanName(value: string): string | undefined {
  let out = "";
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) {
      continue;
    }
    if (out.length + ch.length > 64) break;
    out += ch;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function discover(
  platform: NodeJS.Platform,
  options: DesktopSessionOptions,
): Promise<DesktopSession> {
  // Windows has no X11/Wayland to discover: the installer's scheduled task runs the node at
  // logon with `LogonType Interactive` (install/node.ps1), so it is already in the user's
  // session and a child it starts can show a window.
  if (platform === "win32") return { session: "windows", env: {} };
  if (platform === "darwin") return { session: "macos", env: {} };
  if (platform !== "linux") return { session: "none", env: {} };

  const source = options.env ?? process.env;
  const run = options.run ?? runSystemctl;
  const isSocket = options.isSocket ?? realIsSocket;

  let env: Record<string, string> = {};
  const output = await run(
    "systemctl",
    ["--user", "show-environment"],
    SYSTEMCTL_TIMEOUT_MS,
  ).catch(() => undefined);
  if (output) env = parseShowEnvironment(output);

  const fallback = fromEnvironment(source);
  for (const name of DESKTOP_ENV_NAMES) {
    if (env[name] === undefined && fallback[name] !== undefined) {
      env[name] = fallback[name];
    }
  }

  // Some systems only ever create wayland-0 in the user's runtime directory; systemd not
  // knowing the name doesn't mean nobody is there.
  if (env.WAYLAND_DISPLAY === undefined && env.XDG_RUNTIME_DIR) {
    if (isSocket(posix.join(env.XDG_RUNTIME_DIR, "wayland-0"))) {
      env.WAYLAND_DISPLAY = "wayland-0";
    }
  }

  const desktop = env.XDG_CURRENT_DESKTOP?.split(":")[0];
  const name = desktop ? cleanName(desktop) : undefined;
  const session: DesktopSessionKind =
    env.WAYLAND_DISPLAY !== undefined
      ? "wayland"
      : env.DISPLAY !== undefined
        ? "x11"
        : "none";
  return { session, env, ...(name ? { name } : {}) };
}

/**
 * The desktop a signed-in user is running, cached for {@link CACHE_MS}. Never throws: a broken
 * runner or clock answers `none`, so a device report or a tool call still gets an answer.
 */
export async function desktopSession(
  options: DesktopSessionOptions = {},
): Promise<DesktopSession> {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? CACHE_MS;
  let at = 0;
  try {
    at = now();
  } catch {
    // A broken clock costs the cache, never the answer.
  }
  if (
    cache &&
    cache.platform === platform &&
    at >= cache.at &&
    at - cache.at < cacheMs
  ) {
    return cache.value;
  }
  let value: DesktopSession;
  try {
    value = await discover(platform, options);
  } catch {
    value = { session: "none", env: {} };
  }
  cache = { at, platform, value };
  return value;
}
