/**
 * Helpers for tests that run a real Hub (hub tests, `tests/security`, `tests/e2e`):
 * a safe test config, a throwaway UI directory, a WebSocket peer that speaks the real
 * protocol codec, and a raw HTTP client for requests `fetch` would normalize away.
 */
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClientToHub,
  type DecodedFrame,
  type DeviceInfo,
  decodeFrame,
  encodeRequest,
  HubFeature,
  type MethodTable,
  NodeToHub,
  type ParamsIn,
  type RequestMethods,
  type RpcId,
} from "@bokybot/protocol";
import type { Authenticator, Identity } from "../src/auth.ts";
import {
  type HubConfig,
  loadConfig,
  registerTestConfigOrigin,
  type WsConfig,
} from "../src/config.ts";
import { createLogger, type Logger } from "../src/log.ts";
import { startHub } from "../src/server.ts";

export {
  type JpegNormalizeResult,
  type JpegNormalizer,
  structuralJpegNormalizer,
} from "../src/attachments/jpeg.ts";
// OB-59: the one-time profile-memory move, for its own abuse cases in tests/security.
export { migrateProfileMemory } from "../src/memory/wiki/profile-migration.ts";
// OB-64: staged wiki writes and the surface that decides them.
export {
  createWikiStaging,
  MAX_WIKI_PENDING,
  WIKI_PREVIEW,
} from "../src/memory/wiki/staging.ts";
// OB-21: the wiki's store and bot tools, for its abuse cases in tests/security.
export {
  createWikiStore,
  DEFAULT_SCHEMA as WIKI_DEFAULT_SCHEMA,
  PLATFORM_DIR,
  PLATFORM_PREFIX,
  WIKI_LIMITS,
} from "../src/memory/wiki/store.ts";
export { wikiTools } from "../src/memory/wiki/tools.ts";
export {
  type FakeComposio,
  type FakeComposioAccountSeed,
  type FakeComposioCompleteMeta,
  type FakeComposioOptions,
  type FakeComposioRequest,
  type FakeComposioTool,
  fakeComposio,
} from "./connectors/fake-composio.ts";
export {
  BOKYDO_TOOLS,
  bokydoFrame,
  type FakeBokydoOAuth,
  type FakeBokydoOAuthOptions,
  type FakeBokydoOptions,
  type FakeMcp,
  type FakeMcpCall,
  type FakeMcpOptions,
  type FakeMcpRequest,
  type FakeMcpTool,
  fakeBokydo,
  fakeBokydoOAuth,
  fakeMcpServer,
} from "./connectors/fake-mcp.ts";
export {
  type FakeHindsight,
  type FakeHindsightMemory,
  type FakeHindsightRequest,
  fakeHindsight,
} from "./memory/recall/fake-hindsight.ts";
export {
  type FakeChatGptOptions,
  type FakeSubscriptionOptions,
  type FakeSubscriptionRequest,
  type FakeSubscriptionServer,
  fakeChatGptServer,
  fakeSubscriptionServer,
} from "./providers/fake-subscription.ts";
// AA-03: a real RFC 8291 round trip for the push-preview abuse cases.
export {
  decryptPushBody,
  newPushTestSubscription,
  type PushTestSubscription,
} from "./push/testing.ts";
// A migrated in-memory database and a seeded tenant, for suites outside this package that
// need real rows (the vault's abuse cases in `tests/security`).
export { memoryStorage, seedTenant, T0 } from "./storage/testing.ts";

export const TEST_TOKEN = "test-bootstrap-token-0123456789abcdef";

/**
 * An authenticator for tests with several users and devices: each token is bound to one
 * identity. A token used on the wrong endpoint (a node token on `/ws/client`) is refused,
 * as the real one does.
 */
export function staticAuthenticator(
  identities: Record<string, Identity>,
): Authenticator {
  return {
    async authenticate(role, token) {
      const identity = Object.hasOwn(identities, token)
        ? identities[token]
        : undefined;
      return identity?.role === role ? identity : null;
    },
  };
}

