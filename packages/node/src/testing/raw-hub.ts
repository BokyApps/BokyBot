/**
 * A bare-bones Hub for node tests that need what `FakeHub` doesn't offer: sending a
 * hand-made `tool.call` / `tool.cancel` / ping to the node, withholding acks, rejecting
 * auth in specific ways, and counting connection attempts. It speaks the real wire format
 * (the protocol package's codec and method tables) and nothing else.
 *
 * Test-only: never import it from non-test code.
 */
import {
  type DeviceId,
  decodeFrame,
  ErrorCode,
  encodeError,
  encodeResult,
  LIMITS,
  NodeToHub,
  PROTOCOL_VERSION,
  parseInbound,
  RpcError,
  type RpcId,
  type ToolCallParams,
  type ToolResultParams,
  type UserId,
} from "@bokybot/protocol";
import type { ServerWebSocket } from "bun";

export const RAW_TOKEN = "raw-hub-token-0123456789";
export const RAW_DEVICE = "dev_rawnode01" as DeviceId;
export const RAW_USER = "usr_rawuser01" as UserId;

export interface RawHubOptions {
  token?: string;
  deviceId?: DeviceId;
  heartbeatMs?: number;
  /** Version reported in the hello result. */
  protocolVersion?: number;
  /** Answer `node.hello` with this error instead (and close). */
  helloError?: number;
  /** Answer a failed or any `node.auth` with this code instead of Unauthenticated. */
  authErrorCode?: number;
  /** Acknowledge `tool.result` (default true). Can be flipped per connection later. */
  ackResults?: boolean;
  /** Never answer `node.hello` (to test the handshake timeout). */
  silentHello?: boolean;
  /** Answer `tool.result` with this error instead of an ack. */
  resultErrorCode?: number;
  /** Never answer the node's pings (to test dead-peer detection). */
  ignorePings?: boolean;
}

export interface Received {
  kind: "request" | "notification";
  method: string;
  params: unknown;
  id?: RpcId;
}

type HubReply = { ok: true; result: unknown } | { ok: false; error: RpcError };

interface WsData {
  conn?: RawConn;
}

export class RawConn {
  /** Every valid frame the node sent, oldest first. */
  readonly frames: Received[] = [];
  authed = false;
  ackResults: boolean;
  closeInfo: { code: number; reason: string } | undefined;
  /** Order of what happened on this connection: `frame:<method>` from the node, `reply:<method>` to our requests. */
  readonly timeline: string[] = [];
  /** Responses from the node that answered nothing we asked (a node must never send these). */
  readonly stray: unknown[] = [];
  private nextId = 1000;
  private readonly pending = new Map<
    RpcId,
    { method: string; resolve: (reply: HubReply) => void }
  >();
  private readonly waiters = new Set<() => boolean>();

  constructor(
    readonly ws: ServerWebSocket<WsData>,
    readonly hub: RawHub,
  ) {
    this.ackResults = hub.ackResults;
  }

  get results(): ToolResultParams[] {
    return this.frames
      .filter((f) => f.method === "tool.result")
      .map((f) => f.params as ToolResultParams);
  }

  get progress(): {
    callId: string;
    chunk: number;
    stream: string;
    data: string;
  }[] {
    return this.frames
      .filter((f) => f.method === "tool.progress")
      .map(
        (f) =>
          f.params as {
            callId: string;
            chunk: number;
            stream: string;
            data: string;
          },
      );
  }

  send(text: string): void {
    this.ws.send(text);
  }

  /** Sends a Hub -> node request and resolves with the node's reply. */
  request(
    method: "tool.call" | "tool.cancel" | "ping",
    params: unknown,
    timeoutMs = 3000,
  ): Promise<HubReply> {
    const id = this.nextId++;
    const text = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RawHub: no reply to ${method} in ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
      });
      this.ws.send(text);
    });
  }

  /** A well-formed tool.call for this connection's device, overridable field by field. */
  call(overrides: Partial<ToolCallParams> = {}): Promise<HubReply> {
    return this.request("tool.call", this.callParams(overrides));
  }

  callParams(overrides: Partial<ToolCallParams> = {}): ToolCallParams {
    const now = Date.now();
    return {
      callId: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      deviceId: this.hub.deviceId,
      tool: "echo",
      args: { text: "hi" },
      risk: "read",
      issuedAt: now,
      expiresAt: now + 5 * 60_000,
      timeoutMs: 10_000,
      ...overrides,
    } as ToolCallParams;
  }

  cancel(callId: string, reason?: string): Promise<HubReply> {
    return this.request(
      "tool.cancel",
      reason ? { callId, reason } : { callId },
    );
  }

  close(code = 1001, reason = "raw hub close"): void {
    this.ws.close(code, reason);
  }

  /** Resolves with the first frame (already received or arriving) that matches. */
  waitFor(
    method: string,
    where: (params: never) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Received> {
    return new Promise((resolve, reject) => {
      const find = () =>
        this.frames.find(
          (f) => f.method === method && where(f.params as never),
        );
      const attempt = (): boolean => {
        const hit = find();
        if (!hit) return false;
        clearTimeout(timer);
        this.waiters.delete(attempt);
        resolve(hit);
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters.delete(attempt);
        reject(new Error(`RawHub: timed out waiting for ${method}`));
      }, timeoutMs);
      if (!attempt()) this.waiters.add(attempt);
    });
  }

  /** @internal */
  onFrame(frame: Received): void {
    this.frames.push(frame);
    this.timeline.push(`frame:${frame.method}`);
    for (const attempt of [...this.waiters]) attempt();
  }

  /** @internal */
  onReply(id: RpcId, reply: HubReply): void {
    const pending = this.pending.get(id);
    if (!pending) {
      this.stray.push(reply);
      return;
    }
    this.pending.delete(id);
    this.timeline.push(`reply:${pending.method}`);
    pending.resolve(reply);
  }
}

