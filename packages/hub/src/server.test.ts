import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ClientToHub,
  ErrorCode,
  encodeError,
  encodeRequest,
  encodeResult,
  HubToClient,
  HubToNode,
  LIMITS,
  NodeToHub,
  PROTOCOL_VERSION,
  parseResult,
  RpcError,
} from "@bokybot/protocol";
import {
  type ConfigOverrides,
  errorCode,
  makeTestUi,
  rawGet,
  rawHttp,
  rawUpgrade,
  startTestHub,
  TEST_DEVICE,
  TEST_TOKEN,
  TestSocket,
  type TestUi,
  testConfig,
  UI_INDEX,
} from "../testing/testing.ts";
import { ConfigError, loadConfig } from "./config.ts";
import type { NodeConnection } from "./connection.ts";
import { type ConnectionHandler, composeHandlers } from "./handler.ts";
import { createLogger } from "./log.ts";
import { type HubServer, startHub } from "./server.ts";
import { createUiServer } from "./static.ts";

let ui: TestUi;
beforeAll(() => {
  ui = makeTestUi();
});
afterAll(() => ui.cleanup());

const running: HubServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((h) => h.stop()));
});

async function start(
  overrides: ConfigOverrides = {},
  deps: Parameters<typeof startHub>[1] = {},
): Promise<HubServer> {
  const hub = await startTestHub({ uiDir: ui.uiDir, ...overrides }, deps);
  running.push(hub);
  return hub;
}

const wsUrl = (hub: HubServer, role: "client" | "node") =>
  `ws://127.0.0.1:${hub.port}/ws/${role}`;

/** Resolves true if the connect attempt is refused (the upgrade never happens). */
const refused = (url: string, origin?: string) =>
  TestSocket.connect(url, origin === undefined ? {} : { origin }).then(
    (s) => {
      s.close();
      return false;
    },
    () => true,
  );

/**
 * Whether this host can bind an address at all.
 *
 * The bind-address test below runs over three loopback addresses, and they are not equivalent
 * across platforms: Linux routes all of 127.0.0.0/8 to loopback, while macOS gives lo0 only
 * 127.0.0.1, so 127.0.0.2 cannot be bound there. Probing asks the host instead of guessing from
 * an errno (Bun reports that macOS failure as EADDRINUSE, not EADDRNOTAVAIL). Found by the D-01
 * matrix, which is the only reason anyone knew.
 */
function bindable(host: string): boolean {
  try {
    const probe = Bun.serve({
      hostname: host,
      port: 0,
      fetch: () => new Response(""),
    });
    probe.stop(true);
    return true;
  } catch {
    return false;
  }
}

// ── HTTP ────────────────────────────────────────────────────────────────────────

