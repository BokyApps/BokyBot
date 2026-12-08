/**
 * RD-02: the Hub's half of a desktop box — the cookie that opens one, the methods Devices
 * calls, and the HTTP + WebSocket tunnel that carries a box's loopback port to a browser.
 *
 * Security (🛡), and why each rule lives here and not only in the node:
 *
 * - **The owner, and nobody else.** Every client method and the cookie mint check the
 *   device through `devices.get(userId, deviceId)`, which is the owner's row only; a shared
 *   user and an unknown id get the same NotFound (INV-04). A box belongs to the device, so
 *   there is no second owner record to drift.
 * - **A short-lived, path-scoped cookie.** The session cookie proves the browser; this one
 *   only says "box A on device D for user U until T", signed with a per-process key. It is
 *   `HttpOnly`, `SameSite=Strict` and scoped to `/desktop/<boxId>/`, so a cookie for one box
 *   is never sent to another. Expired, forged and foreign cookies are one 401.
 * - **No existence oracle.** An unknown box, a stopped box and (on the HTTP route) a wrong
 *   cookie all answer the same way; the route never says whether a box exists.
 * - **Identity is the connection's.** The node's `desktop.boxes`/`tunnel.*` frames are
 *   applied only for the live connection of that device, and the `deviceId` in a box view is
 *   overwritten with it; a node cannot report for another device.
 * - **Bounded.** Eight tunnels per device, a 32 MiB buffered response, a 512 KiB request
 *   body, and a 2-minute HTTP exchange; past any of them the tunnel ends rather than
 *   growing.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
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
  type NodeToHub,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { NodeRegistry } from "../nodes/registry.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { EventStream } from "../stream/index.ts";

/** The cookie's name; its path scopes it to one box. */
export const DESKTOP_COOKIE = "bokybot_desktop";

export interface DesktopCookie {
  userId: UserId;
  deviceId: DeviceId;
  boxId: DesktopBoxId;
  expiresAt: number;
}

/** What the HTTP route needs from an authorized request. */
export interface DesktopGrant extends DesktopCookie {
  /** The cookie value to renew, or null when it is still fresh. */
  renew: string | null;
}

export interface DesktopServiceOptions {
  devices: DevicesRepo;
  registry: Pick<NodeRegistry, "get">;
  stream: Pick<EventStream, "publish">;
  logger: Logger;
  now?: () => number;
  /** The cookie's signing key. Default: 32 random bytes per process. */
  secret?: Uint8Array;
  /** Set `Secure` on the cookie (behind TLS). */
  secureCookies?: boolean;
  cookieTtlMs?: number;
  tunnelTimeoutMs?: number;
  /**
   * RD-03: the origin a browser reaches this Hub at (the operator's `BOKY_ALLOWED_ORIGINS`
   * first entry, or the loopback page origin). Sent with `desktop.start` so the box's
   * Selkies allowlist names the page the person actually has open, not the loopback
   * address the Hub's own node dials. Absent: the node keeps its own Hub URL's origin.
   */
  publicOrigin?: () => string | undefined;
}

interface CachedDevice {
  runtime: DesktopRuntime | null;
  boxes: DesktopBoxView[];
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
  startedAt: number;
  resolve:
    | ((result: {
        status: number;
        headers: Array<[string, string]>;
        body: Uint8Array;
      }) => void)
    | undefined;
  reject: ((error: RpcError) => void) | undefined;
  socket: DesktopSocket | undefined;
  /** Frames from a browser that arrived before the box's socket opened. */
  queue: Array<{ bytes: Uint8Array; binary: boolean }>;
  /** The pieces of one WebSocket message the node split across chunks (Sol, #509). */
  partial?: Uint8Array[];
  partialBytes?: number;
  queuedBytes: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  status: number;
  headers: Array<[string, string]>;
  /**
   * RD-03: the node's `desktop.tunnel.open` answer has arrived, so `status`/`headers` are
   * the box's. The first body chunk can arrive before it (they share one WebSocket), and a
   * tunnel that finished first would resolve with the default 502 and lose the head.
   */
  ready: boolean;
  /** The HTTP body ended while `ready` was false; the open answer finishes it. */
  finished: boolean;
}

