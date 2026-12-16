import type { DeviceId } from "@bokybot/protocol";
import { ErrorCode, LIMITS, RpcError } from "@bokybot/protocol";
import { readSessionCookie } from "./accounts/cookie.ts";
import { type Authenticator, createTokenAuthenticator } from "./auth.ts";
import {
  MAX_TRANSCRIBE_BYTES,
  TRANSCRIBE_PATH,
} from "./capabilities/transcribe-limits.ts";
import {
  effectiveAllowedOrigins,
  type HubConfig,
  hostForUrl,
  isLoopbackHost,
  validateConfig,
} from "./config.ts";
import {
  CLOSE,
  Connection,
  type ConnectionDeps,
  type PreAuthPairing,
  type WsData,
} from "./connection.ts";
import { type ConnectionHandler, defaultHandler } from "./handler.ts";
import {
  type AccessPolicy,
  createApp,
  type HubApp,
  hostnameOf,
  SECURITY_HEADERS,
} from "./http.ts";
import { createLogger, type Logger } from "./log.ts";
import { clientAddress } from "./net/client-address.ts";
import { createUiServer } from "./static.ts";

/**
 * What the pre-auth `*.hello` reply says about the Hub. The protocol puts `hubVersion` in
 * a reply any stranger can trigger, so it is a fixed label, not a version (T1.05).
 */
const HUB_LABEL = "bokybot-hub";
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const noJoin = () =>
  Promise.reject(new RpcError(ErrorCode.MethodNotFound, "not implemented"));

/**
 * RD-02: the desktop viewer sockets. The Hub's WebSocket handler hands a `/desktop/…`
 * upgrade to this service instead of making a BokyBot `Connection` of it.
 */
export interface DesktopSockets {
  attach(ws: Bun.ServerWebSocket<WsData>): void;
  message(ws: Bun.ServerWebSocket<WsData>, data: string | Buffer): void;
  close(ws: Bun.ServerWebSocket<WsData>): void;
}

export interface HubDeps {
  /** Decides who may connect. Default: the bootstrap token from the config. */
  authenticator?: Authenticator;
  /** Handles authenticated traffic. Default: `defaultHandler` (everything is "not implemented"). */
  handler?: ConnectionHandler;
  logger?: Logger;
  /** Mounts more HTTP routes ahead of the UI fallback (the API, from H-10 on). */
  routes?: (app: HubApp) => void;
  /** Joining by sign-in (H-12): pre-auth `device.register` / `device.poll`. */
  pairing?: PreAuthPairing;
  /** RD-02: the desktop box viewer sockets, once the assembled Hub has that service. */
  desktop?: DesktopSockets;
  /**
   * DF-19: the Hub's own device, once registered. Given, the Hub also listens on an
   * OS-chosen 127.0.0.1 port that takes `/ws/node` from that device alone, for a Hub bound
   * to one non-loopback address: its node may not dial that over plain `ws://` (N-01).
   */
  ownDevice?: () => DeviceId | undefined;
}

export interface HubServer {
  /** The port actually bound (useful with `BOKY_PORT=0`). */
  port: number;
  hostname: string;
  /** `http://host:port`, for logs and tests. Remember a proxy usually fronts it with TLS. */
  url: string;
  /** DF-19: the loopback port only the Hub's own node may use, when `ownDevice` was given. */
  nodePort?: number;
  /** Live WebSocket connections, authenticated or not. */
  connectionCount(): number;
  /** Closes every connection (1001) and stops listening. Safe to call twice. */
  stop(): Promise<void>;
}

/**
 * OB-47 (Sol's fix round): one request body, read at most `limit` bytes; null when it is
 * larger. The transport accepts an upload-sized request (Bun's `maxRequestBodySize`), so every
 * other route enforces its own smaller cap itself. A declared `content-length` is checked
 * before a byte is read; a chunked body has no length to check, so it is read here and cut at
 * the cap, cancelling the stream rather than draining it. Buffering is bounded by the cap,
 * which is an ordinary JSON request's.
 */
