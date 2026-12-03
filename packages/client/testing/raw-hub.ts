/**
 * A scriptable raw Hub for the cases the FakeHub can't produce: a hub that never answers,
 * lies, floods or sends garbage. It uses the real codec for the happy path, and lets a test
 * push arbitrary text frames.
 */

import {
  ClientToHub,
  decodeFrame,
  encodeError,
  encodeResult,
  PROTOCOL_VERSION,
  parseInbound,
  RpcError,
  type RpcId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import type { ServerWebSocket } from "bun";

export interface RawConn {
  readonly id: number;
  /** Methods the client sent, in order. */
  readonly methods: string[];
  /** `client.subscribe` cursors, in order. */
  readonly cursors: number[];
  /** Responses the client sent to requests from the Hub (a `ping` answer, an error). */
  readonly replies: Array<{ id: unknown; result?: unknown; error?: unknown }>;
  /** The token from `client.auth`, if any (so a test can check what was sent). */
  token: string | undefined;
  send(text: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface RawHubOptions {
  heartbeatMs?: number;
  /** What `client.hello` answers (default the real one). */
  protocolVersion?: number;
  /** Methods that are never answered. */
  ignore?: readonly string[];
  /** Fail `client.auth` with this message (to test the token never shows up in errors). */
  rejectAuth?: (token: string) => string | undefined;
  /** Pads the `client.hello` answer with an unknown field of this many bytes. */
  helloPadBytes?: number;
  /** What `client.subscribe` answers. Default 0. */
  headSeq?: number;
  /**
   * Answer a request your own way: return the raw frame text to send, or `"ignore"`. Return
   * `undefined` for the default behaviour.
   */
  override?: (
    msg: { id: RpcId; method: string; params: unknown },
    conn: RawConn,
  ) => string | "ignore" | undefined;
  /** Called for every new connection. */
  onConnection?: (conn: RawConn) => void;
  /** Called after `client.subscribe` has been answered. */
  onSubscribed?: (conn: RawConn) => void;
  /** Close the socket right after it opens (a Hub that accepts and drops). */
  dropOnOpen?: boolean;
}

export class RawHub {
  readonly conns: RawConn[] = [];
  readonly url: string;
  readonly port: number;
  private readonly server: Bun.Server<{ conn?: RawConn }>;
  private readonly sockets = new Map<
    number,
    ServerWebSocket<{ conn?: RawConn }>
  >();
  private nextId = 1;

  constructor(private readonly options: RawHubOptions = {}) {
    this.server = Bun.serve<{ conn?: RawConn }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, server) =>
        server.upgrade(req, { data: {} })
          ? undefined
          : new Response("upgrade required", { status: 426 }),
      websocket: {
        maxPayloadLength: 8 * 1024 * 1024,
        open: (ws) => {
          const id = this.nextId++;
          const conn: RawConn = {
            id,
            methods: [],
            cursors: [],
            replies: [],
            token: undefined,
            send: (data) => {
              ws.send(data);
            },
            close: (code, reason) => ws.close(code, reason),
          };
          ws.data.conn = conn;
          this.conns.push(conn);
          this.sockets.set(id, ws);
          this.options.onConnection?.(conn);
          if (this.options.dropOnOpen) ws.close(1011, "go away");
        },
        message: (ws, data) => {
          if (ws.data.conn) this.onMessage(ws.data.conn, data);
        },
      },
    });
    this.port = this.server.port ?? 0;
    this.url = `ws://127.0.0.1:${this.port}/ws/client`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  /** Total `client.hello` calls across connections. */
  get hellos(): number {
    return this.conns.filter((c) => c.methods.includes("client.hello")).length;
  }

  private onMessage(conn: RawConn, data: string | Buffer): void {
    const frame = decodeFrame(
      typeof data === "string" ? data : new Uint8Array(data),
    );
    if (frame.kind === "result") {
      conn.replies.push({ id: frame.id, result: frame.result });
      return;
    }
    if (frame.kind === "error") {
      conn.replies.push({ id: frame.id, error: frame.error });
      return;
    }
    if (frame.kind === "invalid") return;
    const parsed = parseInbound(ClientToHub, frame);
    if (!parsed.ok) return;
    const msg = parsed.msg;
    conn.methods.push(msg.method);
    if (msg.kind !== "request") return;
    if (this.options.ignore?.includes(msg.method)) return;
    const id: RpcId = msg.id;
    const custom = this.options.override?.(
      { id, method: msg.method, params: msg.params },
      conn,
    );
    if (custom === "ignore") return;
    if (custom !== undefined) {
      conn.send(custom);
      return;
    }
    switch (msg.method) {
      case "client.hello": {
        const hello = encodeResult(ClientToHub, "client.hello", id, {
          protocolVersion: this.options.protocolVersion ?? PROTOCOL_VERSION,
          hubVersion: "raw-hub",
          nonce: "0123456789abcdef0123456789abcdef",
          heartbeatMs: this.options.heartbeatMs ?? 30_000,
          maxFrameBytes: 1024 * 1024,
        });
        const pad = this.options.helloPadBytes;
        conn.send(
          pad
            ? JSON.stringify({ ...JSON.parse(hello), pad: "x".repeat(pad) })
            : hello,
        );
        return;
      }
      case "client.auth": {
        conn.token = msg.params.token ?? "";
        const reject = this.options.rejectAuth?.(conn.token);
        if (reject !== undefined) {
          conn.send(encodeError(id, new RpcError(-32000, reject)));
          return;
        }
        conn.send(
          encodeResult(ClientToHub, "client.auth", id, {
            user: fixtures.owner,
          }),
        );
        return;
      }
      case "client.subscribe":
        conn.cursors.push(msg.params.cursor);
        conn.send(
          encodeResult(ClientToHub, "client.subscribe", id, {
            headSeq: this.options.headSeq ?? 0,
          }),
        );
        this.options.onSubscribed?.(conn);
        return;
      case "ping":
        conn.send(
          encodeResult(ClientToHub, "ping", id, {
            t: msg.params.t ?? Date.now(),
          }),
        );
        return;
      default:
        // chat.send, run.cancel, approval.respond: left unanswered unless a test uses
        // `ignore: []` plus its own handling through `conn.send`.
        return;
    }
  }
}
