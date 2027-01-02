import type { McpToolsParams, ToolDef } from "@bokybot/protocol";
import {
  type DecodedFrame,
  type DeviceId,
  type DeviceInfo,
  decodeFrame,
  deriveSessionId,
  ErrorCode,
  encodeError,
  encodeNotification,
  encodeRequest,
  encodeResult,
  folderSigningInput,
  HubToNode,
  LIMITS,
  NODE_FEATURE_FILE_TRANSFER,
  NODE_FEATURE_SANDBOX_FILES,
  NODE_FEATURE_SELF_UPDATE,
  NODE_FEATURE_SHELL_SUDO,
  NODE_FEATURE_TERMINAL_SECRET,
  NodeToHub,
  type NodeUpdateParams,
  newNonce,
  nodeAuthSigningInput,
  type ParamsIn,
  PROTOCOL_VERSION,
  parseInbound,
  parseResult,
  type RequestMethods,
  type ResultIn,
  type ResultOf,
  RpcError,
  type RpcId,
  sandboxFileSigningInput,
  sign,
  type ToolCallParams,
  toolCallSigningInput,
  type UserId,
  verify,
} from "@bokybot/protocol";
import type { z } from "zod";
import type { AuditSink } from "./audit.ts";
import {
  Backoff,
  DEFAULT_RECONNECT,
  type ReconnectOptions,
} from "./backoff.ts";
import {
  type CallLink,
  CallManager,
  type CallsOptions,
  DEFAULT_CALLS,
} from "./calls.ts";
import { collectDeviceInfo } from "./device.ts";
import { createFolderBrowser, folderError } from "./files/folders.ts";
import type { PathContext } from "./files/paths.ts";
import { createFileTransferHandlers } from "./files/transfer.ts";
import type { DeviceIdentity } from "./identity.ts";
import { clip, consoleLogger, type Logger } from "./log.ts";
import type { NodePolicy, SandboxCeiling } from "./policy.ts";
import { checkPolicy, DEFAULT_POLICY } from "./policy.ts";
import { createRedactor } from "./redact.ts";
import {
  type RegisterOptions,
  type ToolArgs,
  type ToolHandler,
  ToolRegistry,
} from "./registry.ts";
import { createSandboxFileHandlers } from "./sandbox/scratch-files.ts";
import type { RestartMode, SelfUpdater } from "./self-update.ts";
import { resolveHubUrl } from "./url.ts";

/** What `node.auth` takes (today a bootstrap token; H-12 adds device signatures). */
export type AuthParams = ParamsIn<typeof NodeToHub, "node.auth">;

/**
 * Builds the `node.auth` params once the Hub has answered `node.hello`. The nonce is fresh
 * per connection, which is what signature auth (N-05, H-12) signs over.
 */
export type AuthProvider = (hello: {
  nonce: string;
  hubVersion: string;
  /** The Hub key's fingerprint, if it said one (H-12). */
  hubKeyId?: string | undefined;
}) => AuthParams | Promise<AuthParams>;

/**
 * RD-02: what an extension registered with `onHubRequest` gets besides the params. The
 * link is the authenticated connection itself: a request goes back over it, and `signal`
 * aborts the moment the connection closes, so a tunnel never outlives its Hub link.
 */
export interface NodeLink {
  /** The Hub method being served (for a log line). */
  readonly method: string;
  readonly deviceId: DeviceId;
  readonly signal: AbortSignal;
  request<M extends RequestMethods<typeof NodeToHub>>(
    method: M,
    params: ParamsIn<typeof NodeToHub, M>,
    options?: { timeoutMs?: number },
  ): Promise<ResultOf<typeof NodeToHub, M>>;
}

interface HubHandler {
  readonly name: string;
  run(params: unknown, link: NodeLink): Promise<unknown>;
  encode(id: RpcId, result: unknown): string;
}

interface CustomHubHandler {
  readonly name: string;
  readonly paramsSchema: z.ZodTypeAny;
  readonly resultSchema: z.ZodTypeAny;
  run(params: unknown, link: NodeLink): Promise<unknown>;
}

export type NodeState =
  | "idle"
  | "connecting"
  | "handshaking"
  | "ready"
  | "backoff"
  | "stopping"
  | "stopped"
  | "failed";

export interface NodeIdentity {
  deviceId: DeviceId;
  userId: UserId;
  deviceName: string;
}

export type FatalReason =
  | "hub_key_mismatch"
  | "auth_rejected"
  | "unsupported_version"
  | "bad_device_info";

/** The Hub definitively refused this node (or it can't build a valid hello). The node stops and doesn't retry. */
export class NodeFatalError extends Error {
  constructor(
    readonly reason: FatalReason,
    message: string,
  ) {
    super(message);
    this.name = "NodeFatalError";
  }
}

export type NodeExit =
  | { reason: "stopped" }
  | { reason: "fatal"; error: NodeFatalError }
  /** NU-01: a new binary is in place; `mode` says who starts it. */
  | { reason: "update_restart"; mode: RestartMode };

export interface NodeEvents {
  state: NodeState;
  /** Authenticated (also after every reconnect). */
  ready: NodeIdentity;
  disconnected: { code: number; reason: string };
  reconnecting: { delayMs: number; consecutiveFailures: number };
  fatal: NodeFatalError;
}

