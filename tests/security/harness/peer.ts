/**
 * A WebSocket peer that can send anything: frames built by the real codec, hand-built JSON that
 * the codec would refuse to produce, raw strings, binary, the other role's methods, frames before
 * hello or auth. It records every frame in both directions and how the socket closed, and every
 * wait is bounded.
 *
 * `@bokybot/hub/testing`'s `TestSocket` is a well-behaved peer for Hub tests; this one is the
 * attacker. It never validates what it sends.
 */
import {
  ClientToHub,
  type DecodedFrame,
  type DeviceInfo,
  decodeFrame,
  encodeRequest,
  type MethodTable,
  NodeToHub,
  type ParamsIn,
  PROTOCOL_VERSION,
  type RequestMethods,
  type RpcId,
} from "@bokybot/protocol";

/** Short on purpose: every security test should fail fast, not hang on a Hub that stopped answering. */
export const DEFAULT_WAIT_MS = 1500;

export interface CloseInfo {
  code: number;
  reason: string;
}

export interface ReceivedFrame {
  /** 0-based arrival order on this peer. */
  index: number;
  text: string;
  frame: DecodedFrame;
}

export type Response =
  | { kind: "result"; id: RpcId; result: unknown }
  | {
      kind: "error";
      id: RpcId | null;
      error: { code: number; message: string; data?: unknown };
    };

export type FrameMatch = (f: ReceivedFrame) => boolean;

/** The default client hello: a well-formed one at the current protocol version. */
export const CLIENT_HELLO = {
  protocolVersion: PROTOCOL_VERSION,
  client: { name: "sec03", version: "0" },
} as const;

/** A Bun WebSocket accepts a `headers` option, which a browser's would not. */
type WsInit = { headers: Record<string, string> };

export class RawPeer {
  /** Text of every frame sent, in order (binary frames as `<binary N bytes>`). */
  readonly sent: string[] = [];
  /** Every frame received, decoded with the real codec. */
  readonly received: ReceivedFrame[] = [];
  closeInfo: CloseInfo | undefined;

  private readonly consumed = new Set<number>();
  private readonly waiters = new Set<() => void>();
  private readonly closedPromise: Promise<CloseInfo>;
  private nextId = 1;
  /** Ids of `alive()` pings, so their answers don't count as something the peer was sent. */
  private readonly probes = new Set<RpcId>();

  private constructor(
    private readonly ws: WebSocket,
    /** For failure messages: which peer in a multi-peer test. */
    readonly label: string,
  ) {
    let resolveClosed: (info: CloseInfo) => void = () => {};
    this.closedPromise = new Promise((r) => {
      resolveClosed = r;
    });
    ws.addEventListener("message", (e) => {
      const text = typeof e.data === "string" ? e.data : String(e.data);
      this.received.push({
        index: this.received.length,
        text,
        frame: decodeFrame(text),
      });
      this.wake();
    });
    ws.addEventListener("close", (e) => {
      this.closeInfo = { code: e.code, reason: e.reason };
      resolveClosed(this.closeInfo);
      this.wake();
    });
  }

