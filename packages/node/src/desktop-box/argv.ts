/**
 * RD-02: the container a desktop box runs, as one pure argv builder.
 *
 * The argv *is* the security boundary this card can assert without a container runtime:
 * tests read it back and prove there is exactly one mount (the named `/config` volume), no
 * host path, no runtime socket, no device, a loopback-only publish and a digest-pinned
 * image. Everything a caller can influence — the box id, the port, the Hub origin, the
 * uid — is validated here, and a bad value throws rather than reaching `podman run`.
 *
 * Why each flag is there (spikes/RD-02/FINDINGS.md, "Hardening that works"):
 * - `--cap-drop=ALL` plus six names is the exact set that lets s6 start the desktop; with
 *   `--cap-drop=ALL` alone the desktop never starts.
 * - `no-new-privileges` makes the image's passwordless `sudo` fail, so anything reaching
 *   the desktop is not root in the container.
 * - `SELKIES_ALLOWED_ORIGINS` is the Hub's own origin rather than `*`, in case the
 *   loopback port were ever reachable, and the clipboard, file transfer and sharing
 *   channels are off because docs/design/connectors.md §4 says so by default.
 */
import { DESKTOP_IMAGE, DESKTOP_INNER_PORT } from "@bokybot/protocol";

/** Container, network and volume names all share this prefix and the box's body. */
export const DESKTOP_CONTAINER_PREFIX = "bokybot-desktop-";

/** The base32 body a box id carries after `dsb_`: lowercase, no separators. */
const BODY_RE = /^[a-z0-9]{6,40}$/;

/** The six capabilities the image needs; anything more is refused by the argv tests. */
export const DESKTOP_CAPABILITIES = [
  "CHOWN",
  "SETUID",
  "SETGID",
  "DAC_OVERRIDE",
  "FOWNER",
  "KILL",
] as const;

/** The env every box gets. Kept as data so a test can assert the whole set. */
export function desktopEnv(options: {
  hubOrigin: string;
  puid: number;
  pgid: number;
}): Array<[string, string]> {
  return [
    ["PUID", String(validIdNumber(options.puid, "puid"))],
    ["PGID", String(validIdNumber(options.pgid, "pgid"))],
    ["SELKIES_ENABLE_CLIPBOARD", "false"],
    ["SELKIES_FILE_TRANSFERS", "none"],
    ["SELKIES_ENABLE_SHARING", "false"],
    ["SELKIES_COMMAND_ENABLED", "false"],
    ["SELKIES_ALLOWED_ORIGINS", hubOrigin(options.hubOrigin)],
    ["SELKIES_ENABLE_BASIC_AUTH", "false"],
    ["SELKIES_ENABLE_GAMEPADS", "false"],
    ["SELKIES_ENABLE_MIC", "false"],
    ["SELKIES_ENABLE_CAMERA", "false"],
  ];
}

/** The `dsb_…` id's body, or a throw. Never echo the value: it may be hostile input. */
export function boxBody(id: string): string {
  const body = id.startsWith("dsb_") ? id.slice(4) : "";
  if (!BODY_RE.test(body) || body.startsWith("-")) {
    throw new TypeError("not a desktop box id");
  }
  return body;
}

/** `bokybot-desktop-<body>`: the container, its volume and its network all use this. */
export function boxName(id: string): string {
  return `${DESKTOP_CONTAINER_PREFIX}${boxBody(id)}`;
}

/**
 * The Hub's page origin from the node's own Hub address (`ws://` → `http://`,
 * `wss://` → `https://`). It is computed here, from the node's configured Hub, not taken
 * from a Hub message: a compromised Hub could otherwise choose the allowed origin.
 */
export function httpOriginOf(hubUrl: string): string {
  const url = new URL(hubUrl);
  const protocol =
    url.protocol === "wss:"
      ? "https:"
      : url.protocol === "ws:" || url.protocol === "http:"
        ? "http:"
        : url.protocol;
  const origin = `${protocol}//${url.host}`;
  return hubOrigin(origin);
}

/** A canonical `http(s)://host[:port]` origin, or a throw. */
export function hubOrigin(origin: string): string {
  // The URL parser strips tabs and newlines, so a value could check as one origin and be
  // used as another (RD-03). Refuse controls before parsing.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing controls is the point
  if (/[\u0000-\u001f\u007f]/.test(origin)) {
    throw new TypeError("the Hub origin carries a control character");
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new TypeError("the Hub origin is not a URL");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new TypeError("the Hub origin is not a plain http(s) origin");
  }
  return url.origin;
}

/** A TCP port a person's own box listens on: unprivileged and nonzero. */
export function validPort(port: number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    throw new TypeError("not a usable port");
  }
  return port;
}