export interface NodeOptions {
  /** The Hub: `wss://host` (or `ws://localhost`). A bare origin gets `/ws/node` appended. */
  hubUrl: string;
  /** The bootstrap token. Held in a closure, never in a property, so it can't show up in a dump. */
  token?: string;
  /** Custom authentication. Exactly one of `token`, `auth` and `device`. */
  auth?: AuthProvider;
  /**
   * This node's joined identity (N-05, H-12): authenticate by signature, refuse a Hub that
   * shows another key than the pinned one, and refuse any `tool.call` the Hub didn't sign
   * for this connection (PR-12, T2.02, T2.04).
   */
  device?: DeviceIdentity;
  logger?: Logger;
  /** What to report in `node.hello`. Default: `collectDeviceInfo`. */
  deviceInfo?: () => DeviceInfo | Promise<DeviceInfo>;
  reconnect?: Partial<ReconnectOptions>;
  calls?: Partial<CallsOptions>;
  /** Give up on a connection that hasn't completed hello and auth after this long. Default 15 s. */
  handshakeTimeoutMs?: number;
  /** How long to wait for the Hub to acknowledge a `tool.result` before retrying. Default 15 s. */
  resultAckTimeoutMs?: number;
  /** `heartbeatMs` from the Hub is clamped to between this (default 1 s: a Hub can't make us ping in a tight loop) and 60 s. */
  minHeartbeatMs?: number;
  /** On `stop()`, how long running calls and their results get to finish. Default 5 s. */
  stopGraceMs?: number;
  /** Close a connection after this many invalid frames from the Hub. Default 10. */
  maxInvalidFrames?: number;
  /** Progress is dropped while this much is already queued on the socket. Default 4 MiB. */
  maxBufferedBytes?: number;
  now?: () => number;
  /** Monotonic elapsed-time clock for heartbeats and stability checks. Default: `() => performance.now()`. */
  monotonicNow?: () => number;
  random?: () => number;
  /**
   * MCP servers' tools to list to the Hub after each auth (H-45). Their handlers are
   * registered like any tool, unadvertised in `node.hello` (PR-16).
   */
  mcp?: McpToolsParams;
  /** More values never to show in tool output (MCP servers' configured secrets). */
  secrets?: readonly string[];
  /** The local policy floor checked before every call (SEC-27, gap G1). */
  policy?: NodePolicy;
  folderPaths?: PathContext;
  /** The local append-only audit log (SEC-27, gap G1). */
  audit?: AuditSink;
  /**
   * NU-01: serves `node.update` (and advertises `NODE_FEATURE_SELF_UPDATE`) on a joined
   * device. Without it the node answers MethodNotFound.
   */
  selfUpdater?: SelfUpdater;
}

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: RpcError): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Conn {
  ws: WebSocket;
  authed: boolean;
  closed: boolean;
  authedAt: number | undefined;
  pending: Map<RpcId, Pending>;
  lastSentAt: number;
  lastReceivedAt: number;
  invalidFrames: number;
  heartbeatMs: number;
  heartbeat: ReturnType<typeof setInterval> | undefined;
  pinging: boolean;
  handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  forceTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends the connection attempt even if the socket never reports `close`. */
  finish: () => void;
  /** For a device-key connection: what the Hub's `tool.call` signatures are bound to. */
  sessionId?: string;
  folderNonces?: Set<string>;
  /** Nonces already used on `sandbox.stat` / `sandbox.readChunk` mapped to expiry ms. */
  sandboxFileNonces?: Map<string, number>;
  /** NU-01: `node.update` nonces already used on this connection. */
  updateNonces?: Set<string>;
  /** Aborts when this connection closes; a long-lived tunnel or request listens to it. */
  abort: AbortController;
}

const MAX_HEARTBEAT_MS = 60_000;
/** OB-92: Hub→node methods the Hub sends only to a node whose hello names them. */
const NODE_FEATURES: readonly string[] = [NODE_FEATURE_TERMINAL_SECRET];
const CLOSE_NORMAL = 1000;
const CLOSE_ERROR = 4000;

const AUTH_REJECTED =
  "The Hub rejected this node's credentials. Check the token (--token or BOKY_NODE_TOKEN) or pair the device again. Not retrying.";

const rpcError = (code: number, message: string) => new RpcError(code, message);

export class Node {
  /** Where this node connects (credential-free; safe to log). */
  readonly hubUrl: string;
  /** Resolves when the node has stopped for good: `stop()` finished, or the Hub refused it. Never rejects. */
  readonly finished: Promise<NodeExit>;

  private readonly url: URL;
  private readonly registry = new ToolRegistry();
  private readonly mcpListing: McpToolsParams | undefined;
  private readonly calls: CallManager;
  /** RD-02: Hub→node methods an extension owns (they are in `HubToNode`). */
  private readonly hubHandlers = new Map<string, HubHandler>();
  /** Schema-validated custom Hub→node methods not yet in `@bokybot/protocol`'s `HubToNode`. */
  private readonly customHubHandlers = new Map<string, CustomHubHandler>();
  private readonly extraFeatures = new Set<string>();
  private readonly log: Logger;
  private readonly authProvider: AuthProvider;
  private readonly collect: () => DeviceInfo | Promise<DeviceInfo>;
  private readonly reconnectOptions: ReconnectOptions;
  private readonly handshakeTimeoutMs: number;
  private readonly resultAckTimeoutMs: number;
  private readonly minHeartbeatMs: number;
  private readonly stopGraceMs: number;
  private readonly maxInvalidFrames: number;
  private readonly maxBufferedBytes: number;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly random: () => number;
  /**
   * The node's own sandbox ceiling (SB-04), reported in `node.hello` (SB-03b) so the Hub
   * caps a run with it before dispatching.
   */
  private readonly maxSandboxMode: SandboxCeiling | undefined;
  private readonly listeners = new Map<
    keyof NodeEvents,
    Set<(value: never) => void>
  >();

  private currentState: NodeState = "idle";
  private conn: Conn | undefined;
  private identity: NodeIdentity | undefined;
  private deviceInfo: DeviceInfo | undefined;
  private fatal: NodeFatalError | undefined;
  private started = false;
  private stopping = false;
  private nextId = 1;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private resolveFinished: (exit: NodeExit) => void = () => {};
  private readonly joined: DeviceIdentity | undefined;
  private readonly selfUpdater: SelfUpdater | undefined;
  /** NU-01: set when the node stops for a new binary. */
  private updateRestart: RestartMode | undefined;
  private readonly folderBrowser;
  private readonly folderPolicy: NodePolicy;
  private readonly sandboxFiles;
  private readonly fileTransfer;

