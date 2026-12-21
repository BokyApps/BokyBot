#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AuditError, type NodeAuditLog, openAuditLog } from "./audit.ts";
import { type BuiltinToolsOptions, registerBuiltinTools } from "./builtins.ts";
import type { CodingCliProxyAuth } from "./coding-cli/index.ts";
import { collectDeviceInfo, NODE_COMMIT, NODE_VERSION } from "./device.ts";
import { inside, type PathContext } from "./files/paths.ts";
import { hardenProcess } from "./harden.ts";
import {
  type DeviceIdentity,
  IdentityError,
  loadIdentity,
  saveIdentity,
} from "./identity.ts";
import {
  enrollHub,
  enrollLocalHub,
  hubInfo,
  JoinError,
  joinHub,
  LOCAL_BOOTSTRAP_BOOT_ID_ENV,
  LOCAL_BOOTSTRAP_SECRET_ENV,
  printable,
} from "./join.ts";
import { consoleLogger, type Logger } from "./log.ts";
import {
  loadMcpConfig,
  MCP_CONFIG_FILE,
  McpConfigError,
  type McpTools,
  startMcpServers,
} from "./mcp.ts";
import { Node } from "./node.ts";
import {
  elevationDecision,
  isElevated,
  loadNodePolicy,
  type NodePolicy,
  PolicyError,
  type SandboxCeiling,
} from "./policy.ts";
import { mintProxyToken } from "./proxy-token.ts";
import { NODE_UPDATE_EXIT_CODE, SelfUpdater } from "./self-update.ts";
import { HubUrlError, isLoopbackHost, resolveHubUrl } from "./url.ts";

export const HELP = `bokybot-node ${NODE_VERSION}: connect this machine to a BokyBot Hub

Usage:
  bokybot-node login --hub <url> [--name <name>]   join a Hub by signing in (once)
  bokybot-node login --hub <url> --user <name>     join with your password, read
                                                   from stdin (a TOTP code on the
                                                   next line if your account has one)
  bokybot-node hub-info --hub <url>                show the Hub's key fingerprint
  bokybot-node [--hub <url>]                       run, as the device that joined
  bokybot-node --hub <url> --token <token>         run with the Hub's setup token
  bokybot-node gui-helper [--socket <path>]        the GUI helper, in this session
  bokybot-node gui-setup [--off]                   let bots see and use this desktop
                                                   (Wayland portals, window list, helper)

Options:
  --hub <url>      The Hub's address, for example https://boky.example.com
                   (env: BOKY_HUB_URL). Plain http:// or ws:// only for localhost.
  --home <dir>     Where this device's key and config live (env: BOKY_NODE_HOME).
  --name <name>    What to call this device when joining (default: the host name).
  --user <name>    Join with this account's password instead of a browser approval.
                   The password is read from stdin, never the command line:
                   read -rs P && printf '%s\n' "$P" | bokybot-node login --hub <url> --user me
  --expect-hub-key <fingerprint>
                   With --user: send the password only if the Hub shows this key.
  --json           login and hub-info print one JSON line instead of text (for the
                   install wizard).
  --token <token>  The Hub's setup token (env: BOKY_NODE_TOKEN), only before the Hub
                   has an owner. Prefer the environment variable: command-line
                   arguments are visible to every user of the machine.
  -h, --help       Show this help.
  -v, --version    Show the version.
  --self-check     Print one JSON line about this binary and exit (the Hub's
                   remote updates run it on a new binary before using it).

Environment:
  BOKY_NODE_HOME   Where this device's key is kept (default ~/.config/bokybot-node;
                   %APPDATA%\\bokybot-node on Windows). The key file is only readable by
                   you; keep it that way. A policy.json there (mode 0600) sets this
                   device's local floor: "denyTools", "maxRisk", the "elevation"
                   opt-in and "maxSandboxMode" ("host", the default; "scoped": only
                   the sandbox container, with folders; "sandboxed": the container
                   alone), which the Hub can't override (SEC-27, SB-04).
  BOKY_LOG_LEVEL   debug, info (default), warn or error.
  BOKY_GUI         "on" to let this device drive the user's screen (screenshot, mouse,
                   keyboard, window list) through the per-user helper in their session.
                   Off by default, and the node refuses those calls while it is off.
                   Every GUI call still asks you first, in every approval mode.
                   Run "bokybot-node gui-setup" in your own session to install the helper
                   and the compositor's window list and to set this. On Wayland it uses
                   the desktop portals (no tools to install); on X11 it needs xdotool,
                   ImageMagick and wmctrl.
  BOKY_GUI_SOCKET  Where that helper listens (default: the per-user socket for this OS).
  BOKY_HUB_DATA_DIR  A Hub's data folder on this machine (its database and vault key),
                   kept off limits to every tool. BOKY_DATA_DIR, if set, is too.

MCP servers: list them in mcp.json in BOKY_NODE_HOME, in the usual "mcpServers" form
({ "mcpServers": { "github": { "command": "...", "args": [...], "env": {...} } } }).
Server names are lowercase letters and digits. Each runs over stdio with only the
variables you give it; its tools reach the Hub's bots that enable "mcp_<name>".
Put secrets in "env", not "args": only env values are hidden from tool output.

login prints a link: open it in a browser, sign in to the Hub, and tap "Add this
device" to join the device to your account.

Running continues until interrupted (SIGINT or SIGTERM), reconnecting as needed. It
stops by itself, with exit code 1, if the Hub refuses this device, and with exit code 75
after installing an update from the Hub, so its service starts the new binary.
`;