export const TEST_DEVICE: DeviceInfo = {
  os: "linux",
  osVersion: "Ubuntu 24.04",
  arch: "x64",
  hostname: "test-vm",
  username: "boky",
  homeDir: "/home/boky",
  shells: ["bash"],
  tools: [{ name: "git", version: "2.43.0" }],
  nodeVersion: "0.0.0",
};

export type ConfigOverrides = Partial<Omit<HubConfig, "ws">> & {
  ws?: Partial<WsConfig>;
};

/** A config for a Hub on a free loopback port with `TEST_TOKEN` and no logging. */
export function testConfig(overrides: ConfigOverrides = {}): HubConfig {
  const base = loadConfig({
    BOKY_PORT: "0",
    BOKY_TOKEN: TEST_TOKEN,
    BOKY_LOG_LEVEL: "silent",
  });
  const merged: HubConfig = {
    ...base,
    ...overrides,
    ws: { ...base.ws, ...overrides.ws },
  };
  registerTestConfigOrigin(merged, base, overrides);
  return merged;
}

/** Starts a Hub from `testConfig`. Pass the same `overrides` shape; `stop()` it when done. */
export function startTestHub(
  overrides: ConfigOverrides = {},
  deps: Parameters<typeof startHub>[1] = {},
) {
  return startHub(testConfig(overrides), deps);
}

/**
 * A logger that keeps every finished line, for tests that assert something (a credential,
 * above all) never reaches the log:
 *
 *     const { lines, logger } = captureLogs();
 *     const hub = await startTestHub({}, { logger });
 */
export function captureLogs(): { lines: string[]; logger: Logger } {
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
  return { lines, logger };
}

export interface TestUi {
  /** The directory to serve (`BOKY_UI_DIR`). */
  uiDir: string;
  /** The directory above it, holding `secret.txt`: what a traversal would be after. */
  outerDir: string;
  secret: string;
  cleanup(): void;
}

export const UI_INDEX =
  "<!doctype html><title>test ui</title><div id=root></div>";

/**
 * A tiny built UI plus a secret outside it:
 *
 *     outer/secret.txt          (never to be served)
 *     outer/ui/index.html
 *     outer/ui/assets/app-abc123.js, app-abc123.css
 *     outer/ui/favicon.svg, .env
 *     outer/ui/escape -> ../secret.txt   (a symlink out of the root)
 */
export function makeTestUi(): TestUi {
  const outerDir = mkdtempSync(join(tmpdir(), "boky-hub-ui-"));
  const uiDir = join(outerDir, "ui");
  const secret = "TOP-SECRET-DO-NOT-SERVE";
  mkdirSync(join(uiDir, "assets"), { recursive: true });
  writeFileSync(join(outerDir, "secret.txt"), secret);
  writeFileSync(join(uiDir, "index.html"), UI_INDEX);
  writeFileSync(join(uiDir, "assets", "app-abc123.js"), "console.log('app');");
  writeFileSync(join(uiDir, "assets", "app-abc123.css"), "body{margin:0}");
  writeFileSync(
    join(uiDir, "favicon.svg"),
    "<svg xmlns='http://www.w3.org/2000/svg'/>",
  );
  writeFileSync(join(uiDir, ".env"), secret);
  try {
    symlinkSync(join(outerDir, "secret.txt"), join(uiDir, "escape"));
  } catch {
    // symlinks can need privileges on Windows; that test skips itself
  }
  return {
    uiDir,
    outerDir,
    secret,
    cleanup: () => rmSync(outerDir, { recursive: true, force: true }),
  };
}

// ── Raw HTTP ────────────────────────────────────────────────────────────────────

export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  raw: string;
}

/**
 * Sends `request` byte for byte over TCP and returns the parsed response. `fetch` rewrites
 * `..` and encodes paths before sending, which would hide a server that mishandles them.
 */
