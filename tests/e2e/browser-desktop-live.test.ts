/**
 * RD-04: the bot's browser inside the desktop box, end to end, the way a chat uses it.
 *
 * One real Hub (assembled as `main.ts` runs it, every bot on a scripted model), one real
 * node with the desktop extension and the `browser` tool, a real podman box from the pinned
 * image, and a fixture login page served *inside* the box (on its own loopback, over TLS).
 * The scripted bot calls `browser` `navigate` with `desktop: true`, then `vault_sign_in`
 * with `desktop: true`; the owner approves the sign-in card; a screenshot of the box's
 * screen (the `desktop` tool's own capture) then shows the signed-in page.
 *
 * Gated like RD-03's live test: it skips unless `BOKY_LIVE_DESKTOP=1`, podman (or Docker)
 * exists, the pinned image is present and `openssl` can make the fixture's certificate.
 * `bun test` in the normal gate therefore skips it. Run it on a machine with the image:
 *
 *     BOKY_LIVE_DESKTOP=1 bun test tests/e2e/browser-desktop-live.test.ts
 *
 * The box's Chromium gets two test-only flags (`desktop-box/argv.ts` allows them as
 * `chromiumFlags`, a node option a model can't reach): a host rule mapping the fixture's
 * name to the box's loopback, and trust for the fixture's self-signed certificate. The
 * screenshot goes to `.proof/browser-desktop-live.png` (gitignored). Every container,
 * volume and network the run creates is removed; the pinned image and any box a person
 * already had are left alone.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { HubClient, selectPendingApprovals } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  ensureDefaultBot,
  type ResolvedModel,
  startHub,
  VAULT_SIGN_IN_TOOL,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  detectRuntime,
  joinHub,
  Node,
  registerBrowserTool,
  registerDesktopBox,
  screenshotArgv,
} from "@bokybot/node";
import {
  approvalPolicy,
  DESKTOP_IMAGE,
  type DesktopBoxId,
  type DeviceInfo,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;

const PASSWORD = "correct horse battery staple";
const SITE = "login.rd04.test";
const FIXTURE_PORT = 8443;
const LOGIN_URL = `https://${SITE}:${FIXTURE_PORT}/login`;
const LOGIN_USER = "alice@rd04.test";
const LOGIN_PASSWORD = "rd04-box-password-Zq7";
/** The node's name, so its handle in the run is `rd04-box-node`. */
const NODE_NAME = "RD04 box node";
const HANDLE = "rd04-box-node";
const PROOF_DIR = join(import.meta.dir, "..", "..", ".proof");
const PROOF_PNG = join(PROOF_DIR, "browser-desktop-live.png");

const runtime = (() => {
  try {
    return detectRuntime((command) => Bun.which(command) ?? undefined);
  } catch {
    return null;
  }
})();

const imagePresent = (() => {
  if (runtime === null) return false;
  const result = Bun.spawnSync(
    [runtime.bin, "image", "exists", DESKTOP_IMAGE],
    { stdout: "ignore", stderr: "ignore" },
  );
  return result.exitCode === 0;
})();

const live =
  process.env.BOKY_LIVE_DESKTOP === "1" &&
  runtime !== null &&
  imagePresent &&
  Bun.which("openssl") !== null;

const cleanup: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const step of cleanup.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      console.error("RD-04 live cleanup step failed", error);
    }
  }
});

function podman(
  args: string[],
  stdin?: string,
): { code: number; stdout: string; bytes: Uint8Array } {
  if (runtime === null) {
    return { code: 1, stdout: "", bytes: new Uint8Array(0) };
  }
  const result = Bun.spawnSync([runtime.bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
  });
  return {
    code: result.exitCode ?? 1,
    stdout: Buffer.from(result.stdout).toString("utf8").trim(),
    bytes: new Uint8Array(result.stdout),
  };
}

async function eventually<T>(
  read: () => Promise<T | undefined> | T | undefined,
  ms: number,
  label: string,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(250);
  }
}

function freePort(): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("probe"),
  });
  const port = server.port;
  server.stop(true);
  if (port === undefined) throw new Error("no free port");
  return port;
}

