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
  rawPathOf,
  SECURITY_HEADERS,
} from "./http.ts";
import { createLogger, type Logger } from "./log.ts";
import { clientAddress } from "./net/client-address.ts";
import { createUiServer } from "./static.ts";

const HUB_LABEL = "bokybot-hub";
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const noJoin = () =>
  Promise.reject(new RpcError(ErrorCode.MethodNotFound, "not implemented"));

export interface DesktopSockets {
  attach(ws: Bun.ServerWebSocket<WsData>): void;
  message(ws: Bun.ServerWebSocket<WsData>, data: string | Buffer): void;
  close(ws: Bun.ServerWebSocket<WsData>): void;
}

export interface HubDeps {
  authenticator?: Authenticator;
  handler?: ConnectionHandler;
  logger?: Logger;
  routes?: (app: HubApp) => void;
  pairing?: PreAuthPairing;
  desktop?: DesktopSockets;
  ownDevice?: () => DeviceId | undefined;
  /** Called immediately once `Bun.serve` binds so callers can track ephemeral `BOKY_PORT=0`. */
  onListening?: (port: number) => void;
}

export interface HubServer {
  port: number;
  hostname: string;
  url: string;
  nodePort?: number;
  connectionCount(): number;
  stop(): Promise<void>;
}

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

const tooLarge = () =>
  new Response("payload too large", {
    status: 413,
    headers: SECURITY_HEADERS,
  });

const badRequest = (message: string) =>
  new Response(message, {
    status: 400,
    headers: SECURITY_HEADERS,
  });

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

  let policy: AccessPolicy = { origins: new Set(), hosts: null };
  const ui = createUiServer(config.uiDir);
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
    maxPayloadLength: 2 * LIMITS.frameBytes,
    idleTimeout: 120,
    perMessageDeflate: false,
    backpressureLimit: 16 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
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
    development: false,
    maxRequestBodySize: Math.max(
      config.maxBodyBytes,
      config.uploadMaxBytes,
      MAX_TRANSCRIBE_BYTES,
    ),
    fetch: async (req, srv) => {
      const path = rawPathOf(req.url);
      const upload = path === "/api/uploads";
      const cap =
        req.method === "POST" && TRANSCRIBE_PATH.test(path)
          ? Math.max(config.maxBodyBytes, MAX_TRANSCRIBE_BYTES)
          : config.maxBodyBytes;
      const cl = req.headers.get("content-length");
      if (cl !== null && !/^\d+$/.test(cl.trim())) {
        return badRequest("invalid content-length");
      }
      const declared = cl === null ? 0 : Number(cl.trim());
      if (!upload && (!Number.isSafeInteger(declared) || declared > cap)) {
        return tooLarge();
      }
      let request = req;
      if (
        !upload &&
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        req.body !== null &&
        (cl === null || req.headers.has("transfer-encoding"))
      ) {
        const body = await cappedBody(req.body, cap);
        if (body === null) return tooLarge();
        const headers = new Headers(req.headers);
        headers.delete("transfer-encoding");
        headers.set("content-length", String(body.byteLength));
        request = new Request(req.url, { method: req.method, headers, body });
      }
      const peerAddress = srv.requestIP(req)?.address;
      return app.fetch(request, { server: srv, peerAddress });
    },
    error: (err) => {
      logger.error("server error", { err });
      return new Response("internal error", {
        status: 500,
        headers: SECURITY_HEADERS,
      });
    },
    websocket: sockets(connectionDeps, deps.desktop),
  });

  const port = server.port ?? config.port;
  deps.onListening?.(port);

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
          if (
            rawPathOf(req.url) === "/ws/node" &&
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
        { uiDir: config.uiDir },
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
