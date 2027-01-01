import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type BotId,
  type ClientToHub,
  DESKTOP_COOKIE_TTL_MS,
  DESKTOP_MAX_TUNNELS,
  DESKTOP_REQUEST_BODY_MAX,
  DESKTOP_RESPONSE_BODY_MAX,
  type DesktopBoxId,
  type DesktopBoxView,
  type DesktopDeviceView,
  type DesktopRuntime,
  type DesktopTunnelId,
  type DeviceId,
  ErrorCode,
  isSandboxDesktopBoxId,
  type NodeToHub,
  RpcError,
  sandboxDesktopBoxId,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { NodeRegistry } from "../nodes/registry.ts";
import type { BotsRepo } from "../storage/bots.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { EventStream } from "../stream/index.ts";

export const DESKTOP_COOKIE = "bokybot_desktop";

export interface DesktopCookie {
  userId: UserId;
  deviceId: DeviceId;
  boxId: DesktopBoxId;
  expiresAt: number;
}
export interface DesktopGrant extends DesktopCookie {
  renew: string | null;
}
export interface DesktopServiceOptions {
  devices: DevicesRepo;
  bots?: Pick<BotsRepo, "listVisible" | "getVisible"> | undefined;
  resolveSandboxHostDevice?: () => DeviceId | null;
  registry: Pick<NodeRegistry, "get">;
  stream: Pick<EventStream, "publish">;
  logger: Logger;
  now?: () => number;
  secret?: Uint8Array;
  secureCookies?: boolean;
  cookieTtlMs?: number;
  tunnelTimeoutMs?: number;
  publicOrigin?: () => string | undefined;
}
export interface DesktopSocket {
  data: { desktop?: { tunnelId: string } };
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
}
export interface DesktopService {
  handler: {
    client: PeerHandler<typeof ClientToHub, ClientConnection>;
    node: PeerHandler<typeof NodeToHub, NodeConnection>;
  };
  state(userId: UserId, deviceId: DeviceId): Promise<DesktopDeviceView>;
  registerSandboxBox(entry: {
    boxId: DesktopBoxId;
    userId: UserId;
    botId: BotId;
    deviceId: DeviceId;
  }): void;
  revokeSandboxBot(botId: BotId): void;
  mint(
    userId: UserId,
    deviceId: DeviceId | undefined,
    boxId: string,
  ): Promise<{ cookie: string; path: string }>;
  verify(cookieHeader: string | undefined, boxId: string): DesktopCookie | null;
  expiring(grant: Pick<DesktopCookie, "expiresAt">): boolean;
  http(
    grant: DesktopGrant,
    request: {
      method: string;
      path: string;
      headers: Array<[string, string]>;
      body?: Uint8Array;
    },
    signal?: AbortSignal,
  ): Promise<{
    status: number;
    headers: Array<[string, string]>;
    body: Uint8Array;
  }>;
  attach(
    socket: DesktopSocket,
    grant: Pick<DesktopCookie, "userId" | "deviceId" | "boxId">,
    tunnelId: DesktopTunnelId,
    path: string,
  ): void;
  onMessage(socket: DesktopSocket, data: string | Buffer | ArrayBuffer): void;
  onClose(socket: DesktopSocket): void;
  cookieLine(value: string, boxId: string): string;
  forgetDevice(deviceId: DeviceId): void;
  close(): void;
}

interface HubTunnel {
  id: DesktopTunnelId;
  deviceId: DeviceId;
  boxId: DesktopBoxId;
  kind: "http" | "ws";
  nextSeq: number;
  chunks: Uint8Array[];
  bytes: number;
  done: boolean;
  resolve?: (r: {
    status: number;
    headers: Array<[string, string]>;
    body: Uint8Array;
  }) => void;
  reject?: (error: RpcError) => void;
  socket?: DesktopSocket;
  queue: Array<{ bytes: Uint8Array; binary: boolean }>;
  partial?: Uint8Array[];
  partialBytes?: number;
  queuedBytes: number;
  timer?: ReturnType<typeof setTimeout>;
  status: number;
  headers: Array<[string, string]>;
  ready: boolean;
  finished: boolean;
}

const MAX_BROWSER_QUEUE_BYTES = 1024 * 1024;
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_FORWARDED_HEADERS = 32;
const UNSUPPORTED_TEXT =
  "this device's BokyBot has no desktop box; update BokyBot on it";