/** The slice of a Bun server socket the desktop view uses. */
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
  /** The device's desktop side; `desktop.list` and every action refresh it. */
  state(userId: UserId, deviceId: DeviceId): Promise<DesktopDeviceView>;
  /** Mints a cookie for a box the user owns. NotFound for anything else. */
  mint(
    userId: UserId,
    deviceId: DeviceId,
    boxId: string,
  ): Promise<{ cookie: string; path: string }>;
  /** The cookie a request carried, or null (expired, forged, another box). */
  verify(cookieHeader: string | undefined, boxId: string): DesktopCookie | null;
  /**
   * RD-02/RD-03: true when a grant is inside its last five minutes, so the route renews it
   * on this answer. Uses the service's clock, the same one `verify` reads.
   */
  expiring(grant: Pick<DesktopCookie, "expiresAt">): boolean;
  /** One HTTP exchange through the tunnel. */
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
  /** A browser WebSocket was upgraded for this tunnel: bridge it to the box. */
  attach(
    socket: DesktopSocket,
    grant: Pick<DesktopCookie, "userId" | "deviceId" | "boxId">,
    tunnelId: DesktopTunnelId,
    path: string,
  ): void;
  onMessage(socket: DesktopSocket, data: string | Buffer | ArrayBuffer): void;
  onClose(socket: DesktopSocket): void;
  /** The cookie's `Set-Cookie` line for a box. */
  cookieLine(value: string, boxId: string): string;
  /** Drops cached desktop state and closes live tunnels for a deleted device. */
  forgetDevice(deviceId: DeviceId): void;
  close(): void;
}

const MAX_BROWSER_QUEUE_BYTES = 1024 * 1024;
/** RD-02: the largest single WebSocket message the Hub will join from tunnel chunks. */
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;

function hmac(secret: Uint8Array, payload: string): string {
  return createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("base64url");
}

/** RD-03: an older node's answer to a method it doesn't have (no desktop box extension). */
function isMethodNotFound(error: unknown): boolean {
  return error instanceof RpcError && error.code === ErrorCode.MethodNotFound;
}

/** RD-03: one fixed sentence for Devices; a node's own error text never reaches a person. */
const UNSUPPORTED_TEXT =
  "this device's BokyBot has no desktop box; update BokyBot on it";

/** Only the browser → box request headers the box could need; never a cookie or auth. */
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

const MAX_FORWARDED_HEADERS = 32;