export type CliCommand =
  | {
      kind: "run";
      hub: string | undefined;
      token: string | undefined;
      home: string;
    }
  | {
      kind: "login";
      hub: string;
      name: string;
      home: string;
      /** RA-02: join with this account's password, read from stdin. */
      user?: string | undefined;
      expectHubKey?: string | undefined;
      /** Desktop Local Hub loopback-only silent bootstrap enrollment. */
      localBootstrap?: boolean | undefined;
      json?: boolean | undefined;
    }
  | { kind: "hub-info"; hub: string; json: boolean }
  | {
      kind: "gui-helper";
      /** The helper's own arguments, parsed by the helper (N-20). */
      argv: string[];
    }
  | {
      kind: "gui-setup";
      /** `--off`, `--help` or nothing; parsed by the setup command (RA-11c). */
      argv: string[];
    }
  | { kind: "help" }
  | { kind: "version" }
  /** NU-01: `--self-check`, run on a freshly downloaded binary before it is swapped in. */
  | { kind: "self-check" }
  | { kind: "error"; message: string };

type Env = Record<string, string | undefined>;

/** The set string, or undefined for unset and empty. */
const set = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

/**
 * Parses the command line (flags win over the environment). Never throws, and its messages
 * never include argument values: one of them may be the token.
 */
