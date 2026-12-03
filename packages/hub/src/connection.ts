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

/*
 * One WebSocket connection, from upgrade to close. It implements the lifecycle in
 * docs/protocol.md:
 *
 *   new ──hello──► hello ──auth──► authed
 *
 * - Before `authed`, frames are capped at LIMITS.preAuthFrameBytes, only PRE_AUTH_METHODS
 *   are accepted (anything else: Unauthenticated, then close), and the connection is
 *   closed if it hasn't authenticated within `ws.authTimeoutMs`.
 * - Every inbound frame goes through decodeFrame then parseInbound. A frame that fails
 *   either is an invalid frame: it gets an error reply (never for a notification) and a
 *   strike. `ws.maxInvalidFrames` strikes close the connection. An oversized frame closes
 *   it at once.
 * - After auth the connection is bound to an identity. Methods other than hello, auth and
 *   ping go to the ConnectionHandler.
 */

/** Close codes (RFC 6455). */
export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  policy: 1008,
  tooBig: 1009,
  internal: 1011,
} as const;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export type ClientHello = ParamsOf<typeof ClientToHub, "client.hello">;
export type NodeHello = ParamsOf<typeof NodeToHub, "node.hello">;

/**
 * What a handler can do with an authenticated connection. `Out` is the table of methods
 * the Hub may send to this kind of peer (`HubToClient`, `HubToNode`).
 */
export interface PeerConnection<
  Out extends MethodTable,
  I extends Identity,
  H,