export function createDesktop(options: DesktopServiceOptions): DesktopService {
  const now = options.now ?? Date.now;
  const secret = options.secret ?? randomBytes(32);
  const cookieTtlMs = options.cookieTtlMs ?? DESKTOP_COOKIE_TTL_MS;
  const tunnelTimeoutMs = options.tunnelTimeoutMs ?? 2 * 60_000;
  const log = options.logger;
  const cached = new Map<string, CachedDevice>();
  const tunnels = new Map<string, HubTunnel>();
  const sockets = new Map<string, DesktopSocket>();
  let closed = false;

  const publish = (view: DesktopDeviceView): void => {
    const owner = ownerOf(view.deviceId);
    if (owner === undefined) return;
    try {
      options.stream.publish(owner, {
        type: "desktop.updated",
        data: { desktop: view },
      });
    } catch (error) {
      log.debug("could not publish a desktop change", {
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  };

  const owners = new Map<string, UserId>();
  const ownerOf = (deviceId: DeviceId): UserId | undefined =>
    owners.get(deviceId);

  const cache = (userId: UserId, view: DesktopDeviceView): void => {
    owners.set(view.deviceId, userId);
    cached.set(view.deviceId, {
      runtime: view.runtime,
      boxes: view.boxes,
    });
    publish(view);
  };

  /** The live node for a device, or null. */
  const live = (deviceId: DeviceId) => {
    const node = options.registry.get(deviceId);
    return node ?? null;
  };

  const ownDevice = (
    userId: UserId,
    deviceId: DeviceId,
  ): ReturnType<DevicesRepo["get"]> => {
    const device = options.devices.get(userId, deviceId);
    if (!device || device.revokedAt !== undefined) {
      throw new RpcError(ErrorCode.NotFound, "no such device");
    }
    return device;
  };

  /** A box id from a route or a request, validated as a string, never trusted as one. */
  const boxIdOf = (value: string): DesktopBoxId => {
    if (!/^dsb_[A-Za-z0-9]{6,64}$/.test(value)) {
      throw new RpcError(ErrorCode.NotFound, "no such desktop");
    }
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
    online,
    runtime,
    boxes: boxes.map((box) => ({ ...box, deviceId })),
    ...(supported ? {} : { supported: false }),
  });

  const forgetDevice = (deviceId: DeviceId): void => {
    cached.delete(deviceId);
    owners.delete(deviceId);
    for (const tunnel of [...tunnels.values()]) {
      if (tunnel.deviceId !== deviceId) continue;
      if (tunnel.kind === "http") {
        failTunnel(tunnel, ErrorCode.Internal, "the device was deleted");
      } else {
        tunnel.socket?.close(1008, "the device was deleted");
        sockets.delete(tunnel.id);
        forget(tunnel);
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
    if (!node) {
      return viewFor(
        deviceId,
        known?.runtime ?? null,
        known?.boxes ?? [],
        false,
      );
    }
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
      // RD-03: a node from before the desktop box answers MethodNotFound. That is not
      // "offline" and not "no runtime": the device simply has nothing to offer until it is
      // updated, and Devices must say exactly that.
      if (isMethodNotFound(error)) {
        log.info("this device's node has no desktop box (RD-03)", {
          deviceId,
        });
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

  const callNode = async <T>(
    deviceId: DeviceId,
    call: (conn: NodeConnection) => Promise<T>,
  ): Promise<T> => {
    const node = live(deviceId);
    if (!node)
      throw new RpcError(ErrorCode.NotFound, "the device is not online");
    return call(node.conn);
  };

  const afterAction = async (
    userId: UserId,
    deviceId: DeviceId,
    box: DesktopBoxView | undefined,
    deleted: DesktopBoxId | undefined,
  ): Promise<DesktopDeviceView> => {
    const known = cached.get(deviceId);
    const runtime = known?.runtime ?? null;
    let boxes = known?.boxes ?? [];
    if (box !== undefined) {
      const at = boxes.findIndex((b) => b.id === box.id);
      boxes =
        at < 0
          ? [...boxes, { ...box, deviceId }]
          : boxes.map((b) => (b.id === box.id ? { ...box, deviceId } : b));
    }
    if (deleted !== undefined) {
      boxes = boxes.filter((b) => b.id !== deleted);
    }
    const view = viewFor(deviceId, runtime, boxes, live(deviceId) !== null);
    cache(userId, view);
    return view;
  };

  // ── Cookies ──────────────────────────────────────────────────────────────────

  const sign = (grant: DesktopCookie): string => {
    const payload = [
      grant.boxId,
      grant.userId,
      grant.deviceId,
      String(grant.expiresAt),
    ].join(".");
    return `${payload}.${hmac(secret, payload)}`;
  };

  const verify = (
    header: string | undefined,
    boxId: string,
  ): DesktopCookie | null => {
    if (header === undefined) return null;
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() !== DESKTOP_COOKIE) continue;
      const value = part.slice(eq + 1).trim();
      const bits = value.split(".");
      if (bits.length !== 5) continue;
      const [cookieBox, userId, deviceId, expiry, signature] = bits as [
        string,
        string,
        string,
        string,
        string,
      ];
      if (cookieBox !== boxId) continue;
      const payload = bits.slice(0, 4).join(".");
      const expected = hmac(secret, payload);
      const a = Buffer.from(signature);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) continue;
      const expiresAt = Number(expiry);
      if (!Number.isFinite(expiresAt) || expiresAt <= now()) continue;
      if (!userId.startsWith("usr_") || !deviceId.startsWith("dev_")) continue;
      return {
        boxId: cookieBox as DesktopBoxId,
        userId: userId as UserId,
        deviceId: deviceId as DeviceId,
        expiresAt,
      };
    }
    return null;
  };

  const cookieLine = (value: string, boxId: string): string =>
    [
      `${DESKTOP_COOKIE}=${value}`,
      `Path=/desktop/${boxId}/`,
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${Math.floor(cookieTtlMs / 1000)}`,
      ...(options.secureCookies ? ["Secure"] : []),
    ].join("; ");

  // A viewer who keeps using the box keeps its 15 minutes: renewal starts in the last
  // five. The same clock `verify` uses, so a test's time and a skewed host agree.
  const expiring = (grant: Pick<DesktopCookie, "expiresAt">): boolean =>
    grant.expiresAt - now() < 5 * 60_000;

  const mint = async (
    userId: UserId,
    deviceId: DeviceId,
    rawBoxId: string,
  ): Promise<{ cookie: string; path: string }> => {
    ownDevice(userId, deviceId);
    const boxId = boxIdOf(rawBoxId);
    // A fresh Hub may not have cached a list yet; ask the device once, so a valid box is
    // never refused only because nobody had opened Devices since the restart.
    const known = cached.get(deviceId) ?? (await state(userId, deviceId));
    const box = known.boxes.find((b) => b.id === boxId);
    if (!box) {
      // The cache is written by a list; a mint for a box this Hub never saw is NotFound,
      // exactly like a box that doesn't exist.
      throw new RpcError(ErrorCode.NotFound, "no such desktop");
    }
    const grant: DesktopCookie = {
      userId,
      deviceId,
      boxId,
      expiresAt: now() + cookieTtlMs,
    };
    return { cookie: sign(grant), path: `/desktop/${boxId}/` };
  };

  // ── Tunnels ──────────────────────────────────────────────────────────────────

  const tunnelCount = (deviceId: DeviceId): number => {
    let count = 0;
    for (const tunnel of tunnels.values()) {
      if (tunnel.deviceId === deviceId && !tunnel.done) count++;
    }
    return count;
  };

  const newTunnelId = (): DesktopTunnelId => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const bytes = randomBytes(24);
    let body = "";
    for (const byte of bytes) body += alphabet[byte & 31] as string;
    return `dtl_${body}` as DesktopTunnelId;
  };

  const forget = (tunnel: HubTunnel): void => {
    tunnel.done = true;
    if (tunnel.timer !== undefined) clearTimeout(tunnel.timer);
    tunnel.timer = undefined;
    tunnels.delete(tunnel.id);
  };

  const failTunnel = (
    tunnel: HubTunnel,
    code: number,
    message: string,
  ): void => {
    const error = new RpcError(code, message);
    if (!tunnel.done) {
      // RD-03: a broken tunnel is worth a line in the journal; the box's bytes and the
      // cookie are not, so only the ids and the code go out.
      log.warn("a desktop tunnel failed", {
        deviceId: tunnel.deviceId,
        box: tunnel.boxId,
        kind: tunnel.kind,
        code,
      });
      tunnel.reject?.(error);
      tunnel.socket?.close(1011, "the desktop went away");
    }
    forget(tunnel);
  };

  const sendToNode = (
    tunnel: HubTunnel,
    method: "desktop.tunnel.send" | "desktop.tunnel.end",
    params: {
      data?: string;
      binary?: boolean;
      reason?:
        | "done"
        | "error"
        | "box_closed"
        | "box_stopped"
        | "busy"
        | "timeout";
    },
  ): void => {
    const node = live(tunnel.deviceId);
    if (!node) return;
    if (method === "desktop.tunnel.send") {
      void node.conn
        .request(
          method,
          {
            tunnelId: tunnel.id,
            data: params.data ?? "",
            binary: params.binary === true,
          },
          { timeoutMs: 10_000 },
        )
        .catch(() =>
          failTunnel(tunnel, ErrorCode.Internal, "the tunnel failed"),
        );
      return;
    }
    void node.conn
      .request(
        method,
        {
          tunnelId: tunnel.id,
          reason: params.reason ?? "error",
        },
        { timeoutMs: 5000 },
      )
      .catch(() => undefined);
  };

  const http = async (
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
  }> => {
    const deviceId = grant.deviceId;
    const boxId = grant.boxId;
    if (live(deviceId) === null)
      throw new RpcError(ErrorCode.NotFound, "no such desktop");
    if (tunnelCount(deviceId) >= DESKTOP_MAX_TUNNELS) {
      throw new RpcError(ErrorCode.Conflict, "the desktop is busy");
    }
    const id = newTunnelId();
    const tunnel: HubTunnel = {
      id,
      deviceId,
      boxId,
      kind: "http",
      nextSeq: 0,
      chunks: [],
      bytes: 0,
      done: false,
      startedAt: now(),
      resolve: undefined,
      reject: undefined,
      socket: undefined,
      queue: [],
      queuedBytes: 0,
      timer: undefined,
      status: 502,
      headers: [],
      ready: false,
      finished: false,
    };
    tunnels.set(id, tunnel);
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
      tunnel.resolve = resolve;
      tunnel.reject = reject;
    });
    tunnel.timer = setTimeout(() => {
      failTunnel(
        tunnel,
        ErrorCode.Internal,
        "the desktop did not answer in time",
      );
    }, tunnelTimeoutMs);
    tunnel.timer.unref?.();

    const abort = (): void => {
      sendToNode(tunnel, "desktop.tunnel.end", { reason: "error" });
      failTunnel(tunnel, ErrorCode.Internal, "the request was cancelled");
    };
    signal?.addEventListener("abort", abort, { once: true });

    const forwarded: Array<[string, string]> = [];
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase();
      if (!FORWARD_REQUEST_HEADERS.has(lower)) continue;
      forwarded.push([lower, value]);
      if (forwarded.length >= MAX_FORWARDED_HEADERS) break;
    }
    const body =
      request.body !== undefined && request.body.byteLength > 0
        ? Buffer.from(request.body.slice(0, DESKTOP_REQUEST_BODY_MAX)).toString(
            "base64",
          )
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
        failTunnel(
          tunnel,
          ErrorCode.Internal,
          "the desktop refused the request",
        );
        throw new RpcError(
          ErrorCode.Internal,
          "the desktop refused the request",
        );
      }
      tunnel.status = opened.status;
      tunnel.headers = opened.headers;
      tunnel.ready = true;
      if (opened.data !== "") {
        const bytes = new Uint8Array(Buffer.from(opened.data, "base64"));
        tunnel.bytes += bytes.byteLength;
        tunnel.chunks.push(bytes);
      }
      if (opened.last) {
        tunnel.finished = true;
        finishHttp(tunnel);
      } else if (tunnel.finished) {
        // The body's last chunk beat the open answer on the wire; the head is here now.
        finishHttp(tunnel);
      }
    } catch (error) {
      signal?.removeEventListener("abort", abort);
      // The `done` promise is not awaited on this path, so its rejection must not surface
      // as an unhandled one.
      void done.catch(() => undefined);
      failTunnel(tunnel, ErrorCode.Internal, "the desktop did not answer");
      throw error instanceof RpcError
        ? error
        : new RpcError(ErrorCode.Internal, "the desktop did not answer");
    }
    try {
      return await done;
    } finally {
      signal?.removeEventListener("abort", abort);
      forget(tunnel);
    }
  };

  const finishHttp = (tunnel: HubTunnel): void => {
    // RD-03: never resolve before the open answer set the box's status and headers; the
    // caller would get one 502 for a response that was fine.
    if (tunnel.done || !tunnel.ready) return;
    const body = new Uint8Array(tunnel.bytes);
    let at = 0;
    for (const chunk of tunnel.chunks) {
      body.set(chunk, at);
      at += chunk.byteLength;
    }
    tunnel.resolve?.({
      status: tunnel.status,
      headers: tunnel.headers,
      body,
    });
    tunnel.done = true;
  };

  const receive = (
    tunnel: HubTunnel,
    piece: Uint8Array,
    binary: boolean,
    last: boolean,
    more = false,
  ): void => {
    let chunk = piece;
    if (tunnel.kind === "http") {
      tunnel.bytes += chunk.byteLength;
      if (tunnel.bytes > DESKTOP_RESPONSE_BODY_MAX) {
        sendToNode(tunnel, "desktop.tunnel.end", { reason: "busy" });
        failTunnel(
          tunnel,
          ErrorCode.PayloadTooLarge,
          "the response is too large",
        );
        return;
      }
      if (chunk.byteLength > 0) tunnel.chunks.push(chunk);
      if (last) {
        // RD-03: the head may still be on its way; the open answer finishes the exchange.
        tunnel.finished = true;
        finishHttp(tunnel);
      }
      return;
    }
    // RD-02 (Sol's review of #509): a WebSocket message the node split to fit its frames is
    // joined here first, so the browser gets exactly the message the box sent (a Selkies
    // video message is often larger than one chunk; text is decoded once, whole).
    if (more || (tunnel.partial !== undefined && tunnel.partial.length > 0)) {
      const size = (tunnel.partialBytes ?? 0) + chunk.byteLength;
      if (size > MAX_WS_MESSAGE_BYTES) {
        sendToNode(tunnel, "desktop.tunnel.end", { reason: "busy" });
        failTunnel(
          tunnel,
          ErrorCode.Internal,
          "a desktop message is too large",
        );
        return;
      }
      tunnel.partial = [...(tunnel.partial ?? []), chunk];
      tunnel.partialBytes = size;
      if (more) return;
      const whole = new Uint8Array(size);
      let at = 0;
      for (const part of tunnel.partial) {
        whole.set(part, at);
        at += part.byteLength;
      }
      tunnel.partial = [];
      tunnel.partialBytes = 0;
      chunk = whole;
    }
    // A WebSocket frame: hand it to the browser socket, or hold a bounded queue until the
    // upgrade's `attach` runs.
    if (tunnel.socket !== undefined) {
      try {
        tunnel.socket.send(
          binary ? Buffer.from(chunk) : Buffer.from(chunk).toString("utf8"),
        );
      } catch {
        sendToNode(tunnel, "desktop.tunnel.end", { reason: "error" });
        failTunnel(tunnel, ErrorCode.Internal, "the browser is gone");
      }
      return;
    }
    if (tunnel.queuedBytes + chunk.byteLength > MAX_BROWSER_QUEUE_BYTES) {
      sendToNode(tunnel, "desktop.tunnel.end", { reason: "busy" });
      failTunnel(tunnel, ErrorCode.Internal, "the viewer is behind");
      return;
    }
    tunnel.queue.push({ bytes: chunk, binary });
    tunnel.queuedBytes += chunk.byteLength;
  };

  const attach = (
    socket: DesktopSocket,
    grant: Pick<DesktopCookie, "userId" | "deviceId" | "boxId">,
    tunnelId: DesktopTunnelId,
    path: string,
  ): void => {
    const id = tunnelId;
    const tunnel: HubTunnel = {
      id,
      deviceId: grant.deviceId,
      boxId: grant.boxId,
      kind: "ws",
      nextSeq: 0,
      chunks: [],
      bytes: 0,
      done: false,
      startedAt: now(),
      resolve: undefined,
      reject: undefined,
      socket,
      queue: [],
      queuedBytes: 0,
      timer: undefined,
      status: 101,
      headers: [],
      ready: true,
      finished: false,
    };
    tunnels.set(tunnel.id, tunnel);
    sockets.set(tunnel.id, socket);
    socket.data.desktop = { tunnelId: tunnel.id };
    log.info("a viewer opened a desktop", {
      deviceId: grant.deviceId,
      box: grant.boxId,
    });
    tunnel.timer = setTimeout(() => {
      sendToNode(tunnel, "desktop.tunnel.end", { reason: "timeout" });
      failTunnel(
        tunnel,
        ErrorCode.Internal,
        "the desktop did not open in time",
      );
    }, 20_000);
    tunnel.timer.unref?.();

    const node = live(grant.deviceId);
    if (!node) {
      failTunnel(tunnel, ErrorCode.NotFound, "no such desktop");
      return;
    }
    void node.conn
      .request(
        "desktop.tunnel.open",
        {
          tunnelId: tunnel.id,
          boxId: grant.boxId,
          kind: "ws",
          path,
        },
        { timeoutMs: 20_000 },
      )
      .then(() => {
        if (tunnel.timer !== undefined) clearTimeout(tunnel.timer);
        tunnel.timer = undefined;
        // The browser's early frames now go in order.
        for (const frame of tunnel.queue) {
          sendToNode(tunnel, "desktop.tunnel.send", {
            data: Buffer.from(frame.bytes).toString("base64"),
            binary: frame.binary,
          });
        }
        tunnel.queue = [];
        tunnel.queuedBytes = 0;
      })
      .catch(() =>
        failTunnel(tunnel, ErrorCode.Internal, "the desktop did not open"),
      );
  };

  const onMessage = (
    socket: DesktopSocket,
    data: string | Buffer | ArrayBuffer,
  ): void => {
    const id = socket.data.desktop?.tunnelId;
    if (id === undefined) return;
    const tunnel = tunnels.get(id);
    if (!tunnel || tunnel.done) return;
    const binary = typeof data !== "string";
    const bytes = binary
      ? new Uint8Array(data as ArrayBuffer | Buffer)
      : new Uint8Array(Buffer.from(data, "utf8"));
    if (tunnel.timer !== undefined && tunnel.socket !== undefined) {
      // The box's socket is opening; the browser's frames wait (bounded).
      if (tunnel.queuedBytes + bytes.byteLength > MAX_BROWSER_QUEUE_BYTES) {
        failTunnel(tunnel, ErrorCode.Internal, "the desktop is not answering");
        return;
      }
      tunnel.queue.push({ bytes, binary });
      tunnel.queuedBytes += bytes.byteLength;
      return;
    }
    sendToNode(tunnel, "desktop.tunnel.send", {
      data: Buffer.from(bytes).toString("base64"),
      binary,
    });
  };

  const onClose = (socket: DesktopSocket): void => {
    const id = socket.data.desktop?.tunnelId;
    if (id === undefined) return;
    const tunnel = tunnels.get(id);
    sockets.delete(id);
    if (!tunnel || tunnel.done) return;
    log.info("a viewer left a desktop", {
      deviceId: tunnel.deviceId,
      box: tunnel.boxId,
    });
    sendToNode(tunnel, "desktop.tunnel.end", { reason: "done" });
    forget(tunnel);
  };

  // ── The handlers ─────────────────────────────────────────────────────────────

  const clientMethods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "desktop.list": async (conn, p) => ({
      desktop: await state(conn.identity.userId, p.deviceId),
    }),
    "desktop.start": async (conn, p) => {
      const userId = conn.identity.userId;
      ownDevice(userId, p.deviceId);
      // RD-03: the box is built for the page the person actually has open. The node
      // re-validates it and falls back to its own Hub URL if the value is bad.
      const publicOrigin = options.publicOrigin?.();
      try {
        const result = await callNode(p.deviceId, (c) =>
          c.request(
            "desktop.start",
            publicOrigin === undefined ? {} : { publicOrigin },
            { timeoutMs: 20 * 60_000 },
          ),
        );
        log.info("a desktop box started", {
          deviceId: p.deviceId,
          box: result.box.id,
        });
        return {
          desktop: await afterAction(userId, p.deviceId, result.box, undefined),
        };
      } catch (error) {
        if (isMethodNotFound(error)) {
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
    "desktop.stop": async (conn, p) => {
      const userId = conn.identity.userId;
      ownDevice(userId, p.deviceId);
      const boxId = boxIdOf(p.boxId);
      const result = await callNode(p.deviceId, (c) =>
        c.request("desktop.stop", { boxId }, { timeoutMs: 90_000 }),
      );
      log.info("a desktop box stopped", { deviceId: p.deviceId, box: boxId });
      return {
        desktop: await afterAction(userId, p.deviceId, result.box, undefined),
      };
    },
    "desktop.delete": async (conn, p) => {
      const userId = conn.identity.userId;
      ownDevice(userId, p.deviceId);
      const boxId = boxIdOf(p.boxId);
      await callNode(p.deviceId, (c) =>
        c.request("desktop.delete", { boxId }, { timeoutMs: 90_000 }),
      );
      log.info("a desktop box was deleted", {
        deviceId: p.deviceId,
        box: boxId,
      });
      return {
        desktop: await afterAction(userId, p.deviceId, undefined, boxId),
      };
    },
  };

  const nodeMethods: NonNullable<
    PeerHandler<typeof NodeToHub, NodeConnection>["methods"]
  > = {
    "desktop.boxes": (conn, p) => {
      const node = live(conn.identity.deviceId);
      if (!node || node.conn !== conn) return { accepted: 0 };
      const view = viewFor(conn.identity.deviceId, p.runtime, p.boxes, true);
      cache(node.userId, view);
      return { accepted: view.boxes.length };
    },
    "desktop.tunnel.data": (conn, p) => {
      const tunnel = tunnels.get(p.tunnelId);
      if (!tunnel || tunnel.deviceId !== conn.identity.deviceId)
        return { ok: true as const };
      if (p.seq < tunnel.nextSeq) return { ok: true as const };
      if (p.seq !== tunnel.nextSeq) {
        failTunnel(tunnel, ErrorCode.Internal, "the tunnel lost a frame");
        return { ok: true as const };
      }
      tunnel.nextSeq += 1;
      const bytes = new Uint8Array(Buffer.from(p.data, "base64"));
      receive(
        tunnel,
        bytes,
        p.binary === true,
        p.last === true,
        p.more === true,
      );
      return { ok: true as const };
    },
    "desktop.tunnel.end": (conn, p) => {
      const tunnel = tunnels.get(p.tunnelId);
      if (!tunnel || tunnel.deviceId !== conn.identity.deviceId)
        return { ok: true as const };
      if (tunnel.kind === "http") {
        failTunnel(
          tunnel,
          ErrorCode.Internal,
          "the desktop closed the request",
        );
      } else {
        tunnel.socket?.close(1000, "the desktop closed");
        forget(tunnel);
      }
      return { ok: true as const };
    },
  };

  return {
    handler: {
      client: { methods: clientMethods },
      node: {
        methods: nodeMethods,
        onOpen: (conn) => {
          // A reconnecting node's boxes replace what the cache held; the node's own
          // `desktop.boxes` follows right after auth, so nothing is asked here.
          void conn;
        },
        onClose: (conn) => {
          const deviceId = conn.identity.deviceId;
          for (const tunnel of [...tunnels.values()]) {
            if (tunnel.deviceId !== deviceId) continue;
            if (tunnel.kind === "http") {
              failTunnel(tunnel, ErrorCode.Internal, "the device disconnected");
            } else {
              tunnel.socket?.close(1011, "the device disconnected");
              forget(tunnel);
            }
          }
        },
      },
    },
    state,
    mint,
    verify,
    expiring,
    http,
    attach,
    onMessage,
    onClose,
    cookieLine,
    forgetDevice,
    close: () => {
      if (closed) return;
      closed = true;
      for (const tunnel of [...tunnels.values()]) {
        tunnel.socket?.close(1001, "the Hub is stopping");
        forget(tunnel);
      }
      cached.clear();
      sockets.clear();
    },
  };
}
