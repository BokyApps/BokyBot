/**
 * RD-03: the desktop box through a real Hub, end to end — the way a person uses it.
 *
 * One real Hub (the assembled one, as `main.ts` runs it), one real node with the desktop
 * extension, a real podman container from the pinned image, and headless Chromium opening
 * `/desktop/<box>/` through a TLS proxy on a public-looking name — the Traefik in front of
 * the real Hub. The test is gated: it skips unless `BOKY_LIVE_DESKTOP=1`, podman (or
 * Docker) exists, the pinned image is present, Chromium can launch and `openssl` can make
 * the proxy's certificate. `bun test` in the normal gate therefore skips it.
 *
 * What it proves, and why each step is here:
 * - the Hub names its page origin with `desktop.start`, and the container really runs with
 *   that origin in `SELKIES_ALLOWED_ORIGINS` (RD-03's bug: the loopback address behind a
 *   proxy is not the browser's origin, and Selkies refuses the page's own Origin);
 * - the browser mints the box's cookie through the real `POST /desktop/session`, with a
 *   non-loopback-looking host (`hub.test` mapped to 127.0.0.1), so a cookie path or
 *   SameSite mistake through a proxy shows up here;
 * - Selkies' page and its WebSocket load through the Hub's tunnel, and frames arrive;
 * - a click and typed keys reach the box's X server (pointer position and a typed file).
 *
 * Run it on the machine with podman and the image:
 *
 *     BOKY_LIVE_DESKTOP=1 bun test tests/e2e/desktop-live.test.ts
 *
 * The screenshot goes to `.proof/desktop-live.png` (gitignored). Every container, volume
 * and network the run creates is removed; the pinned image is kept.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  ensureDefaultBot,
  startHub,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  detectRuntime,
  joinHub,
  Node,
  registerDesktopBox,
} from "@bokybot/node";
import {
  DESKTOP_IMAGE,
  type DesktopBoxId,
  type DeviceInfo,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

/** The browser's name for the Hub: not loopback, so a proxy's origin is in play (RD-03). */
const PAGE_HOST = "hub.test";
const PASSWORD = "correct horse battery staple";
const MARKER = "rd03-typed-ok";
const PROOF_DIR = join(import.meta.dir, "..", "..", ".proof");
const PROOF_PNG = join(PROOF_DIR, "desktop-live.png");
const DEBUG_PNG = join(PROOF_DIR, "desktop-live-debug.png");

/** The runtime this machine has, or null. */
const runtime = (() => {
  try {
    return detectRuntime((command) => Bun.which(command) ?? undefined);
  } catch {
    return null;
  }
})();

/** The pinned image, already pulled. The test never pulls 3.75 GB. */
const imagePresent = (() => {
  if (runtime === null) return false;
  try {
    const result = Bun.spawnSync(
      [runtime.bin, "image", "exists", DESKTOP_IMAGE],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    return result.exitCode === 0;
  } catch {
    return false;
  }
})();

/**
 * The slice of Playwright this file uses. Playwright is a dependency of `packages/node`
 * (its browser tests), not of `tests/e2e`, so it is loaded by path rather than added to
 * the lockfile; the local types keep the file type-checking without the package.
 */
interface PlaywrightBrowser {
  newContext(options: {
    viewport: { width: number; height: number };
    ignoreHTTPSErrors?: boolean;
  }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}
interface PlaywrightCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict";
}
interface PlaywrightContext {
  addCookies(cookies: PlaywrightCookie[]): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}
interface PlaywrightSocket {
  on(
    event: "framereceived",
    handler: (frame: { payload: string | Uint8Array }) => void,
  ): void;
  on(
    event: "framesent",
    handler: (frame: { payload: string | Uint8Array }) => void,
  ): void;
}
interface PlaywrightPage {
  on(event: "console", handler: (message: { text(): string }) => void): void;
  on(event: "websocket", handler: (socket: PlaywrightSocket) => void): void;
  on(
    event: "requestfailed",
    handler: (request: {
      url(): string;
      failure(): { errorText: string } | null;
    }) => void,
  ): void;
  on(
    event: "response",
    handler: (response: { status(): number; url(): string }) => void,
  ): void;
  goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded"; timeout?: number },
  ): Promise<unknown>;
  evaluate<T, A>(fn: (arg: A) => Promise<T>, arg: A): Promise<T>;
  evaluate<T>(fn: () => T): Promise<T>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  mouse: {
    move(x: number, y: number): Promise<void>;
    click(x: number, y: number): Promise<void>;
  };
  keyboard: {
    type(text: string): Promise<void>;
    press(key: string): Promise<void>;
  };
  screenshot(options: { path: string }): Promise<Uint8Array>;
}
interface PlaywrightModule {
  chromium: {
    launch(options: {
      headless?: boolean;
      args?: string[];
    }): Promise<PlaywrightBrowser>;
  };
}