async function cappedBody(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<ArrayBuffer | null> {
  if (!body) return new ArrayBuffer(0);
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out.buffer;
}

/** The one refusal every over-cap request gets, whatever its route. */
const tooLarge = () =>
  new Response("payload too large", {
    status: 413,
    headers: SECURITY_HEADERS,
  });

/**
 * Starts the Hub: HTTP (`/healthz`, the web UI) and WebSockets (`/ws/node`, `/ws/client`) on
 * one port. Throws `ConfigError` if the config is unsafe (see `validateConfig`).
 */
export async function startHub(
  config: HubConfig,
  deps: HubDeps = {},
): Promise<HubServer> {
  validateConfig(config);
  const logger = deps.logger ?? createLogger({ level: config.logLevel });
  logger.addSecret(config.token);

  const authenticator =
    deps.authenticator ?? createTokenAuthenticator({ token: config.token });
  const handler = deps.handler ?? defaultHandler;
  const connections = new Set<Connection>();
  const connectionDeps: ConnectionDeps = {
    config,
    authenticator,
    handler,
    logger,
    hubVersion: HUB_LABEL,
    onClosed: (conn) => connections.delete(conn),
    ...(deps.pairing ? { pairing: deps.pairing } : {}),
  };

  // Filled in once the port is known (it may have been chosen by the OS).
  let policy: AccessPolicy = { origins: new Set(), hosts: null };

  const ui = createUiServer(config.uiDir);
  // U-21: the phone app's browser build, on the Hub's own origin.
  const mobile = config.mobileDir
    ? createUiServer(config.mobileDir)
    : undefined;
  const app = createApp({
    logger,
    ui,
    ...(mobile ? { mobile } : {}),
    policy: () => policy,
    upgrade: (role, req, server) =>
      server.upgrade(req, {
        data: {
          role,
          // Behind a proxy, the client's address, not the proxy's (H-12 review M1).
          remoteAddress: clientAddress(
            server.requestIP(req)?.address ?? "unknown",
            req.headers.get("x-forwarded-for"),
            config.trustedProxyHops ?? 0,
          ),
          ...readSessionCookie(req.headers.get("cookie")),
        } satisfies WsData,
      }),
    ...(deps.routes ? { routes: deps.routes } : {}),
  });

  const sockets = (
    d: ConnectionDeps,
    desktop?: DesktopSockets,
  ): Bun.WebSocketHandler<WsData> => ({
    // The codec enforces the real limits (1 MiB, 16 KiB before auth) and answers
    // PayloadTooLarge. This only caps what the transport buffers before it gets there.
    maxPayloadLength: 2 * LIMITS.frameBytes,
    idleTimeout: 120,
    perMessageDeflate: false,
    // A peer that won't read can't make the Hub buffer without bound.
    backpressureLimit: 16 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      // RD-02: a desktop viewer is the box's own WebSocket, not a BokyBot connection.
      const data = ws.data;
      if (data.role === "desktop") {
        desktop?.attach(ws);
        return;
      }
      const conn = new Connection(
        ws,
        {
          role: data.role,
          remoteAddress: data.remoteAddress,
          ...(data.sessionCookie !== undefined
            ? { sessionCookie: data.sessionCookie }
            : {}),
        },
        d,
      );
      ws.data.conn = conn;
      connections.add(conn);
    },
    message(ws, data) {
      if (ws.data.role === "desktop") {
        desktop?.message(ws, data);
        return;
      }
      ws.data.conn?.onFrame(data);
    },
    drain(ws) {
      ws.data.conn?.onDrain();
    },
    close(ws) {
      if (ws.data.role === "desktop") {
        desktop?.close(ws);
        return;
      }
      ws.data.conn?.cleanup();
    },
  });

  const server = Bun.serve<WsData>({
    hostname: config.host,
    port: config.port,
    // Never show stack traces to a client (T1.05); Bun does in development mode.
    development: false,
    // OB-47: uploads are larger than an ordinary request, so the transport cap is the
    // larger of the two; each route still enforces its own, smaller cap. Every other route
    // is held to `maxBodyBytes`: from the declared length before it is read, and from the
    // stream itself below when a chunked body declares no length at all.
    maxRequestBodySize: Math.max(
      config.maxBodyBytes,
      config.uploadMaxBytes,
      MAX_TRANSCRIBE_BYTES,
    ),
    fetch: async (req, srv) => {
      // An empty or malformed Host can make `req.url` unparsable; the app's own Host check
      // answers 421 for it, so this check steps aside rather than throwing a 500 first.
      let path: string | undefined;
      try {
        path = new URL(req.url).pathname;
      } catch {
        path = undefined;
      }
      const upload = path === "/api/uploads";
      // Voice dictation: a recorded clip is the one other body allowed past the JSON cap,
      // up to its own route's limit (which its `bodyLimit` enforces again).
      const cap =
        path !== undefined &&
        req.method === "POST" &&
        TRANSCRIBE_PATH.test(path)
          ? Math.max(config.maxBodyBytes, MAX_TRANSCRIBE_BYTES)
          : config.maxBodyBytes;
      const declared = Number(req.headers.get("content-length") ?? "0");
      if (
        path !== undefined &&
        !upload &&
        Number.isFinite(declared) &&
        declared > cap
      ) {
        return tooLarge();
      }
      let request = req;
      // A chunked body has no declared length to check. It is buffered up to the ordinary
      // cap and refused past it, on every route but `/api/uploads`, whose own reader enforces
      // the larger upload cap.
      if (
        !upload &&
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        (!req.headers.has("content-length") ||
          req.headers.has("transfer-encoding"))
      ) {
        const body = await cappedBody(req.body, cap);
        if (body === null) return tooLarge();
        // Drop the framing this Request no longer uses, and give Hono an exact length so the
        // new body reads as the one request the client meant.
        const headers = new Headers(req.headers);
        headers.delete("transfer-encoding");
        headers.set("content-length", String(body.byteLength));
        request = new Request(req.url, {
          method: req.method,
          headers,
          body,
        });
      }
      return app.fetch(request, { server: srv });
    },
    error: (err) => {
      logger.error("server error", { err });
      // Bun answers this one itself, outside Hono: the headers have to be added here.
      return new Response("internal error", {
        status: 500,
        headers: SECURITY_HEADERS,
      });
    },
    websocket: sockets(connectionDeps, deps.desktop),
  });

  const port = server.port ?? config.port;
  const ownDevice = deps.ownDevice;
  let nodeServer: ReturnType<typeof Bun.serve> | undefined;
  if (ownDevice) {
    try {
      nodeServer = Bun.serve<WsData>({
        hostname: "127.0.0.1",
        port: 0,
        development: false,
        maxRequestBodySize: 0,
        fetch(req, srv) {
          // A node sends no Origin; a browser page always does, so none gets in (T1.05).
          if (
            new URL(req.url).pathname === "/ws/node" &&
            req.headers.get("upgrade")?.toLowerCase() === "websocket" &&
            !req.headers.has("origin") &&
            srv.upgrade(req, {
              data: {
                role: "node",
                remoteAddress: srv.requestIP(req)?.address ?? "unknown",
              } satisfies WsData,
            })
          ) {
            return undefined;
          }
          return new Response("not found", {
            status: 404,
            headers: SECURITY_HEADERS,
          });
        },
        // No joining and no token here: only the Hub's own device, by its signature. The
        // hello still names the Hub's key, which the node checks against its pin (SEC-30).
        websocket: sockets({
          ...connectionDeps,
          ...(deps.pairing
            ? {
                pairing: {
                  hubKeyId: deps.pairing.hubKeyId,
                  register: noJoin,
                  poll: noJoin,
                },
              }
            : {}),
          authenticator: {
            async authenticate(role, token, ctx) {
              const own = ownDevice();
              if (
                role !== "node" ||
                ctx.method !== "device-sig" ||
                own === undefined ||
                ctx.deviceSig?.deviceId !== own
              ) {
                return null;
              }
              const id = await authenticator.authenticate(role, token, ctx);
              return id?.role === "node" && id.deviceId === own ? id : null;
            },
          },
        }),
      });
    } catch (err) {
      // The Hub serves without its own node rather than not at all.
      logger.error("the Hub's own node listener could not start on 127.0.0.1", {
        err,
      });
    }
  }
  const origins = effectiveAllowedOrigins(config, port);
  const loopback = isLoopbackHost(config.host);
  const boundHost = hostnameOf(hostForUrl(config.host));
  policy = {
    origins,
    hosts: loopback
      ? new Set([
          ...LOOPBACK_HOSTS,
          // The address it is bound to is a name it answers to, whatever the list says.
          ...(boundHost ? [boundHost] : []),
          ...[...origins].flatMap((o) => {
            const h = hostnameOf(new URL(o).host);
            return h ? [h] : [];
          }),
        ])
      : null,
  };

  logger.info("hub listening", {
    host: server.hostname,
    port,
    loopbackOnly: loopback,
    allowedOrigins: [...origins],
  });
  if (!loopback) {
    logger.warn(
      "listening beyond loopback: TLS must be terminated in front of this port, and only that front door may reach it",
    );
    if (origins.size === 0) {
      logger.warn(
        "BOKY_ALLOWED_ORIGINS is empty: browsers can't open a WebSocket; only nodes and scripts can connect",
      );
    }
  }
  void ui.available().then((ok) => {
    if (!ok) {
      logger.warn(
        "web UI not found: build it with `bun run --filter @bokybot/ui build` or set BOKY_UI_DIR",
        {
          uiDir: config.uiDir,
        },
      );
    }
  });

  let stopping: Promise<void> | undefined;
  return {
    port,
    hostname: server.hostname ?? config.host,
    ...(nodeServer?.port ? { nodePort: nodeServer.port } : {}),
    url: `http://${hostForUrl(config.host)}:${port}`,
    connectionCount: () => connections.size,
    stop() {
      stopping ??= (async () => {
        for (const conn of [...connections]) {
          conn.close(CLOSE.goingAway, "hub stopping");
        }
        await Promise.all([server.stop(true), nodeServer?.stop(true)]);
        logger.info("hub stopped");
      })();
      return stopping;
    },
  };
}