function validIdNumber(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new TypeError(`${what} is not an id number`);
  }
  return value;
}

export interface DesktopRunArgvOptions {
  id: string;
  port: number;
  hubOrigin: string;
  puid: number;
  pgid: number;
  /** Defaults to the pinned `DESKTOP_IMAGE`; a test may pass a fake for the shape only. */
  image?: string;
}

/**
 * The full `run` argv for one box. Ordered so a reader can check it against the card:
 * name, shm, loopback publish, the one named volume, capabilities, no-new-privileges,
 * env, its own network, labels, image.
 */
export function desktopRunArgv(options: DesktopRunArgvOptions): string[] {
  const name = boxName(options.id);
  const port = validPort(options.port);
  const image = options.image ?? DESKTOP_IMAGE;
  if (!/^[a-z0-9][a-z0-9./:_-]*(@sha256:[0-9a-f]{64})?$/.test(image)) {
    throw new TypeError("the image is not a pinned reference");
  }
  const argv = [
    "run",
    "-d",
    "--name",
    name,
    "--shm-size",
    "1g",
    "-p",
    `127.0.0.1:${port}:${DESKTOP_INNER_PORT}`,
    "-v",
    `${name}:/config`,
    "--cap-drop",
    "ALL",
  ];
  for (const capability of DESKTOP_CAPABILITIES) {
    argv.push("--cap-add", capability);
  }
  argv.push("--security-opt", "no-new-privileges");
  for (const [key, value] of desktopEnv(options)) {
    argv.push("-e", `${key}=${value}`);
  }
  argv.push(
    "--network",
    name,
    "--label",
    "bokybot.managed=1",
    "--label",
    `bokybot.desktop=${boxBody(options.id)}`,
    image,
  );
  return argv;
}

/** The argv that creates the box's own network (no other container joins it). */
export function desktopNetworkArgv(id: string): string[] {
  return ["network", "create", "--label", "bokybot.managed=1", boxName(id)];
}

/** The argv that removes a box's container, its volume and then its network. */
export function desktopRemoveArgv(id: string): string[][] {
  const name = boxName(id);
  return [
    ["rm", "-f", name],
    ["volume", "rm", name],
    ["network", "rm", name],
  ];
}

/**
 * `xfce4-screenshooter` writes one PNG; it is the image's own capture tool (ImageMagick's
 * `import` is not installed in this image; `xwd` is, but nothing converts it).
 */
export function screenshotArgv(
  id: string,
  path: string,
  display: string,
): string[] {
  return [
    "exec",
    boxName(id),
    "env",
    `DISPLAY=${validDisplay(display)}`,
    "xfce4-screenshooter",
    "-f",
    "-s",
    safeContainerPath(path),
  ];
}

/** Read the file the screenshot wrote, without a shell or a host mount. */
export function catArgv(id: string, path: string): string[] {
  return ["exec", boxName(id), "cat", safeContainerPath(path)];
}

/** Remove the temporary screenshot file; an absent file is fine (`-f`). */
export function rmArgv(id: string, path: string): string[] {
  return ["exec", boxName(id), "rm", "-f", safeContainerPath(path)];
}

/** The display X programs in the box use (e.g. `:1`); no shell metacharacter. */
export function validDisplay(display: string): string {
  if (!/^:[0-9]{1,3}$/.test(display)) {
    throw new TypeError("not a display");
  }
  return display;
}

/** A path inside the box: absolute, no controls, no `..`. */
export function safeContainerPath(path: string): string {
  if (
    !path.startsWith("/") ||
    path.length > 200 ||
    /[\r\n\0]/.test(path) ||
    path.split("/").includes("..")
  ) {
    throw new TypeError("not a container path");
  }
  return path;
}

/** `podman exec <box> env DISPLAY=:1 xdotool …`, built from validated pieces. */
export function xdotoolArgv(
  id: string,
  display: string,
  args: readonly string[],
): string[] {
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new TypeError("not an xdotool argument");
    }
  }
  return [
    "exec",
    boxName(id),
    "env",
    `DISPLAY=${validDisplay(display)}`,
    "xdotool",
    ...args,
  ];
}

/**
 * RD-04: the bot's browser inside the box. The image's own Chromium, started through the
 * image's own launcher (`wrapped-chromium` adds the `--no-sandbox` a seccomp-confined
 * container needs, as it does for the person's menu entry), on the desktop's display, as
 * the desktop's user, with its profile in the box's `/config` volume so logins survive a
 * stop. It is its own profile directory, not the image's default one: Chromium refuses
 * remote debugging on its default profile directory.
 */