describe("http: healthz and headers", () => {
  test("GET /healthz is a minimal ok", async () => {
    const hub = await start();
    const res = await fetch(`${hub.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("security headers are on every kind of response, and there is no server banner", async () => {
    const hub = await start();
    const responses = await Promise.all([
      fetch(`${hub.url}/healthz`),
      fetch(`${hub.url}/`),
      fetch(`${hub.url}/assets/app-abc123.js`),
      fetch(`${hub.url}/assets/missing.js`),
      fetch(`${hub.url}/api/nothing`),
      fetch(`${hub.url}/ws/client`),
      fetch(`${hub.url}/healthz`, { method: "POST", body: "x" }),
    ]);
    for (const res of responses) {
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      // SEC-11: the full policy, pinned exactly so a loosened directive is a visible diff.
      expect(res.headers.get("content-security-policy")).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      );
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cross-origin-embedder-policy")).toBe(
        "require-corp",
      );
      expect(res.headers.get("cross-origin-resource-policy")).toBe(
        "same-origin",
      );
      expect(res.headers.get("permissions-policy")).toContain("camera=()");
      expect(res.headers.get("server")).toBeNull();
      expect(res.headers.get("x-powered-by")).toBeNull();
    }
  });

  test("an error inside a handler is a generic 500 with no stack or paths", async () => {
    const hub = await start(
      {},
      {
        routes: (app) =>
          app.get("/boom", () => {
            throw new Error("secret detail /etc/hub/key.pem");
          }),
      },
    );
    const res = await fetch(`${hub.url}/boom`);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("secret detail");
    expect(text).not.toContain("key.pem");
    expect(JSON.parse(text)).toEqual({ error: "internal_error" });
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    );
  });

  test("a route can't loosen the CSP or drop a security header (SEC-11 review L-4)", async () => {
    const hub = await start(
      {},
      {
        routes: (app) =>
          app.get("/loose", (c) => {
            c.header("content-security-policy", "default-src *");
            c.header("x-frame-options", "ALLOWALL");
            return c.text("hi");
          }),
      },
    );
    const res = await fetch(`${hub.url}/loose`);
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    );
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  test("desktop routes preserve strict sandbox CSP on SVGs and downloads while serving desktop CSP on HTML", async () => {
    const hub = await start(
      {},
      {
        routes: (app) => {
          app.get("/desktop/session/icon.svg", (c) => {
            c.header("content-type", "image/svg+xml");
            c.header("content-security-policy", "sandbox");
            return c.body("<svg/>");
          });
          app.get("/desktop/session/report.bin", (c) => {
            c.header(
              "content-disposition",
              'attachment; filename="report.bin"',
            );
            c.header("content-security-policy", "sandbox; default-src 'none'");
            return c.body("data");
          });
          app.get("/desktop/session/index.html", (c) =>
            c.html("<html><body>desktop</body></html>"),
          );
        },
      },
    );

    const svg = await fetch(`${hub.url}/desktop/session/icon.svg`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-security-policy")).toBe("sandbox");

    const dl = await fetch(`${hub.url}/desktop/session/report.bin`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'",
    );

    const html = await fetch(`${hub.url}/desktop/session/index.html`);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toContain(
      "'wasm-unsafe-eval'",
    );
    expect(html.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  test("malformed or empty Content-Length is rejected with 400 Bad Request", async () => {
    const hub = await start({ maxBodyBytes: 1024 });
    for (const badCl of ["", "   ", "abc", "-5", "12.5", "10, 10", "1e3"]) {
      const raw = await rawHttp(
        hub.port,
        `POST /healthz HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\nContent-Length: ${badCl}\r\nConnection: close\r\n\r\n`,
      );
      expect(raw.status).toBe(400);
    }
  });

  test("a request body over the cap is refused with 413", async () => {
    const hub = await start({ maxBodyBytes: 1024 });
    const res = await fetch(`${hub.url}/healthz`, {
      method: "POST",
      body: "a".repeat(4096),
    });
    expect(res.status).toBe(413);
    // Declared length alone is enough: the Hub never reads the body.
    const raw = await rawHttp(
      hub.port,
      `POST /healthz HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\nContent-Length: 99999999\r\nConnection: close\r\n\r\n`,
    );
    expect(raw.status).toBe(413);
  });

  test("OB-47: only /api/uploads may carry more than the ordinary body cap", async () => {
    const hub = await start(
      { maxBodyBytes: 1024, uploadMaxBytes: 4 * 1024 * 1024 },
      {
        routes: (app) => {
          app.post("/api/uploads", (c) => c.text("ok"));
        },
      },
    );
    const upload = await fetch(`${hub.url}/api/uploads`, {
      method: "POST",
      body: "a".repeat(2048),
    });
    expect(upload.status).toBe(200);
    const other = await fetch(`${hub.url}/healthz`, {
      method: "POST",
      body: "a".repeat(2048),
    });
    expect(other.status).toBe(413);
  });

  test("non-GET methods on the UI are 405", async () => {
    const hub = await start();
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${hub.url}/`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
  });
});

describe("http: static UI", () => {
  test("serves index.html at / and never lets it be cached", async () => {
    const hub = await start();
    for (const path of ["/", "/index.html"]) {
      const res = await fetch(`${hub.url}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe(UI_INDEX);
    }
  });

  test("assets get the right content type, and hashed assets cache for a year", async () => {
    const hub = await start();
    const js = await fetch(`${hub.url}/assets/app-abc123.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(js.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await js.text()).toBe("console.log('app');");

    const css = await fetch(`${hub.url}/assets/app-abc123.css`);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");

    const svg = await fetch(`${hub.url}/favicon.svg`);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    expect(svg.headers.get("cache-control")).toBe("no-cache");
  });

  test("an encoded name for a real file still works", async () => {
    const hub = await start();
    const res = await fetch(`${hub.url}/assets/app%2Dabc123.js`);
    expect(res.status).toBe(200);
  });

  test("client-side routes fall back to index.html", async () => {
    const hub = await start();
    for (const path of [
      "/chat",
      "/chat/cnv_abc123",
      "/settings/devices/",
      "/a/b/c",
    ]) {
      const res = await fetch(`${hub.url}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe(UI_INDEX);
    }
  });

  test("a missing asset, API or socket path is a 404, never the app", async () => {
    const hub = await start();
    for (const path of [
      "/assets/missing.js",
      "/assets/",
      "/assets/nope/deeper",
      "/robots.txt",
      "/some/file.png",
      "/api",
      "/api/anything",
      "/ws",
      "/ws/other",
    ]) {
      const res = await fetch(`${hub.url}${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("test ui");
    }
  });

  test("HEAD returns headers and no body", async () => {
    const hub = await start();
    const res = await fetch(`${hub.url}/assets/app-abc123.js`, {
      method: "HEAD",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(await res.text()).toBe("");
  });

  test("a hub without a built UI says so and keeps serving /healthz", async () => {
    const hub = await start({ uiDir: `${ui.outerDir}/does-not-exist` });
    const res = await fetch(`${hub.url}/`);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(ui.outerDir);
    expect((await fetch(`${hub.url}/healthz`)).status).toBe(200);
  });
});

describe("abuse: static path traversal", () => {
  const attempts = [
    "/../secret.txt",
    "/../../etc/passwd",
    "/%2e%2e/secret.txt",
    "/%2E%2E/secret.txt",
    "/%2e%2e%2fsecret.txt",
    "/..%2fsecret.txt",
    "/..%2Fsecret.txt",
    "/assets/..%2f..%2fsecret.txt",
    "/assets/%2e%2e/%2e%2e/secret.txt",
    "/assets/../../secret.txt",
    "/.%2e/secret.txt",
    "/%2e./secret.txt",
    "/....//secret.txt",
    "/%252e%252e/secret.txt",
    "/%252e%252e%252fsecret.txt",
    "/..\\secret.txt",
    "/..%5csecret.txt",
    "/%5c..%5csecret.txt",
    "/assets/%5c..%5c..%5csecret.txt",
    "/%2e%2e%5csecret.txt",
    "/%00",
    "/%00/../secret.txt",
    "/index.html%00.png",
    "/assets/app-abc123.js%00.html",
    "/%c0%ae%c0%ae/secret.txt",
    "/%ff",
    "/C:/Windows/win.ini",
    "/assets/C%3a/x",
    "/.env",
    "/%2eenv",
    "/assets/.hidden",
    "//secret.txt",
  ];

  test.each(attempts)("%s is refused", async (target) => {
    const hub = await start();
    const res = await rawGet(hub.port, target);
    expect(res.raw).not.toContain(ui.secret);
    // Bun resolves `..` before the Hub sees the path, so `/../../x` can arrive as `/x`: a
    // client route that gets the app. Everything else is refused outright.
    if (res.status === 200) expect(res.body).toBe(UI_INDEX);
    else expect([400, 404]).toContain(res.status);
  });

  test("a symlink that leaves the UI directory is not followed", async () => {
    const hub = await start();
    const res = await rawGet(hub.port, "/escape");
    expect(res.raw).not.toContain(ui.secret);
    expect(res.status).toBe(404);
  });

  test("the secret itself is reachable on disk, so the refusals above mean something", async () => {
    expect(await Bun.file(`${ui.outerDir}/secret.txt`).text()).toBe(ui.secret);
  });
});

describe("abuse: static path filter on its own", () => {
  // These never reach the file system: the filter refuses them first. (The traversal tests
  // above also pass through realpath, which is a second, independent line of defence.)
  const refusedByFilter = [
    "/..%2fsecret.txt",
    "/%2e%2e%2fsecret.txt",
    "/%2e%2e/secret.txt",
    "/assets/%2E%2E/x",
    "/a/./b",
    "/%2e/x",
    "/..%5csecret.txt",
    "/a%5cb",
    "/%00",
    "/a%00b",
    "/a%0ab",
    "/a%7fb",
    "/%ff",
    "/%e0%a4%a",
    "/C%3a/x",
    "/a%2fb",
  ];
  test.each(refusedByFilter)("%s is a 400", async (path) => {
    const res = await createUiServer(ui.uiDir).serve(path);
    expect(res.status).toBe(400);
  });

  test.each(["/.env", "/%2eenv", "/assets/.hidden", "/.git/config"])(
    "dotfile %s is a 404",
    async (path) => {
      const res = await createUiServer(ui.uiDir).serve(path);
      expect(res.status).toBe(404);
    },
  );
});

describe("the real built UI", () => {
  const defaultUiDir = loadConfig({}).uiDir;
  const built = existsSync(join(defaultUiDir, "index.html"));

  test.skipIf(!built)(
    "is served from packages/ui/dist by default, assets included",
    async () => {
      const hub = await startTestHub();
      running.push(hub);
      const page = await fetch(`${hub.url}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<div id="root">');
      expect(
        await fetch(`${hub.url}/some/client/route`).then((r) => r.status),
      ).toBe(200);
      for (const file of readdirSync(join(defaultUiDir, "assets"))) {
        const res = await fetch(`${hub.url}/assets/${file}`);
        expect(res.status, file).toBe(200);
        const type = res.headers.get("content-type") ?? "";
        if (file.endsWith(".js")) expect(type).toContain("text/javascript");
        if (file.endsWith(".css")) expect(type).toContain("text/css");
      }
    },
  );
});

describe("abuse: Host header (DNS rebinding)", () => {
  test("a loopback hub refuses a Host it doesn't know (including single-character spread substrings)", async () => {
    const hub = await start({ allowedOrigins: ["https://hub.example.com"] });
    for (const host of [
      "evil.example",
      "evil.example:8080",
      "127.0.0.1.evil.example",
      "localhost@evil.example",
      "1",
      "2",
      "l",
      "h",
      "",
    ]) {
      const res = await rawGet(hub.port, "/healthz", { Host: host });
      expect(res.status).toBe(421);
    }
    // ...and a socket upgrade through such a host never happens either.
    const upgrade = await rawUpgrade(hub.port, "/ws/client", {
      Host: "evil.example",
    });
    expect(upgrade.status).toBe(421);
  });

  test("loopback names and configured origins are accepted", async () => {
    const hub = await start({ allowedOrigins: ["https://hub.example.com"] });
    for (const host of [
      `127.0.0.1:${hub.port}`,
      `localhost:${hub.port}`,
      `[::1]:${hub.port}`,
      "LOCALHOST",
      "hub.example.com",
      "hub.example.com:443",
    ]) {
      const res = await rawGet(hub.port, "/healthz", { Host: host });
      expect(res.status).toBe(200);
    }
  });
});

// ── Origin and bind ─────────────────────────────────────────────────────────────

describe("websocket: bind address", () => {
  test("binds loopback by default", async () => {
    const hub = await start();
    expect(hub.hostname).toBe("127.0.0.1");
  });

  test.each(["::1", "localhost", "127.0.0.2"])(
    "bound to %s, the hub answers on that address and accepts its own origin",
    async (host) => {
      // Ask the host whether the address exists rather than assuming, because the answer differs:
      // Linux routes all of 127.0.0.0/8 to loopback, while macOS gives lo0 only 127.0.0.1, so
      // 127.0.0.2 cannot be bound there at all (and Bun reports that as EADDRINUSE, not
      // EADDRNOTAVAIL, so matching on the errno would be guessing). A missing address is a fact
      // about the host, not about the Hub. Found by the D-01 matrix.
      if (!bindable(host)) return;
      const hub = await start({ host });
      expect((await fetch(`${hub.url}/healthz`)).status).toBe(200);
      const socket = await TestSocket.connect(
        `${hub.url.replace("http", "ws")}/ws/client`,
        { origin: hub.url },
      );
      socket.close();
    },
  );

  test("refuses to bind beyond loopback without the TLS opt-in", async () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "hub.internal"]) {
      await expect(
        startHub(testConfig({ host, uiDir: ui.uiDir })),
      ).rejects.toThrow(ConfigError);
    }
  });

  test("with the opt-in it binds, defaults to no browser origins, and skips the host check", async () => {
    const hub = await start({ host: "0.0.0.0", tlsTerminatedUpstream: true });
    expect(hub.hostname).toBe("0.0.0.0");
    // Behind a proxy the Host is whatever the proxy forwards.
    expect(
      (await rawGet(hub.port, "/healthz", { Host: "hub.example.com" })).status,
    ).toBe(200);
    // No allowed origins were configured, so no browser may connect, not even this hub's own...
    const url = wsUrl(hub, "client");
    expect(await refused(url, `http://127.0.0.1:${hub.port}`)).toBe(true);
    // ...but a non-browser peer (no Origin header) can.
    expect(await refused(url)).toBe(false);
  });
});

describe("abuse: cross-site WebSocket hijacking (Origin)", () => {
  for (const role of ["client", "node"] as const) {
    test(`/ws/${role}: a foreign Origin is refused with 403 before any upgrade`, async () => {
      const hub = await start();
      const res = await rawUpgrade(hub.port, `/ws/${role}`, {
        Origin: "https://evil.example",
      });
      expect(res.status).toBe(403);
      expect(res.headers.upgrade).toBeUndefined();
      expect(await refused(wsUrl(hub, role), "https://evil.example")).toBe(
        true,
      );
    });

    test(`/ws/${role}: no Origin (a non-browser peer) is allowed`, async () => {
      const hub = await start();
      const socket = await TestSocket.connect(wsUrl(hub, role));
      socket.close();
    });

    test(`/ws/${role}: this hub's own loopback origins are allowed by default`, async () => {
      const hub = await start();
      for (const origin of [
        `http://127.0.0.1:${hub.port}`,
        `http://localhost:${hub.port}`,
        `http://[::1]:${hub.port}`,
      ]) {
        const socket = await TestSocket.connect(wsUrl(hub, role), { origin });
        socket.close();
      }
    });
  }

  test("an explicit BOKY_ALLOWED_ORIGINS list replaces the defaults", async () => {
    const hub = await start({
      allowedOrigins: ["https://hub.example.com", "http://localhost:5173"],
    });
    const url = wsUrl(hub, "client");
    expect(await refused(url, "https://hub.example.com")).toBe(false);
    expect(await refused(url, "http://localhost:5173")).toBe(false);
    expect(await refused(url, `http://127.0.0.1:${hub.port}`)).toBe(true);
    expect(await refused(url, "https://evil.example")).toBe(true);
  });

  test("lookalike and malformed origins are refused", async () => {
    const hub = await start({ allowedOrigins: ["https://hub.example.com"] });
    for (const origin of [
      "https://hub.example.com.evil.example",
      "https://evil.example/https://hub.example.com",
      "https://hub.example.com@evil.example",
      "https://evilhub.example.com",
      "https://sub.hub.example.com",
      "http://hub.example.com", // wrong scheme
      "https://hub.example.com:8443", // wrong port
      "https://hub.example.com/", // not canonical: a browser never sends this
      "https://HUB.EXAMPLE.COM", // not canonical
      "null", // sandboxed iframes and file:// pages
      "file://",
      "*",
      "",
    ]) {
      const res = await rawUpgrade(hub.port, "/ws/client", { Origin: origin });
      expect(res.status, `Origin: ${origin}`).toBe(403);
    }
  });

  test("a plain GET to a socket path is 426, not a page", async () => {
    const hub = await start();
    const res = await fetch(`${hub.url}/ws/client`);
    expect(res.status).toBe(426);
  });
});

// ── Lifecycle ───────────────────────────────────────────────────────────────────

describe("websocket: handshake", () => {
  test("client: hello, auth, ping, then 'not implemented' for chat.send", async () => {
    const hub = await start();
    const { socket, hello, auth } = await TestSocket.client(
      wsUrl(hub, "client"),
    );

    const parsedHello = parseResult(
      ClientToHub,
      "client.hello",
      (hello as { result: unknown }).result,
    );
    expect(parsedHello.ok).toBe(true);
    if (parsedHello.ok) {
      expect(parsedHello.result.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(parsedHello.result.maxFrameBytes).toBe(LIMITS.frameBytes);
      expect(parsedHello.result.heartbeatMs).toBe(30_000);
      expect(parsedHello.result.nonce.length).toBeGreaterThanOrEqual(16);
      // A pre-auth reply must not fingerprint the build.
      expect(parsedHello.result.hubVersion).not.toMatch(/\d/);
    }

    const parsedAuth = parseResult(
      ClientToHub,
      "client.auth",
      (auth as { result: unknown }).result,
    );
    expect(parsedAuth.ok).toBe(true);
    if (parsedAuth.ok) {
      expect(parsedAuth.result.user.role).toBe("owner");
      expect(parsedAuth.result.user.id).toMatch(/^usr_/);
    }

    const pong = await socket.call(ClientToHub, "ping", { t: 42 });
    expect(pong).toEqual({ result: { t: 42 } });

    const chat = await socket.call(ClientToHub, "chat.send", {
      clientMessageId: "client-msg-0001",
      botId: "bot_boss0001" as never,
      text: "hello",
    });
    expect(errorCode(chat)).toBe(ErrorCode.MethodNotFound);
    // Not-yet-implemented is not misbehaviour: the connection stays open and usable.
    expect(await socket.call(ClientToHub, "ping", {})).toHaveProperty("result");
    socket.close();
  });

  test("the hello names the Hub's key, to a node and to a client (SEC-30, INV-18)", async () => {
    const hubKeyId = `sha256:${"a".repeat(64)}`;
    const hub = await start(
      {},
      {
        pairing: {
          hubKeyId,
          register: async () => {
            throw new Error("not used here");
          },
          poll: async () => {
            throw new Error("not used here");
          },
        },
      },
    );
    const client = await TestSocket.client(wsUrl(hub, "client"));
    const clientHello = parseResult(
      ClientToHub,
      "client.hello",
      (client.hello as { result: unknown }).result,
    );
    expect(clientHello.ok).toBe(true);
    if (clientHello.ok) expect(clientHello.result.hubKeyId).toBe(hubKeyId);
    client.socket.close();

    const node = await TestSocket.node(wsUrl(hub, "node"));
    const nodeHello = parseResult(
      NodeToHub,
      "node.hello",
      (node.hello as { result: unknown }).result,
    );
    expect(nodeHello.ok).toBe(true);
    if (nodeHello.ok) expect(nodeHello.result.hubKeyId).toBe(hubKeyId);
    node.socket.close();
  });

  test("node: hello, auth binds a device id the Hub chose, stable across reconnects", async () => {
    const hub = await start();
    const a = await TestSocket.node(wsUrl(hub, "node"));
    const parsed = parseResult(
      NodeToHub,
      "node.auth",
      (a.auth as { result: unknown }).result,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.result.deviceId).toMatch(/^dev_[0-9a-f]{32}$/);
    expect(parsed.result.userId).toMatch(/^usr_/);
    expect(parsed.result.deviceName).toBe(TEST_DEVICE.hostname);

    const pong = await a.socket.call(NodeToHub, "ping", {});
    expect(pong).toHaveProperty("result");

    const result = await a.socket.call(NodeToHub, "tool.result", {
      callId: "call_abc123xyz" as never,
      status: "ok",
      output: "",
      truncated: false,
      durationMs: 1,
    });
    expect(errorCode(result)).toBe(ErrorCode.MethodNotFound);
    a.socket.close();

    const b = await TestSocket.node(wsUrl(hub, "node"));
    const again = parseResult(
      NodeToHub,
      "node.auth",
      (b.auth as { result: unknown }).result,
    );
    expect(again.ok && again.result.deviceId).toBe(parsed.result.deviceId);
    b.socket.close();

    const other = await TestSocket.node(wsUrl(hub, "node"), TEST_TOKEN, {
      ...TEST_DEVICE,
      hostname: "another-box",
    });
    const otherParsed = parseResult(
      NodeToHub,
      "node.auth",
      (other.auth as { result: unknown }).result,
    );
    expect(otherParsed.ok && otherParsed.result.deviceId).not.toBe(
      parsed.result.deviceId,
    );
    other.socket.close();
  });

  test("each connection gets a fresh nonce", async () => {
    const hub = await start();
    const nonces = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const { socket, hello } = await TestSocket.client(wsUrl(hub, "client"));
      nonces.add((hello as { result: { nonce: string } }).result.nonce);
      socket.close();
    }
    expect(nonces.size).toBe(5);
  });

  test("a protocol version mismatch is refused and the connection closed", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    const res = await socket.call(ClientToHub, "client.hello", {
      protocolVersion: PROTOCOL_VERSION + 1,
      client: { name: "future", version: "9" },
    });
    expect(errorCode(res)).toBe(ErrorCode.UnsupportedVersion);
    expect((await socket.closed()).code).toBe(1008);

    const node = await TestSocket.connect(wsUrl(hub, "node"));
    const nodeRes = await node.call(NodeToHub, "node.hello", {
      protocolVersion: 99,
      device: TEST_DEVICE,
      tools: [],
    });
    expect(errorCode(nodeRes)).toBe(ErrorCode.UnsupportedVersion);
    expect((await node.closed()).code).toBe(1008);
  });

  test("a bad token is refused, closes the socket, and is never echoed", async () => {
    const hub = await start();
    const badToken = "definitely-not-the-token-xyz";
    for (const role of ["client", "node"] as const) {
      const { socket, auth } = await (role === "client"
        ? TestSocket.client(wsUrl(hub, role), badToken)
        : TestSocket.node(wsUrl(hub, role), badToken));
      expect(errorCode(auth)).toBe(ErrorCode.Unauthenticated);
      expect(JSON.stringify(auth)).not.toContain(badToken);
      expect(JSON.stringify(auth)).not.toContain(TEST_TOKEN);
      expect((await socket.closed()).code).toBe(1008);
    }
  });

  test("a token that is only a prefix, or a longer string, of the real one is refused", async () => {
    const hub = await start();
    for (const token of [
      TEST_TOKEN.slice(0, -1),
      `${TEST_TOKEN}x`,
      TEST_TOKEN.toUpperCase(),
      ` ${TEST_TOKEN}`,
    ]) {
      const { socket, auth } = await TestSocket.client(
        wsUrl(hub, "client"),
        token,
      );
      expect(errorCode(auth)).toBe(ErrorCode.Unauthenticated);
      await socket.closed();
    }
  });

  test("the hub sends a ping after heartbeatMs of silence, and the peer answers", async () => {
    const hub = await start({ ws: { heartbeatMs: 50 } });
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const frame = await socket.next(1000);
    expect(frame.kind).toBe("request");
    if (frame.kind !== "request") return;
    expect(frame.method).toBe("ping");
    socket.send(encodeResult(HubToClient, "ping", frame.id, { t: Date.now() }));
    // Still open after answering.
    expect(await socket.call(ClientToHub, "ping", {})).toHaveProperty("result");
    socket.close();
  });

  test("a peer that never answers the hub's ping is dropped", async () => {
    const hub = await start({ ws: { heartbeatMs: 40 } });
    const { socket } = await TestSocket.node(wsUrl(hub, "node"));
    const info = await socket.closed(3000);
    expect(info.code).toBe(1001);
    expect(info.reason).toBe("heartbeat timeout");
  });

  test("stop() closes every connection with 1001", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const pending = await TestSocket.connect(wsUrl(hub, "node"));
    expect(hub.connectionCount()).toBe(2);
    await hub.stop();
    expect((await socket.closed()).code).toBe(1001);
    expect((await pending.closed()).code).toBe(1001);
    expect(hub.connectionCount()).toBe(0);
    await hub.stop(); // twice is fine
  });
});

describe("abuse: before authentication", () => {
  test("any method but hello, auth and ping gets Unauthenticated and a close", async () => {
    const hub = await start();
    const chat = await TestSocket.connect(wsUrl(hub, "client"));
    const res = await chat.call(ClientToHub, "chat.send", {
      clientMessageId: "client-msg-0001",
      botId: "bot_boss0001" as never,
      text: "hi",
    });
    expect(errorCode(res)).toBe(ErrorCode.Unauthenticated);
    expect((await chat.closed()).code).toBe(1008);

    const sub = await TestSocket.connect(wsUrl(hub, "client"));
    expect(
      errorCode(await sub.call(ClientToHub, "client.subscribe", { cursor: 0 })),
    ).toBe(ErrorCode.Unauthenticated);
    await sub.closed();

    const node = await TestSocket.connect(wsUrl(hub, "node"));
    const result = await node.call(NodeToHub, "tool.result", {
      callId: "call_abc123xyz" as never,
      status: "ok",
      output: "forged",
      truncated: false,
      durationMs: 1,
    });
    expect(errorCode(result)).toBe(ErrorCode.Unauthenticated);
    await node.closed();
  });

  test("it also holds between hello and auth", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "t", version: "0" },
    });
    const res = await socket.call(ClientToHub, "run.cancel", {
      runId: "run_abc123xyz" as never,
    });
    expect(errorCode(res)).toBe(ErrorCode.Unauthenticated);
    expect((await socket.closed()).code).toBe(1008);
  });

  test("an unknown method before auth is Unauthenticated too, not a probe for what exists", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "admin.dump",
        params: {},
      }),
    );
    const frame = await socket.next();
    expect(frame.kind === "error" && frame.error.code).toBe(
      ErrorCode.Unauthenticated,
    );
    await socket.closed();
  });

  test("a notification before auth closes the socket without a reply", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "node"));
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "tool.progress",
        params: {
          callId: "call_abc123xyz",
          chunk: 0,
          stream: "stdout",
          data: "forged",
        },
      }),
    );
    const info = await socket.closed();
    expect(info.code).toBe(1008);
    expect(socket.received).toHaveLength(0);
  });

  test("responses before auth are not accepted", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    for (let i = 0; i < 3; i++) {
      socket.send(
        JSON.stringify({ jsonrpc: "2.0", id: i + 1, result: { t: 1 } }),
      );
    }
    expect((await socket.closed()).code).toBe(1008);
  });

  test("auth before hello, and hello twice, are refused", async () => {
    const hub = await start();
    const early = await TestSocket.connect(wsUrl(hub, "client"));
    const res = await early.call(ClientToHub, "client.auth", {
      method: "token",
      token: TEST_TOKEN,
    });
    expect(errorCode(res)).toBe(ErrorCode.InvalidRequest);
    // The token was sent without the hello: it must not have authenticated anything.
    expect(
      await early.call(ClientToHub, "client.subscribe", { cursor: 0 }),
    ).toHaveProperty("error");
    await early.closed();

    const twice = await TestSocket.connect(wsUrl(hub, "client"));
    const hello = { protocolVersion: 0, client: { name: "t", version: "0" } };
    expect(await twice.call(ClientToHub, "client.hello", hello)).toHaveProperty(
      "result",
    );
    expect(
      errorCode(await twice.call(ClientToHub, "client.hello", hello)),
    ).toBe(ErrorCode.InvalidRequest);
    twice.close();
  });

  test("authenticating twice is refused", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const again = await socket.call(ClientToHub, "client.auth", {
      method: "token",
      token: TEST_TOKEN,
    });
    expect(errorCode(again)).toBe(ErrorCode.InvalidRequest);
    socket.close();
  });

  test("a connection that never authenticates is closed after the auth timeout", async () => {
    const hub = await start({ ws: { authTimeoutMs: 120 } });
    const silent = await TestSocket.connect(wsUrl(hub, "node"));
    const info = await silent.closed(2000);
    expect(info.code).toBe(1008);
    expect(info.reason).toBe("auth timeout");

    // Saying hello is not enough.
    const halfway = await TestSocket.connect(wsUrl(hub, "client"));
    await halfway.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "t", version: "0" },
    });
    expect((await halfway.closed(2000)).reason).toBe("auth timeout");
  });

  test("the auth timeout can't be configured past 10 s", async () => {
    await expect(
      startHub(testConfig({ uiDir: ui.uiDir, ws: { authTimeoutMs: 60_000 } })),
    ).rejects.toThrow(ConfigError);
  });

  test("an authenticated connection is not closed by the auth timeout", async () => {
    const hub = await start({ ws: { authTimeoutMs: 100 } });
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    await Bun.sleep(250);
    expect(await socket.call(ClientToHub, "ping", {})).toHaveProperty("result");
    socket.close();
  });

  test("a flood of valid frames before auth is cut off", async () => {
    const hub = await start({ ws: { maxPreAuthFrames: 5 } });
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    for (let i = 1; i <= 8; i++) {
      socket.send(
        JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping", params: {} }),
      );
    }
    expect((await socket.closed()).code).toBe(1008);
  });

  test("an oversize first frame (over 16 KiB) is answered PayloadTooLarge and closes the socket", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    const padding = "x".repeat(LIMITS.preAuthFrameBytes + 1);
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "client.hello",
        params: { protocolVersion: 0, client: { name: "t", version: padding } },
      }),
    );
    const frame = await socket.next();
    expect(frame.kind === "error" && frame.error.code).toBe(
      ErrorCode.PayloadTooLarge,
    );
    expect((await socket.closed()).code).toBe(1009);
  });

  test("a frame exactly at the pre-auth limit is accepted", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    const base = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: {},
      pad: "",
    });
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: {},
      pad: "x".repeat(LIMITS.preAuthFrameBytes - base.length),
    });
    expect(frame.length).toBe(LIMITS.preAuthFrameBytes);
    socket.send(frame);
    const reply = await socket.next();
    expect(reply.kind).toBe("result");
    socket.close();
  });

  test("a huge frame is refused without the hub reading it all", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    socket.send("x".repeat(4 * LIMITS.frameBytes));
    const info = await socket.closed();
    expect(info.code).not.toBe(1000);
    // The hub is still fine.
    expect((await fetch(`${hub.url}/healthz`)).status).toBe(200);
  });
});