> {
  /** Unique per connection within this Hub run. For logs and registries, not for authorization. */
  readonly id: number;
  /** Who the connection authenticated as. Fixed for its whole life. */
  readonly identity: I;
  /** What the peer said in its hello. Untrusted. */
  readonly hello: H;
  readonly remoteAddress: string;
  readonly closed: boolean;
  /**
   * Set for a node that authenticated by signature (H-12): what each signed `tool.call` is
   * bound to (PR-12). Undefined for a token-authenticated node and for clients.
   */
  readonly sessionId: string | undefined;
  /** Sends a notification. False if the connection is closed (or the frame was dropped). */
  notify<M extends NotificationMethods<Out>>(
    method: M,
    params: ParamsIn<Out, M>,
  ): boolean;
  /**
   * Sends a request and resolves with its validated result. Rejects with the peer's
   * `RpcError`, on timeout, or when the connection closes first.
   */
  request<M extends RequestMethods<Out>>(
    method: M,
    params: ParamsIn<Out, M>,
    options?: { timeoutMs?: number },
  ): Promise<ResultOf<Out, M>>;
  /** Sends a frame built with the protocol's `encode*` functions (for fan-out: encode once). */
  sendEncoded(frame: string): boolean;
  /**
   * True while the socket's send buffer is over the soft limit. A bulk sender (a replay)
   * should stop and `await drained()` before sending more: Bun closes a connection whose
   * buffer reaches the hard limit.
   */
  backpressured(): boolean;
  /** Resolves once the send buffer is back under the soft limit, or the connection closed. */
  drained(): Promise<void>;
  /**
   * Resolves `true` once the `*.auth` reply has gone out (every handler's `onOpen` accepted
   * the peer), or `false` if the connection closes first. For work that must not happen
   * while the peer could still be refused, e.g. H-06 replacing a device's live connection.
   */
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

/** What Bun keeps with the socket. */
/**
 * RD-02: a desktop viewer's socket carries the box it was opened for. It is never a
 * `Connection`: the browser speaks the box's own protocol, not BokyBot's JSON-RPC.
 */
export interface DesktopSocketData {
  tunnelId: string;
  boxId: DesktopBoxId;
  deviceId: DeviceId;
  userId: UserId;
  /** The path inside the box (its WebSocket path), already stripped of the prefix. */
  path: string;
}

export interface WsData {
  role: ConnectionRole | "desktop";
  remoteAddress: string;
  /** The `HttpOnly` session cookie the upgrade carried (H-10); used by `session` auth only. */
  sessionCookie?: string;
  /** RD-02: present only on a `/desktop/<boxId>/` upgrade. */
  desktop?: DesktopSocketData;
  conn?: Connection;
}

/** The slice of Bun's ServerWebSocket this class uses. */
export interface Socket {
  send(data: string): number;
  close(code?: number, reason?: string): void;
  /** Bytes queued but not yet written. Bun's ServerWebSocket has it; test doubles may not. */
  getBufferedAmount?(): number;
}

/**
 * Above this many queued bytes a bulk sender pauses (see `backpressured`). Well under the
 * server's hard `backpressureLimit`, so a paced sender never trips it.
 */
export const SOFT_BACKPRESSURE_BYTES = 1024 * 1024;

export interface ConnectionDeps {
  config: HubConfig;
  authenticator: Authenticator;
  handler: ConnectionHandler;
  logger: Logger;
  hubVersion: string;
  onClosed(conn: Connection): void;
  /** For the rate limit's clock. Default `Date.now`. */
  now?: () => number;
  /**
   * Joining by sign-in (H-12): serves the pre-auth `device.register` and `device.poll`, and
   * puts the Hub key's fingerprint in the hello of a node and of a client. Without it the
   * join is refused, and a client is told no key.
   */
  pairing?: PreAuthPairing;
}

/** The slice of the pairing service the connection layer calls before auth. */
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
  /** RA-02: this connection's sealing key for `device.enroll`, and its private half. */
  enrollKey?(ctx: JoinContext): Promise<{
    result: ResultOf<typeof NodeToHub, "device.enrollKey">;
    privateKey: CryptoKey;
  }>;
  /** RA-02: joining by signing in on the device. Optional: a Hub without it refuses. */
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

let nextConnectionId = 1;

function versionError(): RpcError {
  return new RpcError(
    ErrorCode.UnsupportedVersion,
    `unsupported protocol version (this hub speaks ${PROTOCOL_VERSION})`,
  );
}

export class Connection {
  readonly id = nextConnectionId++;
  readonly role: ConnectionRole;
  readonly remoteAddress: string;
  private readonly sessionCookie: string | undefined;
  // Set during the handshake, before any handler can see the connection.
  identity!: Identity;
  hello: unknown;
  closed = false;
  /**
   * For a node that authenticated by signature (H-12): binds each signed `tool.call` to
   * this connection (PR-12, T2.04). Undefined for a token-authenticated node.
   */
  sessionId: string | undefined;
  /** The join request this pre-auth connection registered (H-12), for a poll without proof. */
  private joining: string | undefined;
  /** RA-02: this connection's `device.enrollKey` (its private half stays here). */
  private seal:
    | { privateKey: CryptoKey; sealKey: string }
    | "pending"
    | undefined;

  private stage: Stage = "new";
  private nonce = "";
  private strikes = 0;
  private framesBeforeAuth = 0;
  /** SEC-05 token bucket: frames this connection may still send right now. */
  private allowance: number | undefined;
  private refilledAt = 0;
  /** Frames refused in a row; another burst's worth of them closes the connection. */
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

  /**
   * Records a refusal where a production Hub keeps it (warn, not debug), tagged with an
   * `audit` kind (INV-03, PR-04). Until H-14's audit table exists this log line *is* the
   * audit record; tests/security reads it through the harness's AuditProbe. One line per
   * refusal, and strikes close the connection quickly, so a peer can't flood the log.
   */
  private audit(
    kind:
      | "preauth.rejected"
      | "frame.rejected"
      | "connection.closed"
      | "auth.denied"
      | "auth.error"
      | "join.refused",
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

  // ── Sending ───────────────────────────────────────────────────────────────────

  sendEncoded(frame: string): boolean {
    if (this.closed) return false;
    this.lastSentAt = Date.now();
    try {
      // 0 means the socket dropped it; -1 means it is queued behind backpressure.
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

  /** The socket flushed some of its buffer (Bun's `drain` callback). */
  onDrain(): void {
    if (this.backpressured()) return;
    this.releaseDrainWaiters();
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
      this.pending.set(id, {
        method,
        timer,
        resolve,
        reject,
      });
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

  // ── Closing ───────────────────────────────────────────────────────────────────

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

  /** Runs once, from `close()` or from the socket's close event, whichever comes first. */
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

  private burst(): number {
    return this.rate() * 2;
  }

  /** Takes one frame from the bucket; false if it is empty. */
  private withinRate(): boolean {
    const now = (this.deps.now ?? Date.now)();
    if (this.allowance === undefined) {
      this.allowance = this.burst();
      this.refilledAt = now;
    }
    const elapsed = Math.max(0, now - this.refilledAt) / 1000;
    this.allowance = Math.min(
      this.burst(),
      this.allowance + elapsed * this.rate(),
    );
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

  /** Sends the error and ends the connection (a failed hello or auth). */
  private refuse(id: RpcId, error: RpcError, reason: string): void {
    this.reply(id, error);
    this.close(CLOSE.policy, reason);
  }

  // ── Inbound ───────────────────────────────────────────────────────────────────

  /** Entry point for every frame the peer sends. Never throws. */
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
      if (this.overLimit > this.burst()) {
        this.audit("connection.closed", "rate limit");
        this.close(CLOSE.policy, "rate limit");
        return;
      }
      if (this.overLimit === 1) this.audit("frame.rejected", "rate limit");
      // A request gets an answer it can back off on; a notification is dropped silently,
      // as JSON-RPC requires. Nothing past the id is parsed: refusing must stay cheap.
      const id = typeof data === "string" ? requestIdOf(data) : undefined;
      if (id !== undefined) {
        this.reply(id, new RpcError(ErrorCode.RateLimited, "rate limit"));
      }
      return;
    }
    if (authed) this.overLimit = 0;

    // One JSON-RPC message per *text* frame. An oversized binary frame is still oversized:
    // treat it like a text one (PR-01), or the transport's limit becomes the real cap.
    if (
      typeof data !== "string" &&
      data.byteLength > (authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes)
    ) {
      this.reply(
        null,
        new RpcError(ErrorCode.PayloadTooLarge, "frame too large"),
      );
      this.audit("connection.closed", "frame too large", { binary: true });
      this.close(CLOSE.tooBig, "frame too large");
      return;
    }
    if (typeof data !== "string") {
      this.reply(
        null,
        new RpcError(ErrorCode.ParseError, "binary frames are not supported"),
      );
      this.strike("binary frame");
      return;
    }

    const frame = decodeFrame(
      data,
      authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes,
    );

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

    // Before auth only the lifecycle methods are allowed, whatever else the frame says.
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
      // Never reply to a notification, not even with an error.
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
      switch (msg.method) {
        case this.helloMethod:
          this.onHello(msg);
          return;
        case this.authMethod:
          this.onAuth(msg).catch((err) => {
            // E.g. an identity that doesn't fit the auth reply: fail closed.
            this.log.error("authentication crashed", { conn: this.id, err });
            this.close(CLOSE.internal, "internal error");
          });
          return;
        case "ping":
          this.respond(msg.id, "ping", {
            t: (msg.params as { t?: number }).t ?? Date.now(),
          });
          return;
        case "device.register":
        case "device.poll":
        case "device.enrollKey":
        case "device.enroll":
          if (this.role === "node" && !authed) {
            this.onJoin(msg).catch((err) => {
              this.log.error("joining crashed", { conn: this.id, err });
              this.close(CLOSE.internal, "internal error");
            });
            return;
          }
      }
    }
    // Handlers assume an authenticated identity (INV-03). A pre-auth method this class
    // doesn't serve itself (`pair.*` until H-12) must never reach one without it.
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

  /** hello exactly once, then auth exactly once. */
  private lifecycleError(method: string): RpcError | undefined {
    if (method === this.helloMethod && this.stage !== "new") {
      return new RpcError(ErrorCode.InvalidRequest, "already said hello");
    }
    if (
      method === "device.register" ||
      method === "device.poll" ||
      method === "device.enrollKey" ||
      method === "device.enroll"
    ) {
      if (this.stage === "new") {
        return new RpcError(ErrorCode.InvalidRequest, "send hello first");
      }
      if (this.stage !== "hello") {
        return new RpcError(ErrorCode.InvalidRequest, "already authenticated");
      }
      if (
        (method === "device.register" || method === "device.enroll") &&
        this.joining !== undefined
      ) {
        return new RpcError(ErrorCode.InvalidRequest, "already registered");
      }
      // One sealing key per connection, asked for before the enrolment it is for.
      if (
        method === "device.enrollKey" &&
        (this.seal !== undefined || this.joining !== undefined)
      ) {
        return new RpcError(ErrorCode.InvalidRequest, "already asked");
      }
    }
    if (method === this.authMethod) {
      if (this.stage === "new") {
        return new RpcError(ErrorCode.InvalidRequest, "send hello first");
      }
      if (this.stage !== "hello") {
        return new RpcError(
          ErrorCode.InvalidRequest,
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
      this.refuse(msg.id, versionError(), "unsupported version");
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
      // The Hub names its key to every connection: a node pins it when it joins, an app
      // pins it when it signs in (SEC-30, INV-18).
      ...(this.deps.pairing ? { hubKeyId: this.deps.pairing.hubKeyId } : {}),
    });
  }

  /** `device.register` / `device.poll` (H-12): served here, never by a handler (INV-03). */
  private async onJoin(msg: RequestMsg): Promise<void> {
    const pairing = this.deps.pairing;
    if (!pairing) {
      this.reply(
        msg.id,
        new RpcError(ErrorCode.MethodNotFound, "not implemented"),
      );
      return;
    }
    const ctx: JoinContext = {
      nonce: this.nonce,
      remoteAddress: this.remoteAddress,
      device: (this.hello as NodeHello | undefined)?.device,
      joining: this.joining as JoinContext["joining"],
      ...(this.seal && this.seal !== "pending" ? { seal: this.seal } : {}),
    };
    try {
      if (msg.method === "device.register") {
        // Claimed before the await, so a second register on this connection is refused.
        this.joining = "";
        const r = await pairing.register(
          ctx,
          msg.params as ParamsOf<typeof NodeToHub, "device.register">,
        );
        this.joining = r.userCode;
        if (!this.closed) this.respond(msg.id, "device.register", r.result);
      } else if (msg.method === "device.enrollKey") {
        if (!pairing.enrollKey) {
          this.reply(
            msg.id,
            new RpcError(ErrorCode.MethodNotFound, "not implemented"),
          );
          return;
        }
        // Claimed before the await, so a second ask on this connection is refused.
        this.seal = "pending";
        const r = await pairing.enrollKey(ctx);
        this.seal = { privateKey: r.privateKey, sealKey: r.result.sealKey };
        if (!this.closed) this.respond(msg.id, "device.enrollKey", r.result);
      } else if (msg.method === "device.enroll") {
        if (!pairing.enroll) {
          this.reply(
            msg.id,
            new RpcError(ErrorCode.MethodNotFound, "not implemented"),
          );
          return;
        }
        // One try per connection, like a register: a guesser has to reconnect each time.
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
    // A session comes as a param (apps) or as the cookie the upgrade carried (browsers).
    if (
      params.method === "session" &&
      this.role === "client" &&
      params.token === undefined &&
      this.sessionCookie !== undefined
    ) {
      params.token = this.sessionCookie;
    }
    // A paired node signs over this connection's nonce (H-12): no token, a signature.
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
    const { token } = params;
    const device =
      this.role === "node" ? (this.hello as NodeHello).device : undefined;

    let identity: Identity | null;
    try {
      identity = await this.deps.authenticator.authenticate(this.role, token, {
        method: params.method as "token" | "session" | "device-sig",
        ...(deviceSig ? { deviceSig } : {}),
        nonce: this.nonce,
        remoteAddress: this.remoteAddress,
        ...(device ? { device } : {}),
      });
    } catch (err) {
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

    // A different role than the endpoint's would let a node token act as a client.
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
      // A handler may refuse deliberately with an RpcError (e.g. Forbidden for a revoked
      // device), so the peer knows not to retry. Anything else is an internal failure.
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
    // Settling twice is a no-op, so a close later can't flip it back.
    this.settleReady(true);
    this.log.info("connection authenticated", {
      conn: this.id,
      role: this.role,
      userId: identity.userId,
      ...(identity.role === "node" ? { deviceId: identity.deviceId } : {}),
      ip: this.remoteAddress,
    });
  }

  /** Either side pings after `heartbeatMs` of silence. A peer that never answers is dropped. */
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

  /** The reply to a request the Hub sent (a ping, a `tool.call`...). */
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
    // Late, duplicate or unsolicited: nothing is waiting for it.
    if (!pending) return;
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.kind === "error") {
      // The peer's `data` is untrusted and dropped.
      pending.reject(new RpcError(frame.error.code, frame.error.message));
      return;
    }
    const result = parseResult(
      this.outTable,
      pending.method as never,
      frame.result,
    );
    if (result.ok) {
      pending.resolve(result.result);
    } else {
      pending.reject(result.error);
      this.strike("invalid result");
    }
  }

  // ── Handlers ──────────────────────────────────────────────────────────────────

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

    // PR-07: a request id that is still being handled can't be reused.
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
      // Details go to the log. PR-06: nothing about the failure goes to the peer.
      this.log.error("handler failed", {
        conn: this.id,
        method: msg.method,
        err,
      });
      this.reply(msg.id, new RpcError(ErrorCode.Internal, "internal error"));
    }
  }

  /** Runs `fn` where a throw or a rejection is only logged. */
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

/**
 * The id of a request frame, read cheaply for a rate-limit refusal: a short prefix is
 * parsed only if the frame is small, and anything unexpected means "no id" (no reply).
 */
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