const cookieOf = (response: Response): string =>
  (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

/** The fixture site, run by the box's own Python on the box's own loopback. */
const FIXTURE_SERVER = `
import http.server, ssl
PAGE = b"""<!doctype html><title>RD-04 fixture login</title>
<body style="margin:0;background:#ff00ff;min-height:100vh"><h1>RD-04 login</h1>
<form method="post" action="/done">
<input name="username" autocomplete="username" aria-label="Email">
<input name="password" type="password" autocomplete="current-password" aria-label="Password">
<button type="submit">Sign in</button></form></body>"""
DONE = b"""<!doctype html><title>RD-04 signed in</title>
<body style="margin:0;background:#ff00ff;min-height:100vh"><h1>Signed in</h1></body>"""
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send(PAGE)
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", "0")))
        with open("/tmp/rd04/posted", "wb") as f:
            f.write(body)
        self.send(DONE)
    def send(self, body):
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", ${FIXTURE_PORT}), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/tmp/rd04/cert.pem", "/tmp/rd04/key.pem")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
`;

function certificate(dir: string): { cert: string; key: string } {
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  const made = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      `/CN=${SITE}`,
      "-addext",
      `subjectAltName=DNS:${SITE}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (made.exitCode !== 0) throw new Error("openssl failed");
  return { cert, key };
}

/**
 * The share of pixels that are the fixture's magenta. A tiny PNG reader (8-bit RGB or
 * RGBA, not interlaced, as xfce4-screenshooter writes them) so the check needs no new
 * dependency.
 */
function magentaShare(png: Uint8Array): number {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Uint8Array[] = [];
  while (at < png.byteLength) {
    const length = view.getUint32(at);
    const type = new TextDecoder().decode(png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      const header = new DataView(body.buffer, body.byteOffset, body.length);
      width = header.getUint32(0);
      height = header.getUint32(4);
      const depth = body[8];
      const color = body[9];
      if (depth !== 8 || (color !== 2 && color !== 6) || body[12] !== 0) {
        throw new Error("an unexpected PNG format");
      }
      channels = color === 2 ? 3 : 4;
    } else if (type === "IDAT") {
      data.push(body);
    } else if (type === "IEND") {
      break;
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const previous = new Uint8Array(stride);
  const row = new Uint8Array(stride);
  let magenta = 0;
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    for (let x = 0; x < stride; x++) {
      const value = raw[base + 1 + x] ?? 0;
      const left = x >= channels ? (row[x - channels] ?? 0) : 0;
      const up = previous[x] ?? 0;
      const upLeft = x >= channels ? (previous[x - channels] ?? 0) : 0;
      let out = value;
      if (filter === 1) out = value + left;
      else if (filter === 2) out = value + up;
      else if (filter === 3) out = value + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        out = value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      }
      row[x] = out & 0xff;
    }
    for (let x = 0; x < stride; x += channels) {
      if (
        (row[x] ?? 0) > 230 &&
        (row[x + 1] ?? 255) < 30 &&
        (row[x + 2] ?? 0) > 230
      ) {
        magenta += 1;
      }
    }
    previous.set(row);
  }
  return magenta / (width * height);
}

describe.skipIf(!live)("RD-04: the bot's browser in a real desktop box", () => {
  test("browser desktop:true opens the fixture in the box, vault_sign_in desktop:true fills it, and the box's screen shows it", async () => {
    if (runtime === null) return;
    const dataDir = mkdtempSync(join(tmpdir(), "boky-scratch-rd04-hub-"));
    const home = mkdtempSync(join(tmpdir(), "boky-scratch-rd04-node-"));
    const tlsDir = mkdtempSync(join(tmpdir(), "boky-scratch-rd04-tls-"));
    cleanup.push(() => {
      for (const dir of [dataDir, home, tlsDir]) {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    const { cert, key } = certificate(tlsDir);

    const logger = createLogger({
      level: "info",
      sink: (line) => {
        if (line.includes("desktop") || line.includes("error")) {
          process.stdout.write(`${line}\n`);
        }
      },
    });
    const port = freePort();
    const config = testConfig({ dataDir, port });
    const handle: { id?: string } = {};
    // The scripted bot: open the page in the box, then sign in there with the vault login.
    const llm = new MockLlm([
      reply({
        toolCalls: [
          {
            name: "browser",
            args: {
              action: "navigate",
              url: LOGIN_URL,
              desktop: true,
              device: HANDLE,
            },
          },
        ],
      }),
      () =>
        reply({
          toolCalls: [
            {
              name: VAULT_SIGN_IN_TOOL,
              args: {
                item: handle.id,
                deviceName: HANDLE,
                url: LOGIN_URL,
                submit: true,
                desktop: true,
              },
            },
          ],
        }),
      reply({ text: "Signed in, in the desktop box." }),
    ]);
    const model: ResolvedModel = { llm, model: "scripted" };
    const assembled = await assembleHub(config, { logger, model, judge: null });
    cleanup.push(() => assembled.close());
    enableAllFeatures(assembled.storage);
    ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
    const server = await startHub(config, {
      logger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
      pairing: assembled.pairing,
      desktop: assembled.desktopSockets,
    });
    cleanup.push(() => server.stop());
    const origin = `http://127.0.0.1:${port}`;

    // ── Claim the Hub and connect as its owner ──────────────────────────────────────
    const claimed = await fetch(`${origin}/api/setup/admin`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: `127.0.0.1:${port}`,
        origin,
      },
      body: JSON.stringify({ username: "sarel", password: PASSWORD }),
    });
    expect(claimed.status).toBe(201);
    const sessionCookie = cookieOf(claimed);
    const client = new HubClient({
      url: `ws://127.0.0.1:${port}/ws/client`,
      session: true,
      cache: false,
      webSocket: (url: string) =>
        new WebSocket(url, {
          headers: { cookie: sessionCookie, Origin: origin },
        } as unknown as string[]) as unknown as WebSocket,
    });
    cleanup.push(() => client.close());
    await client.connect();

    // ── Pair a real node: the desktop extension, and the browser tool over its box ─────
    const info: DeviceInfo = {
      ...fixtures.vmInfo,
      hostname: "rd04-live",
      homeDir: home,
    };
    let printed = "";
    const joining = joinHub({
      hub: origin,
      name: NODE_NAME,
      deviceInfo: () => info,
      out: (text) => {
        printed += text;
      },
      sleep: () => Bun.sleep(100),
    });
    const userCode = await eventually(
      () => /code ([A-Z]{4}-[A-Z]{4})\./.exec(printed)?.[1],
      10_000,
      "the join prompt",
    );
    const checkCode = await eventually(
      () =>
        /check code[^\n]*\n\n {2}([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(printed)?.[1],
      10_000,
      "the check code",
    );
    await client.deviceApprove({ userCode, checkCode });
    const joined = await joining;
    const device: DeviceIdentity = {
      ...joined,
      deviceId: joined.certificate.deviceId,
      userId: joined.certificate.userId,
    };
    const node = new Node({
      hubUrl: `ws://127.0.0.1:${port}/ws/node`,
      device,
      logger,
      deviceInfo: () => info,
    });
    const box = registerDesktopBox(node, {
      logger,
      browser: {
        chromiumFlags: [
          `--host-resolver-rules=MAP ${SITE} 127.0.0.1`,
          "--ignore-certificate-errors",
        ],
      },
    });
    registerBrowserTool(node, { home, desktop: box.browser });
    node.start();
    cleanup.push(() => {
      box.close();
      node.stop();
    });
    await node.whenReady(10_000);

    // ── Start a box, as Settings → Devices does, and serve the fixture inside it ───────
    const listed = await client.desktopList(device.deviceId);
    const before = new Set(listed.desktop.boxes.map((b) => b.id));
    const started = await client.desktopStart(device.deviceId);
    // The list before the start may not have reconciled a box a person already has on
    // this machine (it is stopped): the new box is the running one this start made.
    const created = started.desktop.boxes.find(
      (b) => !before.has(b.id) && b.state === "running",
    );
    if (!created) throw new Error("the start returned no new box");
    const boxId = created.id as DesktopBoxId;
    const container = `bokybot-desktop-${boxId.slice(4)}`;
    // Only ever remove this test's own box: it was built for this Hub's origin.
    const env = podman([
      "inspect",
      container,
      "--format",
      "{{json .Config.Env}}",
    ]);
    expect(env.stdout).toContain(
      `SELKIES_ALLOWED_ORIGINS=http://localhost:${port}`,
    );
    cleanup.push(() => {
      podman(["rm", "-f", container]);
      podman(["volume", "rm", container]);
      podman(["network", "rm", container]);
    });
    // A person's own box on this machine must not be the one the bot picks: only this
    // test's box is running.
    const running = box.manager
      .views()
      .filter((view) => view.state === "running");
    expect(running.map((view) => view.id)).toEqual([boxId]);

    expect(podman(["exec", container, "mkdir", "-p", "/tmp/rd04"]).code).toBe(
      0,
    );
    for (const [path, file] of [
      ["/tmp/rd04/cert.pem", cert],
      ["/tmp/rd04/key.pem", key],
    ] as const) {
      const written = podman(
        ["exec", "-i", container, "sh", "-c", `cat > ${path}`],
        await Bun.file(file).text(),
      );
      expect(written.code).toBe(0);
    }
    expect(
      podman(["exec", "-d", container, "python3", "-c", FIXTURE_SERVER]).code,
    ).toBe(0);
    await eventually(
      () =>
        podman([
          "exec",
          container,
          "curl",
          "-sk",
          "-o",
          "/dev/null",
          "-w",
          "%{http_code}",
          `https://127.0.0.1:${FIXTURE_PORT}/login`,
        ]).stdout === "200"
          ? true
          : undefined,
      20_000,
      "the fixture site in the box",
    );

    // ── The owner's vault login for the fixture site ─────────────────────────────────
    const added = await client.vaultAdd({
      type: "login",
      fields: {
        name: "RD-04 fixture",
        sites: [{ host: SITE, match: "host" }],
        bots: "all",
      },
      values: {
        type: "login",
        username: LOGIN_USER,
        password: LOGIN_PASSWORD,
      },
    });
    handle.id = added.item.id;

    const [bot] = assembled.storage.bots.list(BOOTSTRAP_USER_ID);
    if (!bot) throw new Error("no default bot");
    assembled.storage.bots.update(BOOTSTRAP_USER_ID, bot.id, {
      tools: ["browser", VAULT_SIGN_IN_TOOL],
      // A browser can't run in a confined bot's sandbox; the owner's bot has full access.
      sandbox: { mode: "host" },
    });
    // The browser call runs without a card (the owner's YOLO device); the sign-in always
    // asks, in every mode, so the owner approves it below.
    await client.deviceSetPolicy({
      deviceId: device.deviceId,
      policy: approvalPolicy("yolo"),
    });

    // ── Chat: the bot opens the page in the box, then signs in there ─────────────────
    const sent = await client.chatSend({
      botId: bot.id,
      text: "sign in to the fixture site in the desktop box",
    });
    const approval = await eventually(
      () => selectPendingApprovals(client.store.getState())[0],
      120_000,
      "the sign-in card",
    );
    expect(approval.tool).toBe(VAULT_SIGN_IN_TOOL);
    expect(approval.summary).toContain("in the desktop box");
    expect(JSON.stringify(approval)).not.toContain(LOGIN_PASSWORD);
    const answered = await client.approvalRespond({
      approvalId: approval.id,
      decision: "approve",
      argsHash: approval.argsHash,
      scope: "once",
    });
    expect(answered.status).toBe("approved");
    const run = await eventually(
      () => {
        const r = client.store.getState().runs[sent.runId];
        return r &&
          (r.status === "succeeded" ||
            r.status === "failed" ||
            r.status === "cancelled")
          ? r
          : undefined;
      },
      120_000,
      "the run to finish",
    );
    const steps = assembled.storage.traceSteps.listForRun(
      BOOTSTRAP_USER_ID,
      sent.runId,
    );
    const results = JSON.stringify(steps);
    if (run.status !== "succeeded") console.error("RD-04 trace", results);
    expect(run.status).toBe("succeeded");
    // The navigate landed in the box's browser; the fill reported fields and the site.
    expect(results).toContain("RD-04 fixture login");
    const outputs = steps.flatMap((step) =>
      step.kind === "tool_result" ? [step.output] : [],
    );
    const signedIn = outputs
      .filter((output) => output.startsWith("{"))
      .map((output) => JSON.parse(output) as { filled?: string[] })
      .find((output) => output.filled !== undefined);
    expect(signedIn).toMatchObject({
      filled: ["username", "password"],
      origin: `https://${SITE}`,
    });
    expect(results).not.toContain(LOGIN_PASSWORD);

    // The form really was posted from the box's browser with the vault's values.
    const posted = podman([
      "exec",
      container,
      "cat",
      "/tmp/rd04/posted",
    ]).stdout;
    expect(posted).toContain(`username=${encodeURIComponent(LOGIN_USER)}`);
    expect(posted).toContain(`password=${encodeURIComponent(LOGIN_PASSWORD)}`);

    // ── The box's own screen shows the same page ─────────────────────────────────────
    const title = await eventually(
      () => {
        const name = podman([
          "exec",
          container,
          "env",
          "DISPLAY=:1",
          "xdotool",
          "getactivewindow",
          "getwindowname",
        ]).stdout;
        return name.includes("RD-04 signed in") ? name : undefined;
      },
      20_000,
      "the box's active window to be the bot's page",
    );
    expect(title).toContain("Chromium");
    const shotPath = "/tmp/rd04/screen.png";
    expect(podman(screenshotArgv(boxId, shotPath, ":1")).code).toBe(0);
    const png = podman(["exec", container, "cat", shotPath]).bytes;
    mkdirSync(PROOF_DIR, { recursive: true });
    writeFileSync(PROOF_PNG, png);
    // The fixture page is solid magenta: a desktop showing it is mostly that colour.
    expect(magentaShare(png)).toBeGreaterThan(0.3);

    // The bot's browser outlives its calls: it is still on the desktop for the person.
    expect(
      podman([
        "exec",
        container,
        "pgrep",
        "-f",
        "user-data-dir=/config/.config/bokybot-browser",
      ]).code,
    ).toBe(0);

    await client.desktopDelete(device.deviceId, boxId);
  }, 300_000);
});