export function parseCli(argv: readonly string[], env: Env): CliCommand {
  // The GUI helper (N-20) has flags of its own (`--socket`), so it gets the rest of the
  // command line untouched instead of this parser's strict one.
  if (argv[0] === "gui-helper") {
    return { kind: "gui-helper", argv: argv.slice(1) };
  }
  // `gui-setup` has its own `--off` (RA-11c), so it takes the rest untouched too.
  if (argv[0] === "gui-setup") {
    return { kind: "gui-setup", argv: argv.slice(1) };
  }
  let values: {
    hub?: string | undefined;
    home?: string | undefined;
    token?: string | undefined;
    name?: string | undefined;
    user?: string | undefined;
    "expect-hub-key"?: string | undefined;
    "local-bootstrap"?: boolean | undefined;
    json?: boolean | undefined;
    help?: boolean | undefined;
    version?: boolean | undefined;
    "self-check"?: boolean | undefined;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      options: {
        hub: { type: "string" },
        home: { type: "string" },
        token: { type: "string" },
        name: { type: "string" },
        user: { type: "string" },
        "expect-hub-key": { type: "string" },
        "local-bootstrap": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        "self-check": { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (e) {
    // Node's own message can repeat the offending argument, so say what kind of mistake it was.
    const code = (e as { code?: string }).code;
    const message =
      code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
        ? "unknown option"
        : code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
          ? "an option is missing its value"
          : "invalid command line";
    return { kind: "error", message };
  }

  // Before anything that reads config or the environment: it must answer on any machine.
  if (values["self-check"]) return { kind: "self-check" };
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };
  const login = positionals[0] === "login";
  const info = positionals[0] === "hub-info";
  if (positionals.length > (login || info ? 1 : 0)) {
    return { kind: "error", message: "unexpected argument" };
  }

  const home = set(values.home) ?? nodeHome(env);
  const hub = set(values.hub) ?? set(env.BOKY_HUB_URL);
  if (hub) {
    try {
      resolveHubUrl(hub);
    } catch (e) {
      return {
        kind: "error",
        message: e instanceof HubUrlError ? e.message : "invalid Hub address",
      };
    }
  }
  if (login) {
    if (!hub) {
      return {
        kind: "error",
        message: "no Hub address: pass --hub or set BOKY_HUB_URL",
      };
    }
    const name = (set(values.name) ?? hostname()).slice(0, 64) || "node";
    const user = set(values.user);
    const expectHubKey = set(values["expect-hub-key"]);
    const localBootstrap = values["local-bootstrap"] === true;
    if (expectHubKey && !user) {
      return { kind: "error", message: "--expect-hub-key needs --user" };
    }
    if (localBootstrap && (user || expectHubKey)) {
      return {
        kind: "error",
        message: "--local-bootstrap cannot be combined with --user",
      };
    }
    if (localBootstrap) {
      const resolved = resolveHubUrl(hub);
      if (resolved.protocol !== "ws:" || !isLoopbackHost(resolved.hostname)) {
        return {
          kind: "error",
          message: "--local-bootstrap requires a loopback http:// Hub address",
        };
      }
    }
    return {
      kind: "login",
      hub,
      name,
      home,
      ...(user ? { user } : {}),
      ...(expectHubKey ? { expectHubKey } : {}),
      ...(localBootstrap ? { localBootstrap: true } : {}),
      ...(values.json ? { json: true } : {}),
    };
  }
  if (info) {
    if (!hub) {
      return {
        kind: "error",
        message: "no Hub address: pass --hub or set BOKY_HUB_URL",
      };
    }
    return { kind: "hub-info", hub, json: values.json === true };
  }
  const token = set(values.token) ?? set(env.BOKY_NODE_TOKEN);
  return { kind: "run", hub, token, home };
}

/** Two spellings of one Hub address (`https://h` and `wss://h/ws/node`) are the same Hub. */
function sameHub(a: string, b: string): boolean {
  try {
    return resolveHubUrl(a).href === resolveHubUrl(b).href;
  } catch {
    return false;
  }
}

/** Where this device's identity lives (BOKY_NODE_HOME, or the per-user config directory). */
export function nodeHome(env: Env): string {
  const explicit = set(env.BOKY_NODE_HOME);
  if (explicit) return explicit;
  if (process.platform === "win32" && set(env.APPDATA)) {
    return join(env.APPDATA as string, "bokybot-node");
  }
  const base = set(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
  return join(base, "bokybot-node");
}

/**
 * The node's own config and key files, and the Hub's data dir when the Hub runs on this
 * machine: no tool may touch them (INV-08, INV-24, T4.13). A native Hub on this machine
 * keeps its database and default vault.key in its data dir, which the node can't
 * discover: the owner names it, or the node inherits the Hub's own BOKY_DATA_DIR
 * (#198 review). Docker's volumes are denied already.
 */
function protectedPathsFor(home: string, env: Env = process.env): string[] {
  return [
    home,
    ...[set(env.BOKY_HUB_DATA_DIR), set(env.BOKY_DATA_DIR)]
      .filter((dir) => dir !== undefined)
      .map((dir) => resolve(dir)),
  ];
}

/**
 * A containerized Hub node sets `BOKY_HUB_WORKSPACE_HOME` to a persistent workspace
 * directory strictly inside its protected data dir (e.g. `<dataDir>/hub-home`) that does
 * not overlap the node's own home (`<dataDir>/hub-node`). Only that case returns an
 * allowed subpath carve-out; the data dir itself, node home, or external paths never do.
 */
export function allowedSubpathsFor(
  home: string,
  env: Env = process.env,
): string[] {
  const raw = set(env.BOKY_HUB_WORKSPACE_HOME);
  if (!raw) return [];
  const ws = resolve(raw);
  const nodeHomeDir = resolve(home);
  const dataDirs = [set(env.BOKY_HUB_DATA_DIR), set(env.BOKY_DATA_DIR)]
    .filter((dir): dir is string => dir !== undefined)
    .map((dir) => resolve(dir));
  const checkCtx: PathContext = {
    home,
    platform: process.platform,
    pid: process.pid,
    protectedPaths: [],
  };
  const insideData = dataDirs.some(
    (d) => !inside(d, ws, checkCtx) && inside(ws, d, checkCtx),
  );
  if (!insideData) return [];
  if (inside(ws, nodeHomeDir, checkCtx) || inside(nodeHomeDir, ws, checkCtx)) {
    return [];
  }
  return [ws];
}

/**
 * The node's own home holds its private key (device.json) and its MCP servers' commands and
 * secrets (mcp.json): no file tool reads or writes there, whatever the run (H-45 review M2,
 * INV-08).
 *
 * GUI control (N-20) is off unless `BOKY_GUI` says on: the node then advertises
 * `gui_screenshot`, `gui_mouse`, `gui_keyboard` and `gui_windows` if — and only if — the
 * per-user helper in the desktop session is listening where {@link BOKY_GUI_SOCKET} points,
 * or at that platform's default address.
 */
export function builtinToolOptions(
  home: string,
  proxyAuth?: CodingCliProxyAuth,
  env: Env = process.env,
  maxSandboxMode: SandboxCeiling = "host",
  logger?: Logger,
): BuiltinToolsOptions {
  const endpoint = set(env.BOKY_GUI_SOCKET);
  const protectedPaths = protectedPathsFor(home, env);
  const allowedSubpaths = allowedSubpathsFor(home, env);
  const allowOpt = allowedSubpaths.length > 0 ? { allowedSubpaths } : {};
  return {
    files: { protectedPaths, ...allowOpt },
    codingCli: {
      protectedPaths,
      ...allowOpt,
      ...(proxyAuth ? { proxyAuth } : {}),
    },
    // The workdir is mounted read-write into the container, so the node's own home
    // is not a workdir either (INV-08, INV-24). `home` is nodeHome(env), so a
    // BOKY_NODE_HOME override is covered here too.
    sandbox: { protectedPaths, ...allowOpt, maxSandboxMode },
    gui: {
      enabled: /^(on|1|true|yes)$/i.test(set(env.BOKY_GUI) ?? ""),
      ...(endpoint ? { endpoint } : {}),
    },
    // RD-02: always offered; the runtime is probed on the first Devices or tool call, and a
    // device with neither podman nor Docker says so in one plain sentence. RD-03: the box
    // gets the node's logger, so a start or a tunnel failure is visible in the journal.
    desktopBox: { ...(logger ? { logger } : {}) },
  };
}

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

/** The process facts a test needs to control; production uses the real ones. */
export interface CliDeps {
  /** Whether this process is elevated. Injected so the guard's wiring is testable (T8.01). */
  isElevated?: () => boolean;
  /** All of stdin (RA-02: the password for `login --user`). Default: the real stdin. */
  readStdin?: () => Promise<string>;
  /** For tests: the Hub connection `login` and `hub-info` open. */
  webSocket?: (url: string) => WebSocket;
  /** For tests: fetch implementation for `--local-bootstrap`. */
  fetch?: typeof globalThis.fetch;
  /**
   * NU-01: starts the freshly installed binary on its own, for a node no service manager
   * restarts. Default: a detached child that outlives this process.
   */
  respawn?: (binPath: string, args: readonly string[]) => void;
  /** NU-01: the updater the run uses (tests pass a fake). Default: one for the joined Hub. */
  selfUpdater?: SelfUpdater | null;
}

/** Starts the new binary detached, with this run's arguments, and lets it go. */
function respawnDetached(binPath: string, args: readonly string[]): void {
  const child = spawn(binPath, [...args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.on("error", () => {});
  child.unref();
}

/** The most stdin `login --user` reads: a password (1024) and a code, with room to spare. */
const MAX_STDIN = 4096;

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const b = Buffer.from(chunk as Uint8Array);
    size += b.length;
    if (size > MAX_STDIN) throw new JoinError("stdin is too long");
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

/** Runs the CLI and returns the process exit code: 0 clean stop, 1 refused by the Hub, 2 usage error. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Env = process.env,
  io: CliIo = {
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
  },
  deps: CliDeps = {},
): Promise<number> {
  const command = parseCli(argv, env);
  switch (command.kind) {
    case "help":
      io.out(HELP);
      return 0;
    case "version":
      io.out(`${NODE_VERSION}\n`);
      return 0;
    case "self-check":
      io.out(
        `${JSON.stringify({
          ok: true,
          version: NODE_VERSION,
          ...(NODE_COMMIT ? { commit: NODE_COMMIT } : {}),
        })}\n`,
      );
      return 0;
    case "error":
      io.err(`bokybot-node: ${command.message}\nTry 'bokybot-node --help'.\n`);
      return 2;
    case "login":
      return login(command, io, deps, env);
    case "hub-info":
      return showHubInfo(command, io, deps);
    case "gui-helper": {
      // The other half of the GUI channel (N-20): the helper runs in the user's desktop
      // session, where the screen is, and this binary is what a device has. The node
      // itself can never see that session.
      const { main: helperMain } = await import("./gui/helper-cli.ts");
      return helperMain(command.argv, { env, io });
    }
    case "gui-setup": {
      // The explicit opt-in (RA-11c): the extension, the graphical-session helper unit
      // and BOKY_GUI=on, written for this user only.
      const { main: setupMain } = await import("./gui/setup.ts");
      return setupMain(command.argv, { env, io });
    }
    case "run":
      break;
  }

  let device: DeviceIdentity | null;
  try {
    device = await loadIdentity(command.home);
  } catch (e) {
    io.err(
      `bokybot-node: ${e instanceof IdentityError ? e.message : "can't read this device's identity"}\n`,
    );
    return 2;
  }
  if (device && command.hub && !sameHub(command.hub, device.hub)) {
    // Never silently follow a --hub or BOKY_HUB_URL elsewhere: a relay there would see every
    // call (T2.02, H-12 review M2). Moving Hubs means joining again.
    io.err(
      "bokybot-node: this device joined a different Hub address. To move it, run 'bokybot-node login --hub <url>' again.\n",
    );
    return 2;
  }
  const hub = command.hub ?? device?.hub;
  if (!hub) {
    io.err(
      "bokybot-node: this device hasn't joined a Hub yet: run 'bokybot-node login --hub <url>'\n",
    );
    return 2;
  }
  if (!device && !command.token) {
    io.err(
      "bokybot-node: this device hasn't joined a Hub yet: run 'bokybot-node login --hub <url>'\n",
    );
    return 2;
  }

  // Children the node spawns later must never inherit the token.
  if (env === process.env) delete process.env.BOKY_NODE_TOKEN;

  // The local policy floor and the elevation opt-in (SEC-27, gap G1 / T8.01), read before
  // anything runs: a node as root owns the box, so it refuses to run elevated unless the
  // owner opted in locally.
  let policy: NodePolicy;
  try {
    policy = loadNodePolicy(command.home);
  } catch (e) {
    io.err(
      `bokybot-node: ${e instanceof PolicyError ? e.message : "can't read this node's local policy"}\n`,
    );
    return 2;
  }
  const elevated = (deps.isElevated ?? isElevated)();
  if (elevationDecision(policy, elevated) === "refuse") {
    io.err(
      'bokybot-node: refusing to run with elevated privileges. Run as an unprivileged user, or set "elevation": true in this node\'s policy.json (SEC-27).\n',
    );
    return 2;
  }

  const level = LOG_LEVELS.find((l) => l === env.BOKY_LOG_LEVEL) ?? "info";
  const log = consoleLogger(level);
  if (elevated) {
    log.warn(
      "running with elevated privileges (policy.json opts in, SEC-27): tools run with root/Administrator reach",
    );
  }
  // ...nor read it back from the node's own /proc entry (harden.ts).
  if (env === process.env && (await hardenProcess()) === "failed") {
    log.warn(
      "could not make the node non-dumpable; tools running as this user may read its environment",
    );
  }
  // H-45: this device's MCP servers, started before the node so their tools are known.
  // An untrusted one (a `docker` block) runs in its own container, through the node
  // sandbox's guardrails: the folders it may mount are checked here, against the node's
  // own home and the local ceiling (DA-04).
  const allowedSubpaths = allowedSubpathsFor(command.home, env);
  let mcp: McpTools | undefined;
  try {
    const config = await loadMcpConfig(join(command.home, MCP_CONFIG_FILE));
    if (config) {
      mcp = await startMcpServers(config, {
        logger: log,
        isolation: {
          home: homedir(),
          protectedPaths: protectedPathsFor(command.home, env),
          ...(allowedSubpaths.length > 0 ? { allowedSubpaths } : {}),
          maxSandboxMode: policy.maxSandboxMode,
          platform: process.platform,
        },
      });
    }
  } catch (e) {
    io.err(
      `bokybot-node: ${e instanceof McpConfigError ? e.message : "can't start the MCP servers"}\n`,
    );
    return 2;
  }
  // The local append-only audit log (SEC-27, T2.09): opens before the node so a run is
  // recorded from its first call. A log that exists but isn't owner-only is refused: a
  // tampered log is worse than none (T8.09). One that simply can't be opened is
  // best-effort — the node warns and runs, because the Hub's own log (H-14) remains.
  let audit: NodeAuditLog | undefined;
  try {
    audit = openAuditLog(command.home, { logger: log });
  } catch (e) {
    if (e instanceof AuditError && e.kind === "insecure") {
      io.err(`bokybot-node: ${e.message}\n`);
      return 2;
    }
    log.warn(
      "could not open the local audit log; calls won't be recorded on this device (SEC-27)",
      { error: e instanceof Error ? e.name : typeof e },
    );
  }
  // H-18b: a coding CLI's `auth:"proxy"` mints a per-device token from this node's own key,
  // so only joined devices can use it (a bootstrap-token node has no key to sign with).
  const proxyAuth: CodingCliProxyAuth | undefined = device
    ? {
        hubUrl: hub,
        mint: (ttlMs) =>
          mintProxyToken(
            {
              deviceId: device.deviceId,
              hubKeyId: device.hubKeyId,
              privateKey: device.privateKey,
            },
            { ttlMs },
          ),
      }
    : undefined;
  // NU-01: only a joined device can check that an update really comes from its Hub.
  const selfUpdater =
    deps.selfUpdater === undefined
      ? device
        ? new SelfUpdater({ hub: device.hub, logger: log })
        : undefined
      : (deps.selfUpdater ?? undefined);
  let node: Node;
  let closeBuiltins: (() => void) | undefined;
  try {
    node = new Node({
      hubUrl: hub,
      ...(device ? { device } : { token: command.token as string }),
      logger: log,
      policy,
      folderPaths: {
        home: homedir(),
        platform: process.platform,
        pid: process.pid,
        protectedPaths: protectedPathsFor(command.home, env),
        ...(allowedSubpaths.length > 0 ? { allowedSubpaths } : {}),
      },
      ...(audit === undefined ? {} : { audit }),
      ...(mcp ? { mcp: mcp.listing, secrets: mcp.secrets } : {}),
      ...(selfUpdater ? { selfUpdater } : {}),
    });
    // RA-19: live terminal sessions outlive a call; the node stops them on shutdown.
    closeBuiltins = registerBuiltinTools(
      node,
      builtinToolOptions(
        command.home,
        proxyAuth,
        env,
        policy.maxSandboxMode,
        log,
      ),
    ).closeAll;
    for (const t of mcp?.tools ?? []) {
      // Listed to the Hub with `mcp.tools`, never in `node.hello` (PR-16).
      node.registerTool(t.def, t.handler, { advertise: false });
    }
  } catch (e) {
    // Nothing has started yet: close the MCP servers and the audit log we already hold.
    closeBuiltins?.();
    await mcp?.close();
    audit?.close();
    io.err(
      `bokybot-node: ${e instanceof Error ? e.message : "cannot start"}\n`,
    );
    return 2;
  }

  let signalled = false;
  const onSignal = (signal: string) => {
    if (signalled) {
      log.warn("second signal: exiting now");
      process.exit(130);
    }
    signalled = true;
    log.info(`received ${signal}, shutting down`);
    void node.stop();
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);

  // NU-01: once connected, clear what an earlier update left beside the binary.
  const offReady = node.on("ready", () => {
    offReady();
    void selfUpdater?.cleanup();
  });
  node.start();
  const exit = await node.finished;
  offReady();
  // RA-19: no PTY outlives the node, even one whose bot has finished talking to it.
  closeBuiltins?.();
  await mcp?.close();
  audit?.close();
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
  if (exit.reason === "fatal") {
    io.err(`bokybot-node: ${exit.error.message}\n`);
    return 1;
  }
  if (exit.reason === "update_restart") {
    if (exit.mode === "service") {
      log.info("exiting so the service starts the updated binary", {
        code: NODE_UPDATE_EXIT_CODE,
      });
      return NODE_UPDATE_EXIT_CODE;
    }
    const bin = selfUpdater?.installedPath;
    if (bin) {
      try {
        (deps.respawn ?? respawnDetached)(bin, argv);
        log.info("started the updated binary");
      } catch {
        log.warn(
          "couldn't start the updated binary; start bokybot-node again to use it",
        );
      }
    }
    return 0;
  }
  return 0;
}

/** One JSON line for the install wizard (`--json`): no Hub text is ever echoed raw. */
function jsonLine(io: CliIo, value: Record<string, unknown>): void {
  io.out(`${JSON.stringify(value)}\n`);
}

/** `bokybot-node login`: join the Hub, then save the key for later runs. */
async function login(
  command: Extract<CliCommand, { kind: "login" }>,
  io: CliIo,
  deps: CliDeps,
  env: Env,
): Promise<number> {
  const ws = deps.webSocket ? { webSocket: deps.webSocket } : {};
  try {
    const existing = await loadIdentity(command.home).catch(() => null);
    if (existing && !command.json) {
      io.out(
        "This device has already joined a Hub; joining again replaces that identity.\n",
      );
    }
    let identity: Awaited<ReturnType<typeof joinHub>>;
    if (command.localBootstrap) {
      const secret = set(env[LOCAL_BOOTSTRAP_SECRET_ENV]);
      const bootId = set(env[LOCAL_BOOTSTRAP_BOOT_ID_ENV]);
      if (env === process.env) delete process.env[LOCAL_BOOTSTRAP_SECRET_ENV];
      if (!secret || !bootId) {
        throw new JoinError(
          "local bootstrap credentials are missing",
          "refused",
        );
      }
      identity = await enrollLocalHub({
        hub: command.hub,
        name: command.name,
        deviceInfo: collectDeviceInfo,
        secret,
        bootId,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
    } else if (command.user) {
      // RA-02: the password comes on stdin, then a TOTP code on the next line if any. The
      // password line is kept exactly, spaces and all (a web sign-in keeps them too); only
      // its line ending goes. Only the TOTP code is trimmed (Sol's review of #418).
      const [password = "", rawTotp = ""] = (
        await (deps.readStdin ?? readAllStdin)()
      ).split(/\r?\n/);
      const totp = rawTotp.trim();
      if (!password) throw new JoinError("no password on stdin");
      identity = await enrollHub({
        hub: command.hub,
        name: command.name,
        deviceInfo: collectDeviceInfo,
        loginName: command.user,
        password,
        ...(totp ? { totp } : {}),
        ...(command.expectHubKey
          ? { expectHubKeyId: command.expectHubKey }
          : {}),
        ...ws,
      });
    } else {
      identity = await joinHub({
        hub: command.hub,
        name: command.name,
        deviceInfo: collectDeviceInfo,
        out: command.json ? () => {} : io.out,
        ...(command.json
          ? {
              onPrompt: (prompt) => {
                jsonLine(io, {
                  event: "prompt",
                  userCode: prompt.userCode,
                  checkCode: prompt.checkCode,
                  fingerprint: prompt.fingerprint,
                  hubKeyId: prompt.hubKeyId,
                  link: prompt.link,
                });
              },
            }
          : {}),
        ...ws,
      });
    }
    await saveIdentity(command.home, identity);
    if (command.json) {
      jsonLine(io, {
        ok: true,
        deviceId: identity.certificate.deviceId,
        deviceName: printable(identity.deviceName),
        hubKeyId: identity.hubKeyId,
      });
    } else {
      io.out(
        `Joined as "${printable(identity.deviceName)}". Start the node with: bokybot-node\n`,
      );
    }
    return 0;
  } catch (e) {
    const known = e instanceof JoinError || e instanceof HubUrlError;
    if (command.json) {
      jsonLine(io, {
        ok: false,
        error: e instanceof JoinError ? e.code : "refused",
        message: known ? e.message : "joining failed",
      });
    } else {
      io.err(`bokybot-node: ${known ? e.message : "joining failed"}\n`);
    }
    return 1;
  }
}

/** `bokybot-node hub-info`: the Hub's key fingerprint, for the user to check before signing in. */
async function showHubInfo(
  command: Extract<CliCommand, { kind: "hub-info" }>,
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  try {
    const { hubKeyId } = await hubInfo({
      hub: command.hub,
      deviceInfo: collectDeviceInfo,
      ...(deps.webSocket ? { webSocket: deps.webSocket } : {}),
    });
    if (command.json) jsonLine(io, { ok: true, hubKeyId });
    else io.out(`The Hub's key: ${hubKeyId}\n`);
    return 0;
  } catch (e) {
    const message =
      e instanceof JoinError || e instanceof HubUrlError
        ? e.message
        : "can't reach the Hub";
    if (command.json) {
      jsonLine(io, {
        ok: false,
        error: e instanceof JoinError ? e.code : "unreachable",
        message,
      });
    } else io.err(`bokybot-node: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