  constructor(options: NodeOptions) {
    this.url = resolveHubUrl(options.hubUrl);
    this.hubUrl = this.url.href;

    const { token, auth, device } = options;
    if ([token, auth, device].filter((x) => x !== undefined).length !== 1) {
      throw new TypeError("pass exactly one of `token`, `auth` and `device`");
    }
    this.joined = device;
    this.selfUpdater = options.selfUpdater;
    this.folderPolicy = options.policy ?? DEFAULT_POLICY;
    this.folderBrowser = options.folderPaths
      ? createFolderBrowser(options.folderPaths)
      : undefined;
    this.sandboxFiles = createSandboxFileHandlers(
      options.folderPaths
        ? {
            home: options.folderPaths.home,
            platform: options.folderPaths.platform,
            protectedPaths: options.folderPaths.protectedPaths,
            ...(options.folderPaths.allowedSubpaths
              ? { allowedSubpaths: options.folderPaths.allowedSubpaths }
              : {}),
          }
        : {},
    );
    this.fileTransfer = createFileTransferHandlers(
      options.folderPaths
        ? {
            home: options.folderPaths.home,
            platform: options.folderPaths.platform,
            protectedPaths: options.folderPaths.protectedPaths,
            ...(options.folderPaths.allowedSubpaths
              ? { allowedSubpaths: options.folderPaths.allowedSubpaths }
              : {}),
            maxSandboxMode: options.policy?.maxSandboxMode,
          }
        : { maxSandboxMode: options.policy?.maxSandboxMode },
    );
    if (device !== undefined) {
      // A joined device talks to the address it joined, nothing else (T2.02, H-12 review M2):
      // a relay at another address would see every call even though it holds no key.
      let joinedUrl: string | undefined;
      try {
        joinedUrl = resolveHubUrl(device.hub).href;
      } catch {
        joinedUrl = undefined;
      }
      if (joinedUrl !== this.url.href) {
        throw new TypeError(
          "this device joined a different Hub address; run login again to move it",
        );
      }
      this.authProvider = async (hello) => {
        // A Hub with another key is not the Hub we joined (T2.02): a proxy, or a stranger.
        if (hello.hubKeyId !== device.hubKeyId) {
          throw new NodeFatalError(
            "hub_key_mismatch",
            "The Hub's key isn't the one this device joined. Not connecting. If the Hub was reinstalled, run login again.",
          );
        }
        const nodeNonce = newNonce();
        return {
          method: "device-sig",
          deviceId: device.deviceId,
          nodeNonce,
          sig: await sign(
            device.privateKey,
            nodeAuthSigningInput({
              hubNonce: hello.nonce,
              nodeNonce,
              hubKeyId: device.hubKeyId,
              deviceId: device.deviceId,
              protocolVersion: PROTOCOL_VERSION,
            }),
          ),
        };
      };
    } else if (token !== undefined) {
      if (token.length === 0 || token.length > LIMITS.token) {
        throw new TypeError("the token must be 1 to 4096 characters");
      }
      this.authProvider = () => ({ method: "token", token });
    } else {
      this.authProvider = auth as AuthProvider;
    }

    this.log = options.logger ?? consoleLogger();
    this.mcpListing = options.mcp;
    this.collect = options.deviceInfo ?? collectDeviceInfo;
    this.reconnectOptions = { ...DEFAULT_RECONNECT, ...options.reconnect };
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
    this.resultAckTimeoutMs = options.resultAckTimeoutMs ?? 15_000;
    this.minHeartbeatMs = options.minHeartbeatMs ?? 1000;
    this.stopGraceMs = options.stopGraceMs ?? 5000;
    this.maxInvalidFrames = options.maxInvalidFrames ?? 10;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 4 * 1024 * 1024;
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.random = options.random ?? Math.random;
    this.maxSandboxMode = options.policy?.maxSandboxMode;
    this.calls = new CallManager(
      this.registry,
      () => this.deviceInfo?.os,
      this.log,
      {
        ...DEFAULT_CALLS,
        ...options.calls,
        policy: options.policy,
        audit: options.audit,
      },
      this.now,
      // The token never leaves in tool output, whatever tool read it (redact.ts).
      createRedactor([
        ...(token === undefined ? [] : [token]),
        ...(options.secrets ?? []),
      ]),
    );
    this.finished = new Promise((resolve) => {
      this.resolveFinished = resolve;
    });
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  get state(): NodeState {
    return this.currentState;
  }

  /** The identity the Hub gave this node, once it has authenticated. */
  get device(): NodeIdentity | undefined {
    return this.identity;
  }

  get runningCalls(): number {
    return this.calls.runningCount;
  }

  /** Results the Hub hasn't acknowledged yet (they are resent after a reconnect). */
  get unackedResults(): number {
    return this.calls.unackedCount;
  }

  /**
   * Adds a tool. Do it before `start()`: the advertised list is sent in `node.hello`.
   * `handler` gets the arguments validated with the tool's zod schema.
   */
  registerTool<D extends ToolDef>(
    def: D,
    handler: ToolHandler<ToolArgs<D>>,
    options?: RegisterOptions,
  ): void {
    if (this.started) {
      throw new Error("register tools before start(): node.hello lists them");
    }
    this.registry.register(def, handler, options);
  }

  /**
   * OB-95: advertises an extra capability in `node.hello.features` (e.g. `shell.sudo`).
   * Register before `start()`.
   */
  advertiseFeature(feature: string): void {
    if (this.started) {
      throw new Error(
        "advertise features before start(): node.hello lists them",
      );
    }
    this.extraFeatures.add(feature);
  }

  /**
   * RD-02: serves one Hub→node method this extension owns (a desktop box's start, list or
   * tunnel). The method must already be in the protocol's `HubToNode` table; this only
   * adds a handler for it, so it is validated and bound to the authenticated connection
   * like every other request. Register before `start()`; a second handler for a method is
   * a bug and throws.
   */
  onHubRequest<
    M extends Exclude<
      RequestMethods<typeof HubToNode>,
      | "tool.call"
      | "tool.cancel"
      | "ping"
      | "fs.listDirs"
      | "fs.mkdir"
      | "sandbox.stat"
      | "sandbox.readChunk"
      | "sandbox.writeChunk"
      | "file.readChunk"
      | "file.writeChunk"
      | "node.update"
    >,
  >(
    method: M,
    handler: (
      params: ParamsIn<typeof HubToNode, M>,
      link: NodeLink,
    ) => Promise<ResultOf<typeof HubToNode, M>>,
  ): void {
    if (this.hubHandlers.has(method) || this.customHubHandlers.has(method)) {
      throw new Error(`a handler for ${method} is already registered`);
    }
    this.hubHandlers.set(method, {
      name: method,
      run: (params, link) =>
        handler(params as ParamsIn<typeof HubToNode, M>, link),
      encode: (id, result) =>
        encodeResult(
          HubToNode,
          method,
          id,
          result as ResultIn<typeof HubToNode, M>,
        ),
    });
  }

  /**
   * Registers a schema-validated custom Hub→node request handler (e.g. `screen.preview.start`)
   * checked before `parseInbound(HubToNode, ...)`. Register before `start()`.
   */
  registerCustomHubMethod<P extends z.ZodTypeAny, R extends z.ZodTypeAny>(
    method: string,
    paramsSchema: P,
    resultSchema: R,
    handler: (
      params: z.output<P>,
      link: NodeLink,
    ) => Promise<z.input<R>> | z.input<R>,
  ): void {
    if (this.started) {
      throw new Error("register custom hub methods before start()");
    }
    if (this.hubHandlers.has(method) || this.customHubHandlers.has(method)) {
      throw new Error(`a handler for ${method} is already registered`);
    }
    this.customHubHandlers.set(method, {
      name: method,
      paramsSchema,
      resultSchema,
      run: async (params, link) => handler(params as z.output<P>, link),
    });
  }

  /**
   * Sends an ephemeral JSON-RPC 2.0 notification to the Hub on the active authenticated
   * connection, dropping immediately when `ws.bufferedAmount > maxBufferedBytes`.
   */
  notifyCustomHub(
    method: string,
    params: unknown,
    maxBufferedBytes: number = this.maxBufferedBytes,
  ): boolean {
    const conn = this.conn;
    if (!conn?.authed || conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (conn.ws.bufferedAmount > maxBufferedBytes) {
      return false;
    }
    let text: string;
    try {
      text = JSON.stringify({ jsonrpc: "2.0", method, params });
    } catch {
      return false;
    }
    return this.sendText(conn, text);
  }

  /**
   * Sends a request to the Hub on the live connection (RD-02: a box list after a reconnect
   * or a change). Rejects when the node isn't authenticated or the link closes first.
   */
  requestHub<M extends RequestMethods<typeof NodeToHub>>(
    method: M,
    params: ParamsIn<typeof NodeToHub, M>,
    options: { timeoutMs?: number } = {},
  ): Promise<ResultOf<typeof NodeToHub, M>> {
    const conn = this.conn;
    if (!conn) {
      return Promise.reject(rpcError(ErrorCode.Internal, "not connected"));
    }
    return this.request(conn, method, params, options.timeoutMs ?? 10_000);
  }

  on<K extends keyof NodeEvents>(
    event: K,
    listener: (value: NodeEvents[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener as (value: never) => void);
    return () => set.delete(listener as (value: never) => void);
  }

  /** Resolves once the node is authenticated (immediately if it already is). */
  whenReady(timeoutMs = 10_000): Promise<NodeIdentity> {
    if (this.currentState === "ready" && this.identity) {
      return Promise.resolve(this.identity);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`node not ready after ${timeoutMs} ms`));
      }, timeoutMs);
      const off = this.on("ready", (identity) => {
        clearTimeout(timer);
        off();
        resolve(identity);
      });
    });
  }

  /** Connects and keeps reconnecting until `stop()` or a definitive rejection. Returns at once. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.loop = this.run().then(() => {
      const fatal = this.fatal;
      const update = this.updateRestart;
      this.setState(fatal ? "failed" : "stopped");
      this.resolveFinished(
        fatal
          ? { reason: "fatal", error: fatal }
          : update
            ? { reason: "update_restart", mode: update }
            : { reason: "stopped" },
      );
    });
  }

  /**
   * Shuts down cleanly: refuses new calls, cancels running ones (their `cancelled` results
   * are sent if the link is up), closes the socket and stops reconnecting.
   */
  async stop(): Promise<void> {
    if (this.stopping) {
      await this.finished;
      return;
    }
    this.stopping = true;
    if (!this.started) {
      this.setState("stopped");
      this.resolveFinished({ reason: "stopped" });
      return;
    }
    if (this.currentState !== "failed") this.setState("stopping");
    this.wake?.();
    await this.calls.shutdown(this.stopGraceMs);
    const conn = this.conn;
    if (conn) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
    await this.loop;
  }

  /**
   * NU-01: shuts down like `stop()`, but `finished` resolves with `update_restart` so the CLI
   * exits in the way that starts the new binary.
   */
  async stopForUpdate(mode: RestartMode): Promise<void> {
    if (!this.stopping) this.updateRestart = mode;
    await this.stop();
  }

  // ── Connection loop ───────────────────────────────────────────────────────────

  private setState(state: NodeState): void {
    if (this.currentState === state) return;
    if (this.currentState === "stopped" || this.currentState === "failed") {
      return;
    }
    if (
      this.stopping &&
      state !== "stopping" &&
      state !== "stopped" &&
      state !== "failed"
    ) {
      return;
    }
    this.currentState = state;
    this.emit("state", state);
  }

  private emit<K extends keyof NodeEvents>(
    event: K,
    value: NodeEvents[K],
  ): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      try {
        (listener as (v: NodeEvents[K]) => void)(value);
      } catch (e) {
        this.log.warn("an event listener threw", { event, error: String(e) });
      }
    }
  }

  private async run(): Promise<void> {
    const backoff = new Backoff(this.reconnectOptions, this.random);
    this.log.info("starting", { hub: this.hubUrl });
    while (!this.stopping) {
      this.setState("connecting");
      const { authedAt } = await this.connectOnce();
      if (this.stopping || this.fatal) return;
      if (
        authedAt !== undefined &&
        this.monotonicNow() - authedAt >= this.reconnectOptions.stableMs
      ) {
        backoff.reset();
      }
      const delayMs = backoff.next();
      this.setState("backoff");
      this.emit("reconnecting", {
        delayMs,
        consecutiveFailures: backoff.consecutiveFailures,
      });
      this.log.info("reconnecting", { inMs: delayMs });
      await this.sleep(delayMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  /** One connection attempt. Resolves when the connection is over, for whatever reason. */
  private connectOnce(): Promise<{ authedAt: number | undefined }> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url.href);
      } catch (e) {
        this.log.warn("could not open the WebSocket", {
          error: clip(String(e)),
        });
        resolve({ authedAt: undefined });
        return;
      }
      const monoNow = this.monotonicNow();
      const conn: Conn = {
        ws,
        authed: false,
        closed: false,
        authedAt: undefined,
        pending: new Map(),
        lastSentAt: monoNow,
        lastReceivedAt: monoNow,
        invalidFrames: 0,
        heartbeatMs: 0,
        heartbeat: undefined,
        pinging: false,
        handshakeTimer: undefined,
        forceTimer: undefined,
        finish: () => {},
        abort: new AbortController(),
      };
      this.conn = conn;

      let ended = false;
      conn.finish = () => {
        if (ended) return;
        ended = true;
        this.onClosed(conn, 1006, "");
        resolve({ authedAt: conn.authedAt });
      };

      conn.handshakeTimer = setTimeout(() => {
        if (conn.authed || conn.closed) return;
        this.log.warn("handshake timed out");
        this.closeConn(conn, CLOSE_ERROR, "handshake timeout");
      }, this.handshakeTimeoutMs);

      ws.onopen = () => {
        if (this.stopping || conn.closed) {
          this.closeConn(conn, CLOSE_NORMAL, "node stopping");
          return;
        }
        this.setState("handshaking");
        this.handshake(conn).catch((e: unknown) => {
          if (e instanceof NodeFatalError) {
            this.fatal = e;
            this.log.error(e.message, { reason: e.reason });
            this.emit("fatal", e);
          } else if (!conn.closed && !this.stopping) {
            this.log.warn("handshake failed", {
              error: e instanceof RpcError ? `rpc ${e.code}` : clip(String(e)),
            });
          }
          this.closeConn(
            conn,
            this.stopping ? CLOSE_NORMAL : CLOSE_ERROR,
            this.stopping ? "node stopping" : "handshake failed",
          );
        });
      };
      ws.onmessage = (event: MessageEvent) => this.onMessage(conn, event.data);
      ws.onerror = () => {
        // The reason isn't exposed to us; `close` follows.
        this.log.debug("WebSocket error");
      };
      ws.onclose = (event: CloseEvent) => {
        this.onClosed(conn, event.code, event.reason);
        conn.finish();
      };
    });
  }

  private closeConn(conn: Conn, code: number, reason: string): void {
    if (conn.closed) return;
    try {
      conn.ws.close(code, reason);
    } catch {
      // already closing
    }
    // A socket that is still connecting may never report `close`.
    conn.forceTimer ??= setTimeout(() => conn.finish(), 2000);
  }

  private onClosed(conn: Conn, code: number, reason: string): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.abort.abort();
    clearInterval(conn.heartbeat);
    clearTimeout(conn.handshakeTimer);
    clearTimeout(conn.forceTimer);
    for (const p of conn.pending.values()) {
      clearTimeout(p.timer);
      p.reject(rpcError(ErrorCode.Internal, "connection closed"));
    }
    conn.pending.clear();
    if (this.conn === conn) {
      this.conn = undefined;
      this.calls.setLink(undefined);
    }
    if (conn.authed) {
      this.log.info("disconnected", { code, reason: clip(reason, 100) });
      this.emit("disconnected", { code, reason: clip(reason, 100) });
    } else if (!this.stopping && !this.fatal) {
      // e.g. "Failed to connect" or "TLS handshake failed": the user needs to see why.
      this.log.warn("could not complete the connection to the Hub", {
        code,
        reason: clip(reason, 100),
      });
    }
  }

  // ── Handshake ─────────────────────────────────────────────────────────────────

  private async handshake(conn: Conn): Promise<void> {
    if (this.stopping || conn.closed) {
      if (!conn.closed) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
      return;
    }
    let info: DeviceInfo;
    let tools: string[];
    // SB-03b: the node's own ceiling, so the Hub caps a run before dispatching (SB-04).
    const maxSandboxMode = this.maxSandboxMode;
    let features: string[];
    try {
      info = await this.collect();
      if (this.stopping || conn.closed) {
        if (!conn.closed) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
        return;
      }
      this.deviceInfo = info;
      tools = this.registry.advertised(info.os);
      // OB-92 / OB-95: feature-gated capabilities this node really serves. `shell.sudo`
      // needs Linux (`/proc` + `setsid -c`).
      features = [
        ...NODE_FEATURES.filter((f) => this.hubHandlers.has(f)),
        ...[...this.extraFeatures].filter(
          (f) => f !== NODE_FEATURE_SHELL_SUDO || info.os === "linux",
        ),
        // NU-01: only a joined device can check the Hub's signature on an update.
        ...(this.selfUpdater && this.joined ? [NODE_FEATURE_SELF_UPDATE] : []),
        NODE_FEATURE_SANDBOX_FILES,
        NODE_FEATURE_FILE_TRANSFER,
      ];
      // Validates the hello now, so a bad device report is a clear local error.
      encodeRequest(NodeToHub, "node.hello", 0, {
        protocolVersion: PROTOCOL_VERSION,
        device: info,
        tools,
        ...(maxSandboxMode === undefined ? {} : { maxSandboxMode }),
        ...(features.length > 0 ? { features } : {}),
      });
    } catch {
      throw new NodeFatalError(
        "bad_device_info",
        "Could not build a valid device report for node.hello. Not retrying.",
      );
    }

    let hello: ResultOf<typeof NodeToHub, "node.hello">;
    try {
      hello = await this.request(
        conn,
        "node.hello",
        {
          protocolVersion: PROTOCOL_VERSION,
          device: info,
          tools,
          ...(maxSandboxMode === undefined ? {} : { maxSandboxMode }),
          ...(features.length > 0 ? { features } : {}),
        },
        this.handshakeTimeoutMs,
      );
    } catch (e) {
      if (e instanceof RpcError && e.code === ErrorCode.UnsupportedVersion) {
        throw new NodeFatalError(
          "unsupported_version",
          `The Hub doesn't speak protocol version ${PROTOCOL_VERSION}. Update the node or the Hub. Not retrying.`,
        );
      }
      throw e;
    }
    if (this.stopping || conn.closed) {
      if (!conn.closed) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
      return;
    }
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      throw new NodeFatalError(
        "unsupported_version",
        `The Hub speaks protocol version ${hello.protocolVersion}, this node ${PROTOCOL_VERSION}. Update the node or the Hub. Not retrying.`,
      );
    }
    this.log.debug("hello", { hubVersion: clip(hello.hubVersion, 64) });

    let auth: ResultOf<typeof NodeToHub, "node.auth">;
    try {
      const params = await this.authProvider({
        nonce: hello.nonce,
        hubVersion: hello.hubVersion,
        hubKeyId: hello.hubKeyId,
      });
      if (this.stopping || conn.closed) {
        if (!conn.closed) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
        return;
      }
      if (params.method === "device-sig") {
        conn.sessionId = await deriveSessionId(hello.nonce, params.nodeNonce);
      }
      if (this.stopping || conn.closed) {
        if (!conn.closed) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
        return;
      }
      auth = await this.request(
        conn,
        "node.auth",
        params,
        this.handshakeTimeoutMs,
      );
    } catch (e) {
      if (
        e instanceof RpcError &&
        (e.code === ErrorCode.Unauthenticated || e.code === ErrorCode.Forbidden)
      ) {
        // The same message for every kind of rejection, and nothing from the Hub's reply.
        throw new NodeFatalError("auth_rejected", AUTH_REJECTED);
      }
      throw e;
    }
    if (this.stopping || conn.closed) {
      if (!conn.closed) this.closeConn(conn, CLOSE_NORMAL, "node stopping");
      return;
    }

    const previous = this.identity?.deviceId;
    this.identity = {
      deviceId: auth.deviceId,
      userId: auth.userId,
      deviceName: auth.deviceName,
    };
    if (previous && previous !== auth.deviceId) {
      this.log.warn("the Hub assigned a different device id than before");
    }
    clearTimeout(conn.handshakeTimer);
    conn.authed = true;
    conn.authedAt = this.monotonicNow();
    // The Hub names the interval; keep it within sane bounds either way: not a tight loop,
    // and not so long that a dead connection goes unnoticed.
    conn.heartbeatMs = Math.min(
      MAX_HEARTBEAT_MS,
      Math.max(this.minHeartbeatMs, hello.heartbeatMs),
    );
    this.startHeartbeat(conn);
    this.setState("ready");
    this.log.info("connected", {
      deviceId: auth.deviceId,
      deviceName: clip(auth.deviceName, 64),
      tools: tools.length,
    });
    this.calls.setLink(this.linkFor(conn));
    this.emit("ready", this.identity);
    if (this.mcpListing && this.mcpListing.servers.length > 0) {
      this.request(conn, "mcp.tools", this.mcpListing, this.handshakeTimeoutMs)
        .then((r) =>
          this.log.info("MCP tools listed", { accepted: r.accepted }),
        )
        .catch(() =>
          this.log.warn("the Hub didn't take this node's MCP tools"),
        );
    }
  }

  // ── Heartbeat ─────────────────────────────────────────────────────────────────

  private startHeartbeat(conn: Conn): void {
    if (this.stopping || conn.closed) return;
    const every = Math.max(10, Math.floor(conn.heartbeatMs / 2));
    conn.heartbeat = setInterval(() => {
      if (this.stopping || conn.closed || conn.pinging) return;
      const elapsedNow = this.monotonicNow();
      // Ping when we have been quiet for a heartbeat, or when we have heard nothing for two
      // (a half-open connection we only write to would otherwise never be noticed).
      if (
        elapsedNow - conn.lastSentAt < conn.heartbeatMs &&
        elapsedNow - conn.lastReceivedAt < conn.heartbeatMs * 2
      ) {
        return;
      }
      conn.pinging = true;
      this.request(conn, "ping", { t: this.now() }, conn.heartbeatMs).then(
        () => {
          conn.pinging = false;
        },
        () => {
          conn.pinging = false;
          if (conn.closed) return;
          this.log.warn("the Hub stopped answering pings; reconnecting");
          this.closeConn(conn, CLOSE_ERROR, "heartbeat timeout");
        },
      );
    }, every);
    conn.heartbeat.unref?.();
  }

  // ── Sending ───────────────────────────────────────────────────────────────────

  private sendText(conn: Conn, text: string): boolean {
    if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(text);
    } catch {
      return false;
    }
    conn.lastSentAt = this.monotonicNow();
    return true;
  }

  /** A request to the Hub. Rejects with an `RpcError` (the Hub's, or Internal if the link fails). */
  private request<M extends RequestMethods<typeof NodeToHub>>(
    conn: Conn,
    method: M,
    params: ParamsIn<typeof NodeToHub, M>,
    timeoutMs: number,
  ): Promise<ResultOf<typeof NodeToHub, M>> {
    return new Promise((resolve, reject) => {
      if (conn.closed) {
        return reject(rpcError(ErrorCode.Internal, "connection closed"));
      }
      const id = this.nextId++;
      let text: string;
      try {
        text = encodeRequest(NodeToHub, method, id, params);
      } catch {
        return reject(
          rpcError(ErrorCode.InvalidParams, "could not encode request"),
        );
      }
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(rpcError(ErrorCode.Internal, `${method} timed out`));
      }, timeoutMs);
      conn.pending.set(id, {
        method,
        timer,
        resolve: (result) => resolve(result as ResultOf<typeof NodeToHub, M>),
        reject,
      });
      if (!this.sendText(conn, text)) {
        conn.pending.delete(id);
        clearTimeout(timer);
        reject(rpcError(ErrorCode.Internal, "connection closed"));
      }
    });
  }

  private linkFor(conn: Conn): CallLink {
    return {
      progress: (params) => {
        if (conn.ws.bufferedAmount > this.maxBufferedBytes) return false;
        try {
          return this.sendText(
            conn,
            encodeNotification(NodeToHub, "tool.progress", params),
          );
        } catch {
          return false;
        }
      },
      result: async (params) => {
        await this.request(
          conn,
          "tool.result",
          params,
          this.resultAckTimeoutMs,
        );
      },
      putAttachment: (params) =>
        this.request(conn, "attachment.put", params, this.resultAckTimeoutMs),
      // RD-01: frames are live-only, so they go out as notifications and a backpressured
      // socket drops one rather than queuing a stale view. `open`/`closed` are requests:
      // the tool needs the Hub's answer before it shows the page and before it reports.
      takeoverOpen: (params) =>
        this.request(conn, "takeover.open", params, this.resultAckTimeoutMs),
      takeoverFrame: (params) => {
        if (conn.ws.bufferedAmount > this.maxBufferedBytes) return false;
        try {
          return this.sendText(
            conn,
            encodeNotification(NodeToHub, "takeover.frame", params),
          );
        } catch {
          return false;
        }
      },
      takeoverClosed: async (params) => {
        await this.request(
          conn,
          "takeover.closed",
          params,
          this.resultAckTimeoutMs,
        );
      },
      // RD-05: both hand-off messages are requests, like the browser's `open`/`closed`: the
      // tool needs the Hub's answer before it waits, and the Hub needs to know the wait
      // ended before the tool reports.
      desktopHelpOpen: (params) =>
        this.request(conn, "desktophelp.open", params, this.resultAckTimeoutMs),
      desktopHelpClosed: async (params) => {
        await this.request(
          conn,
          "desktophelp.closed",
          params,
          this.resultAckTimeoutMs,
        );
      },
    };
  }

  // ── Receiving ─────────────────────────────────────────────────────────────────

  private strike(conn: Conn): void {
    conn.invalidFrames++;
    if (conn.invalidFrames >= this.maxInvalidFrames) {
      this.log.warn("too many invalid frames from the Hub; reconnecting");
      this.closeConn(conn, CLOSE_ERROR, "too many invalid frames");
    }
  }

  private onMessage(conn: Conn, data: unknown): void {
    if (conn.closed) return;
    conn.lastReceivedAt = this.monotonicNow();
    if (typeof data !== "string") {
      // The protocol is text frames only.
      this.strike(conn);
      return;
    }
    const frame = decodeFrame(
      data,
      conn.authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes,
    );
    switch (frame.kind) {
      case "invalid":
        if (frame.id !== null)
          this.sendText(conn, encodeError(frame.id, frame.error));
        this.strike(conn);
        return;
      case "result":
      case "error":
        this.onResponse(conn, frame);
        return;
      case "notification":
        // The Hub has no notifications for a node. Never reply to one.
        this.strike(conn);
        return;
      case "request":
        this.onRequest(conn, frame);
        return;
    }
  }

  private onResponse(
    conn: Conn,
    frame: Extract<DecodedFrame, { kind: "result" | "error" }>,
  ): void {
    if (frame.id === null) return;
    const pending = conn.pending.get(frame.id);
    if (!pending) return;
    conn.pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.kind === "error") {
      pending.reject(
        new RpcError(frame.error.code, frame.error.message, frame.error.data),
      );
      return;
    }
    const parsed = parseResult(
      NodeToHub,
      pending.method as RequestMethods<typeof NodeToHub>,
      frame.result,
    );
    if (parsed.ok) pending.resolve(parsed.result);
    else pending.reject(parsed.error);
  }

  private onRequest(
    conn: Conn,
    frame: Extract<DecodedFrame, { kind: "request" }>,
  ): void {
    const custom = this.customHubHandlers.get(frame.method);
    if (custom !== undefined) {
      if (!conn.authed) {
        this.sendText(
          conn,
          encodeError(
            frame.id,
            rpcError(ErrorCode.Unauthenticated, "not authenticated yet"),
          ),
        );
        this.strike(conn);
        return;
      }
      const checked = custom.paramsSchema.safeParse(frame.params);
      if (!checked.success) {
        this.sendText(
          conn,
          encodeError(
            frame.id,
            rpcError(ErrorCode.InvalidParams, "invalid params"),
          ),
        );
        this.strike(conn);
        return;
      }
      void this.runHubHandler(
        conn,
        frame.id,
        {
          name: custom.name,
          run: custom.run,
          encode: (id, result) =>
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: custom.resultSchema.parse(result),
            }),
        },
        checked.data,
      );
      return;
    }

    const parsed = parseInbound(HubToNode, frame);
    if (!parsed.ok) {
      this.sendText(conn, encodeError(frame.id, parsed.error));
      this.strike(conn);
      return;
    }
    const msg = parsed.msg;
    if (msg.kind !== "request") return;
    if (!conn.authed && msg.method !== "ping") {
      this.sendText(
        conn,
        encodeError(
          msg.id,
          rpcError(ErrorCode.Unauthenticated, "not authenticated yet"),
        ),
      );
      this.strike(conn);
      return;
    }

    switch (msg.method) {
      case "fs.listDirs":
      case "fs.mkdir":
        void this.onFolderRequest(conn, msg);
        return;
      case "sandbox.stat":
      case "sandbox.readChunk":
      case "sandbox.writeChunk":
      case "file.readChunk":
      case "file.writeChunk":
        void this.onSandboxFileRequest(conn, msg);
        return;
      case "node.update":
        void this.onNodeUpdate(conn, msg.id, msg.params);
        return;
      case "ping":
        this.sendText(
          conn,
          encodeResult(HubToNode, "ping", msg.id, {
            t: msg.params.t ?? this.now(),
          }),
        );
        return;
      case "tool.call": {
        if (this.joined) {
          void this.onSignedCall(conn, msg.id, msg.params);
          return;
        }
        this.acceptCall(conn, msg.id, msg.params);
        return;
      }

      case "tool.cancel": {
        const running = this.calls.cancel(msg.params.callId, msg.params.reason);
        this.sendText(
          conn,
          encodeResult(HubToNode, "tool.cancel", msg.id, { running }),
        );
        return;
      }
      // RD-01: the Hub routes one person's live view to this call's own handover slot.
      // A finished call has none, so a late message is NotFound, not a drive of some
      // other page.
      case "takeover.watch": {
        const person = this.calls.takeover(msg.params.callId);
        if (!person) {
          this.sendText(
            conn,
            encodeError(msg.id, rpcError(ErrorCode.NotFound, "no such call")),
          );
          return;
        }
        person.watch(msg.params.helpId, msg.params.viewport);
        this.sendText(
          conn,
          encodeResult(HubToNode, "takeover.watch", msg.id, { ok: true }),
        );
        return;
      }
      case "takeover.unwatch": {
        this.calls.takeover(msg.params.callId)?.unwatch(msg.params.helpId);
        this.sendText(
          conn,
          encodeResult(HubToNode, "takeover.unwatch", msg.id, { ok: true }),
        );
        return;
      }
      case "takeover.input": {
        const person = this.calls.takeover(msg.params.callId);
        if (!person) {
          this.sendText(
            conn,
            encodeError(msg.id, rpcError(ErrorCode.NotFound, "no such call")),
          );
          return;
        }
        try {
          person.input(msg.params.helpId, msg.params.event);
        } catch (e) {
          // The session refuses what is not its own help, not while nobody watches, and
          // anything its own schema check rejects. The message is fixed and echoes nothing.
          this.sendText(
            conn,
            encodeError(
              msg.id,
              rpcError(
                ErrorCode.InvalidParams,
                e instanceof Error ? e.message : "invalid input",
              ),
            ),
          );
          return;
        }
        this.sendText(
          conn,
          encodeResult(HubToNode, "takeover.input", msg.id, { ok: true }),
        );
        return;
      }
      case "takeover.finish": {
        const person = this.calls.takeover(msg.params.callId);
        if (!person) {
          this.sendText(
            conn,
            encodeError(msg.id, rpcError(ErrorCode.NotFound, "no such call")),
          );
          return;
        }
        person.finish(msg.params.helpId, msg.params.outcome);
        this.sendText(
          conn,
          encodeResult(HubToNode, "takeover.finish", msg.id, { ok: true }),
        );
        return;
      }
      // RD-05: the desktop hand-off's answer, routed to the call's own slot. A finish for a
      // call that is not running (late, or never asked) is NotFound, like the browser's.
      case "desktophelp.finish": {
        const handoff = this.calls.desktopHelp(msg.params.callId);
        if (!handoff) {
          this.sendText(
            conn,
            encodeError(msg.id, rpcError(ErrorCode.NotFound, "no such call")),
          );
          return;
        }
        handoff.finish(msg.params.helpId, msg.params.outcome);
        this.sendText(
          conn,
          encodeResult(HubToNode, "desktophelp.finish", msg.id, { ok: true }),
        );
        return;
      }

      default: {
        // RD-02: an extension's method (the desktop box), still validated by the table
        // above and only reachable on an authenticated connection.
        const handler = this.hubHandlers.get(msg.method);
        if (!handler) {
          this.sendText(
            conn,
            encodeError(
              msg.id,
              rpcError(ErrorCode.MethodNotFound, "unknown method"),
            ),
          );
          return;
        }
        void this.runHubHandler(conn, msg.id, handler, msg.params);
        return;
      }
    }
  }

  /** RD-02: one extension request; its result is encoded with the typed method. */
  private async runHubHandler(
    conn: Conn,
    id: RpcId,
    handler: HubHandler,
    params: unknown,
  ): Promise<void> {
    const link: NodeLink = {
      method: handler.name,
      deviceId: this.identity?.deviceId ?? ("" as DeviceId),
      signal: conn.abort.signal,
      request: (method, reqParams, options) =>
        this.request(conn, method, reqParams, options?.timeoutMs ?? 30_000),
    };
    try {
      const result = await handler.run(params, link);
      if (conn.closed) return;
      this.sendText(conn, handler.encode(id, result));
    } catch (error) {
      if (conn.closed) return;
      this.sendText(
        conn,
        encodeError(
          id,
          error instanceof RpcError
            ? error
            : rpcError(ErrorCode.Internal, "internal error"),
        ),
      );
    }
  }

  private async onSandboxFileRequest(
    conn: Conn,
    msg: Extract<
      import("@bokybot/protocol").Inbound<typeof HubToNode>,
      {
        method:
          | "sandbox.stat"
          | "sandbox.readChunk"
          | "sandbox.writeChunk"
          | "file.readChunk"
          | "file.writeChunk";
      }
    >,
  ): Promise<void> {
    try {
      const p = msg.params;
      const nowMs = this.now();
      conn.sandboxFileNonces ??= new Map();
      const seen = conn.sandboxFileNonces;
      // Lazily prune expired nonces so long-lived connections never permanently lock out.
      if (seen.size >= 1000) {
        for (const [k, exp] of seen) {
          if (exp < nowMs) seen.delete(k);
        }
      }
      if (
        p.deviceId !== this.identity?.deviceId ||
        p.expiresAt < nowMs ||
        p.expiresAt > nowMs + 60_000 ||
        seen.has(p.nonce) ||
        seen.size >= 50_000
      ) {
        throw new RpcError(ErrorCode.Forbidden, "not allowed");
      }
      if (this.joined) {
        if (
          !conn.sessionId ||
          !p.sig ||
          !(await verify(
            this.joined.hubPublicKey,
            sandboxFileSigningInput(msg.method, p, conn.sessionId),
            p.sig,
          ))
        ) {
          throw new RpcError(ErrorCode.Forbidden, "not allowed");
        }
      }
      if (seen.has(p.nonce)) {
        throw new RpcError(ErrorCode.Forbidden, "not allowed");
      }
      seen.set(p.nonce, p.expiresAt);
      if (msg.method === "sandbox.stat") {
        const result = await this.sandboxFiles.stat({
          sandbox: msg.params.sandbox,
          paths: msg.params.paths,
        });
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      } else if (msg.method === "sandbox.readChunk") {
        const result = await this.sandboxFiles.readChunk({
          sandbox: msg.params.sandbox,
          relPath: msg.params.relPath,
          offset: msg.params.offset,
          length: msg.params.length,
        });
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      } else if (msg.method === "sandbox.writeChunk") {
        const result = await this.sandboxFiles.writeChunk({
          sandbox: msg.params.sandbox,
          relPath: msg.params.relPath,
          offset: msg.params.offset,
          data: msg.params.data,
        });
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      } else if (msg.method === "file.readChunk") {
        const result = await this.fileTransfer.readChunk({
          path: msg.params.path,
          offset: msg.params.offset,
          length: msg.params.length,
          sandbox: msg.params.sandbox,
        });
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      } else {
        const result = await this.fileTransfer.writeChunk({
          path: msg.params.path,
          offset: msg.params.offset,
          data: msg.params.data,
          sandbox: msg.params.sandbox,
        });
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      }
    } catch (error) {
      const rpcErr =
        error instanceof RpcError
          ? error
          : new RpcError(ErrorCode.Internal, "sandbox file request failed");
      this.sendText(conn, encodeError(msg.id, rpcErr));
    }
  }

  private async onFolderRequest(
    conn: Conn,
    msg: Extract<
      import("@bokybot/protocol").Inbound<typeof HubToNode>,
      { method: "fs.listDirs" | "fs.mkdir" }
    >,
  ): Promise<void> {
    try {
      const p = msg.params;
      const risk = msg.method === "fs.mkdir" ? "write" : "read";
      conn.folderNonces ??= new Set();
      const seen = conn.folderNonces;
      if (
        !this.folderBrowser ||
        !this.joined ||
        !conn.sessionId ||
        p.deviceId !== this.identity?.deviceId ||
        p.expiresAt < this.now() ||
        p.expiresAt > this.now() + 60_000 ||
        seen.has(p.nonce) ||
        seen.size >= 10_000 ||
        !checkPolicy(this.folderPolicy, msg.method, risk).allow ||
        !(await verify(
          this.joined.hubPublicKey,
          folderSigningInput(msg.method, p, conn.sessionId),
          p.sig,
        ))
      ) {
        throw new RpcError(ErrorCode.Forbidden, "not allowed");
      }
      // Reserve before filesystem work, so concurrent copies cannot both run (INV-01).
      if (seen.has(p.nonce))
        throw new RpcError(ErrorCode.Forbidden, "not allowed");
      seen.add(p.nonce);
      if (msg.method === "fs.listDirs") {
        const result = await this.folderBrowser.listDirs(
          msg.params.path,
          msg.params.showHidden,
          msg.params.root,
        );
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      } else {
        const result = await this.folderBrowser.mkdir(
          msg.params.parent,
          msg.params.name,
          msg.params.root,
        );
        this.sendText(
          conn,
          encodeResult(HubToNode, msg.method, msg.id, result),
        );
      }
    } catch (error) {
      this.sendText(conn, encodeError(msg.id, folderError(error)));
    }
  }

  /**
   * NU-01: a signed request to replace this node's binary. The updater checks everything
   * before it answers; the work starts only after `accepted` has gone out, so the Hub always
   * sees the answer before the first progress report.
   */
  private async onNodeUpdate(
    conn: Conn,
    id: RpcId,
    params: NodeUpdateParams,
  ): Promise<void> {
    const updater = this.selfUpdater;
    if (!updater) {
      this.sendText(
        conn,
        encodeError(id, rpcError(ErrorCode.MethodNotFound, "unknown method")),
      );
      return;
    }
    conn.updateNonces ??= new Set();
    let started: { start(): void; cancel(): void };
    try {
      started = await updater.accept(params, {
        joined: this.joined
          ? {
              hubPublicKey: this.joined.hubPublicKey,
              deviceId: this.joined.deviceId,
            }
          : undefined,
        sessionId: conn.sessionId,
        nonces: conn.updateNonces,
        // Progress goes over whichever connection is live by then: a reconnect mid-download
        // must not lose the report.
        report: async (progress, timeoutMs) => {
          const live = this.conn;
          if (!live?.authed) throw rpcError(ErrorCode.Internal, "offline");
          await this.request(live, "node.update.progress", progress, timeoutMs);
        },
        restart: (mode) => {
          void this.stopForUpdate(mode);
        },
      });
    } catch (error) {
      if (conn.closed) return;
      this.sendText(
        conn,
        encodeError(
          id,
          error instanceof RpcError
            ? error
            : rpcError(ErrorCode.Internal, "internal error"),
        ),
      );
      return;
    }
    if (conn.closed) {
      // The Hub never heard "accepted", so it treats the update as failed: don't start it.
      started.cancel();
      return;
    }
    if (
      !this.sendText(
        conn,
        encodeResult(HubToNode, "node.update", id, { accepted: true }),
      )
    ) {
      started.cancel();
      return;
    }
    started.start();
  }

  /** A `tool.call` to a device-key node: only with the Hub's signature for this connection. */
  private async onSignedCall(
    conn: Conn,
    id: RpcId,
    params: ToolCallParams,
  ): Promise<void> {
    const device = this.joined;
    const signed =
      device !== undefined &&
      conn.sessionId !== undefined &&
      params.sig !== undefined &&
      (await verify(
        device.hubPublicKey,
        toolCallSigningInput(params, conn.sessionId),
        params.sig,
      ));
    if (conn.closed) return;
    if (!signed) {
      this.log.warn("refused a tool call the Hub didn't sign");
      this.sendText(
        conn,
        encodeError(
          id,
          rpcError(ErrorCode.Unauthenticated, "tool call is not signed"),
        ),
      );
      return;
    }
    this.acceptCall(conn, id, params);
  }

  private acceptCall(conn: Conn, id: RpcId, params: ToolCallParams): void {
    let started: { start(): void };
    try {
      started = this.calls.accept(params, this.identity?.deviceId);
    } catch (e) {
      if (!(e instanceof RpcError)) {
        this.log.error("tool.call failed unexpectedly", {
          error: clip(String(e)),
        });
      }
      this.sendText(
        conn,
        encodeError(
          id,
          e instanceof RpcError
            ? e
            : rpcError(ErrorCode.Internal, "internal error"),
        ),
      );
      return;
    }
    // Reply first, so `accepted` always precedes any progress or result.
    this.sendText(
      conn,
      encodeResult(HubToNode, "tool.call", id, { accepted: true }),
    );
    started.start();
    return;
  }
}