const FORWARD_REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-language",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "origin",
  "pragma",
  "range",
  "user-agent",
]);

const hmac = (secret: Uint8Array, payload: string) =>
  createHmac("sha256", secret).update(payload, "utf8").digest("base64url");

function concatChunks(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function newDesktopTunnelId(): DesktopTunnelId {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let body = "";
  for (const b of randomBytes(24)) body += alphabet[b & 31] as string;
  return `dtl_${body}` as DesktopTunnelId;
}

export function createDesktop(options: DesktopServiceOptions): DesktopService {
  const now = options.now ?? Date.now;
  const secret = options.secret ?? randomBytes(32);
  const cookieTtlMs = options.cookieTtlMs ?? DESKTOP_COOKIE_TTL_MS;
  const tunnelTimeoutMs = options.tunnelTimeoutMs ?? 2 * 60_000;
  const log = options.logger;
  const cached = new Map<
    string,
    { runtime: DesktopRuntime | null; boxes: DesktopBoxView[] }
  >();
  const owners = new Map<string, UserId>();
  const sandboxBoxes = new Map<
    DesktopBoxId,
    { userId: UserId; botId: BotId; deviceId: DeviceId }
  >();
  const tunnels = new Map<string, HubTunnel>();
  const sockets = new Map<string, DesktopSocket>();
  let closed = false;

  const live = (id: DeviceId) => options.registry.get(id) ?? null;
  const liveNode = (id: DeviceId) => {
    const n = live(id);
    if (!n) throw new RpcError(ErrorCode.NotFound, "the device is not online");
    return n.conn;
  };
  const ownDevice = (userId: UserId, deviceId: DeviceId) => {
    const d = options.devices.get(userId, deviceId);
    if (!d || d.revokedAt !== undefined)
      throw new RpcError(ErrorCode.NotFound, "no such device");
    return d;
  };
  const boxIdOf = (value: string): DesktopBoxId => {
    if (!/^dsb_[A-Za-z0-9]{6,64}$/.test(value))
      throw new RpcError(ErrorCode.NotFound, "no such desktop");
    return value as DesktopBoxId;
  };
  const viewFor = (
    deviceId: DeviceId,
    runtime: DesktopRuntime | null,
    boxes: readonly DesktopBoxView[],
    online: boolean,
    supported = true,
  ): DesktopDeviceView => ({
    deviceId,
    runtime,
    online,
    boxes: boxes.map((b) => ({ ...b, deviceId })),
    ...(supported ? {} : { supported: false }),
  });

  const cache = (userId: UserId, view: DesktopDeviceView) => {
    owners.set(view.deviceId, userId);
    cached.set(view.deviceId, { runtime: view.runtime, boxes: view.boxes });
    try {
      options.stream.publish(userId, {
        type: "desktop.updated",
        data: { desktop: view },
      });
    } catch (e) {
      log.debug("could not publish a desktop change", {
        error: e instanceof Error ? e.name : typeof e,
      });
    }
  };

  const forget = (t: HubTunnel) => {
    t.done = true;
    if (t.timer !== undefined) clearTimeout(t.timer);
    delete t.timer;
    tunnels.delete(t.id);
  };

  const failTunnel = (t: HubTunnel, code: number, msg: string) => {
    if (!t.done) {
      log.warn("a desktop tunnel failed", {
        deviceId: t.deviceId,
        box: t.boxId,
        kind: t.kind,
        code,
      });
      t.reject?.(new RpcError(code, msg));
      t.socket?.close(1011, "the desktop went away");
    }
    forget(t);
  };

  const closeDeviceTunnels = (
    deviceId: DeviceId,
    msg: string,
    wsCode: number,
    dropSockets = false,
  ) => {
    for (const t of [...tunnels.values()]) {
      if (t.deviceId !== deviceId) continue;
      if (t.kind === "http") failTunnel(t, ErrorCode.Internal, msg);
      else {
        t.socket?.close(wsCode, msg);
        if (dropSockets) sockets.delete(t.id);
        forget(t);
      }
    }
  };

  const state = async (
    userId: UserId,
    deviceId: DeviceId,
  ): Promise<DesktopDeviceView> => {
    ownDevice(userId, deviceId);
    const node = live(deviceId);
    const known = cached.get(deviceId);
    if (!node)
      return viewFor(
        deviceId,
        known?.runtime ?? null,
        known?.boxes ?? [],
        false,
      );
    try {
      const listed = await node.conn.request(
        "desktop.list",
        {},
        { timeoutMs: 10_000 },
      );
      const view = viewFor(deviceId, listed.runtime, listed.boxes, true);
      cache(userId, view);
      return view;
    } catch (error) {
      if (
        error instanceof RpcError &&
        error.code === ErrorCode.MethodNotFound
      ) {
        log.info("this device's node has no desktop box (RD-03)", { deviceId });
        const view = viewFor(
          deviceId,
          known?.runtime ?? null,
          known?.boxes ?? [],
          true,
          false,
        );
        cache(userId, view);
        return view;
      }
      log.warn("a device did not answer its desktop list", {
        deviceId,
        error: error instanceof Error ? error.name : typeof error,
      });
      return viewFor(
        deviceId,
        known?.runtime ?? null,
        known?.boxes ?? [],
        false,
      );
    }
  };

  const afterAction = (
    userId: UserId,
    deviceId: DeviceId,
    box?: DesktopBoxView,
    deleted?: DesktopBoxId,
  ): DesktopDeviceView => {
    const known = cached.get(deviceId);
    let boxes = known?.boxes ?? [];
    if (box)
      boxes = boxes.some((b) => b.id === box.id)
        ? boxes.map((b) => (b.id === box.id ? { ...box, deviceId } : b))
        : [...boxes, { ...box, deviceId }];
    if (deleted) boxes = boxes.filter((b) => b.id !== deleted);
    const view = viewFor(
      deviceId,
      known?.runtime ?? null,
      boxes,
      live(deviceId) !== null,
    );
    cache(userId, view);
    return view;
  };

  const sendData = (t: HubTunnel, data: string, binary: boolean) => {
    void live(t.deviceId)
      ?.conn.request(
        "desktop.tunnel.send",
        { tunnelId: t.id, data, binary },
        { timeoutMs: 10_000 },
      )
      .catch(() => failTunnel(t, ErrorCode.Internal, "the tunnel failed"));
  };
  const sendEnd = (
    t: HubTunnel,
    reason: "done" | "error" | "busy" | "timeout" = "error",
  ) => {
    void live(t.deviceId)
      ?.conn.request(
        "desktop.tunnel.end",
        { tunnelId: t.id, reason },
        { timeoutMs: 5000 },
      )
      .catch(() => undefined);
  };

  const finishHttp = (t: HubTunnel) => {
    if (t.done || !t.ready) return;
    t.resolve?.({
      status: t.status,
      headers: t.headers,
      body: concatChunks(t.chunks, t.bytes),
    });
    t.done = true;
  };

  const receive = (
    t: HubTunnel,
    piece: Uint8Array,
    binary: boolean,
    last: boolean,
    more = false,
  ) => {
    let chunk = piece;
    if (t.kind === "http") {
      t.bytes += chunk.byteLength;
      if (t.bytes > DESKTOP_RESPONSE_BODY_MAX) {
        sendEnd(t, "busy");
        return failTunnel(
          t,
          ErrorCode.PayloadTooLarge,
          "the response is too large",
        );
      }
      if (chunk.byteLength > 0) t.chunks.push(chunk);
      if (last) {
        t.finished = true;
        finishHttp(t);
      }
      return;
    }
    if (more || (t.partial && t.partial.length > 0)) {
      const size = (t.partialBytes ?? 0) + chunk.byteLength;
      if (size > MAX_WS_MESSAGE_BYTES) {
        sendEnd(t, "busy");
        return failTunnel(
          t,
          ErrorCode.Internal,
          "a desktop message is too large",
        );
      }
      t.partial = [...(t.partial ?? []), chunk];
      t.partialBytes = size;
      if (more) return;
      chunk = concatChunks(t.partial, size);
      t.partial = [];
      t.partialBytes = 0;
    }
    if (t.socket) {
      try {
        t.socket.send(
          binary ? Buffer.from(chunk) : Buffer.from(chunk).toString("utf8"),
        );
      } catch {
        sendEnd(t, "error");
        failTunnel(t, ErrorCode.Internal, "the browser is gone");
      }
      return;
    }
    if (t.queuedBytes + chunk.byteLength > MAX_BROWSER_QUEUE_BYTES) {
      sendEnd(t, "busy");
      return failTunnel(t, ErrorCode.Internal, "the viewer is behind");
    }
    t.queue.push({ bytes: chunk, binary });
    t.queuedBytes += chunk.byteLength;
  };

  const makeTunnel = (
    id: DesktopTunnelId,
    deviceId: DeviceId,
    boxId: DesktopBoxId,
    kind: "http" | "ws",
    socket?: DesktopSocket,
  ): HubTunnel => ({
    id,
    deviceId,
    boxId,
    kind,
    nextSeq: 0,
    chunks: [],
    bytes: 0,
    done: false,
    ...(socket ? { socket } : {}),
    queue: [],
    queuedBytes: 0,
    status: kind === "ws" ? 101 : 502,
    headers: [],
    ready: kind === "ws",
    finished: false,
  });

  const callBoxAction = async (
    userId: UserId,
    deviceId: DeviceId,
    rawBoxId: string,
    method: "desktop.stop" | "desktop.delete",
  ) => {
    ownDevice(userId, deviceId);
    const boxId = boxIdOf(rawBoxId);
    const result = await liveNode(deviceId).request(
      method,
      { boxId },
      { timeoutMs: 90_000 },
    );
    log.info(
      method === "desktop.stop"
        ? "a desktop box stopped"
        : "a desktop box was deleted",
      { deviceId, box: boxId },
    );
    return {
      desktop: afterAction(
        userId,
        deviceId,
        method === "desktop.stop"
          ? (result as { box: DesktopBoxView }).box
          : undefined,
        method === "desktop.delete" ? boxId : undefined,
      ),
    };
  };

  return {
    handler: {
      client: {
        methods: {
          "desktop.list": async (c, p) => ({
            desktop: await state(c.identity.userId, p.deviceId),
          }),
          "desktop.start": async (c, p) => {
            const userId = c.identity.userId;
            ownDevice(userId, p.deviceId);
            const connNode = liveNode(p.deviceId);
            const publicOrigin = options.publicOrigin?.();
            try {
              const result = await connNode.request(
                "desktop.start",
                publicOrigin === undefined ? {} : { publicOrigin },
                { timeoutMs: 20 * 60_000 },
              );
              log.info("a desktop box started", {
                deviceId: p.deviceId,
                box: result.box.id,
              });
              return { desktop: afterAction(userId, p.deviceId, result.box) };
            } catch (error) {
              if (
                error instanceof RpcError &&
                error.code === ErrorCode.MethodNotFound
              ) {
                log.info("this device's node has no desktop box (RD-03)", {
                  deviceId: p.deviceId,
                });
                throw new RpcError(ErrorCode.MethodNotFound, UNSUPPORTED_TEXT);
              }
              log.warn("a desktop box did not start", {
                deviceId: p.deviceId,
                error: error instanceof RpcError ? error.code : "internal",
              });
              throw error;
            }
          },
          "desktop.stop": (c, p) =>
            callBoxAction(
              c.identity.userId,
              p.deviceId,
              p.boxId,
              "desktop.stop",
            ),
          "desktop.delete": (c, p) =>
            callBoxAction(
              c.identity.userId,
              p.deviceId,
              p.boxId,
              "desktop.delete",
            ),
        },
      },
      node: {
        onOpen: () => {},
        onClose: (c) => {
          const deviceId = c.identity.deviceId;
          closeDeviceTunnels(deviceId, "the device disconnected", 1011);
          const owner = owners.get(deviceId);
          const known = cached.get(deviceId);
          if (owner && known) {
            cache(owner, viewFor(deviceId, known.runtime, known.boxes, false));
          }
        },
        methods: {
          "desktop.boxes": (conn, p) => {
            const node = live(conn.identity.deviceId);
            if (!node || node.conn !== conn) return { accepted: 0 };
            const view = viewFor(
              conn.identity.deviceId,
              p.runtime,
              p.boxes,
              true,
            );
            cache(node.userId, view);
            return { accepted: view.boxes.length };
          },
          "desktop.tunnel.data": (conn, p) => {
            const t = tunnels.get(p.tunnelId);
            if (
              !t ||
              t.deviceId !== conn.identity.deviceId ||
              p.seq < t.nextSeq
            )
              return { ok: true as const };
            if (p.seq !== t.nextSeq) {
              failTunnel(t, ErrorCode.Internal, "the tunnel lost a frame");
              return { ok: true as const };
            }
            t.nextSeq += 1;
            receive(
              t,
              new Uint8Array(Buffer.from(p.data, "base64")),
              p.binary === true,
              p.last === true,
              p.more === true,
            );
            return { ok: true as const };
          },
          "desktop.tunnel.end": (conn, p) => {
            const t = tunnels.get(p.tunnelId);
            if (!t || t.deviceId !== conn.identity.deviceId)
              return { ok: true as const };
            if (t.kind === "http")
              failTunnel(
                t,
                ErrorCode.Internal,
                "the desktop closed the request",
              );
            else {
              t.socket?.close(1000, "the desktop closed");
              forget(t);
            }
            return { ok: true as const };
          },
        },
      },
    },
    state,
    registerSandboxBox(entry) {
      if (!isSandboxDesktopBoxId(entry.boxId)) return;
      sandboxBoxes.set(entry.boxId, {
        userId: entry.userId,
        botId: entry.botId,
        deviceId: entry.deviceId,
      });
    },
    revokeSandboxBot(botId) {
      for (const [boxId, entry] of [...sandboxBoxes.entries()]) {
        if (entry.botId !== botId) continue;
        sandboxBoxes.delete(boxId);
        for (const t of [...tunnels.values()]) {
          if (t.boxId !== boxId) continue;
          t.socket?.close(1008, "access revoked");
          sendEnd(t, "done");
          forget(t);
        }
      }
    },
    async mint(userId, deviceId, rawBoxId) {
      const boxId = boxIdOf(rawBoxId);
      if (isSandboxDesktopBoxId(boxId)) {
        // Strict per-(userId, botId) authorization for isolated sandbox desktop boxes.
        // Same-origin safety (C2): interactive viewing is limited to bots owned by the
        // viewer so a shared bot owned by another user cannot serve same-origin HTML.
        let targetDeviceId: DeviceId | undefined;
        const registered = sandboxBoxes.get(boxId);
        if (registered) {
          const ownedBot = options.bots?.getVisible(userId, registered.botId);
          if (
            registered.userId !== userId ||
            (options.bots && (!ownedBot || ownedBot.userId !== userId))
          ) {
            if (registered.userId === userId) {
              sandboxBoxes.delete(boxId);
              for (const t of [...tunnels.values()]) {
                if (t.boxId !== boxId) continue;
                t.socket?.close(1008, "access revoked");
                sendEnd(t, "done");
                forget(t);
              }
            }
            throw new RpcError(ErrorCode.NotFound, "no such desktop");
          }
          targetDeviceId = registered.deviceId;
        } else if (options.bots && options.resolveSandboxHostDevice) {
          // Recover mapping after a Hub restart by matching against bots owned by this user.
          const visible = options.bots
            .listVisible(userId)
            .filter((b) => b.userId === userId);
          for (const bot of visible) {
            const expected = await sandboxDesktopBoxId(bot.id, userId);
            if (expected === boxId) {
              const hostId = options.resolveSandboxHostDevice();
              if (hostId) {
                targetDeviceId = hostId;
                sandboxBoxes.set(boxId, {
                  userId,
                  botId: bot.id,
                  deviceId: hostId,
                });
              }
              break;
            }
          }
        }
        if (targetDeviceId === undefined) {
          throw new RpcError(ErrorCode.NotFound, "no such desktop");
        }
        if (!live(targetDeviceId)) {
          throw new RpcError(ErrorCode.Conflict, "device_offline");
        }
        const payload = `${boxId}.${userId}.${targetDeviceId}.${now() + cookieTtlMs}`;
        return {
          cookie: `${payload}.${hmac(secret, payload)}`,
          path: `/desktop/${boxId}/`,
        };
      }
      if (deviceId === undefined) {
        throw new RpcError(ErrorCode.NotFound, "no such desktop");
      }
      ownDevice(userId, deviceId);
      if (!live(deviceId))
        throw new RpcError(ErrorCode.Conflict, "device_offline");
      let known = cached.get(deviceId);
      let box = known?.boxes.find((b) => b.id === boxId);
      if (box?.state !== "running") {
        known = await state(userId, deviceId);
        box = known.boxes.find((b) => b.id === boxId);
      }
      if (!box) throw new RpcError(ErrorCode.NotFound, "no such desktop");
      if (box.state !== "running")
        throw new RpcError(ErrorCode.Conflict, "desktop_stopped");
      const payload = `${boxId}.${userId}.${deviceId}.${now() + cookieTtlMs}`;
      return {
        cookie: `${payload}.${hmac(secret, payload)}`,
        path: `/desktop/${boxId}/`,
      };
    },
    verify(header, boxId) {
      if (header === undefined) return null;
      for (const part of header.split(";")) {
        const eq = part.indexOf("=");
        if (eq < 0 || part.slice(0, eq).trim() !== DESKTOP_COOKIE) continue;
        const bits = part
          .slice(eq + 1)
          .trim()
          .split(".");
        if (bits.length !== 5) continue;
        const [cookieBox, userId, deviceId, expiry, sig] = bits as [
          string,
          string,
          string,
          string,
          string,
        ];
        if (cookieBox !== boxId) continue;
        const a = Buffer.from(sig);
        const b = Buffer.from(hmac(secret, bits.slice(0, 4).join(".")));
        const expiresAt = Number(expiry);
        if (
          a.length === b.length &&
          timingSafeEqual(a, b) &&
          Number.isFinite(expiresAt) &&
          expiresAt > now() &&
          userId.startsWith("usr_") &&
          deviceId.startsWith("dev_")
        ) {
          return {
            boxId: cookieBox as DesktopBoxId,
            userId: userId as UserId,
            deviceId: deviceId as DeviceId,
            expiresAt,
          };
        }
      }
      return null;
    },
    expiring: (grant) => grant.expiresAt - now() < 5 * 60_000,
    cookieLine: (value, boxId) =>
      [
        `${DESKTOP_COOKIE}=${value}`,
        `Path=/desktop/${boxId}/`,
        "HttpOnly",
        "SameSite=Strict",
        `Max-Age=${Math.floor(cookieTtlMs / 1000)}`,
        ...(options.secureCookies ? ["Secure"] : []),
      ].join("; "),
    async http(grant, request, signal) {
      const { deviceId, boxId } = grant;
      if (!live(deviceId))
        throw new RpcError(ErrorCode.NotFound, "no such desktop");
      let active = 0;
      for (const t of tunnels.values())
        if (t.deviceId === deviceId && !t.done) active++;
      if (active >= DESKTOP_MAX_TUNNELS)
        throw new RpcError(ErrorCode.Conflict, "the desktop is busy");
      const id = newDesktopTunnelId();
      const t = makeTunnel(id, deviceId, boxId, "http");
      tunnels.set(id, t);
      log.debug("a desktop request opened", {
        deviceId,
        box: boxId,
        method: request.method,
      });

      const done = new Promise<{
        status: number;
        headers: Array<[string, string]>;
        body: Uint8Array;
      }>((resolve, reject) => {
        t.resolve = resolve;
        t.reject = reject;
      });
      t.timer = setTimeout(
        () =>
          failTunnel(
            t,
            ErrorCode.Internal,
            "the desktop did not answer in time",
          ),
        tunnelTimeoutMs,
      );
      t.timer.unref?.();
      const abort = () => {
        sendEnd(t, "error");
        failTunnel(t, ErrorCode.Internal, "the request was cancelled");
      };
      signal?.addEventListener("abort", abort, { once: true });

      const forwarded: Array<[string, string]> = [];
      for (const [name, value] of request.headers) {
        const lower = name.toLowerCase();
        if (
          FORWARD_REQUEST_HEADERS.has(lower) &&
          forwarded.length < MAX_FORWARDED_HEADERS
        )
          forwarded.push([lower, value]);
      }
      const body =
        request.body && request.body.byteLength > 0
          ? Buffer.from(
              request.body.slice(0, DESKTOP_REQUEST_BODY_MAX),
            ).toString("base64")
          : undefined;
      const node = live(deviceId);
      if (!node) throw new RpcError(ErrorCode.NotFound, "no such desktop");
      try {
        const opened = await node.conn.request(
          "desktop.tunnel.open",
          {
            tunnelId: id,
            boxId,
            kind: "http",
            path: request.path,
            method: request.method as
              | "GET"
              | "HEAD"
              | "POST"
              | "PUT"
              | "PATCH"
              | "DELETE"
              | "OPTIONS",
            headers: forwarded,
            ...(body !== undefined ? { body } : {}),
          },
          { timeoutMs: 20_000 },
        );
        if (opened.kind !== "http") {
          failTunnel(t, ErrorCode.Internal, "the desktop refused the request");
          throw new RpcError(
            ErrorCode.Internal,
            "the desktop refused the request",
          );
        }
        t.status = opened.status;
        t.headers = opened.headers;
        t.ready = true;
        if (opened.data !== "") {
          const b = new Uint8Array(Buffer.from(opened.data, "base64"));
          t.bytes += b.byteLength;
          t.chunks.push(b);
        }
        if (opened.last || t.finished) {
          t.finished = true;
          finishHttp(t);
        }
      } catch (error) {
        signal?.removeEventListener("abort", abort);
        void done.catch(() => undefined);
        failTunnel(t, ErrorCode.Internal, "the desktop did not answer");
        throw error instanceof RpcError
          ? error
          : new RpcError(ErrorCode.Internal, "the desktop did not answer");
      }
      try {
        return await done;
      } finally {
        signal?.removeEventListener("abort", abort);
        forget(t);
      }
    },
    attach(socket, grant, tunnelId, path) {
      const t = makeTunnel(tunnelId, grant.deviceId, grant.boxId, "ws", socket);
      tunnels.set(t.id, t);
      sockets.set(t.id, socket);
      socket.data.desktop = { tunnelId: t.id };
      log.info("a viewer opened a desktop", {
        deviceId: grant.deviceId,
        box: grant.boxId,
      });
      t.timer = setTimeout(() => {
        sendEnd(t, "timeout");
        failTunnel(t, ErrorCode.Internal, "the desktop did not open in time");
      }, 20_000);
      t.timer.unref?.();
      const node = live(grant.deviceId);
      if (!node) return failTunnel(t, ErrorCode.NotFound, "no such desktop");
      void node.conn
        .request(
          "desktop.tunnel.open",
          { tunnelId: t.id, boxId: grant.boxId, kind: "ws", path },
          { timeoutMs: 20_000 },
        )
        .then(() => {
          if (t.timer !== undefined) clearTimeout(t.timer);
          delete t.timer;
          for (const frame of t.queue)
            sendData(
              t,
              Buffer.from(frame.bytes).toString("base64"),
              frame.binary,
            );
          t.queue = [];
          t.queuedBytes = 0;
        })
        .catch(() =>
          failTunnel(t, ErrorCode.Internal, "the desktop did not open"),
        );
    },
    onMessage(socket, data) {
      const id = socket.data.desktop?.tunnelId;
      const t = id === undefined ? undefined : tunnels.get(id);
      if (!t || t.done) return;
      const binary = typeof data !== "string";
      const bytes = binary
        ? new Uint8Array(data as ArrayBuffer | Buffer)
        : new Uint8Array(Buffer.from(data, "utf8"));
      if (t.timer !== undefined && t.socket !== undefined) {
        if (t.queuedBytes + bytes.byteLength > MAX_BROWSER_QUEUE_BYTES)
          return failTunnel(
            t,
            ErrorCode.Internal,
            "the desktop is not answering",
          );
        t.queue.push({ bytes, binary });
        t.queuedBytes += bytes.byteLength;
        return;
      }
      sendData(t, Buffer.from(bytes).toString("base64"), binary);
    },
    onClose(socket) {
      const id = socket.data.desktop?.tunnelId;
      if (id === undefined) return;
      const t = tunnels.get(id);
      sockets.delete(id);
      if (!t || t.done) return;
      log.info("a viewer left a desktop", {
        deviceId: t.deviceId,
        box: t.boxId,
      });
      sendEnd(t, "done");
      forget(t);
    },
    forgetDevice(deviceId) {
      cached.delete(deviceId);
      owners.delete(deviceId);
      closeDeviceTunnels(deviceId, "the device was deleted", 1008, true);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const t of [...tunnels.values()]) {
        t.socket?.close(1001, "the Hub is stopping");
        forget(t);
      }
      cached.clear();
      sockets.clear();
    },
  };
}
