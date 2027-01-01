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
  workDir?: string | undefined;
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
    ...(options.workDir !== undefined
      ? ([["XDG_DOWNLOAD_DIR", "/work"]] as Array<[string, string]>)
      : []),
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
  /**
   * Verified host scratch folder mounted read-write at `/work` inside an isolated
   * per-(userId, botId) sandbox desktop box. Never set for host device boxes.
   */
  workDir?: string | undefined;
  /** True when this container is an isolated sandbox desktop box (`bokybot.sandbox=1`). */
  sandbox?: boolean | undefined;
  /** True on rootless Podman so uid/gid inside the box map cleanly to `/work` ownership. */
  rootlessPodman?: boolean | undefined;
}

function validWorkDir(dir: string): string {
  // Refuse control chars, commas (CSV `--mount` smuggling), and non-absolute paths.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing controls is the point
  if (/[\u0000-\u001f\u007f,]/.test(dir)) {
    throw new TypeError("workDir carries an unsafe character");
  }
  const abs = dir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(dir);
  if (!abs || dir.length > 1024) {
    throw new TypeError("workDir must be an absolute path");
  }
  return dir;
}

/**
 * The full `run` argv for one box. Ordered so a reader can check it against the card:
 * name, shm, loopback publish, the one named volume (plus optional verified `/work`
 * scratch mount for sandbox boxes), capabilities, no-new-privileges, env, its own
 * network, labels, image.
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
    ...(options.rootlessPodman === true && options.workDir !== undefined
      ? ["--userns=keep-id", "--user", "0:0"]
      : []),
    ...(options.sandbox === true
      ? [
          "--memory",
          "2g",
          "--memory-swap",
          "2g",
          "--pids-limit",
          "512",
          "--cpus",
          "2",
        ]
      : []),
    "--shm-size",
    "1g",
    "-p",
    `127.0.0.1:${port}:${DESKTOP_INNER_PORT}`,
    "-v",
    `${name}:/config`,
    ...(options.workDir !== undefined
      ? [
          "--mount",
          `type=bind,source=${validWorkDir(options.workDir)},target=/work`,
        ]
      : []),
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
    ...(options.sandbox === true ? ["--label", "bokybot.sandbox=1"] : []),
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

/**
 * In-container AT-SPI2 + X11 window-property fallback helper run as `BOX_USER` (`abc`).
 * Fixed Python source; the single CLI argument is a JSON op payload with no shell
 * interpolation. Password text values (`ATSPI_ROLE_PASSWORD_TEXT` = 40) are stripped
 * inside Python before writing JSON to stdout.
 */