  /** Opens a socket. Rejects (bounded) if the upgrade is refused. */
  static open(
    url: string,
    options: {
      label?: string;
      origin?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {},
  ): Promise<RawPeer> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.origin !== undefined) headers.Origin = options.origin;
    const ws = new WebSocket(url, { headers } satisfies WsInit as never);
    const peer = new RawPeer(ws, options.label ?? url);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`${peer.label}: upgrade timed out`));
      }, options.timeoutMs ?? DEFAULT_WAIT_MS);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(peer);
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error(`${peer.label}: upgrade refused`));
        },
        { once: true },
      );
    });
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }

  // ── Sending: no validation, ever ─────────────────────────────────────────────

  /** A raw text frame, exactly as given. Sending on a closed socket is a no-op (it is recorded). */
  send(text: string): void {
    this.sent.push(text);
    if (this.isOpen) this.ws.send(text);
  }

  sendBinary(bytes: Uint8Array): void {
    this.sent.push(`<binary ${bytes.byteLength} bytes>`);
    if (this.isOpen) this.ws.send(bytes);
  }

  /** `JSON.stringify(value)` as one frame: for envelopes the codec would refuse to build. */
  sendJson(value: unknown): void {
    this.send(JSON.stringify(value));
  }

  /** A fresh request id for this peer. */
  id(): number {
    return this.nextId++;
  }

  /**
   * A request with any method and any params, unvalidated. Returns its id so the response can
   * be awaited. Use it for the other role's methods, unknown methods and forged params.
   */
  requestRaw(method: string, params: unknown = {}, id: RpcId = this.id()) {
    this.sendJson({ jsonrpc: "2.0", id, method, params });
    return id;
  }

  /** A notification with any method and params, unvalidated. */
  notifyRaw(method: string, params: unknown = {}): void {
    this.sendJson({ jsonrpc: "2.0", method, params });
  }

  /** A well-formed request, encoded by the real codec (so it is exactly what a real peer sends). */
  request<T extends MethodTable, M extends RequestMethods<T>>(
    table: T,
    method: M,
    params: ParamsIn<T, M>,
    id: RpcId = this.id(),
  ): RpcId {
    this.send(encodeRequest(table, method, id, params));
    return id;
  }

  /** `request` then its response. */
  async call<T extends MethodTable, M extends RequestMethods<T>>(
    table: T,
    method: M,
    params: ParamsIn<T, M>,
    timeoutMs = DEFAULT_WAIT_MS,
  ): Promise<Response> {
    return this.response(this.request(table, method, params), timeoutMs);
  }

  /** `requestRaw` then its response. */
  async callRaw(
    method: string,
    params: unknown = {},
    timeoutMs = DEFAULT_WAIT_MS,
  ): Promise<Response> {
    return this.response(this.requestRaw(method, params), timeoutMs);
  }

  // ── Waiting: always bounded ──────────────────────────────────────────────────

  /**
   * The first frame not yet consumed that matches, waiting up to `timeoutMs`. It is consumed, so
   * the next call finds the next one. Frames that don't match (Hub pings, events) stay queued.
   * Rejects if the socket closes first, naming the close code.
   */
  next(
    match: FrameMatch = () => true,
    timeoutMs = DEFAULT_WAIT_MS,
    what = "a matching frame",
  ): Promise<ReceivedFrame> {
    const find = () =>
      this.received.find((f) => !this.consumed.has(f.index) && match(f));
    return new Promise((resolve, reject) => {
      const done = (err?: Error, f?: ReceivedFrame) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        if (err) reject(err);
        else if (f) {
          this.consumed.add(f.index);
          resolve(f);
        }
      };
      const check = () => {
        const f = find();
        if (f) return done(undefined, f);
        if (this.closeInfo) {
          done(
            new Error(
              `${this.label}: closed (${this.closeInfo.code} ${this.closeInfo.reason}) while waiting for ${what}`,
            ),
          );
        }
      };
      const timer = setTimeout(
        () => done(new Error(`${this.label}: timed out waiting for ${what}`)),
        timeoutMs,
      );
      this.waiters.add(check);
      check();
    });
  }

  /** The response (result or error) to request `id`. */
  async response(id: RpcId, timeoutMs = DEFAULT_WAIT_MS): Promise<Response> {
    const f = await this.next(
      (f) =>
        (f.frame.kind === "result" || f.frame.kind === "error") &&
        f.frame.id === id,
      timeoutMs,
      `the response to ${JSON.stringify(id)}`,
    );
    return f.frame as Response;
  }

  /**
   * Resolves with how the socket closed, if it closes within `timeoutMs`; rejects otherwise.
   * "Closed within N ms" is the assertion, so N should be small.
   */
  closed(timeoutMs = DEFAULT_WAIT_MS): Promise<CloseInfo> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      this.closedPromise,
      new Promise<CloseInfo>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`${this.label}: did not close within ${timeoutMs} ms`),
            ),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * Proves the socket is still open *and* still being served: a `ping` round trip. A connection
   * that was quietly dropped, or one whose frames are no longer read, fails this.
   */
  async alive(timeoutMs = DEFAULT_WAIT_MS): Promise<void> {
    const id = this.id();
    this.probes.add(id);
    const res = await this.response(this.requestRaw("ping", {}, id), timeoutMs);
    if (res.kind !== "result") {
      throw new Error(
        `${this.label}: ping answered ${JSON.stringify(res.error)}`,
      );
    }
  }

  /**
   * Frames received from `from` on that are not Hub heartbeats: what "the victim saw nothing"
   * checks. Pings are the Hub's own liveness traffic, not a side effect of anything a peer did.
   */
  receivedSince(from: number): ReceivedFrame[] {
    return this.received.slice(from).filter(
      (f) =>
        !(
          (f.frame.kind === "request" || f.frame.kind === "notification") &&
          f.frame.method === "ping"
        ) &&
        // The answer to our own `alive()` probe.
        !(f.frame.kind === "result" && this.probes.has(f.frame.id)),
    );
  }

  /** Where the receive log is now: pass it to `receivedSince` later. */
  mark(): number {
    return this.received.length;
  }

  // ── Handshakes ───────────────────────────────────────────────────────────────

  /** `client.hello`, well-formed. Returns the response. */
  clientHello(
    params: ParamsIn<typeof ClientToHub, "client.hello"> = CLIENT_HELLO,
  ) {
    return this.call(ClientToHub, "client.hello", params);
  }

  /** `node.hello` for `device`, well-formed. */
  nodeHello(device: DeviceInfo, tools: string[] = []) {
    return this.call(NodeToHub, "node.hello", {
      protocolVersion: PROTOCOL_VERSION,
      device,
      tools,
    });
  }

  /** `client.auth` or `node.auth` with `token`, unvalidated (an empty or huge token is sent as is). */
  auth(role: "client" | "node", token: string): Promise<Response> {
    return this.callRaw(`${role}.auth`, { method: "token", token });
  }

  /** The nonce from a successful hello response. */
  static nonceOf(hello: Response): string {
    if (hello.kind !== "result") {
      throw new Error(`hello was refused: ${JSON.stringify(hello.error)}`);
    }
    return (hello.result as { nonce: string }).nonce;
  }

  /** Closes from this side. Safe to call twice. */
  close(code = 1000, reason = ""): void {
    try {
      this.ws.close(code, reason);
    } catch {
      // already closed
    }
  }
}

/** The error code of a response, or `undefined` if it was a result. */
export function errorCodeOf(res: Response): number | undefined {
  return res.kind === "error" ? res.error.code : undefined;
}