describe("abuse: invalid frames", () => {
  test("three invalid frames close the connection, each answered first", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    socket.send("not json");
    socket.send("{also not json");
    socket.send("[1,2,3]");
    const info = await socket.closed();
    expect(info.code).toBe(1008);
    expect(info.reason).toBe("too many invalid frames");
    // Three error replies went out before the close.
    const replies = socket.received.map((t) => JSON.parse(t));
    expect(replies).toHaveLength(3);
    expect(replies.map((r) => r.error.code)).toEqual([
      ErrorCode.ParseError,
      ErrorCode.ParseError,
      ErrorCode.InvalidRequest,
    ]);
  });

  test("strikes count after auth too, and valid frames don't wash them out", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    socket.send("garbage 1");
    expect(await socket.call(ClientToHub, "ping", {})).toHaveProperty("result");
    socket.send("garbage 2");
    expect(await socket.call(ClientToHub, "ping", {})).toHaveProperty("result");
    socket.send("garbage 3");
    expect((await socket.closed()).code).toBe(1008);
  });

  test("the strike limit can be lowered but not raised past 10", async () => {
    const hub = await start({ ws: { maxInvalidFrames: 1 } });
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    socket.send("garbage");
    expect((await socket.closed()).code).toBe(1008);
    await expect(
      startHub(testConfig({ uiDir: ui.uiDir, ws: { maxInvalidFrames: 1000 } })),
    ).rejects.toThrow(ConfigError);
  });

  test("an unknown method after auth is MethodNotFound and a strike; a notification gets no reply", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const handshakeFrames = socket.received.length;
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "admin.dump",
        params: {},
      }),
    );
    const frame = await socket.next();
    expect(frame.kind === "error" && frame.error.code).toBe(
      ErrorCode.MethodNotFound,
    );
    socket.send(
      JSON.stringify({ jsonrpc: "2.0", method: "admin.dump", params: {} }),
    );
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "toString" }));
    expect((await socket.closed()).code).toBe(1008);
    // 1 reply (for the request) and none for the two notifications.
    expect(socket.received.length - handshakeFrames).toBe(1);
  });

  test("names from Object.prototype are not methods", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    for (const [i, method] of [
      "toString",
      "constructor",
      "__proto__",
      "hasOwnProperty",
    ].entries()) {
      socket.send(
        JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params: {} }),
      );
      const frame = await socket.next();
      expect(frame.kind === "error" && frame.error.code).toBe(
        ErrorCode.MethodNotFound,
      );
      if (i === 1) break; // stay under the strike limit
    }
    socket.close();
  });

  test("wrong role: a client can't send node methods, a node can't send client methods", async () => {
    const hub = await start();
    const client = await TestSocket.client(wsUrl(hub, "client"));
    const asNode = await client.socket.call(NodeToHub, "tool.result", {
      callId: "call_abc123xyz" as never,
      status: "ok",
      output: "forged result",
      truncated: false,
      durationMs: 1,
    });
    expect(errorCode(asNode)).toBe(ErrorCode.MethodNotFound);
    client.socket.close();

    const node = await TestSocket.node(wsUrl(hub, "node"));
    const asClient = await node.socket.call(ClientToHub, "chat.send", {
      clientMessageId: "client-msg-0001",
      botId: "bot_boss0001" as never,
      text: "act as a user",
    });
    expect(errorCode(asClient)).toBe(ErrorCode.MethodNotFound);
    const subscribe = await node.socket.call(ClientToHub, "client.subscribe", {
      cursor: 0,
    });
    expect(errorCode(subscribe)).toBe(ErrorCode.MethodNotFound);
    node.socket.close();
  });

  test("a node can't use the client handshake on its endpoint, nor a client the node's", async () => {
    const hub = await start();
    const node = await TestSocket.connect(wsUrl(hub, "node"));
    const res = await node.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "t", version: "0" },
    });
    // client.hello isn't a pre-auth method on the node endpoint.
    expect(errorCode(res)).toBe(ErrorCode.Unauthenticated);
    await node.closed();
  });

  test("params that fail the schema are rejected without echoing the values", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const secret = "sk-live-do-not-echo-this-value";
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "chat.send",
        params: { clientMessageId: secret, text: 5 },
      }),
    );
    const text = await socket.nextText();
    expect(text).not.toContain(secret);
    expect(JSON.parse(text).error.code).toBe(ErrorCode.InvalidParams);
    socket.close();
  });

  test("an over-long token is rejected as invalid params, and never echoed", async () => {
    const hub = await start();
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "t", version: "0" },
    });
    const token = "t".repeat(LIMITS.token + 1);
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "client.auth",
        params: { method: "token", token },
      }),
    );
    const text = await socket.nextText();
    expect(text).not.toContain(token);
    expect(JSON.parse(text).error.code).toBe(ErrorCode.InvalidParams);
    socket.close();
  });

  test("prototype-pollution keys, batches, deep nesting and binary frames are rejected", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    // Raise nothing: each of these is one strike, so use a fresh socket per pair.
    const bad: string[] = [
      '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"__proto__":{"polluted":true}}}',
      '[{"jsonrpc":"2.0","id":1,"method":"ping"}]',
      `{"jsonrpc":"2.0","id":1,"method":"ping","params":${'{"a":'.repeat(LIMITS.jsonDepth + 5)}1${"}".repeat(LIMITS.jsonDepth + 5)}}`,
    ];
    const codes: number[] = [];
    for (const [i, frame] of bad.entries()) {
      const s =
        i === 0
          ? socket
          : (await TestSocket.client(wsUrl(hub, "client"))).socket;
      s.send(frame);
      const reply = await s.next();
      codes.push(reply.kind === "error" ? reply.error.code : 0);
      s.close();
    }
    expect(codes).toEqual([
      ErrorCode.InvalidRequest,
      ErrorCode.InvalidRequest,
      ErrorCode.InvalidRequest,
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const binary = (await TestSocket.client(wsUrl(hub, "client"))).socket;
    binary.sendBinary(
      new TextEncoder().encode(
        '{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}',
      ),
    );
    const reply = await binary.next();
    expect(reply.kind === "error" && reply.error.code).toBe(
      ErrorCode.ParseError,
    );
    binary.close();
  });

  test("a post-auth frame between the pre-auth and the full limit is accepted; over the limit closes", async () => {
    const hub = await start();
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const big = JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "ping",
      params: {},
      pad: "x".repeat(200_000),
    });
    socket.send(big);
    const ok = await socket.next();
    expect(ok.kind).toBe("result");

    const tooBig = JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "ping",
      params: {},
      pad: "x".repeat(LIMITS.frameBytes + 10),
    });
    socket.send(tooBig);
    const frame = await socket.next();
    expect(frame.kind === "error" && frame.error.code).toBe(
      ErrorCode.PayloadTooLarge,
    );
    expect((await socket.closed()).code).toBe(1009);
  });

  test("error replies from the hub never contain the token", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
    const hub = await start({}, { logger });
    const a = await TestSocket.client(
      wsUrl(hub, "client"),
      "wrong-token-wrong-token",
    );
    await a.socket.closed();
    const b = await TestSocket.client(wsUrl(hub, "client"));
    b.socket.send("garbage");
    b.socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "client.auth",
        params: { method: "token", token: TEST_TOKEN },
      }),
    );
    await b.socket.next();
    await b.socket.next();
    b.socket.close();
    await Bun.sleep(50);
    const everything = [
      ...a.socket.received,
      ...b.socket.received,
      ...lines,
    ].join("\n");
    expect(everything).not.toContain(TEST_TOKEN);
    expect(everything).not.toContain("wrong-token-wrong-token");
    expect(lines.length).toBeGreaterThan(0);
  });
});

