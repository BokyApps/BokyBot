/**
 * WebSocket connection lifecycle: `new -> hello -> auth -> authed`.
 * Enforces pre-auth frame cap (16 KiB), strike limits, auth timeout, rate limiting,
 * and identity binding (INV-03, PR-01, PR-06, PR-07, PR-12, PR-21).
 */
import { randomBytes } from "node:crypto";
import {
  ClientToHub,
  type DesktopBoxId,
  type DeviceId,
  decodeFrame,
  deriveSessionId,
  ErrorCode,
  encodeError,
  encodeNotification,
  encodeRequest,
  encodeResult,
  HubToClient,
  HubToNode,
  LIMITS,
  type MethodTable,
  NodeToHub,
  type NotificationMethods,
  type ParamsIn,
  type ParamsOf,
  PRE_AUTH_METHODS,
  PROTOCOL_VERSION,
  parseInbound,
  parseResult,
  type RequestMethods,
  type ResultOf,
  RpcError,
  type RpcId,
  type UserId,
} from "@bokybot/protocol";
import type {
  Authenticator,
  ClientIdentity,
  ConnectionRole,
  Identity,
  NodeIdentity,
} from "./auth.ts";
import type { HubConfig } from "./config.ts";
import type { ConnectionHandler } from "./handler.ts";
import type { Logger } from "./log.ts";
import type { JoinContext } from "./pairing/service.ts";

export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  policy: 1008,
  tooBig: 1009,
  internal: 1011,
} as const;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const JOIN_METHODS = new Set([
  "device.register",
  "device.poll",
  "device.enrollKey",
  "device.enroll",
]);

export type ClientHello = ParamsOf<typeof ClientToHub, "client.hello">;
export type NodeHello = ParamsOf<typeof NodeToHub, "node.hello">;

export interface PeerConnection<
  Out extends MethodTable,
  I extends Identity,
  H,
> {
  readonly id: number;
  readonly identity: I;
  readonly hello: H;
  readonly remoteAddress: string;
  readonly closed: boolean;
  readonly sessionId: string | undefined;
  notify<M extends NotificationMethods<Out>>(
    method: M,
    params: ParamsIn<Out, M>,
  ): boolean;
  request<M extends RequestMethods<Out>>(
    method: M,
    params: ParamsIn<Out, M>,
    options?: { timeoutMs?: number },
  ): Promise<ResultOf<Out, M>>;
  sendEncoded(frame: string): boolean;
  backpressured(): boolean;
  drained(): Promise<void>;
  whenReady(): Promise<boolean>;
  close(code?: number, reason?: string): void;
}

export type ClientConnection = PeerConnection<
  typeof HubToClient,
  ClientIdentity,
  ClientHello
>;
export type NodeConnection = PeerConnection<
  typeof HubToNode,
  NodeIdentity,
  NodeHello
>;

export interface DesktopSocketData {
  tunnelId: string;
  boxId: DesktopBoxId;
  deviceId: DeviceId;
  userId: UserId;
  path: string;
}

export interface WsData {
  role: ConnectionRole | "desktop";
  remoteAddress: string;
  sessionCookie?: string;
  desktop?: DesktopSocketData;
  conn?: Connection;
}

export interface Socket {
  send(data: string): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
}

export const SOFT_BACKPRESSURE_BYTES = 1024 * 1024;

export interface ConnectionDeps {
  config: HubConfig;
  authenticator: Authenticator;
  handler: ConnectionHandler;
  logger: Logger;
  hubVersion: string;
  onClosed(conn: Connection): void;
  now?: () => number;
  pairing?: PreAuthPairing;
}