/**
 * Loads the node's Playwright copy. `PLAYWRIGHT_MODULE` overrides it (a host that has its
 * own install); null when neither can be loaded, so the test skips.
 */
async function loadPlaywright(): Promise<PlaywrightModule | null> {
  const specifier =
    process.env.PLAYWRIGHT_MODULE ??
    "../../packages/node/node_modules/playwright";
  try {
    return (await import(specifier)) as PlaywrightModule;
  } catch {
    return null;
  }
}

const playwright = await loadPlaywright();

const browserPresent = await (async () => {
  if (process.env.BOKY_LIVE_DESKTOP !== "1" || playwright === null)
    return false;
  try {
    const browser = await playwright.chromium.launch({ headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
})();

const live =
  process.env.BOKY_LIVE_DESKTOP === "1" &&
  runtime !== null &&
  imagePresent &&
  browserPresent &&
  Bun.which("openssl") !== null;

const cleanup: (() => Promise<void> | void)[] = [];

afterAll(async () => {
  for (const step of cleanup.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      // One failed step must not strand the container or the temp dirs.
      console.error("RD-03 live cleanup step failed", error);
    }
  }
  // A previous interrupted run must not leave a box whose origin confuses this one.
  removeStaleTestBoxes();
});

/**
 * Removes containers a previous run of this test left behind, and only those: a box is
 * this test's when its Selkies origin is the test's own host name. Sarel's real box (if
 * any) is never touched.
 */
function removeStaleTestBoxes(): void {
  const names = podman(
    "ps",
    "-a",
    "--filter",
    "label=bokybot.managed=1",
    "--format",
    "{{.Names}}",
  )
    .stdout.split("\n")
    .filter((name) => name !== "");
  for (const name of names) {
    const env = podman("inspect", name, "--format", "{{json .Config.Env}}");
    if (
      !env.stdout.includes(`SELKIES_ALLOWED_ORIGINS=http://${PAGE_HOST}:`) &&
      !env.stdout.includes(`SELKIES_ALLOWED_ORIGINS=https://${PAGE_HOST}:`)
    ) {
      continue;
    }
    console.error(
      `RD-03 live: removing a box left by an earlier run (${name})`,
    );
    podman("rm", "-f", name);
    podman("volume", "rm", name);
    podman("network", "rm", name);
  }
}

/** A free loopback port, read from a listener that is closed at once. */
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

async function eventually<T>(
  read: () => Promise<T | undefined>,
  ms: number,
  label: string,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(500);
  }
}

/** Runs podman for a check or a cleanup; never throws. */
function podman(...args: string[]) {
  if (runtime === null) return { code: 1, stdout: "", stderr: "" };
  const result = Bun.spawnSync([runtime.bin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? 1,
    stdout: Buffer.from(result.stdout).toString("utf8").trim(),
    stderr: Buffer.from(result.stderr).toString("utf8").trim(),
  };
}

function cookieOf(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

interface TestTlsProxy {
  /** `https://hub.test:<port>`, the origin the browser uses for every request. */
  origin: string;
  stop(): void;
}

interface ProxySocket {
  data: {
    path: string;
    queued: Array<string | Uint8Array>;
    /** The handshake headers the Hub checks (`cookie`, `origin`), as Traefik passes them. */
    headers: Record<string, string>;
    up?: WebSocket;
  };
}

/**
 * RD-03: a stand-in for the TLS terminator in front of the Hub (Traefik on the real
 * machine), so the browser's origin is `https://hub.test:<port>` and a secure context.
 * HTTP and WebSocket bytes are passed through; the Hub itself stays on plain loopback.
 */
function startTlsProxy(
  hubPort: number,
  cert: string,
  key: string,
): TestTlsProxy {
  const upstream = `127.0.0.1:${hubPort}`;
  const server = Bun.serve<ProxySocket["data"]>({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        // A real proxy forwards the handshake's own headers. The Hub checks the desktop
        // cookie and the page's Origin on them, so both must reach it.
        const headers: Record<string, string> = {};
        const cookie = request.headers.get("cookie");
        const origin = request.headers.get("origin");
        if (cookie !== null) headers.cookie = cookie;
        if (origin !== null) headers.origin = origin;
        const ok = srv.upgrade(request, {
          data: { path: url.pathname + url.search, queued: [], headers },
        });
        return ok ? undefined : new Response("upgrade failed", { status: 400 });
      }
      const headers = new Headers(request.headers);
      headers.set("host", upstream);
      const response = await fetch(
        `http://${upstream}${url.pathname}${url.search}`,
        {
          method: request.method,
          headers,
          body: request.body,
          redirect: "manual",
        },
      );
      const out = new Headers(response.headers);
      // Bun's fetch decodes a compressed body; the Hub's own content-length and
      // content-encoding describe the compressed bytes it sent.
      out.delete("content-encoding");
      out.delete("content-length");
      out.delete("transfer-encoding");
      out.delete("set-cookie");
      for (const cookie of response.headers.getSetCookie()) {
        out.append("set-cookie", cookie);
      }
      return new Response(response.body, {
        status: response.status,
        headers: out,
      });
    },
    websocket: {
      open(ws) {
        const up = new WebSocket(`ws://${upstream}${ws.data.path}`, {
          headers: ws.data.headers,
        } as unknown as string[]);
        up.binaryType = "arraybuffer";
        ws.data.up = up;
        up.onopen = () => {
          for (const frame of ws.data.queued) up.send(frame);
          ws.data.queued = [];
        };
        up.onmessage = (event) => {
          ws.send(
            typeof event.data === "string"
              ? event.data
              : new Uint8Array(event.data as ArrayBuffer),
          );
        };
        up.onclose = () => ws.close();
        up.onerror = () => ws.close();
      },
      message(ws, message) {
        const up = ws.data.up;
        if (up?.readyState === WebSocket.OPEN) {
          up.send(message as string | Uint8Array);
        } else {
          ws.data.queued.push(message as string | Uint8Array);
        }
      },
      close(ws) {
        ws.data.up?.close();
      },
    },
  });
  const port = server.port;
  if (port === undefined) throw new Error("the TLS proxy got no port");
  return {
    origin: `https://${PAGE_HOST}:${port}`,
    stop: () => server.stop(true),
  };
}

/** A self-signed certificate for `hub.test`, made once per run. */
function testCertificate(dir: string): { cert: string; key: string } {
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  const result = Bun.spawnSync(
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
      `/CN=${PAGE_HOST}`,
      "-addext",
      `subjectAltName=DNS:${PAGE_HOST}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error("openssl could not make the test's certificate");
  }
  return { cert, key };
}

describe.skipIf(!live)(
  "RD-03: a desktop box through a real Hub and browser",
  () => {
    test("starts from Devices, streams through the proxy origin, and takes a click and typed keys", async () => {
      if (runtime === null) return;
      const dataDir = mkdtempSync(join(tmpdir(), "boky-rd03-hub-"));
      const home = mkdtempSync(join(tmpdir(), "boky-rd03-node-"));
      cleanup.push(() => {
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      });

      const port = freePort();
      const tlsDir = mkdtempSync(join(tmpdir(), "boky-rd03-tls-"));
      cleanup.push(() => rmSync(tlsDir, { recursive: true, force: true }));
      const { cert, key } = testCertificate(tlsDir);
      // RD-03: the real Hub is reached through a TLS terminator on a public name; the test
      // mirrors that with a self-signed certificate and a tiny proxy, so the browser's
      // origin (and secure context) is what production has.
      const proxy = startTlsProxy(port, cert, key);
      cleanup.push(() => proxy.stop());
      const pageOrigin = proxy.origin;
      const logger = createLogger({
        // Debug is on for this gated run: a broken tunnel is why the test failed.
        level: "debug",
        sink: (line) => {
          if (line.includes('"level":"debug"') && !line.includes("desktop")) {
            return;
          }
          process.stdout.write(`${line}\n`);
        },
      });
      // The operator's public URL is the only origin a browser may use. The Hub is bound to
      // loopback, as it is behind Traefik on the real machine; the browser reaches it as
      // hub.test, so anything that hard-codes 127.0.0.1 fails.
      const config = testConfig({
        dataDir,
        port,
        allowedOrigins: [pageOrigin],
        tlsTerminatedUpstream: true,
      });
      const assembled = await assembleHub(config, { logger, judge: null });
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

      // ── Claim the Hub, so a browser session can mint the box's cookie ──────────────
      const claimed = await fetch(`http://127.0.0.1:${port}/api/setup/admin`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
        },
        body: JSON.stringify({ username: "sarel", password: PASSWORD }),
      });
      expect(claimed.status).toBe(201);
      const sessionCookie = cookieOf(claimed);
      expect(sessionCookie.length).toBeGreaterThan(10);

      // ── Pair a real node and start it with the desktop extension ──────────────────
      const info: DeviceInfo = {
        ...fixtures.vmInfo,
        hostname: "desktop-live",
        homeDir: home,
      };
      let printed = "";
      const joining = joinHub({
        hub: `http://127.0.0.1:${port}`,
        name: "Live desktop node",
        deviceInfo: () => info,
        out: (text) => {
          printed += text;
        },
        sleep: () => Bun.sleep(100),
      });
      const userCode = await eventually(
        async () =>
          /code ([A-Z]{4}-[A-Z]{4})\./.exec(printed)?.[1] ?? undefined,
        10_000,
        "the join prompt",
      );
      const checkCode = await eventually(
        async () =>
          /check code[^\n]*\n\n {2}([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(
            printed,
          )?.[1] ?? undefined,
        10_000,
        "the check code",
      );
      const client = new HubClient({
        url: `ws://127.0.0.1:${port}/ws/client`,
        session: true,
        cache: false,
        webSocket: (url: string) =>
          new WebSocket(url, {
            headers: { cookie: sessionCookie, Origin: pageOrigin },
          } as unknown as string[]) as unknown as WebSocket,
      });
      cleanup.push(() => client.close());
      await client.connect();
      const approved = await client.deviceApprove({ userCode, checkCode });
      const joined = await joining;
      expect(approved.deviceId).toBe(joined.certificate.deviceId);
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
      registerDesktopBox(node, { logger });
      node.start();
      cleanup.push(() => node.stop());
      await node.whenReady(10_000);

      // ── Start the box through the client method, as Settings does ─────────────────
      removeStaleTestBoxes();
      const listed = await client.desktopList(device.deviceId);
      expect(listed.desktop.online).toBe(true);
      expect(listed.desktop.runtime).toBe(runtime.kind);
      // A node with the desktop extension is not "unsupported".
      expect(listed.desktop.supported).toBeUndefined();
      const before = new Set(listed.desktop.boxes.map((b) => b.id));
      const started = await client.desktopStart(device.deviceId);
      // The answer appends the box this call created; a box another run left behind must
      // never be the one this test opens and inspects.
      const box = started.desktop.boxes.find((b) => !before.has(b.id));
      expect(box?.state).toBe("running");
      if (!box) throw new Error("the start returned no new box");
      const boxId = box.id as DesktopBoxId;
      const container = `bokybot-desktop-${boxId.slice(4)}`;
      cleanup.push(() => {
        podman("rm", "-f", container);
        podman("volume", "rm", container);
        podman("network", "rm", container);
      });

      // The container the runtime really runs names the browser's page origin, not the
      // loopback address the node dials.
      const env = podman(
        "inspect",
        container,
        "--format",
        "{{json .Config.Env}}",
      );
      expect(env.code).toBe(0);
      expect(env.stdout).toContain(`SELKIES_ALLOWED_ORIGINS=${pageOrigin}`);

      // ── Open it in headless Chromium, on the Hub's page origin ────────────────────
      if (playwright === null) return;
      const browser = await playwright.chromium.launch({
        headless: true,
        args: [`--host-resolver-rules=MAP ${PAGE_HOST} 127.0.0.1`],
      });
      cleanup.push(() => browser.close());
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        // The test proxy's certificate is self-signed; the browser still treats the origin
        // as https and a secure context, as a real deployment with a valid certificate does.
        ignoreHTTPSErrors: true,
      });
      cleanup.push(() => context.close());
      const [sessionName = "", sessionValue = ""] = sessionCookie.split("=");
      await context.addCookies([
        {
          name: sessionName,
          value: sessionValue,
          domain: PAGE_HOST,
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: "Strict",
        },
      ]);
      const page = await context.newPage();
      const consoleLines: string[] = [];
      const failed: string[] = [];
      const badResponses: string[] = [];
      page.on("console", (message) => consoleLines.push(message.text()));
      page.on("requestfailed", (request) =>
        failed.push(`${request.url()} ${request.failure()?.errorText ?? ""}`),
      );
      page.on("response", (response) => {
        if (response.status() >= 400) {
          badResponses.push(`${response.status()} ${response.url()}`);
        }
      });
      let framesReceived = 0;
      let frameBytes = 0;
      let framesSent = 0;
      page.on("websocket", (socket) => {
        socket.on("framereceived", (frame) => {
          framesReceived += 1;
          frameBytes +=
            typeof frame.payload === "string"
              ? frame.payload.length
              : frame.payload.byteLength;
        });
        socket.on("framesent", () => {
          framesSent += 1;
        });
      });

      // The real mint route, from a page on the Hub's own origin: the cookie must come back
      // scoped to /desktop/<box>/, or the tunnel's own requests arrive 401.
      await page.goto(`${pageOrigin}/`, {
        waitUntil: "domcontentloaded",
      });
      const minted = await page.evaluate(
        async (body) => {
          const response = await fetch("/desktop/session", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return { status: response.status, text: await response.text() };
        },
        { deviceId: device.deviceId, boxId },
      );
      expect(minted.status).toBe(200);
      const path = (JSON.parse(minted.text) as { path: string }).path;
      expect(path).toBe(`/desktop/${boxId}/`);

      await page.goto(`${pageOrigin}${path}`, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      // Selkies draws only after the stream's WebSocket is open and the server has sent
      // frames; a blank page or a 403 from its Origin check never gets here.
      try {
        await eventually(
          async () => (framesReceived > 5 ? true : undefined),
          90_000,
          "Selkies frames through the Hub",
        );
      } catch (error) {
        // A gated live test must say what the browser saw when it fails.
        mkdirProof();
        await page.screenshot({ path: DEBUG_PNG }).catch(() => undefined);
        console.error("RD-03 live failure diagnostics", {
          url: page.url(),
          title: await page.title().catch(() => ""),
          html: (await page.content().catch(() => "")).slice(0, 800),
          console: consoleLines.slice(0, 30),
          failed: failed.slice(0, 20),
          badResponses: badResponses.slice(0, 20),
          framesReceived,
          framesSent,
          container: podman(
            "ps",
            "-a",
            "--filter",
            `name=${container}`,
            "--format",
            "{{.Status}}",
          ).stdout,
          port: podman("port", container, "3000").stdout,
          logs: `${podman("logs", container).stdout}\n${
            podman("logs", container).stderr
          }`.slice(-2000),
          nginx:
            `${podman("exec", container, "sh", "-c", "tail -30 /config/log/nginx/error.log 2>&1").stdout}\n${
              podman(
                "exec",
                container,
                "sh",
                "-c",
                "tail -30 /config/log/nginx/error.log 2>&1",
              ).stderr
            }`.slice(-2000),
          processes: podman(
            "exec",
            container,
            "sh",
            "-c",
            "ps -ef | grep -E 'selkies|python|nginx' | grep -v grep | head -20",
          ).stdout,
        });
        throw error;
      }
      expect(frameBytes).toBeGreaterThan(10_000);

      // Let the first draw settle, then keep the proof a person can look at.
      await Bun.sleep(1_500);
      mkdirProof();
      const shot = await page.screenshot({ path: PROOF_PNG });
      // A 1280×800 blank page compresses to a few kilobytes; a desktop with a panel, icons
      // and a window is far larger. The frames above are the real assertion; this is the
      // "not blank" one the card asks for.
      expect(shot.byteLength).toBeGreaterThan(20_000);

      // ── A click reaches the box's X server ───────────────────────────────────────
      // The box may size its screen to the client or keep its own resolution, so the
      // expected X point is the click scaled into the box's screen.
      const geometry = podman(
        "exec",
        container,
        "env",
        "DISPLAY=:1",
        "xdotool",
        "getdisplaygeometry",
      )
        .stdout.split(/\s+/)
        .map(Number);
      const screenWidth = geometry[0] ?? 1280;
      const screenHeight = geometry[1] ?? 800;
      const expected = {
        x: Math.round((300 * screenWidth) / 1280),
        y: Math.round((300 * screenHeight) / 800),
      };
      await page.mouse.move(300, 300);
      await page.mouse.click(300, 300);
      const pointer = await eventually(
        async () => {
          const at = podman(
            "exec",
            container,
            "env",
            "DISPLAY=:1",
            "xdotool",
            "getmouselocation",
            "--shell",
          );
          const x = /X=(\d+)/.exec(at.stdout)?.[1];
          const y = /Y=(\d+)/.exec(at.stdout)?.[1];
          return x !== undefined && y !== undefined
            ? { x: Number(x), y: Number(y) }
            : undefined;
        },
        20_000,
        "the pointer inside the box",
      );
      expect(Math.abs(pointer.x - expected.x)).toBeLessThan(60);
      expect(Math.abs(pointer.y - expected.y)).toBeLessThan(60);

      // ── Typed keys reach the box's X server ─────────────────────────────────────
      // A terminal is opened inside the box that writes its stdin to a file. The keys go
      // through the browser's keyboard to Selkies to X, so the file contents are the proof
      // the whole input path works. The window is focused through X explicitly, and the
      // whole step is retried once: a window manager may put another window on top.
      const windowId = async (): Promise<string | undefined> => {
        const found = podman(
          "exec",
          container,
          "env",
          "DISPLAY=:1",
          "sh",
          "-c",
          "xdotool search --onlyvisible --class '[Xx]fce4-terminal' | tail -1",
        );
        return found.stdout === "" ? undefined : found.stdout;
      };
      const openTerminal = (): void => {
        podman("exec", container, "rm", "-f", `/tmp/${MARKER}.txt`);
        podman(
          "exec",
          "-d",
          container,
          "env",
          "DISPLAY=:1",
          "xfce4-terminal",
          "--disable-server",
          "-x",
          "sh",
          "-c",
          `cat > /tmp/${MARKER}.txt`,
        );
      };
      const typeInto = async (): Promise<string | undefined> => {
        await eventually(windowId, 20_000, "a terminal window in the box");
        podman(
          "exec",
          container,
          "env",
          "DISPLAY=:1",
          "sh",
          "-c",
          `id=$(xdotool search --onlyvisible --class '[Xx]fce4-terminal' | tail -1) && xdotool windowactivate --sync "$id"`,
        );
        // Also click into it: the window is centred, so the page's middle is inside it.
        await page.mouse.click(640, 400);
        await page.keyboard.type(MARKER);
        // Playwright's key name, not X11's "Return"; Selkies maps it to the X key.
        await page.keyboard.press("Enter");
        return eventually(
          async () => {
            const read = podman("exec", container, "cat", `/tmp/${MARKER}.txt`);
            return read.stdout.includes(MARKER) ? read.stdout : undefined;
          },
          15_000,
          "the typed text to reach the box",
        ).catch(() => undefined);
      };
      openTerminal();
      let typed = await typeInto();
      if (typed === undefined) {
        podman("exec", container, "pkill", "-f", "xfce4-terminal");
        await Bun.sleep(500);
        openTerminal();
        typed = await typeInto();
      }
      expect(typed).toContain(MARKER);
      // Input went browser → Hub → node → box over the same WebSocket as the frames.
      expect(framesSent).toBeGreaterThan(0);
      expect(consoleLines.join("\n")).not.toContain("403");

      // ── Stop and delete through the client methods, as Settings does ─────────────
      const stopped = await client.desktopStop(device.deviceId, boxId);
      expect(stopped.desktop.boxes[0]?.state).toBe("stopped");
      const deleted = await client.desktopDelete(device.deviceId, boxId);
      expect(deleted.desktop.boxes).toEqual([]);
      expect(
        podman(
          "ps",
          "-a",
          "--filter",
          `name=${container}`,
          "--format",
          "{{.Names}}",
        ).stdout,
      ).toBe("");
      expect(
        podman(
          "volume",
          "ls",
          "--filter",
          `name=${container}`,
          "--format",
          "{{.Name}}",
        ).stdout,
      ).toBe("");
      expect(
        podman(
          "network",
          "ls",
          "--filter",
          `name=${container}`,
          "--format",
          "{{.Name}}",
        ).stdout,
      ).toBe("");
    }, 300_000);
  },
);

function mkdirProof(): void {
  // `.proof/` is gitignored and may not exist on a fresh checkout.
  mkdirSync(PROOF_DIR, { recursive: true });
}