export const BOX_BROWSER_PROFILE = "/config/.config/bokybot-browser";
/** The user the image runs the desktop as (LinuxServer images map it to PUID/PGID). */
export const BOX_USER = "abc";
const BOX_BROWSER_LAUNCHER = "/usr/local/bin/wrapped-chromium";
/** Chromium writes the port it chose and its browser target's path here. */
export const BOX_DEVTOOLS_PORT_FILE = `${BOX_BROWSER_PROFILE}/DevToolsActivePort`;

/**
 * Extra Chromium flags, for the gated live test only (a host resolver rule, a test
 * certificate). Each must be one `--name` or `--name=value` flag: no positional argument
 * (a URL or a file to open), no control character, and never a remote-debugging flag
 * (the endpoint stays on the box's own loopback with a port Chromium picks).
 */
function validChromiumFlag(flag: string): string {
  if (
    !/^--[a-z0-9][a-z0-9-]*(=[^\0\r\n]*)?$/.test(flag) ||
    /^--remote-(debugging|allow)/.test(flag) ||
    flag.length > 512
  ) {
    throw new TypeError("not an allowed Chromium flag");
  }
  return flag;
}

/**
 * `exec -d --user abc <box> env … wrapped-chromium …`: starts the box's browser detached,
 * so it outlives this call and stays on the desktop for the person. Remote debugging binds
 * Chromium's default, the box's own loopback (its network namespace, never the host's), on
 * a port Chromium chooses (`0`) and writes to `DevToolsActivePort`.
 */
export function boxBrowserLaunchArgv(
  id: string,
  display: string,
  extraFlags: readonly string[] = [],
): string[] {
  return [
    "exec",
    "-d",
    "--user",
    BOX_USER,
    boxName(id),
    "env",
    "HOME=/config",
    `DISPLAY=${validDisplay(display)}`,
    BOX_BROWSER_LAUNCHER,
    `--user-data-dir=${BOX_BROWSER_PROFILE}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    ...extraFlags.map(validChromiumFlag),
    "about:blank",
  ];
}

/** Reads the port file the box's browser writes once remote debugging listens. */
export function boxBrowserPortArgv(id: string): string[] {
  return [
    "exec",
    "--user",
    BOX_USER,
    boxName(id),
    "cat",
    BOX_DEVTOOLS_PORT_FILE,
  ];
}

/**
 * Before a fresh start: a browser of this profile that stopped answering is ended, and the
 * lock files and port file a stopped box left behind are removed (a container restart can
 * reuse the pid a stale `SingletonLock` names, and Chromium would then hand off to nothing).
 */
export function boxBrowserResetArgv(id: string): string[][] {
  return [
    [
      "exec",
      "--user",
      BOX_USER,
      boxName(id),
      "pkill",
      "-f",
      `user-data-dir=${BOX_BROWSER_PROFILE}`,
    ],
    [
      "exec",
      "--user",
      BOX_USER,
      boxName(id),
      "rm",
      "-f",
      `${BOX_BROWSER_PROFILE}/SingletonLock`,
      `${BOX_BROWSER_PROFILE}/SingletonSocket`,
      `${BOX_BROWSER_PROFILE}/SingletonCookie`,
      BOX_DEVTOOLS_PORT_FILE,
    ],
  ];
}

/**
 * A byte pipe from this exec's stdin/stdout to the box's loopback `port`, run by the
 * image's own Python. The node speaks CDP's WebSocket through it, so the endpoint is never
 * published to the host: only a process that can `exec` into the box (the node's own user)
 * reaches it. Fixed code; the port is the only argument and is validated as a number.
 */
export const BOX_FORWARDER = [
  "import os, socket, sys, threading",
  "s = socket.create_connection(('127.0.0.1', int(sys.argv[1])), 5)",
  "s.settimeout(None)",
  "def up():",
  "    while True:",
  "        b = os.read(0, 65536)",
  "        if not b:",
  "            break",
  "        s.sendall(b)",
  "    try:",
  "        s.shutdown(socket.SHUT_WR)",
  "    except OSError:",
  "        pass",
  "threading.Thread(target=up, daemon=True).start()",
  "out = sys.stdout.buffer",
  "while True:",
  "    b = s.recv(65536)",
  "    if not b:",
  "        break",
  "    out.write(b)",
  "    out.flush()",
].join("\n");

export function boxForwardArgv(id: string, port: number): string[] {
  return [
    "exec",
    "-i",
    "--user",
    BOX_USER,
    boxName(id),
    "python3",
    "-c",
    BOX_FORWARDER,
    String(validPort(port)),
  ];
}