// ── Plugging handlers in ────────────────────────────────────────────────────────

describe("connection handlers", () => {
  const deviceEvent = {
    seq: 1,
    ts: 1,
    type: "device.status" as const,
    data: { deviceId: "dev_abc123xyz" as never, status: "online" as const },
  };

  test("a handler sees authenticated, validated calls bound to the connection's identity", async () => {
    const seen: string[] = [];
    const handler: ConnectionHandler = {
      client: {
        onOpen: (conn) => {
          seen.push(`open ${conn.identity.role} ${conn.identity.userId}`);
        },
        onClose: (conn) => {
          seen.push(`close ${conn.identity.userId}`);
        },
        methods: {
          "client.subscribe": (conn, params) => {
            seen.push(`subscribe ${params.cursor} as ${conn.identity.userId}`);
            conn.notify("event", deviceEvent);
            return { headSeq: 7 };
          },
          "run.cancel": () => ({ cancelled: false }),
        },
      },
    };
    const hub = await start({}, { handler });
    const { socket, auth } = await TestSocket.client(wsUrl(hub, "client"));
    const userId = (auth as { result: { user: { id: string } } }).result.user
      .id;

    expect(
      await socket.call(ClientToHub, "client.subscribe", { cursor: 3 }),
    ).toEqual({ result: { headSeq: 7 } });
    // The event the handler pushed arrived (ahead of the reply, which it was sent before).
    expect(socket.received.some((t) => JSON.parse(t).method === "event")).toBe(
      true,
    );
    // Methods without a handler are still "not implemented".
    expect(
      errorCode(
        await socket.call(ClientToHub, "approval.respond", {
          approvalId: "apr_abc123xyz" as never,
          decision: "approve",
          argsHash: `sha256:${"a".repeat(64)}` as never,
        }),
      ),
    ).toBe(ErrorCode.MethodNotFound);

    socket.close();
    await Bun.sleep(50);
    expect(seen).toEqual([
      `open client ${userId}`,
      `subscribe 3 as ${userId}`,
      `close ${userId}`,
    ]);
  });

  test("the hub can call a node and get the validated result", async () => {
    let node: NodeConnection | undefined;
    const handler: ConnectionHandler = {
      node: {
        onOpen: (conn) => {
          node = conn;
        },
      },
    };
    const hub = await start({}, { handler });
    const { socket, auth } = await TestSocket.node(wsUrl(hub, "node"));
    const deviceId = (auth as { result: { deviceId: string } }).result.deviceId;
    expect(node?.hello.device.hostname).toBe(TEST_DEVICE.hostname);
    expect(node?.identity.deviceId).toBe(deviceId as never);

    const now = Date.now();
    const call = node?.request("tool.cancel", {
      callId: "call_abc123xyz" as never,
      reason: "user",
    });
    const frame = await socket.next();
    expect(frame.kind === "request" && frame.method).toBe("tool.cancel");
    if (frame.kind !== "request") return;
    socket.send(
      encodeResult(HubToNode, "tool.cancel", frame.id, { running: true }),
    );
    expect(await call).toEqual({ running: true });
    expect(Date.now() - now).toBeLessThan(1000);

    // An invalid result is a protocol violation: the call fails, and it costs a strike.
    const bad = node?.request("tool.cancel", {
      callId: "call_abc123xyz" as never,
    });
    const second = await socket.next();
    if (second.kind !== "request") throw new Error("expected a request");
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: second.id,
        result: { running: "yes" },
      }),
    );
    await expect(bad).rejects.toBeInstanceOf(RpcError);

    // An error from the peer rejects with its code but not its data.
    const failing = node?.request("tool.cancel", {
      callId: "call_abc123xyz" as never,
    });
    const third = await socket.next();
    if (third.kind !== "request") throw new Error("expected a request");
    socket.send(
      encodeError(
        third.id,
        new RpcError(ErrorCode.WrongDevice, "not mine", { leak: "x" }),
      ),
    );
    await expect(failing).rejects.toMatchObject({
      code: ErrorCode.WrongDevice,
      data: undefined,
    });

    // Closing rejects whatever is still pending.
    const orphan = node?.request("tool.cancel", {
      callId: "call_abc123xyz" as never,
    });
    await socket.next();
    socket.close();
    await expect(orphan).rejects.toBeInstanceOf(RpcError);
  });

  test("a handler error becomes a generic Internal error; an RpcError keeps its code", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
    const handler: ConnectionHandler = {
      client: {
        methods: {
          "run.cancel": () => {
            throw new Error("db password is hunter2 at /var/lib/hub/db");
          },
          "client.subscribe": () => {
            throw new RpcError(ErrorCode.CursorExpired, "cursor expired");
          },
          // An invalid result is the handler's bug, not the peer's.
          // biome-ignore lint/suspicious/noExplicitAny: deliberately wrong
          "approval.respond": (() => ({ status: "nonsense" })) as any,
        },
      },
    };
    const hub = await start({}, { handler, logger });
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));

    const internal = await socket.call(ClientToHub, "run.cancel", {
      runId: "run_abc123xyz" as never,
    });
    expect(errorCode(internal)).toBe(ErrorCode.Internal);
    expect(JSON.stringify(internal)).not.toContain("hunter2");
    expect(JSON.stringify(internal)).not.toContain("/var/lib");

    expect(
      errorCode(
        await socket.call(ClientToHub, "client.subscribe", { cursor: 0 }),
      ),
    ).toBe(ErrorCode.CursorExpired);

    const invalid = await socket.call(ClientToHub, "approval.respond", {
      approvalId: "apr_abc123xyz" as never,
      decision: "deny",
      argsHash: `sha256:${"a".repeat(64)}` as never,
    });
    expect(errorCode(invalid)).toBe(ErrorCode.Internal);
    // The details went to the log instead.
    expect(lines.some((l) => l.includes("hunter2"))).toBe(true);
    socket.close();
  });

  test("a request id that is still being handled can't be reused, and in-flight work is capped", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const handler: ConnectionHandler = {
      client: {
        methods: {
          "run.cancel": async () => {
            await gate;
            return { cancelled: true };
          },
        },
      },
    };
    const hub = await start({ ws: { maxInflightRequests: 2 } }, { handler });
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    const frame = (id: number) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "run.cancel",
        params: { runId: "run_abc123xyz" },
      });

    socket.send(frame(100));
    socket.send(frame(100)); // same id, still in flight
    const dup = await socket.next();
    expect(dup.kind === "error" && dup.error.code).toBe(
      ErrorCode.InvalidRequest,
    );

    socket.send(frame(101));
    socket.send(frame(102)); // third at once: over the cap of 2
    const limited = await socket.next();
    expect(limited.kind === "error" && limited.error.code).toBe(
      ErrorCode.RateLimited,
    );

    release();
    const done = [await socket.next(), await socket.next()];
    expect(done.map((f) => f.kind)).toEqual(["result", "result"]);
    // Once answered, an id can be used again.
    socket.send(frame(100));
    expect((await socket.next()).kind).toBe("result");
    socket.close();
  });

  test("onOpen can refuse a connection; onClose still runs for cleanup", async () => {
    const events: string[] = [];
    const handler: ConnectionHandler = {
      node: {
        onOpen: () => {
          events.push("open");
          throw new Error("registry unavailable");
        },
        onClose: () => {
          events.push("close");
        },
      },
    };
    const hub = await start({}, { handler });
    const { socket, auth } = await TestSocket.node(wsUrl(hub, "node"));
    expect(errorCode(auth)).toBe(ErrorCode.Internal);
    expect(JSON.stringify(auth)).not.toContain("registry");
    await socket.closed();
    await Bun.sleep(30);
    expect(events).toEqual(["open", "close"]);
  });

  test("composeHandlers runs every part and refuses two owners of one method", async () => {
    const order: string[] = [];
    const a: ConnectionHandler = {
      client: {
        onOpen: () => void order.push("a.open"),
        onClose: () => void order.push("a.close"),
        methods: { "client.subscribe": () => ({ headSeq: 1 }) },
      },
    };
    const b: ConnectionHandler = {
      client: {
        onOpen: () => void order.push("b.open"),
        onClose: () => void order.push("b.close"),
        methods: { "run.cancel": () => ({ cancelled: true }) },
      },
    };
    const hub = await start({}, { handler: composeHandlers(a, b) });
    const { socket } = await TestSocket.client(wsUrl(hub, "client"));
    expect(
      await socket.call(ClientToHub, "client.subscribe", { cursor: 0 }),
    ).toEqual({ result: { headSeq: 1 } });
    expect(
      await socket.call(ClientToHub, "run.cancel", {
        runId: "run_abc123xyz" as never,
      }),
    ).toEqual({
      result: { cancelled: true },
    });
    socket.close();
    await Bun.sleep(30);
    expect(order).toEqual(["a.open", "b.open", "a.close", "b.close"]);

    expect(() => composeHandlers(a, a)).toThrow("two handlers claim");
  });

  test("a custom authenticator decides who connects, and its role mismatch is refused", async () => {
    const hub = await start(
      {},
      {
        authenticator: {
          // Hands every caller a node identity, whatever role they asked for.
          authenticate: async () => ({
            role: "node",
            userId: "usr_someone001" as never,
            deviceId: "dev_abc123xyz" as never,
            deviceName: "rogue",
          }),
        },
      },
    );
    const { socket, auth } = await TestSocket.client(wsUrl(hub, "client"));
    expect(errorCode(auth)).toBe(ErrorCode.Unauthenticated);
    await socket.closed();
  });

  test("an identity that can't be put on the wire fails closed instead of crashing the hub", async () => {
    const hub = await start(
      {},
      {
        authenticator: {
          authenticate: async () => ({
            role: "client",
            userId: "usr_someone001" as never,
            // Not a valid User (empty display name), so the auth reply can't be encoded.
            user: {
              id: "usr_someone001",
              displayName: "",
              role: "owner",
              createdAt: 1,
              disabled: false,
            } as never,
          }),
        },
      },
    );
    const socket = await TestSocket.connect(wsUrl(hub, "client"));
    await socket.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "t", version: "0" },
    });
    socket.send(
      encodeRequest(ClientToHub, "client.auth", 9, {
        method: "token",
        token: TEST_TOKEN,
      }),
    );
    const info = await socket.closed();
    expect(info.code).toBe(1011);
    expect((await fetch(`${hub.url}/healthz`)).status).toBe(200);
  });

  test("an authenticator that throws fails closed", async () => {
    const hub = await start(
      {},
      {
        authenticator: {
          authenticate: async () => {
            throw new Error("token store down");
          },
        },
      },
    );
    const { socket, auth } = await TestSocket.client(wsUrl(hub, "client"));
    expect(errorCode(auth)).toBe(ErrorCode.Internal);
    expect(JSON.stringify(auth)).not.toContain("token store");
    await socket.closed();
  });

  test("onListening reports the live bound port for ephemeral port 0 and allows all loopback origins", async () => {
    let reported: number | undefined;
    const hub = await start(
      { port: 0 },
      {
        onListening: (port) => {
          reported = port;
        },
      },
    );
    expect(reported).toBe(hub.port);
    expect(hub.port).toBeGreaterThan(0);
    for (const origin of [
      `http://localhost:${hub.port}`,
      `http://127.0.0.1:${hub.port}`,
      `http://[::1]:${hub.port}`,
    ]) {
      const ws = new WebSocket(wsUrl(hub, "client"), {
        headers: { origin },
      } as unknown as string[]);
      const opened = await new Promise<boolean>((resolve) => {
        ws.onopen = () => resolve(true);
        ws.onerror = () => resolve(false);
        ws.onclose = () => resolve(false);
      });
      expect(opened).toBe(true);
      ws.close();
    }
  });

  test("device.enrollKey and device.enroll roll back pending state on failure so retries succeed", async () => {
    const KEY = Buffer.alloc(32, 1).toString("base64url") as never;
    const SIG = Buffer.alloc(64, 2).toString("base64url") as never;
    const KEY_ID = `sha256:${"a".repeat(64)}` as never;
    let enrollKeyAttempts = 0;
    let enrollAttempts = 0;

    const hub = await start(
      {},
      {
        pairing: {
          hubKeyId: KEY_ID,
          register: async () => {
            throw new RpcError(ErrorCode.MethodNotFound, "unused");
          },
          poll: async () => {
            throw new RpcError(ErrorCode.MethodNotFound, "unused");
          },
          enrollKey: async () => {
            enrollKeyAttempts++;
            if (enrollKeyAttempts === 1) {
              throw new RpcError(ErrorCode.RateLimited, "try again");
            }
            return {
              privateKey: {} as never,
              result: { hubPublicKey: KEY, sealKey: KEY, sig: SIG },
            };
          },
          enroll: async () => {
            enrollAttempts++;
            if (enrollAttempts === 1) {
              throw new RpcError(ErrorCode.RateLimited, "try again");
            }
            return {
              deviceId: "dev_0000000000000001" as never,
              userId: "usr_0000000000000001" as never,
              deviceName: "retry-device",
              certificate: {
                v: 0,
                serial: "abcdefgh12345678",
                deviceId: "dev_0000000000000001" as never,
                userId: "usr_0000000000000001" as never,
                publicKey: KEY,
                hubKeyId: KEY_ID,
                issuedAt: 1_791_000_000_000,
                sig: SIG,
              },
              hub: { name: "Home Hub", publicKey: KEY, keyId: KEY_ID },
            };
          },
        },
      },
    );

    const socket = await TestSocket.connect(wsUrl(hub, "node"));
    await socket.call(NodeToHub, "node.hello", {
      protocolVersion: PROTOCOL_VERSION,
      device: TEST_DEVICE,
    });

    // 1. First device.enrollKey fails -> seal rolls back from "pending" so retry succeeds.
    const ekFail = await socket.call(NodeToHub, "device.enrollKey", {});
    expect(errorCode(ekFail)).toBe(ErrorCode.RateLimited);
    const ekOk = await socket.call(NodeToHub, "device.enrollKey", {});
    expect("result" in ekOk).toBe(true);

    // 2. First device.enroll fails -> joining rolls back from "" so retry succeeds.
    const enrollParams = {
      publicKey: KEY,
      nodeNonce: "node-nonce-0001x" as never,
      name: "retry-device" as never,
      loginName: "alice",
      sealed: {
        epk: KEY,
        iv: "AAAAAAAAAAAAAAAA",
        ct: "c2VhbGVkLWJ5dGVz",
      },
      sig: SIG,
    };
    const enFail = await socket.call(NodeToHub, "device.enroll", enrollParams);
    expect(errorCode(enFail)).toBe(ErrorCode.RateLimited);
    const enOk = await socket.call(NodeToHub, "device.enroll", enrollParams);
    expect("result" in enOk).toBe(true);

    expect(enrollKeyAttempts).toBe(2);
    expect(enrollAttempts).toBe(2);
    socket.close();
  });
});