export function rawHttp(port: number, request: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let done = false;

    const parse = (): { response: RawResponse; complete: boolean } => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const split = raw.indexOf("\r\n\r\n");
      const head = split < 0 ? raw : raw.slice(0, split);
      const body = split < 0 ? "" : raw.slice(split + 4);
      const [statusLine = "", ...lines] = head.split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const i = line.indexOf(":");
        if (i > 0)
          headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
      }
      const status = Number(statusLine.split(" ")[1] ?? 0);
      const length = headers["content-length"];
      // Complete once the headers are in and the body (if the length is known) has arrived;
      // a 101 has no body and the socket stays open.
      const complete =
        split >= 0 &&
        (status === 101 ||
          (length !== undefined && Buffer.byteLength(body) >= Number(length)));
      return { response: { status, headers, body, raw }, complete };
    };
    const finish = () => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(parse().response);
    };

    socket.on("data", (d) => {
      chunks.push(Buffer.from(d));
      if (parse().complete) finish();
    });
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", (err) => {
      if (!done) reject(err);
    });
    socket.setTimeout(3000, finish);
    socket.write(request);
  });
}

/** `GET <target> HTTP/1.1` with the given extra headers, sent as is. */
export function rawGet(
  port: number,
  target: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  const lines = [
    `GET ${target} HTTP/1.1`,
    ...(headers.Host === undefined ? [`Host: 127.0.0.1:${port}`] : []),
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    ...(Object.keys(headers).some((k) => k.toLowerCase() === "connection")
      ? []
      : ["Connection: close"]),
    "",
    "",
  ];
  return rawHttp(port, lines.join("\r\n"));
}

/** A WebSocket handshake request, with a chosen Origin (or none) and Host. */
export function rawUpgrade(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  return rawGet(port, path, {
    Upgrade: "websocket",
    Connection: "Upgrade",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version": "13",
    ...headers,
  });
}

// ── WebSocket peer ──────────────────────────────────────────────────────────────

export interface CloseInfo {
  code: number;
  reason: string;
}

/** A WebSocket that queues what it receives and speaks the protocol with the real codec. */
export class TestSocket {
  /** Everything received, in order, as text. */
  readonly received: string[] = [];
  closeInfo: CloseInfo | undefined;

  private readonly queue: string[] = [];
  private waiter: (() => void) | undefined;
  private nextId = 1;
  private readonly closedPromise: Promise<CloseInfo>;

  private constructor(private readonly ws: WebSocket) {
    let resolveClosed: (info: CloseInfo) => void = () => {};
    this.closedPromise = new Promise((r) => {
      resolveClosed = r;
    });
    ws.addEventListener("message", (e) => {
      const text = typeof e.data === "string" ? e.data : String(e.data);
      this.received.push(text);
      this.queue.push(text);
      this.waiter?.();
    });
    ws.addEventListener("close", (e) => {
      this.closeInfo = { code: e.code, reason: e.reason };
      resolveClosed(this.closeInfo);
      this.waiter?.();
    });
  }