export interface PreAuthPairing {
  hubKeyId: string;
  register(
    ctx: JoinContext,
    params: ParamsOf<typeof NodeToHub, "device.register">,
  ): Promise<{
    result: ResultOf<typeof NodeToHub, "device.register">;
    userCode: string;
  }>;
  poll(
    ctx: JoinContext,
    params: ParamsOf<typeof NodeToHub, "device.poll">,
  ): Promise<ResultOf<typeof NodeToHub, "device.poll">>;
  enrollKey?(ctx: JoinContext): Promise<{
    result: ResultOf<typeof NodeToHub, "device.enrollKey">;
    privateKey: CryptoKey;
  }>;
  enroll?(
    ctx: JoinContext,
    params: ParamsOf<typeof NodeToHub, "device.enroll">,
  ): Promise<ResultOf<typeof NodeToHub, "device.enroll">>;
}

interface Pending {
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve(result: unknown): void;
  reject(error: RpcError): void;
}

type Stage = "new" | "hello" | "authing" | "authed";
type RequestMsg = {
  kind: "request";
  id: RpcId;
  method: string;
  params: unknown;
};
type NotificationMsg = {
  kind: "notification";
  method: string;
  params: unknown;
};
type Handler = (conn: never, params: unknown) => unknown;
type AuditKind =
  | "preauth.rejected"
  | "frame.rejected"
  | "connection.closed"
  | "auth.denied"
  | "auth.error"
  | "join.refused";

let nextConnectionId = 1;

export class Connection {
  readonly id = nextConnectionId++;
  readonly role: ConnectionRole;
  readonly remoteAddress: string;
  private readonly sessionCookie: string | undefined;
  identity!: Identity;
  hello: unknown;
  closed = false;
  sessionId: string | undefined;
  private joining: string | undefined;
  private seal:
    | { privateKey: CryptoKey; sealKey: string }
    | "pending"
    | undefined;
  private stage: Stage = "new";
  private nonce = "";
  private strikes = 0;
  private framesBeforeAuth = 0;
  private allowance: number | undefined;
  private refilledAt = 0;
  private overLimit = 0;
  private lastSentAt = Date.now();
  private nextRequestId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  private readonly inflight = new Set<RpcId>();
  private opened = false;
  private cleaned = false;
  private authTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private drainWaiters: (() => void)[] = [];
  private settleReady: (ready: boolean) => void = () => {};
  private readonly ready = new Promise<boolean>((resolve) => {
    this.settleReady = resolve;
  });
  private readonly inTable: MethodTable;
  private readonly outTable: MethodTable;
  private readonly helloMethod: string;
  private readonly authMethod: string;

  constructor(
    private readonly socket: Socket,
    data: Pick<WsData, "remoteAddress" | "sessionCookie"> & {
      role: ConnectionRole;
    },
    private readonly deps: ConnectionDeps,
  ) {
    this.role = data.role;
    this.remoteAddress = data.remoteAddress;
    this.sessionCookie = data.sessionCookie;
    const client = data.role === "client";
    this.inTable = client ? ClientToHub : NodeToHub;
    this.outTable = client ? HubToClient : HubToNode;
    this.helloMethod = client ? "client.hello" : "node.hello";
    this.authMethod = client ? "client.auth" : "node.auth";
    this.authTimer = setTimeout(() => {
      if (this.stage !== "authed") {
        this.audit("connection.closed", "auth timeout");
        this.close(CLOSE.policy, "auth timeout");
      }
    }, deps.config.ws.authTimeoutMs);
    this.authTimer.unref?.();
  }

  private get log(): Logger {
    return this.deps.logger;
  }

  private audit(
    kind: AuditKind,
    reason: string,
    extra: Record<string, unknown> = {},
  ): void {
    const who =
      this.stage === "authed" && this.identity
        ? {
            userId: this.identity.userId,
            ...(this.identity.role === "node"
              ? { deviceId: this.identity.deviceId }
              : {}),
          }
        : {};
    this.log.warn("connection refusal", {
      audit: kind,
      conn: this.id,
      role: this.role,
      ...who,
      reason,
      ip: this.remoteAddress,
      ...extra,
    });
  }

  sendEncoded(frame: string): boolean {
    if (this.closed) return false;
    this.lastSentAt = Date.now();
    try {
      return this.socket.send(frame) !== 0;
    } catch {
      return false;
    }
  }