export class RawHub {
  static start(options: RawHubOptions = {}): RawHub {
    return new RawHub(options);
  }

  readonly url: string;
  /** Whether new connections acknowledge `tool.result`. Change it between connections. */
  ackResults: boolean;
  readonly token: string;
  readonly deviceId: DeviceId;
  /** Every connection ever accepted, oldest first. */
  readonly conns: RawConn[] = [];
  private readonly server: Bun.Server<WsData>;

  private constructor(readonly options: RawHubOptions) {
    this.token = options.token ?? RAW_TOKEN;
    this.ackResults = options.ackResults ?? true;
    this.deviceId = options.deviceId ?? RAW_DEVICE;
    this.server = Bun.serve<WsData>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) =>
        server.upgrade(req, { data: {} })
          ? undefined
          : new Response("expected a WebSocket upgrade", { status: 426 }),
      websocket: {
        maxPayloadLength: 2 * LIMITS.frameBytes,
        open: (ws) => {
          const conn = new RawConn(ws, this);
          ws.data.conn = conn;
          this.conns.push(conn);
        },
        message: (ws, data) => {
          if (ws.data.conn) this.onMessage(ws.data.conn, data);
        },
        close: (ws, code, reason) => {
          if (ws.data.conn) ws.data.conn.closeInfo = { code, reason };
        },
      },
    });
    this.url = `ws://127.0.0.1:${this.server.port}/ws/node`;
  }

  /** The most recent connection. */
  get last(): RawConn | undefined {
    return this.conns.at(-1);
  }

  /** Resolves with connection number `index` (0 = first) once it has authenticated. */
  async waitForAuthed(index = 0, timeoutMs = 3000): Promise<RawConn> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const conn = this.conns[index];
      if (conn?.authed) return conn;
      if (Date.now() > deadline) {
        throw new Error(`RawHub: no authenticated connection #${index}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private onMessage(conn: RawConn, data: string | Buffer): void {
    const frame = decodeFrame(
      data,
      conn.authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes,
    );
    if (frame.kind === "result") {
      conn.onReply(frame.id, { ok: true, result: frame.result });
      return;
    }
    if (frame.kind === "error") {
      if (frame.id === null) {
        conn.stray.push(frame.error);
        return;
      }
      conn.onReply(frame.id, {
        ok: false,
        error: new RpcError(
          frame.error.code,
          frame.error.message,
          frame.error.data,
        ),
      });
      return;
    }
    if (frame.kind === "invalid") {
      conn.ws.send(encodeError(frame.id, frame.error));
      return;
    }
    const parsed = parseInbound(NodeToHub, frame);
    if (!parsed.ok) {
      if (frame.kind === "request")
        conn.ws.send(encodeError(parsed.id, parsed.error));
      return;
    }
    const msg = parsed.msg;
    conn.onFrame({
      kind: msg.kind,
      method: msg.method,
      // Never keep the token the node sent.
      params: msg.method === "node.auth" ? { method: "token" } : msg.params,
      ...(msg.kind === "request" ? { id: msg.id } : {}),
    });
    if (msg.kind !== "request") return;

    switch (msg.method) {
      case "node.hello":
        if (this.options.silentHello) return;
        if (this.options.helloError !== undefined) {
          conn.ws.send(
            encodeError(
              msg.id,
              new RpcError(this.options.helloError, "hello refused"),
            ),
          );
          conn.ws.close(1008, "hello refused");
          return;
        }
        conn.ws.send(
          encodeResult(NodeToHub, "node.hello", msg.id, {
            protocolVersion: this.options.protocolVersion ?? PROTOCOL_VERSION,
            hubVersion: "raw-hub/0.0.0",
            nonce: "0123456789abcdef0123456789abcdef",
            heartbeatMs: this.options.heartbeatMs ?? 30_000,
            maxFrameBytes: LIMITS.frameBytes,
          }),
        );
        return;
      case "node.auth": {
        if (msg.params.method !== "token" || msg.params.token !== this.token) {
          conn.ws.send(
            encodeError(
              msg.id,
              new RpcError(
                this.options.authErrorCode ?? ErrorCode.Unauthenticated,
                "invalid token",
              ),
            ),
          );
          conn.ws.close(1008, "unauthenticated");
          return;
        }
        conn.authed = true;
        conn.ws.send(
          encodeResult(NodeToHub, "node.auth", msg.id, {
            deviceId: this.deviceId,
            userId: RAW_USER,
            deviceName: "raw node",
          }),
        );
        return;
      }
      case "tool.result":
        if (this.options.resultErrorCode !== undefined) {
          conn.ws.send(
            encodeError(
              msg.id,
              new RpcError(this.options.resultErrorCode, "result refused"),
            ),
          );
        } else if (conn.ackResults) {
          conn.ws.send(
            encodeResult(NodeToHub, "tool.result", msg.id, { ok: true }),
          );
        }
        return;
      case "ping":
        if (this.options.ignorePings) return;
        conn.ws.send(
          encodeResult(NodeToHub, "ping", msg.id, {
            t: msg.params.t ?? Date.now(),
          }),
        );
        return;
    }
  }
}