  /** Resolves once the socket is open. Rejects if the Hub refuses the upgrade. */
  static connect(
    url: string,
    options: { origin?: string; headers?: Record<string, string> } = {},
  ): Promise<TestSocket> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.origin !== undefined) headers.Origin = options.origin;
    // Bun's WebSocket accepts a headers option, which a browser's would not.
    const ws = new WebSocket(url, { headers } as unknown as string[]);
    const socket = new TestSocket(ws);
    return new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(socket), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error("websocket upgrade refused")),
        {
          once: true,
        },
      );
    });
  }

  send(text: string): void {
    this.ws.send(text);
  }

  sendBinary(bytes: Uint8Array): void {
    this.ws.send(bytes);
  }

  /** The next text frame, parsed as JSON. */
  async next(timeoutMs = 2000): Promise<DecodedFrame> {
    const text = await this.nextText(timeoutMs);
    return decodeFrame(text);
  }

  async nextText(timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (this.queue.length === 0) {
      if (this.closeInfo)
        throw new Error(
          `socket closed (${this.closeInfo.code}) while waiting for a frame`,
        );
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("timed out waiting for a frame");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.waiter = undefined;
    }
    return this.queue.shift() as string;
  }

  /** Sends a request built by the protocol codec and waits for its response frame. */
  async call<T extends MethodTable, M extends RequestMethods<T>>(
    table: T,
    method: M,
    params: ParamsIn<T, M>,
  ): Promise<
    | { result: unknown }
    | { error: { code: number; message: string; data?: unknown } }
  > {
    const id = this.nextId++;
    this.send(encodeRequest(table, method, id, params));
    const frame = await this.expectResponse(id);
    return frame.kind === "result"
      ? { result: frame.result }
      : { error: frame.error };
  }

  /** Waits for the response to `id`, skipping Hub-initiated frames (pings, events). */
  async expectResponse(id: RpcId) {
    for (;;) {
      const frame = await this.next();
      if (frame.kind === "result" && frame.id === id) return frame;
      if (frame.kind === "error" && frame.id === id) return frame;
      if (frame.kind === "invalid")
        throw new Error("hub sent an invalid frame");
    }
  }

  /** Resolves when the socket closes. */
  closed(timeoutMs = 2000): Promise<CloseInfo> {
    return Promise.race([
      this.closedPromise,
      new Promise<CloseInfo>((_, reject) =>
        setTimeout(
          () => reject(new Error("socket did not close in time")),
          timeoutMs,
        ),
      ),
    ]);
  }

  close(): void {
    this.ws.close();
  }

  // ── Handshakes ────────────────────────────────────────────────────────────────

  /** `client.hello` then `client.auth`. Returns the socket and the auth result. */
  static async client(
    url: string,
    token = TEST_TOKEN,
    origin?: string,
    /** What the client's hello says it can show (OB-92). None: a client before them. */
    features?: string[],
  ) {
    const socket = await TestSocket.connect(
      url,
      origin === undefined ? {} : { origin },
    );
    const hello = await socket.call(ClientToHub, "client.hello", {
      protocolVersion: 0,
      client: { name: "test", version: "0" },
      ...(features !== undefined ? { features } : {}),
    });
    if (!("result" in hello))
      throw new Error(`hello failed: ${JSON.stringify(hello)}`);
    const auth = await socket.call(ClientToHub, "client.auth", {
      method: "token",
      token,
    });
    return { socket, hello, auth };
  }

  /** `node.hello` then `node.auth`. */
  static async node(
    url: string,
    token = TEST_TOKEN,
    device: DeviceInfo = TEST_DEVICE,
  ) {
    const socket = await TestSocket.connect(url);
    const hello = await socket.call(NodeToHub, "node.hello", {
      protocolVersion: 0,
      device,
      tools: [],
    });
    if (!("result" in hello))
      throw new Error(`hello failed: ${JSON.stringify(hello)}`);
    const auth = await socket.call(NodeToHub, "node.auth", {
      method: "token",
      token,
    });
    return { socket, hello, auth };
  }
}

export function errorCode(
  response: { error?: { code: number } } | unknown,
): number | undefined {
  return (response as { error?: { code: number } }).error?.code;
}

// The event-stream harness (H-03) lives with the stream; re-exported for tests/security.
export * from "./stream/testing.ts";

/**
 * DF-65: turns every scope-cut area (sharing, routines, projects, devices) on, for a suite
 * that exercises them on an assembled Hub. A fresh Hub has them off.
 */
export function enableAllFeatures(storage: {
  hubSettings: { set(key: HubFeature, value: boolean): void };
}): void {
  for (const f of HubFeature.options) storage.hubSettings.set(f, true);
}