export const BOX_A11Y_SCRIPT = [
  "import glob, json, os, re, subprocess, sys",
  "MAX_NODES = 4000",
  "MAX_REFS_CAP = 500",
  "MAX_DEPTH_CAP = 25",
  "MAX_TEXT = 160",
  "MAX_VAL = 120",
  "ATSPI_PW_ROLE = 40",
  "INTERACTIVE = {'push button','toggle button','button','check box','radio button','combo box','list box','list item','menu item','check menu item','radio menu item','page tab','tab','entry','text','password text','slider','spin button','link','hyperlink','tree item','table cell','switch'}",
  "def ensure_dbus():",
  "    if os.environ.get('DBUS_SESSION_BUS_ADDRESS'): return",
  "    try:",
  "        for p in sorted(glob.glob('/config/.dbus/session-bus/*'), reverse=True):",
  "            with open(p, 'r', encoding='utf-8', errors='ignore') as f:",
  "                for line in f:",
  "                    line = line.strip()",
  "                    if line.startswith('DBUS_SESSION_BUS_ADDRESS='):",
  "                        val = line.split('=', 1)[1].strip().strip(\"'\\\"\")",
  "                        if val:",
  "                            os.environ['DBUS_SESSION_BUS_ADDRESS'] = val",
  "                            return",
  "    except Exception: pass",
  "def clip(s, n):",
  "    if not isinstance(s, str): return ''",
  "    s = re.sub(r'[\\t\\n\\r\\v\\f]+', ' ', s).strip()",
  "    return s[:n]",
  "def get_viewport():",
  "    try:",
  "        r = subprocess.run(['xdotool','getdisplaygeometry'], capture_output=True, text=True, timeout=2)",
  "        parts = r.stdout.strip().split()",
  "        if r.returncode == 0 and len(parts) == 2:",
  "            w, h = int(parts[0]), int(parts[1])",
  "            if w > 0 and h > 0: return {'width': w, 'height': h}",
  "    except Exception: pass",
  "    return None",
  "def x11_fallback(vp):",
  "    wins, nodes = [], []",
  "    active = ''",
  "    try:",
  "        ar = subprocess.run(['xprop','-root','_NET_ACTIVE_WINDOW'], capture_output=True, text=True, timeout=2)",
  "        m = re.search(r'0x[0-9a-fA-F]+', ar.stdout)",
  "        if m: active = m.group(0).lower()",
  "    except Exception: pass",
  "    try:",
  "        wr = subprocess.run(['wmctrl','-l','-G','-p','-x'], capture_output=True, text=True, timeout=2)",
  "        if wr.returncode == 0:",
  "            for line in wr.stdout.splitlines():",
  "                parts = line.split(None, 9)",
  "                if len(parts) < 9: continue",
  "                wid_hex, _desk, _pid, x, y, w, h, wm_cls = parts[:8]",
  "                title = clip(parts[9] if len(parts) > 9 else '', MAX_TEXT)",
  "                app = clip(wm_cls.split('.')[-1] if wm_cls else 'window', MAX_TEXT)",
  "                bx, by, bw, bh = int(x), int(y), int(w), int(h)",
  "                if bw <= 0 or bh <= 0: continue",
  "                wid = f'w{len(wins)+1}'",
  "                focused = wid_hex.lower() == active",
  "                bounds = {'x': bx, 'y': by, 'width': bw, 'height': bh}",
  "                wins.append({'id': wid, 'handle': wid_hex, 'app': app, 'title': title, 'focused': focused, 'bounds': bounds})",
  "                nodes.append({'role': 'window', 'name': title or app, 'windowId': wid, 'windowApp': app, 'windowTitle': title, 'bounds': bounds, 'focused': focused, 'interactive': False, 'source': 'atspi'})",
  "    except Exception: pass",
  "    if not wins:",
  "        try:",
  "            cr = subprocess.run(['xprop','-root','_NET_CLIENT_LIST'], capture_output=True, text=True, timeout=2)",
  "            for wid_hex in re.findall(r'0x[0-9a-fA-F]+', cr.stdout)[:40]:",
  "                if wid_hex == '0x0': continue",
  "                pr = subprocess.run(['xprop','-id',wid_hex,'_NET_WM_NAME','WM_CLASS'], capture_output=True, text=True, timeout=2)",
  '                tm = re.search(r\'_NET_WM_NAME\\([^)]+\\)\\s*=\\s*"([^"]*)"\', pr.stdout)',
  '                cm = re.search(r\'WM_CLASS\\([^)]+\\)\\s*=\\s*"[^"]*",\\s*"([^"]*)"\', pr.stdout)',
  "                title = clip(tm.group(1) if tm else '', MAX_TEXT)",
  "                app = clip(cm.group(1) if cm else 'window', MAX_TEXT)",
  "                wid = f'w{len(wins)+1}'",
  "                focused = wid_hex.lower() == active",
  "                wins.append({'id': wid, 'handle': wid_hex, 'app': app, 'title': title, 'focused': focused})",
  "                nodes.append({'role': 'window', 'name': title or app, 'windowId': wid, 'windowApp': app, 'windowTitle': title, 'focused': focused, 'interactive': False, 'source': 'atspi'})",
  "        except Exception: pass",
  "    out = {'ok': True, 'backend': 'x11', 'windows': wins, 'nodes': nodes}",
  "    if vp: out['viewport'] = vp",
  "    return out",
  "def walk_atspi(op):",
  "    import gi",
  "    gi.require_version('Atspi', '2.0')",
  "    from gi.repository import Atspi",
  "    max_refs = max(1, min(MAX_REFS_CAP, int(op.get('maxRefs', 200))))",
  "    max_depth = max(0, min(MAX_DEPTH_CAP, int(op.get('maxDepth', 10))))",
  "    interactive_only = bool(op.get('interactiveOnly', False))",
  "    vp = get_viewport()",
  "    desktop = Atspi.get_desktop(0)",
  "    wins, nodes, visited = [], [], 0",
  "    def bounds_of(obj):",
  "        try:",
  "            comp = obj.get_component_iface()",
  "            if comp is None: return None",
  "            rect = comp.get_extents(Atspi.CoordType.SCREEN)",
  "            if rect.width <= 0 or rect.height <= 0: return None",
  "            return {'x': int(rect.x), 'y': int(rect.y), 'width': int(rect.width), 'height': int(rect.height)}",
  "        except Exception: return None",
  "    pw_role = int(getattr(Atspi.Role, 'PASSWORD_TEXT', ATSPI_PW_ROLE))",
  "    def is_pw(obj, role_id, role_name):",
  "        if role_id == pw_role or role_name == 'password text': return True",
  "        return False",
  "    def actions_of(obj, pw):",
  "        acts = []",
  "        try:",
  "            if obj.get_action_iface() is not None: acts.append('click')",
  "        except Exception: pass",
  "        try:",
  "            if obj.get_editable_text_iface() is not None: acts.append('type')",
  "        except Exception: pass",
  "        try:",
  "            if obj.get_selection_iface() is not None: acts.append('select')",
  "        except Exception: pass",
  "        try:",
  "            if obj.get_component_iface() is not None: acts.append('focus')",
  "        except Exception: pass",
  "        return acts",
  "    def visit(obj, app_idx, app_name, win_id, win_title, path, depth):",
  "        nonlocal visited",
  "        if obj is None or visited >= MAX_NODES or len(nodes) >= max_refs or depth > max_depth: return",
  "        visited += 1",
  "        try:",
  "            ss = obj.get_state_set()",
  "            showing = ss.contains(Atspi.StateType.SHOWING) and ss.contains(Atspi.StateType.VISIBLE)",
  "        except Exception: showing = True",
  "        if not showing: return",
  "        try:",
  "            role_id = int(obj.get_role())",
  "            role_name = str(obj.get_role_name() or '').lower()",
  "        except Exception:",
  "            role_id, role_name = 0, 'unknown'",
  "        try: name = clip(obj.get_name() or '', MAX_TEXT)",
  "        except Exception: name = ''",
  "        pw = is_pw(obj, role_id, role_name)",
  "        bounds = bounds_of(obj)",
  "        is_inter = role_name in INTERACTIVE",
  "        if is_inter or (not interactive_only and name and role_name not in ('panel','filler','frame','window','desktop frame')):",
  "            item = {'role': role_name, 'name': name, 'windowId': win_id, 'windowApp': app_name, 'windowTitle': win_title, 'depth': depth, 'interactive': is_inter, 'source': 'atspi', 'backendHandle': {'kind': 'box-atspi', 'appIndex': app_idx, 'path': list(path), 'windowId': win_id}}",
  "            if bounds: item['bounds'] = bounds",
  "            if pw:",
  "                item['isPassword'] = True",
  "            else:",
  "                try:",
  "                    ti = obj.get_text_iface()",
  "                    if ti is not None and role_name in ('entry','text','combo box','spin button'):",
  "                        cc = min(ti.get_character_count(), MAX_VAL)",
  "                        if cc > 0: item['value'] = clip(ti.get_text(0, cc), MAX_VAL)",
  "                except Exception: pass",
  "            acts = actions_of(obj, pw)",
  "            if acts: item['actionsSupported'] = acts",
  "            try:",
  "                item['focused'] = bool(ss.contains(Atspi.StateType.FOCUSED))",
  "                item['disabled'] = not (ss.contains(Atspi.StateType.ENABLED) and ss.contains(Atspi.StateType.SENSITIVE))",
  "                if ss.contains(Atspi.StateType.CHECKED): item['checked'] = True",
  "                elif ss.contains(Atspi.StateType.INDETERMINATE): item['checked'] = 'mixed'",
  "                if ss.contains(Atspi.StateType.SELECTED): item['selected'] = True",
  "                if ss.contains(Atspi.StateType.EXPANDABLE): item['expanded'] = bool(ss.contains(Atspi.StateType.EXPANDED))",
  "            except Exception: pass",
  "            nodes.append(item)",
  "        try: cnt = obj.get_child_count()",
  "        except Exception: cnt = 0",
  "        for i in range(min(cnt, 200)):",
  "            if visited >= MAX_NODES or len(nodes) >= max_refs: break",
  "            try: ch = obj.get_child_at_index(i)",
  "            except Exception: continue",
  "            visit(ch, app_idx, app_name, win_id, win_title, path + [i], depth + 1)",
  "    for ai in range(desktop.get_child_count()):",
  "        if visited >= MAX_NODES or len(nodes) >= max_refs: break",
  "        try: app = desktop.get_child_at_index(ai)",
  "        except Exception: continue",
  "        if app is None: continue",
  "        try: app_name = clip(app.get_name() or 'app', MAX_TEXT)",
  "        except Exception: app_name = 'app'",
  "        try: wcnt = app.get_child_count()",
  "        except Exception: wcnt = 0",
  "        for wi in range(min(wcnt, 32)):",
  "            try: win = app.get_child_at_index(wi)",
  "            except Exception: continue",
  "            if win is None: continue",
  "            try: win_title = clip(win.get_name() or app_name, MAX_TEXT)",
  "            except Exception: win_title = app_name",
  "            wid = f'w{len(wins)+1}'",
  "            wb = bounds_of(win)",
  "            wfocused = False",
  "            try: wfocused = bool(win.get_state_set().contains(Atspi.StateType.ACTIVE))",
  "            except Exception: pass",
  "            wh = {'id': wid, 'app': app_name, 'title': win_title, 'focused': wfocused}",
  "            if wb: wh['bounds'] = wb",
  "            wins.append(wh)",
  "            visit(win, ai, app_name, wid, win_title, [wi], 1)",
  "    if not nodes:",
  "        return x11_fallback(vp)",
  "    out = {'ok': True, 'backend': 'atspi', 'windows': wins, 'nodes': nodes}",
  "    if vp: out['viewport'] = vp",
  "    return out",
  "def do_act(op):",
  "    import gi",
  "    gi.require_version('Atspi', '2.0')",
  "    from gi.repository import Atspi",
  "    h = op.get('handle') or {}",
  "    ai = int(h.get('appIndex', -1))",
  "    path = [int(x) for x in (h.get('path') or [])]",
  "    kind = str(op.get('kind', ''))",
  "    desktop = Atspi.get_desktop(0)",
  "    obj = desktop.get_child_at_index(ai)",
  "    for idx in path:",
  "        if obj is None: break",
  "        obj = obj.get_child_at_index(idx)",
  "    if obj is None:",
  "        return {'acted': False, 'reason': 'stale_ref'}",
  "    bounds = None",
  "    try:",
  "        comp = obj.get_component_iface()",
  "        if comp is not None:",
  "            r = comp.get_extents(Atspi.CoordType.SCREEN)",
  "            if r.width > 0 and r.height > 0:",
  "                bounds = {'x': int(r.x), 'y': int(r.y), 'width': int(r.width), 'height': int(r.height)}",
  "    except Exception: pass",
  "    def res(acted, reason=None):",
  "        d = {'acted': bool(acted)}",
  "        if reason: d['reason'] = reason",
  "        if bounds: d['bounds'] = bounds",
  "        return d",
  "    if kind == 'focus':",
  "        comp = obj.get_component_iface()",
  "        if comp is None: return res(False, 'unsupported_action')",
  "        return res(comp.grab_focus(), None)",
  "    if kind == 'select':",
  "        try:",
  "            parent = obj.get_parent()",
  "            sel = parent.get_selection_iface() if parent is not None else None",
  "            if sel is not None:",
  "                idx = obj.get_index_in_parent()",
  "                if idx >= 0:",
  "                    return res(sel.select_child(idx), None)",
  "        except Exception: pass",
  "    if kind == 'click' or kind == 'select':",
  "        act = obj.get_action_iface()",
  "        if act is not None:",
  "            n = act.get_n_actions()",
  "            chosen = 0 if n > 0 else -1",
  "            prefs = ('select','click','press','activate','toggle','open') if kind == 'select' else ('click','press','activate','open','toggle')",
  "            for i in range(n):",
  "                an = str(act.get_action_name(i) or '').lower()",
  "                if an in prefs:",
  "                    chosen = i",
  "                    break",
  "            if chosen >= 0:",
  "                return res(act.do_action(chosen), None)",
  "        return res(False, 'unsupported_action')",
  "    if kind == 'type':",
  "        text = op.get('text')",
  "        if not isinstance(text, str): return res(False, 'invalid_text')",
  "        et = obj.get_editable_text_iface()",
  "        if et is None: return res(False, 'unsupported_action')",
  "        try:",
  "            comp = obj.get_component_iface()",
  "            if comp is not None: comp.grab_focus()",
  "        except Exception: pass",
  "        return res(et.set_text_contents(text), None)",
  "    return res(False, 'unsupported_action')",
  "def main():",
  "    ensure_dbus()",
  "    try:",
  "        op = json.loads(sys.argv[1])",
  "        if op.get('op') == 'snapshot':",
  "            try: out = walk_atspi(op)",
  "            except Exception: out = x11_fallback(get_viewport())",
  "        elif op.get('op') == 'act':",
  "            try: out = do_act(op)",
  "            except Exception: out = {'acted': False, 'reason': 'atspi_unavailable'}",
  "        else:",
  "            out = {'acted': False, 'reason': 'unknown_op'}",
  "    except Exception:",
  "        out = {'ok': False, 'backend': 'none', 'windows': [], 'nodes': []}",
  "    sys.stdout.write(json.dumps(out, separators=(',', ':')))",
  "main()",
].join("\n");

/**
 * `podman exec --user abc <box> env HOME=/config DISPLAY=:1 python3 -c <BOX_A11Y_SCRIPT> <opJson>`.
 * Zero shell interpolation; `opJson` is passed as a single validated argv element.
 */
export function boxA11yArgv(
  id: string,
  display: string,
  opJson: string,
): string[] {
  if (
    typeof opJson !== "string" ||
    opJson.length === 0 ||
    opJson.length > 65_536 ||
    opJson.includes("\0")
  ) {
    throw new TypeError("not a box a11y payload");
  }
  return [
    "exec",
    "--user",
    BOX_USER,
    boxName(id),
    "env",
    "HOME=/config",
    `DISPLAY=${validDisplay(display)}`,
    "python3",
    "-c",
    BOX_A11Y_SCRIPT,
    opJson,
  ];
}