  whenReady(): Promise<boolean> {
    return this.ready;
  }

  backpressured(): boolean {
    return (this.socket.getBufferedAmount?.() ?? 0) > SOFT_BACKPRESSURE_BYTES;
  }

  drained(): Promise<void> {
    if (this.closed || !this.backpressured()) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  onDrain(): void {
    if (!this.backpressured()) this.releaseDrainWaiters();
  }

  private releaseDrainWaiters(): void {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const w of waiters) w();
  }

  notify(method: string, params: unknown): boolean {
    return this.sendEncoded(
      encodeNotification(this.outTable, method as never, params as never),
    );
  }

  request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed || this.stage !== "authed") {
        reject(new RpcError(ErrorCode.Internal, "connection is not open"));
        return;
      }
      const id = this.nextRequestId++;
      let frame: string;
      try {
        frame = encodeRequest(
          this.outTable,
          method as never,
          id,
          params as never,
        );
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(ErrorCode.Internal, `${method} timed out`));
      }, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { method, timer, resolve, reject });
      this.sendEncoded(frame);
    });
  }

  private reply(id: RpcId | null, error: RpcError): void {
    this.sendEncoded(encodeError(id, error));
  }

  private respond(id: RpcId, method: string, result: unknown): void {
    this.sendEncoded(
      encodeResult(this.inTable, method as never, id, result as never),
    );
  }

  close(code: number = CLOSE.normal, reason = ""): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.socket.close(code, reason);
      } catch {
        // already gone
      }
    }
    this.cleanup();
  }

  cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    this.closed = true;
    clearTimeout(this.authTimer);
    clearInterval(this.heartbeatTimer);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RpcError(ErrorCode.Internal, "connection closed"));
    }
    this.pending.clear();
    this.releaseDrainWaiters();
    this.settleReady(false);
    this.deps.onClosed(this);
    if (this.opened) {
      this.guard("onClose", () => this.peerHandler()?.onClose?.(this as never));
    }
  }

  private rate(): number {
    const ws = this.deps.config.ws;
    return this.role === "node"
      ? ws.nodeFramesPerSecond
      : ws.clientFramesPerSecond;
  }

  private withinRate(): boolean {
    const now = (this.deps.now ?? Date.now)();
    const burst = this.rate() * 2;
    if (this.allowance === undefined) {
      this.allowance = burst;
      this.refilledAt = now;
    }
    const elapsed = Math.max(0, now - this.refilledAt) / 1000;
    this.allowance = Math.min(burst, this.allowance + elapsed * this.rate());
    this.refilledAt = now;
    if (this.allowance < 1) return false;
    this.allowance -= 1;
    return true;
  }

  private strike(why: string): void {
    this.strikes++;
    this.audit("frame.rejected", why, { strikes: this.strikes });
    if (this.strikes >= this.deps.config.ws.maxInvalidFrames) {
      this.audit("connection.closed", "too many invalid frames");
      this.close(CLOSE.policy, "too many invalid frames");
    }
  }

  private refuse(id: RpcId, error: RpcError, reason: string): void {
    this.reply(id, error);
    this.close(CLOSE.policy, reason);
  }

  onFrame(data: string | Buffer): void {
    try {
      this.handleFrame(data);
    } catch (err) {
      this.log.error("frame handler crashed", { conn: this.id, err });
      this.close(CLOSE.internal, "internal error");
    }
  }

  private handleFrame(data: string | Buffer): void {
    if (this.closed) return;
    const authed = this.stage === "authed";
    const limit = authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes;
    if (
      !authed &&
      ++this.framesBeforeAuth > this.deps.config.ws.maxPreAuthFrames
    ) {
      this.audit("connection.closed", "too many frames before auth");
      this.close(CLOSE.policy, "too many frames before auth");
      return;
    }
    if (authed && !this.withinRate()) {
      this.overLimit++;
      if (this.overLimit > this.rate() * 2) {
        this.audit("connection.closed", "rate limit");
        this.close(CLOSE.policy, "rate limit");
        return;
      }
      if (this.overLimit === 1) this.audit("frame.rejected", "rate limit");
      const id = typeof data === "string" ? requestIdOf(data) : undefined;
      if (id !== undefined) {
        this.reply(id, new RpcError(ErrorCode.RateLimited, "rate limit"));
      }
      return;
    }
    if (authed) this.overLimit = 0;

    if (typeof data !== "string") {
      if (data.byteLength > limit) {
        this.reply(
          null,
          new RpcError(ErrorCode.PayloadTooLarge, "frame too large"),
        );
        this.audit("connection.closed", "frame too large", { binary: true });
        this.close(CLOSE.tooBig, "frame too large");
      } else {
        this.reply(
          null,
          new RpcError(ErrorCode.ParseError, "binary frames are not supported"),
        );
        this.strike("binary frame");
      }
      return;
    }

    const frame = decodeFrame(data, limit);
    if (frame.kind === "invalid") {
      this.reply(frame.id, frame.error);
      if (frame.error.code === ErrorCode.PayloadTooLarge) {
        this.audit("connection.closed", "frame too large");
        this.close(CLOSE.tooBig, "frame too large");
      } else {
        this.strike(frame.error.message);
      }
      return;
    }
    if (frame.kind === "result" || frame.kind === "error") {
      if (authed) this.onResponse(frame);
      else this.strike("response before auth");
      return;
    }

    const preAuth: readonly string[] = PRE_AUTH_METHODS[this.role];
    if (!authed && !preAuth.includes(frame.method)) {
      if (frame.kind === "request") {
        this.reply(
          frame.id,
          new RpcError(ErrorCode.Unauthenticated, "authenticate first"),
        );
      }
      this.audit("preauth.rejected", "method before auth", {
        method: frame.method.slice(0, 64),
      });
      this.close(CLOSE.policy, "unauthenticated");
      return;
    }

    const parsed = parseInbound(this.inTable, frame);
    if (!parsed.ok) {
      if (frame.kind === "request") this.reply(parsed.id, parsed.error);
      this.strike(parsed.error.message);
      return;
    }

    const msg = parsed.msg as RequestMsg | NotificationMsg;
    const lifecycle = this.lifecycleError(msg.method);
    if (lifecycle) {
      if (msg.kind === "request") this.reply(msg.id, lifecycle);
      this.strike(lifecycle.message);
      return;
    }

    if (msg.kind === "request") {
      if (msg.method === this.helloMethod) {
        this.onHello(msg);
        return;
      }
      if (msg.method === this.authMethod) {
        this.onAuth(msg).catch((err) => {
          this.log.error("authentication crashed", { conn: this.id, err });
          this.close(CLOSE.internal, "internal error");
        });
        return;
      }
      if (msg.method === "ping") {
        this.respond(msg.id, "ping", {
          t: (msg.params as { t?: number }).t ?? Date.now(),
        });
        return;
      }
      if (this.role === "node" && !authed && JOIN_METHODS.has(msg.method)) {
        this.onJoin(msg).catch((err) => {
          this.log.error("joining crashed", { conn: this.id, err });
          this.close(CLOSE.internal, "internal error");
        });
        return;
      }
    }
    if (!authed) {
      if (msg.kind === "request") {
        this.reply(
          msg.id,
          new RpcError(ErrorCode.MethodNotFound, "not implemented"),
        );
      }
      this.audit("preauth.rejected", "not served before auth", {
        method: msg.method,
      });
      return;
    }
    this.dispatch(msg);
  }

  private lifecycleError(method: string): RpcError | undefined {
    const err = (msg: string) => new RpcError(ErrorCode.InvalidRequest, msg);
    if (method === this.helloMethod && this.stage !== "new") {
      return err("already said hello");
    }
    if (JOIN_METHODS.has(method)) {
      if (this.stage === "new") return err("send hello first");
      if (this.stage !== "hello") return err("already authenticated");
      if (
        (method === "device.register" || method === "device.enroll") &&
        this.joining !== undefined
      ) {
        return err("already registered");
      }
      if (
        method === "device.enrollKey" &&
        (this.seal !== undefined || this.joining !== undefined)
      ) {
        return err("already asked");
      }
    }
    if (method === this.authMethod) {
      if (this.stage === "new") return err("send hello first");
      if (this.stage !== "hello") {
        return err(
          this.stage === "authed"
            ? "already authenticated"
            : "authentication in progress",
        );
      }
    }
    return undefined;
  }

  private onHello(msg: RequestMsg): void {
    const params = msg.params as { protocolVersion: number };
    if (params.protocolVersion !== PROTOCOL_VERSION) {
      this.refuse(
        msg.id,
        new RpcError(
          ErrorCode.UnsupportedVersion,
          `unsupported protocol version (this hub speaks ${PROTOCOL_VERSION})`,
        ),
        "unsupported version",
      );
      return;
    }
    this.hello = msg.params;
    this.stage = "hello";
    this.nonce = randomBytes(24).toString("hex");
    this.respond(msg.id, this.helloMethod, {
      protocolVersion: PROTOCOL_VERSION,
      hubVersion: this.deps.hubVersion,
      nonce: this.nonce,
      heartbeatMs: this.deps.config.ws.heartbeatMs,
      maxFrameBytes: LIMITS.frameBytes,
      ...(this.deps.pairing ? { hubKeyId: this.deps.pairing.hubKeyId } : {}),
    });
  }

  private async onJoin(msg: RequestMsg): Promise<void> {
    const pairing = this.deps.pairing;
    const unimplemented = () =>
      this.reply(
        msg.id,
        new RpcError(ErrorCode.MethodNotFound, "not implemented"),
      );
    if (!pairing) return unimplemented();
    const ctx: JoinContext = {
      nonce: this.nonce,
      remoteAddress: this.remoteAddress,
      device: (this.hello as NodeHello | undefined)?.device,
      joining: this.joining as JoinContext["joining"],
      ...(this.seal && this.seal !== "pending" ? { seal: this.seal } : {}),
    };
    try {
      if (msg.method === "device.register") {
        this.joining = "";
        const r = await pairing.register(
          ctx,
          msg.params as ParamsOf<typeof NodeToHub, "device.register">,
        );
        this.joining = r.userCode;
        if (!this.closed) this.respond(msg.id, "device.register", r.result);
      } else if (msg.method === "device.enrollKey") {
        if (!pairing.enrollKey) return unimplemented();
        this.seal = "pending";
        const r = await pairing.enrollKey(ctx);
        this.seal = { privateKey: r.privateKey, sealKey: r.result.sealKey };
        if (!this.closed) this.respond(msg.id, "device.enrollKey", r.result);
      } else if (msg.method === "device.enroll") {
        if (!pairing.enroll) return unimplemented();
        this.joining = "";
        const r = await pairing.enroll(
          ctx,
          msg.params as ParamsOf<typeof NodeToHub, "device.enroll">,
        );
        if (!this.closed) this.respond(msg.id, "device.enroll", r);
      } else {
        const r = await pairing.poll(
          ctx,
          msg.params as ParamsOf<typeof NodeToHub, "device.poll">,
        );
        if (!this.closed) this.respond(msg.id, "device.poll", r);
      }
    } catch (err) {
      if (msg.method === "device.register" && this.joining === "") {
        this.joining = undefined;
      } else if (
        msg.method === "device.enroll" &&
        this.joining === "" &&
        !(err instanceof RpcError && err.code === ErrorCode.Unauthenticated)
      ) {
        this.joining = undefined;
      }
      if (msg.method === "device.enrollKey" && this.seal === "pending") {
        this.seal = undefined;
      }
      if (this.closed) return;
      if (err instanceof RpcError) {
        this.audit("join.refused", err.message);
        this.reply(msg.id, err);
        if (err.code === ErrorCode.Unauthenticated) this.strike(err.message);
        return;
      }
      this.log.error("join failed", { conn: this.id, err });
      this.reply(msg.id, new RpcError(ErrorCode.Internal, "internal error"));
    }
  }

  private async onAuth(msg: RequestMsg): Promise<void> {
    this.stage = "authing";
    const params = msg.params as {
      method: string;
      token?: string;
      deviceId?: string;
      nodeNonce?: string;
      sig?: string;
    };
    if (
      params.method === "session" &&
      this.role === "client" &&
      params.token === undefined &&
      this.sessionCookie !== undefined
    ) {
      params.token = this.sessionCookie;
    }
    const deviceSig =
      params.method === "device-sig" &&
      this.role === "node" &&
      typeof params.deviceId === "string" &&
      typeof params.nodeNonce === "string" &&
      typeof params.sig === "string"
        ? {
            deviceId: params.deviceId,
            nodeNonce: params.nodeNonce,
            sig: params.sig,
          }
        : undefined;
    if (deviceSig) params.token = "";
    if (
      (params.method !== "token" &&
        params.method !== "session" &&
        !deviceSig) ||
      typeof params.token !== "string"
    ) {
      this.audit("auth.denied", "unsupported auth method");
      this.refuse(
        msg.id,
        new RpcError(ErrorCode.Unauthenticated, "unsupported auth method"),
        "unauthenticated",
      );
      return;
    }
    const device =
      this.role === "node" ? (this.hello as NodeHello).device : undefined;
    let identity: Identity | null;
    try {
      identity = await this.deps.authenticator.authenticate(
        this.role,
        params.token,
        {
          method: params.method as "token" | "session" | "device-sig",
          ...(deviceSig ? { deviceSig } : {}),
          nonce: this.nonce,
          remoteAddress: this.remoteAddress,
          ...(device ? { device } : {}),
        },
      );
    } catch (err) {
      if (err instanceof RpcError) {
        this.audit("auth.denied", err.message);
        if (!this.closed) {
          this.refuse(msg.id, err, err.message);
        }
        return;
      }
      this.log.error("authenticator failed", { conn: this.id, err });
      this.audit("auth.error", "authenticator failed");
      if (!this.closed) {
        this.refuse(
          msg.id,
          new RpcError(ErrorCode.Internal, "internal error"),
          "internal error",
        );
      }
      return;
    }
    if (this.closed) return;
    if (!identity || identity.role !== this.role) {
      this.audit("auth.denied", identity ? "wrong role" : "invalid credential");
      this.refuse(
        msg.id,
        new RpcError(ErrorCode.Unauthenticated, "invalid token"),
        "unauthenticated",
      );
      return;
    }
    this.identity = identity;
    if (deviceSig) {
      this.sessionId = await deriveSessionId(this.nonce, deviceSig.nodeNonce);
      if (this.closed) return;
    }
    this.opened = true;
    try {
      await this.peerHandler()?.onOpen?.(this as never);
    } catch (err) {
      const refusal =
        err instanceof RpcError
          ? err
          : new RpcError(ErrorCode.Internal, "internal error");
      if (err instanceof RpcError) {
        this.audit("auth.denied", `refused at open: ${err.message}`);
      } else {
        this.log.error("onOpen failed", { conn: this.id, err });
        this.audit("auth.error", "onOpen failed");
      }
      if (!this.closed) this.refuse(msg.id, refusal, "refused");
      return;
    }
    if (this.closed) return;
    this.stage = "authed";
    clearTimeout(this.authTimer);
    this.startHeartbeat();
    this.respond(
      msg.id,
      this.authMethod,
      identity.role === "client"
        ? { user: identity.user }
        : {
            deviceId: identity.deviceId,
            userId: identity.userId,
            deviceName: identity.deviceName,
          },
    );
    this.settleReady(true);
    this.log.info("connection authenticated", {
      conn: this.id,
      role: this.role,
      userId: identity.userId,
      ...(identity.role === "node" ? { deviceId: identity.deviceId } : {}),
      ip: this.remoteAddress,
    });
  }

  private startHeartbeat(): void {
    const { heartbeatMs } = this.deps.config.ws;
    this.heartbeatTimer = setInterval(
      () => {
        if (Date.now() - this.lastSentAt < heartbeatMs) return;
        this.request(
          "ping",
          { t: Date.now() },
          { timeoutMs: heartbeatMs * 2 },
        ).catch(() => {
          if (!this.closed) this.close(CLOSE.goingAway, "heartbeat timeout");
        });
      },
      Math.max(5, Math.floor(heartbeatMs / 2)),
    );
    this.heartbeatTimer.unref?.();
  }

  private onResponse(
    frame:
      | { kind: "result"; id: RpcId; result: unknown }
      | {
          kind: "error";
          id: RpcId | null;
          error: { code: number; message: string };
        },
  ): void {
    if (frame.id === null) return;
    const pending = this.pending.get(frame.id);
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.kind === "error") {
      pending.reject(new RpcError(frame.error.code, frame.error.message));
      return;
    }
    const result = parseResult(
      this.outTable,
      pending.method as never,
      frame.result,
    );
    if (result.ok) pending.resolve(result.result);
    else {
      pending.reject(result.error);
      this.strike("invalid result");
    }
  }

  private peerHandler() {
    const h = this.deps.handler;
    return this.role === "client" ? h.client : h.node;
  }

  private dispatch(msg: RequestMsg | NotificationMsg): void {
    const methods = this.peerHandler()?.methods as
      | Record<string, Handler | undefined>
      | undefined;
    const fn =
      methods && Object.hasOwn(methods, msg.method)
        ? methods[msg.method]
        : undefined;
    if (msg.kind === "notification") {
      if (fn) this.guard(msg.method, () => fn(this as never, msg.params));
      return;
    }
    if (this.inflight.has(msg.id)) {
      this.reply(
        msg.id,
        new RpcError(ErrorCode.InvalidRequest, "request id already in use"),
      );
      this.strike("duplicate request id");
      return;
    }
    if (this.inflight.size >= this.deps.config.ws.maxInflightRequests) {
      this.reply(
        msg.id,
        new RpcError(ErrorCode.RateLimited, "too many requests in progress"),
      );
      return;
    }
    if (!fn) {
      this.reply(
        msg.id,
        new RpcError(ErrorCode.MethodNotFound, "not implemented"),
      );
      return;
    }
    this.inflight.add(msg.id);
    this.serve(fn, msg)
      .catch((err) =>
        this.log.error("reply failed", {
          conn: this.id,
          method: msg.method,
          err,
        }),
      )
      .finally(() => this.inflight.delete(msg.id));
  }

  private async serve(fn: Handler, msg: RequestMsg): Promise<void> {
    try {
      const result = await fn(this as never, msg.params);
      if (this.closed) return;
      this.respond(msg.id, msg.method, result);
    } catch (err) {
      if (this.closed) return;
      if (err instanceof RpcError) {
        this.reply(msg.id, err);
        return;
      }
      this.log.error("handler failed", {
        conn: this.id,
        method: msg.method,
        err,
      });
      this.reply(msg.id, new RpcError(ErrorCode.Internal, "internal error"));
    }
  }

  private guard(what: string, fn: () => unknown): void {
    try {
      const out = fn();
      if (out instanceof Promise) {
        out.catch((err) =>
          this.log.error(`${what} failed`, { conn: this.id, err }),
        );
      }
    } catch (err) {
      this.log.error(`${what} failed`, { conn: this.id, err });
    }
  }
}

function requestIdOf(data: string): RpcId | undefined {
  if (data.length > 4096) return undefined;
  try {
    const v: unknown = JSON.parse(data);
    if (
      typeof v !== "object" ||
      v === null ||
      !("method" in v) ||
      !("id" in v)
    ) {
      return undefined;
    }
    const id = (v as { id: unknown }).id;
    return typeof id === "string" || typeof id === "number" ? id : undefined;
  } catch {
    return undefined;
  }
}
