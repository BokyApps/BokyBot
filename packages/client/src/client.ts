/*
 * HubClient (U-02): the typed WebSocket client for the Hub's `/ws/client` endpoint.
 *
 * Lifecycle (docs/protocol.md): open the socket, `client.hello`, `client.auth` with the
 * token, `client.subscribe` with the last applied `seq`; then events flow into the store.
 * A dropped connection is retried with exponential backoff and jitter and resumes from the
 * last *applied* `seq`. `CursorExpired` resets the local state and starts again from 0. A
 * definitive auth failure stops everything (`auth_failed`).
 *
 * Trust: everything the Hub sends is untrusted input. Every inbound frame goes through the
 * protocol codec (`decodeFrame`, then `parseInbound` / `parseResult`) before it can touch
 * state, and this file uses nothing but the codec and method tables from
 * `@bokybot/protocol`. Message text, tool output, device names and error messages are
 * data for the UI to render as text; this client never evaluates or renders any of it.
 *
 * The token is supplied by the caller (a string, or a function called on every connect so
 * a rotated session token is picked up). It lives in a private field, goes out only in
 * `client.auth`, is never stored in the cache and is scrubbed from error text.
 *
 * Runs in browsers and in any runtime with a standard `WebSocket` (and, optionally,
 * `indexedDB`): no Bun or Node APIs.
 */
import type {
  ApprovalMode,
  BotGatewayId,
  BotId,
  BrainRef,
  BrowserHelp,
  BrowserHelpId,
  ConnectorId,
  ConversationId,
  DesktopBoxId,
  DesktopHelpId,
  DeviceId,
  EmailAddressId,
  Event,
  ExternalAppId,
  GitAccountId,
  MemoryWriteId,
  ModelRef,
  ParamsIn,
  ProviderId,
  QuarantineId,
  RecipeId,
  RequestMethods,
  ResultOf,
  RoomId,
  RoomTurnId,
  RoutineId,
  RunId,
  ScreenPreviewClientFrame,
  SecretHandle,
  SecretRequestId,
  SecretSourceId,
  SkillProposalId,
  TakeoverEndReason,
  TakeoverFrame,
  TakeoverInput,
  TakeoverViewport,
  TraceStep,
  User,
  UserId,
} from "@bokybot/protocol";
import {
  CLIENT_FEATURE_RUN_TEXT,
  CLIENT_FEATURE_SECRET_SUDO,
  CLIENT_FEATURE_SECRET_TERMINAL,
  ClientToHub,
  decodeFrame,
  ErrorCode,
  encodeError,
  encodeRequest,
  encodeResult,
  HubToClient,
  LIMITS,
  PROTOCOL_VERSION,
  parseInbound,
  parseResult,
  RpcError,
  UiPreferences,
} from "@bokybot/protocol";
import {
  createIdbCache,
  type HubCache,
  noopCache,
  parseSnapshot,
} from "./cache.ts";
import { ClientError, isTransient } from "./errors.ts";
import {
  checkHubKey,
  defaultHubKeyStore,
  HUB_KEY_PINNING_ENFORCED,
  type HubKeyCheck,
  type HubKeyStore,
  hubKeyStoreKey,
  isPinnedFingerprint,
} from "./hub-key.ts";
import { createLiveTextStore, type LiveTextStore } from "./live-text.ts";
import {
  createStore,
  type HubStore,
  type PersistedSnapshot,
  toSnapshot,
} from "./store.ts";
import { normalizeHubUrl } from "./url.ts";

// ── Public types ────────────────────────────────────────────────────────────────

export type ConnectionState =
  /** The first attempt: opening the socket and saying hello. */
  | "connecting"
  /** The socket is up and the token is being checked. */
  | "authenticating"
  /** Subscribed; applying the replay up to the Hub's head. */
  | "syncing"
  /** Caught up: live events are flowing. */
  | "live"
  /** Down, waiting to retry (or a retry is in progress). */
  | "reconnecting"
  /** Closed by `close()`, or stopped for good (see `error`: an unsupported protocol version). */
  | "closed"
  /** The Hub refused the token. The client stops retrying. */
  | "auth_failed";

export interface ConnectionError {
  /** An `ErrorCode` for errors the Hub answered, else a `ClientErrorKind`. */
  readonly code: number | string;
  /** Scrubbed of the token and cut to 200 chars. The Hub's wording: untrusted. */
  readonly message: string;
}

/** An immutable snapshot of the connection. A new object on every change. */
export interface ConnectionInfo {
  readonly state: ConnectionState;
  /** How many reconnects in a row have been scheduled without a stable connection between. */
  readonly attempt: number;
  /** When the next attempt starts (epoch ms), while waiting to reconnect. */
  readonly retryAt: number | undefined;
  /** The last problem. Cleared once the client is `live` again. */
  readonly error: ConnectionError | undefined;
  /** Who this client is authenticated as (kept while reconnecting). */
  readonly user: User | undefined;
  /** The Hub's head `seq` at the last subscribe. */
  readonly headSeq: number | undefined;
  /**
   * Set when the Hub named a key other than the one this client pinned (SEC-30, INV-18).
   * The client stopped and sent no credential; the app shows the warning and asks the user
   * whether this is still their Hub.
   */
  readonly hubKeyMismatch:
    | { pinned: string; offered: string | undefined }
    | undefined;
}

export interface ReconnectOptions {
  /** First delay. Default 500 ms. */
  initialDelayMs: number;
  /** Delay cap. Default 30 s. */
  maxDelayMs: number;
  /** Growth per consecutive failure. Default 2. */
  factor: number;
  /** 0 to 1: how much of each delay is randomized away (0.5: between half and all). Default 0.5. */
  jitter: number;
  /** A connection that stayed authenticated this long resets the backoff. Default 5 s. */
  stableAfterMs: number;
}

export interface HubClientOptions {
  /**
   * The Hub's client endpoint: `wss://hub.example.com/ws/client`. A URL without a path
   * gets `/ws/client`. Plain `ws://` is refused unless the host is localhost. No credentials
   * or token in the URL.
   */
  url: string;
  /**
   * The session token. Supply a function to hand over a fresh one on every (re)connect.
   * It is sent in `client.auth` only: never logged, never cached.
   */
  token?: string | (() => string | Promise<string>);
  /**
   * Sign in with the browser's session cookie (H-10) instead of a token: the WebSocket
   * upgrade carries the `HttpOnly` cookie, so this page never holds the credential. Use it
   * on a page served by the Hub itself, after signing in over `/api/auth/*`.
   */
  session?: boolean;
  /**
   * A session token the app holds itself (U-21): the mobile app keeps it in the platform's
   * secure store and sends it as `client.auth { method: "session", token }`, the way the
   * protocol allows for a client without cookies. Supply a function to hand over a fresh one
   * on every (re)connect. Give either this or `token`, not both.
   */
  sessionToken?: string | (() => string | Promise<string>);
  /** Sent in `client.hello`. */
  clientInfo?: { name: string; version: string };
  /**
   * Where to cache state. Default: IndexedDB, if the environment has it. `false` keeps
   * everything in memory only.
   */
  cache?: HubCache | false;
  /** An IndexedDB factory for the default cache (tests use fake-indexeddb). */
  indexedDB?: IDBFactory;
  /** Creates the socket. Default `new WebSocket(url)`. */
  webSocket?: (url: string) => WebSocket;
  /** How long a request waits for its response (and for a connection). Default 15 s. */
  requestTimeoutMs?: number;
  reconnect?: Partial<ReconnectOptions>;
  /**
   * The Hub says how often to ping (`heartbeatMs` in `client.hello`); it is clamped to
   * this range so a hostile value can't make us spin or never notice a dead link.
   * Default 1 s to 2 min.
   */
  heartbeat?: { minMs?: number; maxMs?: number };
  /** How many times `chatSend` tries (the same `clientMessageId` each time). Default 3. */
  sendAttempts?: number;
  /** How long writes to the cache are debounced. Default 1000 ms (1 s). */
  persistDelayMs?: number;
  /** Maximum delay before a continuous stream of durable events flushes to IndexedDB. Default 5000 ms (5 s). */
  persistMaxWaitMs?: number;
  /** Wipe the local cache and state when the Hub refuses the token (T3.11). Default true. */
  clearCacheOnAuthFailure?: boolean;
  /**
   * Where the pinned Hub key lives (SEC-30, INV-18). Default: web storage, if the
   * environment has it. `false` turns the pin off, and a store that fails stops the
   * client: the app asked for the pin, so it is told when it cannot be kept.
   */
  hubKeyStore?: HubKeyStore | false;
  /**
   * Whether a Hub whose key changed is refused (SEC-30). Default
   * `HUB_KEY_PINNING_ENFORCED`, off while we test (DF-52): a changed key is re-pinned.
   */
  hubKeyPinningEnforced?: boolean;
  /** For tests: the source of jitter. Default `Math.random`. */
  random?: () => number;
  /** Called with errors worth surfacing (a failed attempt, a protocol violation). Never gets the token. */
  onError?: (error: unknown) => void;
  /**
   * Filter for historical `trace.step` events on `client.subscribe`. Default `"live"`
   * skips historical trace step replay while still streaming live steps for active runs;
   * pass `"all"` for legacy full replay.
   */
  includeTraces?: "all" | "live" | "none";
  /**
   * Whether fresh connects (`lastSeq === 0` or after `CursorExpired`) attempt
   * `GET /api/client/bootstrap` before `client.subscribe`. Defaults to true for session
   * auth when using native sockets or custom `fetch`, falling back cleanly on error.
   */
  bootstrap?: boolean;
  /** Optional `fetch` implementation (for bootstrap requests in tests). */
  fetch?: typeof fetch;
}

export type ChatSendInput = Omit<
  ParamsIn<typeof ClientToHub, "chat.send">,
  "clientMessageId"
> & {
  /** Reuse an id to retry a failed send without posting twice. Default: a fresh one. */
  clientMessageId?: string;
};

export type ChatSendResult = ResultOf<typeof ClientToHub, "chat.send"> & {
  /** The idempotency key that was used. */
  clientMessageId: string;
};

// ── Helpers ─────────────────────────────────────────────────────────────────────

const DEFAULT_RECONNECT: ReconnectOptions = {
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  factor: 2,
  jitter: 0.5,
  stableAfterMs: 5000,
};

/** After this many invalid frames in one connection, the connection is dropped. */
const MAX_INVALID_FRAMES = 5;
/** Events are applied in batches; a batch is flushed at this size even before the timer. */
const MAX_BATCH = 512;
const BOOTSTRAP_MESSAGES_PER_CONVERSATION = 100;

function bootstrapUrlFromWs(wsUrl: string): string {
  const url = new URL(wsUrl);
  url.protocol =
    url.protocol === "wss:"
      ? "https:"
      : url.protocol === "ws:"
        ? "http:"
        : url.protocol;
  url.pathname = "/api/client/bootstrap";
  url.search = `?messagesPerConversation=${BOOTSTRAP_MESSAGES_PER_CONVERSATION}`;
  url.hash = "";
  return url.toString();
}

function parseBootstrapSnapshot(raw: unknown): PersistedSnapshot | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.activeRuns) || !Array.isArray(r.recentRuns)) {
    return undefined;
  }
  if (
    typeof r.recentMessages !== "object" ||
    r.recentMessages === null ||
    Array.isArray(r.recentMessages)
  ) {
    return undefined;
  }
  const messages: unknown[] = [];
  for (const list of Object.values(
    r.recentMessages as Record<string, unknown>,
  )) {
    if (!Array.isArray(list)) return undefined;
    for (const msg of list) messages.push(msg);
  }
  const runsById = new Map<string, unknown>();
  for (const item of [...r.recentRuns, ...r.activeRuns]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return undefined;
    }
    const id = (item as { id?: unknown }).id;
    if (typeof id !== "string" || id.length === 0) return undefined;
    runsById.set(id, item);
  }
  const parsed = parseSnapshot({
    lastSeq: r.headSeq,
    conversations: r.conversations,
    messages,
    runs: [...runsById.values()],
    steps: [],
    approvals: r.pendingApprovals,
    secretRequests: r.pendingSecrets,
    quarantines: r.pendingQuarantines ?? [],
    devices: r.devices,
    tasks: r.tasks,
    deleted: [],
  });
  if (!parsed) return undefined;
  const runs = [...parsed.runs].sort((a, b) => a.startedAt - b.startedAt);
  return { ...parsed, runs };
}

const ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A fresh idempotency key for `chat.send` (matches the protocol's `ClientMessageId`). */
export function newClientMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let id = "c_";
  for (const b of bytes) id += ID_ALPHABET[b & 63];
  return id;
}

/**
 * The delay before reconnect number `attempt` (0-based): exponential, capped, with jitter.
 * With the default jitter of 0.5 it is between half the cap and all of it.
 */
export function backoffDelay(
  attempt: number,
  options: ReconnectOptions = DEFAULT_RECONNECT,
  random: () => number = Math.random,
): number {
  const cap = Math.min(
    options.maxDelayMs,
    options.initialDelayMs * options.factor ** attempt,
  );
  return Math.max(0, Math.round(cap * (1 - options.jitter * random())));
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
  reject(e: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The caller may never look at it (a fire-and-forget connect()): that must not become an
  // unhandled rejection. Anyone who does await it still gets the rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

type ClientMethod = RequestMethods<typeof ClientToHub>;

const HANDSHAKE: ReadonlySet<string> = new Set([
  "client.hello",
  "client.auth",
  "client.subscribe",
]);

/** The state a handshake error leaves the client in for good, or undefined if it is retryable. */
function fatalState(e: unknown): "closed" | "auth_failed" | undefined {
  if (!(e instanceof RpcError)) return undefined;
  if (e.code === ErrorCode.Unauthenticated || e.code === ErrorCode.Forbidden) {
    return "auth_failed";
  }
  if (e.code === ErrorCode.UnsupportedVersion) return "closed";
  return undefined;
}

interface Pending {
  method: ClientMethod;
  timer: ReturnType<typeof setTimeout>;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

// ── One socket ──────────────────────────────────────────────────────────────────

interface SessionHandlers {
  /** Removes the token from text and data the Hub sent back (a Hub may echo it). */
  scrub(message: string, data: unknown): { message: string; data: unknown };
  onEvent(event: Event): void;
  /** RD-01: one live-view frame, only to the connection that opened the session. */
  onTakeoverFrame(frame: TakeoverFrame): void;
  onScreenPreviewFrame(frame: ScreenPreviewClientFrame): void;
  /** RD-01: the session this connection watched ended (or another viewer took it). */
  onTakeoverEnded(ended: {
    helpId: BrowserHelpId;
    reason: TakeoverEndReason;
  }): void;
  onClose(): void;
  onViolation(): void;
}

/**
 * One WebSocket connection: frame decoding, the request/response map with timeouts, and the
 * heartbeat. It knows nothing about state or the cache.
 */
class Session {
  readonly ws: WebSocket;
  readonly pending = new Map<number, Pending>();
  authed = false;
  subscribed = false;
  headSeq = 0;
  authedAt = 0;
  lastSentAt = Date.now();
  lastReceivedAt = Date.now();
  /**
   * Set synchronously when the Hub answers a handshake request with an error that retrying
   * can't fix, so the owner sees it even if the socket's `close` is delivered before the
   * rejected request is handled.
   */
  fatalError: RpcError | undefined;

  readonly #handlers: SessionHandlers;
  #closed = false;
  #nextId = 1;
  #invalid = 0;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #pingOutstanding = false;

  constructor(ws: WebSocket, handlers: SessionHandlers) {
    this.ws = ws;
    this.#handlers = handlers;
    ws.addEventListener("message", (e) => this.#onMessage(e.data));
    ws.addEventListener("close", () =>
      this.#finish(new ClientError("disconnected", "the connection closed")),
    );
    // Browsers report a failure as `error` and then `close`: nothing to do at `error`.
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Resolves when the socket is open. */
  opened(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve();
      const finish = (err?: ClientError) => {
        clearTimeout(timer);
        this.ws.removeEventListener("open", onOpen);
        this.ws.removeEventListener("close", onFail);
        this.ws.removeEventListener("error", onFail);
        if (err) reject(err);
        else resolve();
      };
      const onOpen = () => finish();
      const onFail = () =>
        finish(new ClientError("disconnected", "could not connect"));
      const timer = setTimeout(
        () => finish(new ClientError("timeout", "connecting timed out")),
        timeoutMs,
      );
      this.ws.addEventListener("open", onOpen);
      this.ws.addEventListener("close", onFail);
      this.ws.addEventListener("error", onFail);
    });
  }

  /** Sends a request and resolves with its validated result. */
  request<M extends ClientMethod>(
    method: M,
    params: ParamsIn<typeof ClientToHub, M>,
    timeoutMs: number,
  ): Promise<ResultOf<typeof ClientToHub, M>> {
    if (this.#closed) {
      return Promise.reject(
        new ClientError("disconnected", "the connection is closed"),
      );
    }
    const id = this.#nextId++;
    let wire: string;
    try {
      wire = encodeRequest(ClientToHub, method, id, params);
    } catch {
      // The codec validates what we send. Say what failed, never the values.
      return Promise.reject(
        new ClientError("invalid", `invalid ${method} request`),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ClientError("timeout", `${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        timer,
        resolve: (r) => resolve(r as ResultOf<typeof ClientToHub, M>),
        reject,
      });
      try {
        this.#send(wire);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new ClientError("disconnected", "the connection is closed"));
      }
    });
  }

  /**
   * Pings when the connection has been quiet in both directions for `intervalMs`, and
   * drops the connection if a ping gets no answer: that is how a half-open connection is
   * noticed without falsely dropping an active initial replay.
   */
  startHeartbeat(intervalMs: number, pingTimeoutMs: number): void {
    this.#heartbeat = setInterval(
      () => {
        if (this.#closed || this.#pingOutstanding) return;
        const lastActivityAt = Math.max(this.lastSentAt, this.lastReceivedAt);
        if (Date.now() - lastActivityAt < intervalMs) return;
        this.#pingOutstanding = true;
        this.request("ping", { t: Date.now() }, pingTimeoutMs).then(
          () => {
            this.#pingOutstanding = false;
          },
          (e) => {
            this.#pingOutstanding = false;
            if (e instanceof ClientError && e.kind === "timeout") {
              this.terminate(
                new ClientError("disconnected", "heartbeat timed out"),
                4000,
                "heartbeat timeout",
              );
            }
          },
        );
      },
      Math.max(1, Math.floor(intervalMs / 2)),
    );
  }

  /** Closes the socket and rejects everything in flight with `reason`. Idempotent. */
  terminate(reason: ClientError, code = 1000, text = ""): void {
    try {
      this.ws.close(code, text);
    } catch {
      // A code the runtime refuses, or already closed.
      try {
        this.ws.close();
      } catch {
        // gone
      }
    }
    this.#finish(reason);
  }

  #send(text: string): void {
    this.lastSentAt = Date.now();
    this.ws.send(text);
  }

  #finish(reason: ClientError): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#heartbeat);
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.#handlers.onClose();
  }

  #strike(): void {
    if (++this.#invalid < MAX_INVALID_FRAMES) return;
    this.#handlers.onViolation();
    this.terminate(
      new ClientError("disconnected", "too many invalid frames"),
      4008,
      "too many invalid frames",
    );
  }

  #take(id: unknown): Pending | undefined {
    if (typeof id !== "number") return undefined;
    const p = this.pending.get(id);
    if (!p) return undefined; // late, duplicate or unsolicited: ignore
    this.pending.delete(id);
    clearTimeout(p.timer);
    return p;
  }

  #onMessage(data: unknown): void {
    if (this.#closed) return;
    // The protocol is text frames only.
    if (typeof data !== "string") {
      this.#strike();
      return;
    }
    const frame = decodeFrame(
      data,
      this.authed ? LIMITS.frameBytes : LIMITS.preAuthFrameBytes,
    );
    if (frame.kind !== "invalid") {
      this.lastReceivedAt = Date.now();
    }
    switch (frame.kind) {
      case "invalid":
        this.#strike();
        return;
      case "result": {
        const p = this.#take(frame.id);
        if (!p) return;
        const r = parseResult(ClientToHub, p.method, frame.result);
        if (r.ok) p.resolve(r.result);
        else p.reject(r.error);
        return;
      }
      case "error": {
        const p = this.#take(frame.id);
        if (!p) return;
        const { message, data } = this.#handlers.scrub(
          frame.error.message,
          frame.error.data,
        );
        const error = new RpcError(frame.error.code, message, data);
        if (HANDSHAKE.has(p.method) && fatalState(error)) {
          this.fatalError ??= error;
        }
        p.reject(error);
        return;
      }
      default: {
        const parsed = parseInbound(HubToClient, frame);
        if (!parsed.ok) {
          // Never reply to a notification.
          if (frame.kind === "request") {
            try {
              this.#send(encodeError(parsed.id, parsed.error));
            } catch {
              // closing
            }
          }
          this.#strike();
          return;
        }
        const msg = parsed.msg;
        if (msg.method === "event") {
          // Events only make sense after authentication.
          if (!this.authed) {
            this.#strike();
            return;
          }
          this.#handlers.onEvent(msg.params);
          return;
        }
        // RD-01: the live view's frames and its end, only to the connection that asked for
        // them. They are ephemeral: nothing is stored or replayed. Only after auth.
        if (!this.authed) {
          this.#strike();
          return;
        }
        if (msg.kind !== "request" && msg.method === "takeover.frame") {
          this.#handlers.onTakeoverFrame(msg.params);
          return;
        }
        if (msg.kind !== "request" && msg.method === "screen.preview.frame") {
          this.#handlers.onScreenPreviewFrame(msg.params);
          return;
        }
        if (msg.kind !== "request" && msg.method === "takeover.ended") {
          this.#handlers.onTakeoverEnded(msg.params);
          return;
        }
        // The Hub's heartbeat: answer it.
        try {
          this.#send(
            encodeResult(HubToClient, "ping", msg.id, {
              t: msg.params.t ?? Date.now(),
            }),
          );
        } catch {
          // closing
        }
      }
    }
  }
}

// ── The client ──────────────────────────────────────────────────────────────────

interface ResolvedOptions {
  session: boolean;
  clientInfo: { name: string; version: string };
  requestTimeoutMs: number;
  reconnect: ReconnectOptions;
  minHeartbeatMs: number;
  maxHeartbeatMs: number;
  sendAttempts: number;
  persistDelayMs: number;
  persistMaxWaitMs: number;
  clearCacheOnAuthFailure: boolean;
  hubKeyStore: HubKeyStore | undefined;
  hubKeyPinningEnforced: boolean;
  includeTraces: "all" | "live" | "none";
  bootstrap: boolean;
  fetchImpl: typeof fetch | undefined;
  random: () => number;
  makeSocket: (url: string) => WebSocket;
  onError: ((error: unknown) => void) | undefined;
}

const READ_CACHE_TTL_MS = 15_000;
const CACHED_READ_METHODS = new Set<string>([
  "brain.list",
  "provider.list",
  "runtime.list",
  "capability.list",
]);

function readCacheKey(method: string, params: unknown): string | null {
  if (CACHED_READ_METHODS.has(method)) return method;
  if (
    method === "runtime.scan" &&
    typeof params === "object" &&
    params !== null &&
    (params as { fresh?: unknown }).fresh === false
  ) {
    return "runtime.scan";
  }
  return null;
}

function invalidatesReadCache(method: string): boolean {
  if (method === "provider.test") return true;
  if (
    method.startsWith("provider.") &&
    method !== "provider.list" &&
    method !== "provider.subscriptions"
  )
    return true;
  if (
    method.startsWith("runtime.") &&
    method !== "runtime.list" &&
    method !== "runtime.scan" &&
    method !== "runtime.subscriptions"
  )
    return true;
  if (
    method.startsWith("brain.") &&
    method !== "brain.list" &&
    method !== "brain.approval.get" &&
    method !== "brain.computerUse.get" &&
    method !== "brain.default.get" &&
    method !== "brain.share.list" &&
    method !== "brain.spend.summary"
  )
    return true;
  if (method.startsWith("capability.") && method !== "capability.list")
    return true;
  if (method.startsWith("bot.") && method !== "bot.list") return true;
  return false;
}

interface Waiter {
  resolve(s: Session): void;
  reject(e: Error): void;
}

export class HubClient {
  /** The local state. Subscribe to it, or use the React hooks. */
  readonly store: HubStore;
  /** Non-persisted buffer of live incremental reply text from `run.text` events. */
  readonly liveText: LiveTextStore;
  /** The normalized Hub URL. */
  readonly url: string;

  readonly #getToken: (() => string | Promise<string>) | undefined;
  /** The session token an app holds itself (U-21), read fresh on every (re)connect. */
  readonly #getSessionToken: (() => string | Promise<string>) | undefined;
  /** The last token handed out, kept only to scrub it from error text. */
  #lastToken = "";
  readonly #cache: HubCache;
  readonly #o: ResolvedOptions;

  #conn: ConnectionInfo = {
    state: "closed",
    attempt: 0,
    retryAt: undefined,
    error: undefined,
    user: undefined,
    headSeq: undefined,
    hubKeyMismatch: undefined,
  };
  readonly #connListeners = new Set<() => void>();

  #session: Session | undefined;
  /** Bumped whenever the current run of connection attempts is superseded or stopped. */
  #gen = 0;
  #wantOpen = false;
  #firstAttempt = true;
  #attempt = 0;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #ready: Deferred | undefined;
  readonly #waiters = new Set<Waiter>();
  readonly #sends = new Map<string, Promise<ChatSendResult>>();
  readonly #readCache = new Map<string, { at: number; value: unknown }>();
  readonly #readPending = new Map<string, Promise<unknown>>();
  #cacheEpoch = 0;
  /** RD-01: listeners for the live view's frames and its end (one overlay at a time). */
  readonly #takeoverFrames = new Set<(frame: TakeoverFrame) => void>();
  readonly #screenPreviewFrames = new Set<
    (frame: ScreenPreviewClientFrame) => void
  >();
  readonly #takeoverEnds = new Set<
    (ended: { helpId: BrowserHelpId; reason: TakeoverEndReason }) => void
  >();

  #queue: Event[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | undefined;

  #hydration: Promise<void> | undefined;
  /** Whose state the store holds (its cache record's owner). */
  #scopeUser: string | undefined;
  /** The state last handed to the cache, to skip writes of an unchanged state. */
  #persisted: unknown;
  #persistTimer: ReturnType<typeof setTimeout> | undefined;
  #persistDeadline: number | undefined;
  /** Cache operations run one at a time, in order. */
  #chain: Promise<void> = Promise.resolve();
  #envBound = false;

  constructor(options: HubClientOptions) {
    this.url = normalizeHubUrl(options.url);
    const token = options.token;
    const sessionToken = options.sessionToken;
    if (options.session === true && token !== undefined) {
      throw new TypeError("give either a token or session: true, not both");
    }
    if (options.session === true && sessionToken !== undefined) {
      throw new TypeError(
        "give either a session token or session: true, not both",
      );
    }
    if (token !== undefined && sessionToken !== undefined) {
      throw new TypeError("give either a token or a session token, not both");
    }
    if (
      options.session !== true &&
      token === undefined &&
      sessionToken === undefined
    ) {
      throw new TypeError("a token is required unless session: true");
    }
    this.#getToken =
      token === undefined
        ? undefined
        : typeof token === "function"
          ? token
          : () => token;
    this.#getSessionToken =
      sessionToken === undefined
        ? undefined
        : typeof sessionToken === "function"
          ? sessionToken
          : () => sessionToken;
    const reconnect = { ...DEFAULT_RECONNECT, ...options.reconnect };
    this.#o = {
      session: options.session === true,
      clientInfo: options.clientInfo ?? {
        name: "bokybot-client",
        version: "0.0.0",
      },
      requestTimeoutMs: options.requestTimeoutMs ?? 15_000,
      reconnect,
      minHeartbeatMs: options.heartbeat?.minMs ?? 1000,
      maxHeartbeatMs: options.heartbeat?.maxMs ?? 120_000,
      sendAttempts: Math.max(1, options.sendAttempts ?? 3),
      persistDelayMs: options.persistDelayMs ?? 1_000,
      persistMaxWaitMs: Math.max(
        options.persistDelayMs ?? 1_000,
        options.persistMaxWaitMs ?? 5_000,
      ),
      clearCacheOnAuthFailure: options.clearCacheOnAuthFailure ?? true,
      hubKeyStore:
        options.hubKeyStore === false
          ? undefined
          : (options.hubKeyStore ?? defaultHubKeyStore()),
      hubKeyPinningEnforced:
        options.hubKeyPinningEnforced ?? HUB_KEY_PINNING_ENFORCED,
      includeTraces: options.includeTraces ?? "live",
      bootstrap:
        options.bootstrap ??
        ((options.session === true || sessionToken !== undefined) &&
          (options.webSocket === undefined || options.fetch !== undefined)),
      fetchImpl:
        options.fetch ??
        (typeof fetch === "function" ? fetch.bind(globalThis) : undefined),
      random: options.random ?? Math.random,
      makeSocket:
        options.webSocket ??
        ((url) => {
          if (typeof WebSocket === "undefined") {
            throw new ClientError("closed", "no WebSocket in this environment");
          }
          return new WebSocket(url);
        }),
      onError: options.onError,
    };
    this.#cache =
      options.cache === false
        ? noopCache
        : (options.cache ??
          createIdbCache({
            hubUrl: this.url,
            ...(options.indexedDB ? { indexedDB: options.indexedDB } : {}),
          }));
    this.store = createStore();
    this.liveText = createLiveTextStore();
  }

  // ── Connection state ──────────────────────────────────────────────────────────

  get connection(): ConnectionInfo {
    return this.#conn;
  }

  get state(): ConnectionState {
    return this.#conn.state;
  }

  /** Who this client is authenticated as, once it has been. */
  get user(): User | undefined {
    return this.#conn.user;
  }

  /** Subscribes to connection changes (`useSyncExternalStore`-ready: stable and bound). */
  readonly subscribeConnection = (listener: () => void): (() => void) => {
    this.#connListeners.add(listener);
    return () => {
      this.#connListeners.delete(listener);
    };
  };

  readonly #eventListeners = new Set<(event: Event) => void>();

  /**
   * OB-78d: every event the Hub sends after this call, in order, whether or not the store
   * keeps a slice for it (`recipe.changed` is one such event: the screen re-reads its
   * list). Replayed events are not included; read those from the store or the method.
   */
  readonly subscribeEvents = (
    listener: (event: Event) => void,
  ): (() => void) => {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  };

  #set(patch: Partial<ConnectionInfo>): void {
    const next = { ...this.#conn, ...patch };
    const changed = (Object.keys(next) as (keyof ConnectionInfo)[]).some(
      (k) => next[k] !== this.#conn[k],
    );
    if (!changed) return;
    this.#conn = next;
    for (const listener of [...this.#connListeners]) listener();
  }

  // ── Starting and stopping ─────────────────────────────────────────────────────

  /**
   * Loads the cached state, if any, so the UI can paint before the first connection.
   * `connect()` does this too. Never rejects.
   */
  hydrate(): Promise<void> {
    this.#hydration ??= this.#loadCache();
    return this.#hydration;
  }

  /**
   * Starts connecting (after loading the cache) and keeps the connection up, retrying on
   * failure. Resolves once the client is authenticated and subscribed. Rejects on a
   * definitive failure (`auth_failed`, an unsupported protocol version) or if `close()` is
   * called first. A transient failure is not an error: it is retried. Safe to call twice.
   */
  connect(): Promise<void> {
    if (this.#wantOpen && this.#ready) return this.#ready.promise;
    this.#wantOpen = true;
    this.#ready = deferred();
    this.#attempt = 0;
    this.#firstAttempt = true;
    this.#set({
      state: "connecting",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
    });
    this.#bindEnvironment();
    const gen = ++this.#gen;
    void this.hydrate().then(() => this.#openSocket(gen));
    return this.#ready.promise;
  }

  /**
   * Closes the connection and stops reconnecting. Pending requests are rejected, the
   * cache is written, and the local state is kept (`connect()` resumes from it).
   */
  async close(): Promise<void> {
    this.#stop();
    if (this.#conn.state !== "auth_failed") {
      this.#set({ state: "closed", attempt: 0, retryAt: undefined });
    }
    this.#ready?.reject(new ClientError("closed", "the client was closed"));
    await this.#persistNow();
  }

  /**
   * Closes, and forgets everything stored locally for this Hub (the cache for every user,
   * and the in-memory state). Call it on logout.
   */
  async logout(): Promise<void> {
    await this.close();
    await this.#wipeLocal();
    this.#set({ user: undefined, headSeq: undefined, error: undefined });
  }

  /** Skips the backoff wait and tries to reconnect now (a "retry" button, coming back online). */
  reconnectNow(): void {
    if (!this.#wantOpen || this.#retryTimer === undefined) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#openSocket(this.#gen);
  }

  /**
   * Forgets the pinned Hub key, so the next connection pins the key the Hub names now.
   *
   * The way out when the Hub's key really did change (a restored vault, a reinstalled
   * Hub): the user says this is still their Hub, the app calls this, and then reconnects
   * (`connect()`). It is never called on the app's own — the user has to be asked first.
   *
   * It fails when the pin is still there afterwards: a store that quietly drops the
   * removal would leave the app refusing the same Hub again, with no explanation. The
   * mismatch stays, so the warning stays on the screen (SEC-30).
   *
   * "Still there" means "still a pin": a value that is not a fingerprint was never one
   * (`checkHubKey` discards it), so it must not be able to hold the app on this screen.
   */
  async resetHubKeyPin(): Promise<void> {
    const store = this.#o.hubKeyStore;
    if (!store) return;
    const key = hubKeyStoreKey(this.url);
    await store.remove(key);
    if (isPinnedFingerprint(await store.get(key))) {
      throw new ClientError(
        "hub_key_unavailable",
        "the pinned Hub key could not be forgotten",
      );
    }
    this.#set({ hubKeyMismatch: undefined });
  }

  /** Stops the run of attempts and drops the socket. */
  #stop(): void {
    this.#wantOpen = false;
    this.#gen++;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#invalidateReadCache();
    this.#readPending.clear();
    this.#unbindEnvironment();
    const s = this.#session;
    this.#session = undefined;
    this.#flush();
    s?.terminate(new ClientError("closed", "the client was closed"));
    this.#failWaiters(new ClientError("closed", "the client was closed"));
  }

  /** A failure that retrying cannot fix. */
  #fatal(
    state: "closed" | "auth_failed",
    error: ConnectionError,
    e: unknown,
  ): void {
    this.#stop();
    this.#set({
      state,
      error,
      attempt: 0,
      retryAt: undefined,
      ...(state === "auth_failed" ? { user: undefined } : {}),
    });
    this.#ready?.reject(e);
    this.#o.onError?.(e);
    if (state === "auth_failed" && this.#o.clearCacheOnAuthFailure) {
      void this.#wipeLocal();
    }
  }

  // ── Requests ──────────────────────────────────────────────────────────────────

  /**
   * Sends a chat message. The send carries an idempotency key (`clientMessageId`, made for
   * you unless you pass one), and the same key is reused if the connection drops or times
   * out before the answer arrives, so a retry after a reconnect never posts twice. To retry
   * a failed send yourself, pass the same `clientMessageId` again.
   */
  chatSend(input: ChatSendInput): Promise<ChatSendResult> {
    const clientMessageId = input.clientMessageId ?? newClientMessageId();
    const inFlight = this.#sends.get(clientMessageId);
    if (inFlight) return inFlight;
    const params = { ...input, clientMessageId };
    const run = async (): Promise<ChatSendResult> => {
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await this.#request("chat.send", params);
          return { ...result, clientMessageId };
        } catch (e) {
          if (attempt >= this.#o.sendAttempts || !isTransient(e)) throw e;
        }
      }
    };
    const promise = run().finally(() => this.#sends.delete(clientMessageId));
    this.#sends.set(clientMessageId, promise);
    return promise;
  }

  /** Cancels a run. `cancelled` is false if it had already finished. */
  runCancel(runId: RunId): Promise<ResultOf<typeof ClientToHub, "run.cancel">> {
    return this.#request("run.cancel", { runId });
  }

  /** Fetches all trace steps for one run and stores them locally. */
  async runTraceSteps(runId: RunId): Promise<readonly TraceStep[]> {
    const r = await this.#request("run.traceSteps", { runId });
    this.store.putTraceSteps(runId, r.steps);
    return r.steps;
  }

  /** Fetches a page of messages for one conversation and stores them locally. */
  async conversationMessages(
    params: ParamsIn<typeof ClientToHub, "conversation.messages">,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.messages">> {
    const r = await this.#request("conversation.messages", params);
    this.store.putMessages(params.conversationId, r.messages);
    return r;
  }

  /**
   * OB-32: restarts a conversation's bots: stops its running turn and drops their runtime
   * sessions, so the next message starts fresh. The messages stay.
   */
  conversationRestart(
    conversationId: ConversationId,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.restart">> {
    return this.#request("conversation.restart", { conversationId });
  }

  /**
   * Compacts earlier API-brain conversation turns into a persisted rolling summary
   * checkpoint so subsequent turns keep a cache-stable prefix within the context window.
   */
  conversationCompact(
    conversationId: ConversationId,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.compact">> {
    return this.#request("conversation.compact", { conversationId });
  }

  /**
   * OB-61: starts a topical (one-off) chat with a bot. Its title and expiry are the user's;
   * an absent expiry is a week. The Hub refuses a bot the caller can't see (NotFound).
   */
  conversationCreateTopic(
    input: ParamsIn<typeof ClientToHub, "conversation.createTopic">,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.createTopic">> {
    return this.#request("conversation.createTopic", input);
  }

  /**
   * OB-61: renames a topical chat or changes when it expires (`null` never). A main chat's
   * title is its bot's name and it never expires, so the Hub refuses the change.
   */
  conversationUpdate(
    input: ParamsIn<typeof ClientToHub, "conversation.update">,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.update">> {
    return this.#request("conversation.update", input);
  }

  /**
   * OB-66: deletes a topical or group chat outright: its messages, runs, traces, sessions
   * and uploads go too, and its audit rows stay. A main chat is refused, and so is a card
   * run's conversation.
   */
  conversationDelete(
    conversationId: ConversationId,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.delete">> {
    return this.#request("conversation.delete", { conversationId });
  }

  /**
   * Marks a conversation as read/viewed in the foreground so the Hub clears matching
   * notifications across all of this user's connected devices.
   */
  conversationRead(
    conversationId: ConversationId,
  ): Promise<ResultOf<typeof ClientToHub, "conversation.read">> {
    return this.#request("conversation.read", { conversationId });
  }

  /**
   * Answers an approval. Echo the approval's `argsHash`: the Hub only applies the decision
   * to the exact arguments the user was shown.
   */
  approvalRespond(
    input: ParamsIn<typeof ClientToHub, "approval.respond">,
  ): Promise<ResultOf<typeof ClientToHub, "approval.respond">> {
    return this.#request("approval.respond", input);
  }

  /**
   * RA-25: ends the caller's own screen-control grants on a device, or only the one for a
   * conversation. Returns how many ended; another user's grants are never touched.
   */
  screenSessionEnd(
    input: ParamsIn<typeof ClientToHub, "approvals.screenSessionEnd">,
  ): Promise<ResultOf<typeof ClientToHub, "approvals.screenSessionEnd">> {
    return this.#request("approvals.screenSessionEnd", input);
  }

  /**
   * RD-01: opens the live view of a page whose bot asked for help. The Hub starts the
   * node's screencast and streams frames on this connection; subscribe first with
   * {@link onTakeoverFrame}, or a frame may arrive before anyone listens. Owner only.
   */
  takeoverStart(input: {
    helpId: BrowserHelpId;
    viewport: TakeoverViewport;
  }): Promise<{ help: BrowserHelp }> {
    return this.#request("takeover.start", input);
  }

  /** RD-01: one pointer, wheel, key or text event for the page the person is driving. */
  takeoverInput(input: {
    helpId: BrowserHelpId;
    event: TakeoverInput;
  }): Promise<{ ok: true }> {
    return this.#request("takeover.input", input);
  }

  /** RD-01: closes the live view. Frames stop; the bot stays paused for another viewer. */
  takeoverLeave(helpId: BrowserHelpId): Promise<{ ok: true }> {
    return this.#request("takeover.leave", { helpId });
  }

  /**
   * RD-01: hands the page back (`done`) or says the person could not help (`cancel`). The
   * run resumes with the page as its tool's result, never with anything typed.
   */
  takeoverFinish(
    helpId: BrowserHelpId,
    outcome: "done" | "cancel",
  ): Promise<{ ok: true }> {
    return this.#request("takeover.finish", { helpId, outcome });
  }

  /**
   * RD-05: the person is done with the desktop (`done`) or could not finish (`cancel`).
   * The run resumes with the tool's fixed sentence, never with anything they did in the
   * box. Only the hand-off's own user may answer it.
   */
  desktopHelpFinish(
    helpId: DesktopHelpId,
    outcome: "done" | "cancel",
  ): Promise<{ ok: true }> {
    return this.#request("desktophelp.finish", { helpId, outcome });
  }

  /**
   * RD-01: one live-view frame for the help this client is watching. Returns the
   * unsubscribe; frames never arrive unless this connection called `takeoverStart`.
   */
  onTakeoverFrame(listener: (frame: TakeoverFrame) => void): () => void {
    this.#takeoverFrames.add(listener);
    return () => this.#takeoverFrames.delete(listener);
  }

  /** Ephemeral live screen preview frames while watching an active screen session or call. */
  onScreenPreviewFrame(
    listener: (frame: ScreenPreviewClientFrame) => void,
  ): () => void {
    this.#screenPreviewFrames.add(listener);
    return () => this.#screenPreviewFrames.delete(listener);
  }

  /**
   * Starts watching live screen preview frames for `(deviceId, conversationId)` and returns
   * an unsubscribe callback that sends `screen.preview.unwatch`.
   */
  async watchScreenPreview(input: {
    deviceId: DeviceId;
    conversationId: ConversationId;
    onFrame: (frame: ScreenPreviewClientFrame) => void;
  }): Promise<{ ok: boolean; expiresAt: number | null; stop: () => void }> {
    const off = this.onScreenPreviewFrame((frame) => {
      if (
        frame.deviceId === input.deviceId &&
        frame.conversationId === input.conversationId
      ) {
        input.onFrame(frame);
      }
    });
    const res = await this.request("screen.preview.watch", {
      deviceId: input.deviceId,
      conversationId: input.conversationId,
    });
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      off();
      void this.request("screen.preview.unwatch", {
        deviceId: input.deviceId,
        conversationId: input.conversationId,
      }).catch(() => {});
    };
    if (!res.ok) off();
    return { ...res, stop };
  }

  /** RD-01: the watched session ended (Done, Cancel, expiry, the run, or a new viewer). */
  onTakeoverEnded(
    listener: (ended: {
      helpId: BrowserHelpId;
      reason: TakeoverEndReason;
    }) => void,
  ): () => void {
    this.#takeoverEnds.add(listener);
    return () => this.#takeoverEnds.delete(listener);
  }

  /**
   * Answers a secret request with the value (P-08). The only call that carries it; keep
   * nothing of it once this resolves.
   */
  secretSubmit(
    input: ParamsIn<typeof ClientToHub, "secret.submit">,
  ): Promise<ResultOf<typeof ClientToHub, "secret.submit">> {
    return this.#request("secret.submit", input);
  }

  /** Declines a secret request (P-08). */
  secretCancel(
    requestId: SecretRequestId,
  ): Promise<ResultOf<typeof ClientToHub, "secret.cancel">> {
    return this.#request("secret.cancel", { requestId });
  }

  /**
   * Keeps a held secret as one of the caller's (P-09): under `label`, bound to `use`, the
   * one place it may go. Needs a recent sign-in (`ReauthRequired` otherwise).
   */
  secretKeep(
    input: ParamsIn<typeof ClientToHub, "secret.keep">,
  ): Promise<ResultOf<typeof ClientToHub, "secret.keep">> {
    return this.#request("secret.keep", input);
  }

  /** Deletes a held secret now (P-09); the placeholder stays. */
  secretDiscard(
    quarantineId: QuarantineId,
  ): Promise<ResultOf<typeof ClientToHub, "secret.discard">> {
    return this.#request("secret.discard", { quarantineId });
  }

  /** Deletes every pending held secret of the caller now; placeholders stay. */
  secretDiscardAll(): Promise<
    ResultOf<typeof ClientToHub, "secret.discardAll">
  > {
    return this.#request("secret.discardAll", {});
  }

  /** Moves a pending held secret into the caller's Secret Vault in one step. */
  secretSaveToVault(
    input: ParamsIn<typeof ClientToHub, "secret.saveToVault">,
  ): Promise<ResultOf<typeof ClientToHub, "secret.saveToVault">> {
    return this.#request("secret.saveToVault", input);
  }

  /** The places a secret was found, newest first (H-66): reading there asks again. */
  secretSources(): Promise<ResultOf<typeof ClientToHub, "secret.sources">> {
    return this.#request("secret.sources", {});
  }

  /** Allows a recorded place again (H-66). Keeping or discarding the value doesn't. */
  secretForgetSource(
    sourceId: SecretSourceId,
  ): Promise<ResultOf<typeof ClientToHub, "secret.forgetSource">> {
    return this.#request("secret.forgetSource", { sourceId });
  }

  // CN-04a: Settings → Connectors. A connector's view never carries its password or a
  // calendar feed's secret address; connecting is the only call that sends one.

  /** The caller's connectors and the catalogue the Settings tiles are built from. */
  connectorList(): Promise<ResultOf<typeof ClientToHub, "connector.list">> {
    return this.#request("connector.list", {});
  }

  /** Connects a mailbox or calendar feed; the password or feed URL goes straight to the vault. */
  connectorConnect(
    input: ParamsIn<typeof ClientToHub, "connector.connect">,
  ): Promise<ResultOf<typeof ClientToHub, "connector.connect">> {
    return this.#request("connector.connect", input);
  }

  /** Forgets one of the caller's connectors and deletes its vault item. */
  connectorDisconnect(
    id: ConnectorId,
  ): Promise<ResultOf<typeof ClientToHub, "connector.disconnect">> {
    return this.#request("connector.disconnect", { id });
  }

  /** Re-checks a saved connector and returns its updated status. */
  connectorTest(
    id: ConnectorId,
  ): Promise<ResultOf<typeof ClientToHub, "connector.test">> {
    return this.#request("connector.test", { id });
  }

  // External Bot Bridge: Settings → Connectors → External bot apps. A raw token comes back
  // only from create and rotateToken, and a webhook secret only from create and
  // rotateWebhookSecret; the list never carries either.

  /** The caller's external apps. */
  bridgeList(): Promise<ResultOf<typeof ClientToHub, "bridge.list">> {
    return this.#request("bridge.list", {});
  }

  /** Links a new external app to some of the caller's bots; returns its token once. */
  bridgeCreate(
    input: ParamsIn<typeof ClientToHub, "bridge.create">,
  ): Promise<ResultOf<typeof ClientToHub, "bridge.create">> {
    return this.#request("bridge.create", input);
  }

  /** Renames, re-links, enables/disables or re-points the webhook of one app. */
  bridgeUpdate(
    input: ParamsIn<typeof ClientToHub, "bridge.update">,
  ): Promise<ResultOf<typeof ClientToHub, "bridge.update">> {
    return this.#request("bridge.update", input);
  }

  /** A new bearer token for the app; the old one stops working at once. */
  bridgeRotateToken(
    id: ExternalAppId,
  ): Promise<ResultOf<typeof ClientToHub, "bridge.rotateToken">> {
    return this.#request("bridge.rotateToken", { id });
  }

  /** A new webhook signing secret for the app; the old one stops signing. */
  bridgeRotateWebhookSecret(
    id: ExternalAppId,
  ): Promise<ResultOf<typeof ClientToHub, "bridge.rotateWebhookSecret">> {
    return this.#request("bridge.rotateWebhookSecret", { id });
  }

  /** Deletes the app, its token, webhook secret and outbox. Its threads stay as chats. */
  bridgeDelete(
    id: ExternalAppId,
  ): Promise<ResultOf<typeof ClientToHub, "bridge.delete">> {
    return this.#request("bridge.delete", { id });
  }

  /** Sends a signed `ping` to the app's webhook and reports status and latency. */
  bridgeTestWebhook(
    id: ExternalAppId,
  ): Promise<ResultOf<typeof ClientToHub, "bridge.testWebhook">> {
    return this.#request("bridge.testWebhook", { id });
  }

  // Per-Bot Messaging Gateways: Settings → Bots → Messaging Gateways (and Settings →
  // Connectors). Write-only credentials go straight to Vault; views never carry them.

  /** Lists the caller's messaging gateway bindings, optionally filtered to one bot. */
  gatewayList(
    botId?: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.list">> {
    return this.#request("gateway.list", botId !== undefined ? { botId } : {});
  }

  /** Creates a new per-bot messaging gateway binding (defaults to fail-closed). */
  gatewayCreate(
    input: ParamsIn<typeof ClientToHub, "gateway.create">,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.create">> {
    return this.#request("gateway.create", input);
  }

  /** Updates a messaging gateway's config, allowlists, trigger mode, or enabled state. */
  gatewayUpdate(
    input: ParamsIn<typeof ClientToHub, "gateway.update">,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.update">> {
    return this.#request("gateway.update", input);
  }

  /** Replaces a gateway's write-only credentials in Vault and reconnects if enabled. */
  gatewayRotateCredentials(
    input: ParamsIn<typeof ClientToHub, "gateway.rotateCredentials">,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.rotateCredentials">> {
    return this.#request("gateway.rotateCredentials", input);
  }

  /** Clears stored credentials (or unpairs a WhatsApp linked session) and disconnects. */
  gatewayClearCredentials(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.clearCredentials">> {
    return this.#request("gateway.clearCredentials", { id });
  }

  /** Deletes a gateway binding, shreds its Vault credentials/DEK, and keeps chat history. */
  gatewayDelete(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.delete">> {
    return this.#request("gateway.delete", { id });
  }

  /** Tests connectivity for a saved gateway or an unsaved draft config + credentials. */
  gatewayTest(
    input: ParamsIn<typeof ClientToHub, "gateway.test">,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.test">> {
    return this.#request("gateway.test", input);
  }

  /** Starts or reconnects a gateway's outbound transport (and begins WhatsApp QR pairing). */
  gatewayConnect(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.connect">> {
    return this.#request("gateway.connect", { id });
  }

  /** Cleanly disconnects a running gateway transport without deleting its credentials. */
  gatewayDisconnect(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.disconnect">> {
    return this.#request("gateway.disconnect", { id });
  }

  /** Reads the current WhatsApp QR SVG data URL and pairing status for a gateway. */
  gatewayQr(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.qr">> {
    return this.#request("gateway.qr", { id });
  }

  /** Lists recent rejected sender/group/approver attempts recorded without execution. */
  gatewayBlockedList(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.blocked.list">> {
    return this.#request("gateway.blocked.list", { id });
  }

  /** Clears recorded blocked attempts for a gateway. */
  gatewayBlockedClear(
    id: BotGatewayId,
  ): Promise<ResultOf<typeof ClientToHub, "gateway.blocked.clear">> {
    return this.#request("gateway.blocked.clear", { id });
  }

  /** Connected GitHub and self-hosted Forgejo PAT accounts. */
  gitAccountList(): Promise<ResultOf<typeof ClientToHub, "git.account.list">> {
    return this.#request("git.account.list", {});
  }

  /** Verifies a GitHub or Forgejo PAT, stores it in the Vault, and connects the account. */
  gitAccountAdd(
    input: ParamsIn<typeof ClientToHub, "git.account.add">,
  ): Promise<ResultOf<typeof ClientToHub, "git.account.add">> {
    return this.#request("git.account.add", input);
  }

  /** Updates a connected GitHub or Forgejo account's label, token, or commit email. */
  gitAccountUpdate(
    input: ParamsIn<typeof ClientToHub, "git.account.update">,
  ): Promise<ResultOf<typeof ClientToHub, "git.account.update">> {
    return this.#request("git.account.update", input);
  }

  /** Removes a GitHub or Forgejo account, its Vault secret, and any bot repo grants. */
  gitAccountRemove(
    id: GitAccountId,
  ): Promise<ResultOf<typeof ClientToHub, "git.account.remove">> {
    return this.#request("git.account.remove", { id });
  }

  /** Re-checks a connected GitHub or Forgejo account and returns its updated view. */
  gitAccountTest(
    id: GitAccountId,
  ): Promise<ResultOf<typeof ClientToHub, "git.account.test">> {
    return this.#request("git.account.test", { id });
  }

  /** Browses repositories accessible to a connected GitHub or Forgejo account. */
  gitRepos(
    input: ParamsIn<typeof ClientToHub, "git.repos">,
  ): Promise<ResultOf<typeof ClientToHub, "git.repos">> {
    return this.#request("git.repos", input);
  }

  /** Syncs (clones or fast-forwards) the Git repositories attached to a bot. */
  gitBotSync(
    input: ParamsIn<typeof ClientToHub, "git.bot.sync">,
  ): Promise<ResultOf<typeof ClientToHub, "git.bot.sync">> {
    return this.#request("git.bot.sync", input);
  }

  /** Reads unified git diffs for the repositories and workspace of an owned bot. */
  gitWorkspaceDiff(
    input: ParamsIn<typeof ClientToHub, "git.workspace.diff">,
  ): Promise<ResultOf<typeof ClientToHub, "git.workspace.diff">> {
    return this.#request("git.workspace.diff", input);
  }

  // CN-09: Composio, the optional "lots of apps" connector. Its status never carries the
  // key; connecting is the only call that sends one.

  /** The caller's Composio account and linked apps. `refresh` asks Composio first. */
  composioStatus(
    refresh = false,
  ): Promise<ResultOf<typeof ClientToHub, "composio.status">> {
    return this.#request("composio.status", { refresh });
  }

  /** Verifies and saves a Composio API key in the vault. */
  composioConnect(
    input: ParamsIn<typeof ClientToHub, "composio.connect">,
  ): Promise<ResultOf<typeof ClientToHub, "composio.connect">> {
    return this.#request("composio.connect", input);
  }

  /** Forgets the Composio account, its session and its linked apps. */
  composioDisconnect(): Promise<
    ResultOf<typeof ClientToHub, "composio.disconnect">
  > {
    return this.#request("composio.disconnect", {});
  }

  /** Searches Composio's toolkit catalogue for the Link an app box. */
  composioToolkits(
    query: string,
  ): Promise<ResultOf<typeof ClientToHub, "composio.toolkits">> {
    return this.#request("composio.toolkits", { query });
  }

  /** Starts a hosted Composio sign-in for one app (or an extra account); `url` opens in a new tab. */
  composioLink(
    toolkit: string,
    options?: { alias?: string },
  ): Promise<ResultOf<typeof ClientToHub, "composio.link">> {
    return this.#request("composio.link", {
      toolkit,
      ...(options?.alias !== undefined ? { alias: options.alias } : {}),
    });
  }

  /** Removes one linked app (or one specific account when `accountId` is passed) at Composio. */
  composioUnlink(
    toolkit: string,
    accountId?: string,
  ): Promise<ResultOf<typeof ClientToHub, "composio.unlink">> {
    return this.#request("composio.unlink", {
      toolkit,
      ...(accountId !== undefined ? { accountId } : {}),
    });
  }

  /** Sets or updates a user-defined alias on a linked Composio account. */
  composioRenameAccount(
    input: ParamsIn<typeof ClientToHub, "composio.renameAccount">,
  ): Promise<ResultOf<typeof ClientToHub, "composio.renameAccount">> {
    return this.#request("composio.renameAccount", input);
  }

  /** The owner's read/write classification of one linked tool. */
  composioRisk(
    input: ParamsIn<typeof ClientToHub, "composio.risk">,
  ): Promise<ResultOf<typeof ClientToHub, "composio.risk">> {
    return this.#request("composio.risk", input);
  }

  /** Switches the caller's Composio approval preset (`reads_auto` or `ask_all`). */
  composioPreset(
    preset: ParamsIn<typeof ClientToHub, "composio.preset">["preset"],
  ): Promise<ResultOf<typeof ClientToHub, "composio.preset">> {
    return this.#request("composio.preset", { preset });
  }

  // CN-01a: remote MCP servers added by address (BokyDo and the generic tile). A view
  // never carries a token; adding is the only call that sends one.

  /** The caller's remote MCP servers and the catalogue the tiles are built from. */
  mcpServerList(): Promise<ResultOf<typeof ClientToHub, "mcpServer.list">> {
    return this.#request("mcpServer.list", {});
  }

  /** Adds a server after its initialize and tools/list both succeed. */
  mcpServerAdd(
    input: ParamsIn<typeof ClientToHub, "mcpServer.add">,
  ): Promise<ResultOf<typeof ClientToHub, "mcpServer.add">> {
    return this.#request("mcpServer.add", input);
  }

  /**
   * CN-01b: starts the normal MCP sign-in and answers the URL to open in a new tab. The
   * server is saved only when the browser comes back to the Hub's `/oauth/callback`.
   */
  mcpServerSignIn(
    input: ParamsIn<typeof ClientToHub, "mcpServer.signIn">,
  ): Promise<ResultOf<typeof ClientToHub, "mcpServer.signIn">> {
    return this.#request("mcpServer.signIn", input);
  }

  /** Checks a saved server again and updates its tool set. */
  mcpServerRefresh(
    id: ConnectorId,
  ): Promise<ResultOf<typeof ClientToHub, "mcpServer.refresh">> {
    return this.#request("mcpServer.refresh", { id });
  }

  /** Forgets a remote server and deletes its vault token. */
  mcpServerRemove(
    id: ConnectorId,
  ): Promise<ResultOf<typeof ClientToHub, "mcpServer.remove">> {
    return this.#request("mcpServer.remove", { id });
  }

  /** The owner's read/write classification of one remote tool. */
  mcpServerRisk(
    input: ParamsIn<typeof ClientToHub, "mcpServer.risk">,
  ): Promise<ResultOf<typeof ClientToHub, "mcpServer.risk">> {
    return this.#request("mcpServer.risk", input);
  }

  /** Saves reusable per-user Google OAuth client credentials (secret sealed in Vault). */
  mcpServerGoogleOAuthSet(
    input: ParamsIn<typeof ClientToHub, "mcpServer.googleOAuthSet">,
  ): Promise<ResultOf<typeof ClientToHub, "mcpServer.googleOAuthSet">> {
    return this.#request("mcpServer.googleOAuthSet", input);
  }

  /** Clears the caller's saved reusable Google OAuth client credentials. */
  mcpServerGoogleOAuthClear(): Promise<
    ResultOf<typeof ClientToHub, "mcpServer.googleOAuthClear">
  > {
    return this.#request("mcpServer.googleOAuthClear", {});
  }

  // BE-01/BE-02: bot email through AgentMail. A status never carries the key; connecting
  // is the only call that sends one, and it goes straight into the vault.

  /** Whether AgentMail is connected, the caller's bot addresses and their own addresses. */
  agentMailStatus(): Promise<ResultOf<typeof ClientToHub, "agentmail.status">> {
    return this.#request("agentmail.status", {});
  }

  /** Verifies and saves an AgentMail key in the vault. */
  agentMailConnect(
    input: ParamsIn<typeof ClientToHub, "agentmail.connect">,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.connect">> {
    return this.#request("agentmail.connect", input);
  }

  /** Forgets the AgentMail key and this Hub's inbox rows. */
  agentMailDisconnect(): Promise<
    ResultOf<typeof ClientToHub, "agentmail.disconnect">
  > {
    return this.#request("agentmail.disconnect", {});
  }

  /** Creates a bot's AgentMail inbox; `name` is the address's name part. */
  agentMailInboxCreate(
    input: ParamsIn<typeof ClientToHub, "agentmail.inbox.create">,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.inbox.create">> {
    return this.#request("agentmail.inbox.create", input);
  }

  /** Deletes a bot's inbox at AgentMail. */
  agentMailInboxRemove(
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.inbox.remove">> {
    return this.#request("agentmail.inbox.remove", { botId });
  }

  /** One bot's email address, or null. */
  agentMailInboxGet(
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.inbox.get">> {
    return this.#request("agentmail.inbox.get", { botId });
  }

  /**
   * BE-05: uses an inbox that already exists at AgentMail for this bot. An
   * inbox-scoped key's own inbox is used when `address` is absent.
   */
  agentMailInboxAttach(
    input: ParamsIn<typeof ClientToHub, "agentmail.inbox.attach">,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.inbox.attach">> {
    return this.#request("agentmail.inbox.attach", input);
  }

  /** BE-05: the addresses AgentMail already has that no bot here uses. */
  agentMailInboxAvailable(): Promise<
    ResultOf<typeof ClientToHub, "agentmail.inbox.available">
  > {
    return this.#request("agentmail.inbox.available", {});
  }

  /** Adds one of the owner's own addresses and mails it a 6-digit code. */
  agentMailAddressAdd(
    input: ParamsIn<typeof ClientToHub, "agentmail.address.add">,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.address.add">> {
    return this.#request("agentmail.address.add", input);
  }

  /** Verifies a pending owner address with its code. */
  agentMailAddressVerify(
    id: EmailAddressId,
    code: string,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.address.verify">> {
    return this.#request("agentmail.address.verify", { id, code });
  }

  /** Forgets one of the owner's addresses. */
  agentMailAddressRemove(
    id: EmailAddressId,
  ): Promise<ResultOf<typeof ClientToHub, "agentmail.address.remove">> {
    return this.#request("agentmail.address.remove", { id });
  }

  /** Tests Purelymail SMTP + POP3/IMAP credentials without saving. */
  botEmailPurelymailTest(
    input: ParamsIn<typeof ClientToHub, "botEmail.purelymail.test">,
  ): Promise<ResultOf<typeof ClientToHub, "botEmail.purelymail.test">> {
    return this.#request("botEmail.purelymail.test", input);
  }

  /** Connects a bot's email address to Purelymail (SMTP + POP3/IMAP). */
  botEmailPurelymailConnect(
    input: ParamsIn<typeof ClientToHub, "botEmail.purelymail.connect">,
  ): Promise<ResultOf<typeof ClientToHub, "botEmail.purelymail.connect">> {
    return this.#request("botEmail.purelymail.connect", input);
  }

  /** Updates a bot's Purelymail configuration and restarts polling. */
  botEmailPurelymailUpdate(
    input: ParamsIn<typeof ClientToHub, "botEmail.purelymail.update">,
  ): Promise<ResultOf<typeof ClientToHub, "botEmail.purelymail.update">> {
    return this.#request("botEmail.purelymail.update", input);
  }

  /** Disconnects a bot's Purelymail inbox while keeping local chat topics. */
  botEmailPurelymailRemove(
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "botEmail.purelymail.remove">> {
    return this.#request("botEmail.purelymail.remove", { botId });
  }

  /** Triggers an immediate poll for one Purelymail bot inbox. */
  botEmailPurelymailSync(
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "botEmail.purelymail.sync">> {
    return this.#request("botEmail.purelymail.sync", { botId });
  }

  /**
   * OB-80: one X post as a chat card, or `unavailable` when X has nothing for it. The Hub
   * fetches the post and stores its images; the browser never contacts X.
   */
  embedXPost(
    url: string,
  ): Promise<ResultOf<typeof ClientToHub, "embed.xPost">> {
    return this.#request("embed.xPost", { url });
  }

  // The Secret Vault (SV-02's methods). Only `vaultReveal` returns a value, and only to
  // this caller: the store keeps the metadata and never these values.

  /**
   * SV-03: the caller's vault items, newest first. The list lands in the store, so
   * `vault.changed`/`vault.removed` keep it current from then on.
   */
  async vaultList(): Promise<ResultOf<typeof ClientToHub, "vault.list">> {
    const result = await this.#request("vault.list", {});
    this.store.setVaultItems(result.items);
    return result;
  }

  /** Adds an item (SV-02). The values go to the Hub and are never stored here. */
  vaultAdd(
    input: ParamsIn<typeof ClientToHub, "vault.add">,
  ): Promise<ResultOf<typeof ClientToHub, "vault.add">> {
    return this.#request("vault.add", input);
  }

  /** Generates a fresh Ed25519 SSH keypair on the Hub and stores it in the Secret Vault. */
  vaultSshGenerate(
    input: ParamsIn<typeof ClientToHub, "vault.ssh.generate">,
  ): Promise<ResultOf<typeof ClientToHub, "vault.ssh.generate">> {
    return this.#request("vault.ssh.generate", input);
  }

  /** Changes an item; needs a recent sign-in (`ReauthRequired` otherwise). */
  vaultUpdate(
    input: ParamsIn<typeof ClientToHub, "vault.update">,
  ): Promise<ResultOf<typeof ClientToHub, "vault.update">> {
    return this.#request("vault.update", input);
  }

  /**
   * An item's values, for its owner, after step-up (`ReauthRequired` otherwise). The one
   * vault result that carries values: return them to the caller and keep none of them.
   */
  vaultReveal(
    id: SecretHandle,
  ): Promise<ResultOf<typeof ClientToHub, "vault.reveal">> {
    return this.#request("vault.reveal", { id });
  }

  /** Deletes items now (SV-02). No step-up: the UI confirms first. */
  vaultDelete(
    ids: readonly SecretHandle[],
  ): Promise<ResultOf<typeof ClientToHub, "vault.delete">> {
    return this.#request("vault.delete", { ids: [...ids] });
  }

  /** Revokes or restores items (SV-02). No step-up: the UI confirms first. */
  vaultRevoke(
    ids: readonly SecretHandle[],
    revoked: boolean,
  ): Promise<ResultOf<typeof ClientToHub, "vault.revoke">> {
    return this.#request("vault.revoke", { ids: [...ids], revoked });
  }

  /** Emergency Purge (SV-02): every item, secret and held secret, after typing PURGE. */
  vaultPurge(
    confirm: "PURGE",
  ): Promise<ResultOf<typeof ClientToHub, "vault.purge">> {
    return this.#request("vault.purge", { confirm });
  }

  // Tasks (background task threads). The owner's alone; the Hub refuses anyone else.

  /** Lists the owner's background tasks (`state`/`botId` optional), working tasks first. */
  async taskList(
    input: ParamsIn<typeof ClientToHub, "task.list"> = {},
  ): Promise<ResultOf<typeof ClientToHub, "task.list">> {
    const r = await this.#request("task.list", input);
    this.store.putTasks(r.tasks);
    return r;
  }

  /** Fetches one background task and syncs it into the store. */
  async taskGet(
    taskId: string,
  ): Promise<ResultOf<typeof ClientToHub, "task.get">> {
    const r = await this.#request("task.get", { taskId });
    this.store.putTasks([r.task]);
    return r;
  }

  /** Creates a background task and starts or schedules it. */
  async taskCreate(
    input: ParamsIn<typeof ClientToHub, "task.create">,
  ): Promise<ResultOf<typeof ClientToHub, "task.create">> {
    const r = await this.#request("task.create", input);
    this.store.putTasks([r.task]);
    return r;
  }

  /** Renames a task, marks it working/settled, or updates a scheduled time. */
  async taskUpdate(
    input: ParamsIn<typeof ClientToHub, "task.update">,
  ): Promise<ResultOf<typeof ClientToHub, "task.update">> {
    const r = await this.#request("task.update", input);
    this.store.putTasks([r.task]);
    return r;
  }

  /** Hands a background task off to another bot. */
  async taskHandoff(
    input: ParamsIn<typeof ClientToHub, "task.handoff">,
  ): Promise<ResultOf<typeof ClientToHub, "task.handoff">> {
    const r = await this.#request("task.handoff", input);
    this.store.putTasks([r.task]);
    return r;
  }

  /** Starts or re-runs a background task immediately. */
  async taskRun(
    input: ParamsIn<typeof ClientToHub, "task.run">,
  ): Promise<ResultOf<typeof ClientToHub, "task.run">> {
    const r = await this.#request("task.run", input);
    this.store.putTasks([r.task]);
    return r;
  }

  /** Deletes a background task (and its thread) from the Hub and store. */
  async taskDelete(
    taskId: string,
  ): Promise<ResultOf<typeof ClientToHub, "task.delete">> {
    const r = await this.#request("task.delete", { taskId });
    this.store.removeTasks([r.taskId]);
    return r;
  }

  /** Toggles whether background tasks on a brain may spawn a swarm of workers. */
  brainSwarmSet(
    brain: BrainRef,
    allowSwarm: boolean,
  ): Promise<ResultOf<typeof ClientToHub, "brain.swarm.set">> {
    return this.#request("brain.swarm.set", { brain, allowSwarm });
  }

  /** The caller's grants on their own brains, and the people they can share with. */
  brainShareList(
    brain?: BrainRef,
  ): Promise<ResultOf<typeof ClientToHub, "brain.share.list">> {
    return this.#request("brain.share.list", brain ? { brain } : {});
  }

  /** Shares one of the caller's own brains, or changes that share. Never carries a key. */
  brainShareUpsert(
    share: ParamsIn<typeof ClientToHub, "brain.share.upsert">,
  ): Promise<ResultOf<typeof ClientToHub, "brain.share.upsert">> {
    return this.#request("brain.share.upsert", share);
  }

  /** Stops sharing a brain with one person, or with all members. */
  brainShareRemove(
    shareId: string,
  ): Promise<ResultOf<typeof ClientToHub, "brain.share.remove">> {
    return this.#request("brain.share.remove", { shareId });
  }

  /** Spend per recipient on the caller's brains, and their own budget on shared ones. */
  brainSpendSummary(
    brain?: BrainRef,
  ): Promise<ResultOf<typeof ClientToHub, "brain.spend.summary">> {
    return this.#request("brain.spend.summary", brain ? { brain } : {});
  }

  /** A device asking to join (H-12): its name and key fingerprint, never its check code. */
  deviceLookup(
    userCode: string,
  ): Promise<ResultOf<typeof ClientToHub, "device.lookup">> {
    return this.#request("device.lookup", { userCode });
  }

  /**
   * Adds a joining device to this account. `checkCode` is what the device itself shows,
   * typed in by the user. Needs a recent sign-in (`ReauthRequired` otherwise).
   */
  deviceApprove(
    input: ParamsIn<typeof ClientToHub, "device.approve">,
  ): Promise<ResultOf<typeof ClientToHub, "device.approve">> {
    return this.#request("device.approve", input);
  }

  deviceDeny(
    userCode: string,
  ): Promise<ResultOf<typeof ClientToHub, "device.deny">> {
    return this.#request("device.deny", { userCode });
  }

  /**
   * Renames one of this user's active devices, or resets it back to its default name when
   * `name` is `null`. Does not require recent sign-in.
   */
  deviceRename(
    deviceId: DeviceId,
    name: string | null,
  ): Promise<ResultOf<typeof ClientToHub, "device.rename">> {
    return this.#request("device.rename", { deviceId, name });
  }

  /** Revokes one of this user's devices: its key stops working at once. Needs step-up. */
  deviceRevoke(
    deviceId: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "device.revoke">> {
    return this.#request("device.revoke", { deviceId });
  }

  /**
   * Permanently deletes one of this user's devices (active or revoked): closes any live
   * connection, stops its key from working, and removes it from the Hub. Needs a trusted
   * session (step-up).
   */
  deviceDelete(
    deviceId: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "device.delete">> {
    return this.#request("device.delete", { deviceId });
  }

  /**
   * Sets how calls on one of this user's devices are decided (H-13): a mode preset, or a
   * policy risk by risk. Needs a recent sign-in (`ReauthRequired` otherwise).
   */
  deviceSetPolicy(
    input: ParamsIn<typeof ClientToHub, "device.setPolicy">,
  ): Promise<ResultOf<typeof ClientToHub, "device.setPolicy">> {
    return this.#request("device.setPolicy", input);
  }

  /**
   * Shares one of this user's devices with another user of this Hub, or stops sharing it
   * (H-13). Needs a recent sign-in (`ReauthRequired` otherwise).
   */
  deviceShare(
    input: ParamsIn<typeof ClientToHub, "device.share">,
  ): Promise<ResultOf<typeof ClientToHub, "device.share">> {
    return this.#request("device.share", input);
  }

  /** Lists shares on the caller's owned device(s) and enabled Hub recipients. */
  deviceShareList(
    deviceId?: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "device.share.list">> {
    return this.#request("device.share.list", deviceId ? { deviceId } : {});
  }

  /** Creates or updates a device share (Read-only or Trusted, whole device or folders). */
  deviceShareUpsert(
    input: ParamsIn<typeof ClientToHub, "device.share.upsert">,
  ): Promise<ResultOf<typeof ClientToHub, "device.share.upsert">> {
    return this.#request("device.share.upsert", input);
  }

  /** Revokes one device share immediately by share id. */
  deviceShareRemove(
    shareId: ParamsIn<typeof ClientToHub, "device.share.remove">["shareId"],
  ): Promise<ResultOf<typeof ClientToHub, "device.share.remove">> {
    return this.#request("device.share.remove", { shareId });
  }

  /** Saves the signed-in user's avatar and refreshes the current connection view. */
  async setAvatar(
    avatar: string,
  ): Promise<ResultOf<typeof ClientToHub, "user.setAvatar">> {
    const result = await this.#request("user.setAvatar", { avatar });
    if (this.user?.id === result.user.id) this.#set({ user: result.user });
    return result;
  }

  /**
   * The caller's approval mode (H-13): applied to every device they own, then each can be set
   * on its own. The user-scoped event updates every live connection, including this one.
   */
  setApprovalMode(
    mode: ApprovalMode,
  ): Promise<ResultOf<typeof ClientToHub, "user.setApprovalMode">> {
    return this.#request("user.setApprovalMode", { mode });
  }

  /**
   * Security and Approvals: the signed-in user's default mode, their per-bot, per-device
   * overrides, and the bots and devices to draw them for. Keep it live with
   * `applyApprovalSettingsEvent` on `subscribeEvents`.
   */
  getApprovalSettings(): Promise<
    ResultOf<typeof ClientToHub, "approval.settings.get">
  > {
    return this.#request("approval.settings.get", {});
  }

  /**
   * Security and Approvals: sets one of the user's own bots' approval mode on one of their
   * devices, or clears it back to the default with `null`. Applies while the bot has full
   * system access; every connected client hears `approval.botDeviceMode.changed`.
   */
  setBotDeviceApprovalMode(
    botId: BotId,
    deviceId: DeviceId,
    mode: ApprovalMode | null,
  ): Promise<ResultOf<typeof ClientToHub, "approval.setBotDeviceMode">> {
    return this.#request("approval.setBotDeviceMode", {
      botId,
      deviceId,
      mode,
    });
  }

  /**
   * Ends every LLM proxy token one of this user's devices issued (H-18), without unpairing
   * it. Needs a recent sign-in (`ReauthRequired` otherwise).
   */
  deviceRevokeProxyTokens(
    deviceId: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "device.revokeProxyTokens">> {
    return this.#request("device.revokeProxyTokens", { deviceId });
  }

  async deviceUpdateStatus() {
    const before = this.store.getState().deviceUpdates;
    const result = await this.#request("device.update.status", {});
    this.store.setDeviceUpdates(result.devices, before);
    return result;
  }

  async deviceUpdatePush(
    deviceId: DeviceId,
    opts: { queueIfOffline?: boolean } = {},
  ) {
    const before = this.store.getState().deviceUpdates;
    const result = await this.#request("device.update.push", {
      ...opts,
      deviceId,
    });
    this.store.setDeviceUpdates([result.device], before, true);
    return result;
  }

  async deviceUpdatePushAll(opts: { queueIfOffline?: boolean } = {}) {
    const before = this.store.getState().deviceUpdates;
    const result = await this.#request("device.update.pushAll", opts);
    this.store.setDeviceUpdates(result.devices, before);
    return result;
  }

  async deviceUpdateCancel(deviceId: DeviceId) {
    const before = this.store.getState().deviceUpdates;
    const result = await this.#request("device.update.cancel", { deviceId });
    if (result.device)
      this.store.setDeviceUpdates([result.device], before, true);
    return result;
  }

  /**
   * RD-02: one of this user's own devices' desktop side: whether its node found podman or
   * Docker, and its boxes. The list is also kept live by `desktop.updated` events.
   */
  async desktopList(
    deviceId: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "desktop.list">> {
    const before = this.store.getState().desktops;
    const result = await this.#request("desktop.list", { deviceId });
    this.store.putDesktop(result.desktop, before);
    return result;
  }

  /** RD-02: starts a desktop box on one of the caller's devices (a 3.75 GB pull first time). */
  async desktopStart(
    deviceId: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "desktop.start">> {
    const before = this.store.getState().desktops;
    const result = await this.#request("desktop.start", { deviceId });
    this.store.putDesktop(result.desktop, before);
    return result;
  }

  /** RD-02: stops a box; its named volume (and anything logged in) stays. */
  async desktopStop(
    deviceId: DeviceId,
    boxId: DesktopBoxId,
  ): Promise<ResultOf<typeof ClientToHub, "desktop.stop">> {
    const before = this.store.getState().desktops;
    const result = await this.#request("desktop.stop", { deviceId, boxId });
    this.store.putDesktop(result.desktop, before);
    return result;
  }

  /** RD-02: removes a box and its volume. The caller has already confirmed. */
  async desktopDelete(
    deviceId: DeviceId,
    boxId: DesktopBoxId,
  ): Promise<ResultOf<typeof ClientToHub, "desktop.delete">> {
    const before = this.store.getState().desktops;
    const result = await this.#request("desktop.delete", {
      deviceId,
      boxId,
      confirm: true,
    });
    this.store.putDesktop(result.desktop, before);
    return result;
  }

  /** What the Hub knows about one of this user's own devices (M-03). */
  deviceFacts(
    deviceId: DeviceId,
  ): Promise<ResultOf<typeof ClientToHub, "device.facts">> {
    return this.#request("device.facts", { deviceId });
  }

  /** Adds a learned fact to one of this user's own devices, e.g. "repos live in D:\\Code". */
  addDeviceFact(
    deviceId: DeviceId,
    text: string,
  ): Promise<ResultOf<typeof ClientToHub, "device.addFact">> {
    return this.#request("device.addFact", { deviceId, text });
  }

  /** Removes a learned fact by its key. Reported facts can't be removed. */
  removeDeviceFact(
    deviceId: DeviceId,
    key: string,
  ): Promise<ResultOf<typeof ClientToHub, "device.removeFact">> {
    return this.#request("device.removeFact", { deviceId, key });
  }

  /** The caller's profile memory: USER.md, and one MEMORY.md per visible bot (U-13). */
  memoryList(): Promise<ResultOf<typeof ClientToHub, "memory.list">> {
    return this.#request("memory.list", {});
  }

  /**
   * Replaces USER.md or one bot's MEMORY.md with `content`, one note per line (U-13). The
   * Hub cleans the lines and refuses a document over its cap.
   */
  memorySet(
    params: ParamsIn<typeof ClientToHub, "memory.set">,
  ): Promise<ResultOf<typeof ClientToHub, "memory.set">> {
    return this.#request("memory.set", params);
  }

  /** Memory writes waiting for this user's decision (SEC-25), oldest first. */
  memoryPending(): Promise<ResultOf<typeof ClientToHub, "memory.pending">> {
    return this.#request("memory.pending", {});
  }

  /**
   * Saves a pending memory write. `Conflict` when a replace or remove targets a note that
   * changed since it was staged.
   */
  approveMemoryWrite(
    id: MemoryWriteId,
  ): Promise<ResultOf<typeof ClientToHub, "memory.approve">> {
    return this.#request("memory.approve", { id });
  }

  /** Drops a pending memory write. */
  rejectMemoryWrite(
    id: MemoryWriteId,
  ): Promise<ResultOf<typeof ClientToHub, "memory.reject">> {
    return this.#request("memory.reject", { id });
  }

  /** The registry entries the signed index offers, with their installed state (H-52). */
  registryList(): Promise<ResultOf<typeof ClientToHub, "registry.list">> {
    return this.#request("registry.list", {});
  }

  /**
   * Installs a registry entry by name. Owner only, needs a recent sign-in
   * (`ReauthRequired` otherwise). Bundled entries are already on disk; git entries are
   * cloned, checked against the index pin, and locked like any other install (H-52).
   */
  registryInstall(
    name: string,
  ): Promise<ResultOf<typeof ClientToHub, "registry.install">> {
    return this.#request("registry.install", { name });
  }

  capabilityList(): Promise<ResultOf<typeof ClientToHub, "capability.list">> {
    return this.#request("capability.list", {});
  }
  capabilitySet(
    params: ParamsIn<typeof ClientToHub, "capability.set">,
  ): Promise<ResultOf<typeof ClientToHub, "capability.set">> {
    return this.#request("capability.set", params);
  }
  capabilityWebSearchOverrideSet(
    overrideNative: boolean,
  ): Promise<ResultOf<typeof ClientToHub, "capability.webSearchOverride.set">> {
    return this.#request("capability.webSearchOverride.set", {
      overrideNative,
    });
  }
  capabilityTest(
    params: ParamsIn<typeof ClientToHub, "capability.test">,
  ): Promise<ResultOf<typeof ClientToHub, "capability.test">> {
    return this.#request("capability.test", params);
  }

  /** OB-78d: the recipes Boss built for the owner, newest first. Owner only. */
  recipeList(): Promise<ResultOf<typeof ClientToHub, "recipe.list">> {
    return this.#request("recipe.list", {});
  }
  /** OB-78d: one recipe's view plus its published and draft documents. */
  recipeGet(id: RecipeId): Promise<ResultOf<typeof ClientToHub, "recipe.get">> {
    return this.#request("recipe.get", { id });
  }
  /** OB-78d: removes one of the owner's recipes and its version history. */
  recipeDelete(
    id: RecipeId,
  ): Promise<ResultOf<typeof ClientToHub, "recipe.delete">> {
    return this.#request("recipe.delete", { id });
  }
  /** OB-78d: publishes a draft an unattended run staged for the owner's review. */
  recipeApprove(
    id: RecipeId,
  ): Promise<ResultOf<typeof ClientToHub, "recipe.approve">> {
    return this.#request("recipe.approve", { id });
  }

  /** D-09: the Hub effort default, inherited by bots without an override. */
  reasoningDefaultGet(): Promise<
    ResultOf<typeof ClientToHub, "reasoning.default.get">
  > {
    return this.#request("reasoning.default.get", {});
  }

  reasoningDefaultSet(
    effort: ParamsIn<typeof ClientToHub, "reasoning.default.set">["effort"],
  ): Promise<ResultOf<typeof ClientToHub, "reasoning.default.set">> {
    return this.#request("reasoning.default.set", { effort });
  }

  /** The providers the caller may use: their own, then shared ones (H-16). */
  providerList(): Promise<ResultOf<typeof ClientToHub, "provider.list">> {
    return this.#request("provider.list", {});
  }

  /**
   * Adds a provider (H-16). `apiKey` travels once, in this call: the Hub stores it and never
   * returns it, so the caller should drop its own copy as soon as this settles (U-10).
   */
  providerAdd(
    input: ParamsIn<typeof ClientToHub, "provider.add">,
  ): Promise<ResultOf<typeof ClientToHub, "provider.add">> {
    return this.#request("provider.add", input);
  }

  /**
   * Changes a provider. Owner only. `apiKey` replaces the stored key, and anything omitted
   * stays as it is. Providers cannot be shared (D-06).
   */
  providerUpdate(
    params: ParamsIn<typeof ClientToHub, "provider.update">,
  ): Promise<ResultOf<typeof ClientToHub, "provider.update">> {
    return this.#request("provider.update", params);
  }

  /** Removes a provider, and its key from the vault. Owner only; needs step-up. */
  providerRemove(
    providerId: ProviderId,
  ): Promise<ResultOf<typeof ClientToHub, "provider.remove">> {
    return this.#request("provider.remove", { providerId });
  }

  /** Lists a provider's models, which proves the key. `chatModel` also sends one message. */
  providerTest(
    providerId: ProviderId,
    chatModel?: string,
  ): Promise<ResultOf<typeof ClientToHub, "provider.test">> {
    return this.#request("provider.test", {
      providerId,
      ...(chatModel === undefined ? {} : { chatModel }),
    });
  }

  /** The subscriptions this Hub offers for sign-in, and whether each is available (H-17). */
  providerSubscriptions(): Promise<
    ResultOf<typeof ClientToHub, "provider.subscriptions">
  > {
    return this.#request("provider.subscriptions", {});
  }

  /** Starts a subscription sign-in: show its `userCode`, then poll `providerSignInPoll` (H-17). */
  providerSignIn(
    input: ParamsIn<typeof ClientToHub, "provider.signIn">,
  ): Promise<ResultOf<typeof ClientToHub, "provider.signIn">> {
    return this.#request("provider.signIn", input);
  }

  providerSignInPoll(
    input: ParamsIn<typeof ClientToHub, "provider.signInPoll">,
  ): Promise<ResultOf<typeof ClientToHub, "provider.signInPoll">> {
    return this.#request("provider.signInPoll", input);
  }

  /** The bots the caller can chat with (H-20): their own first, then shared ones. */
  botList(): Promise<ResultOf<typeof ClientToHub, "bot.list">> {
    return this.#request("bot.list", {});
  }

  /** OB-86: saves the caller's own bot-list order; any signed-in user. */
  botReorder(
    botIds: readonly BotId[],
  ): Promise<ResultOf<typeof ClientToHub, "bot.reorder">> {
    return this.#request("bot.reorder", { botIds: [...botIds] });
  }

  /** A new bot. Hub owner only (H-20): a member's call fails `Forbidden`. */
  botCreate(
    params: ParamsIn<typeof ClientToHub, "bot.create">,
  ): Promise<ResultOf<typeof ClientToHub, "bot.create">> {
    return this.#request("bot.create", params);
  }

  botStartersCreate(
    params: ParamsIn<typeof ClientToHub, "bot.starters.create">,
  ): Promise<ResultOf<typeof ClientToHub, "bot.starters.create">> {
    return this.#request("bot.starters.create", params);
  }

  /** Changes one of the caller's own bots; anything omitted stays. Hub owner only. */
  botUpdate(
    params: ParamsIn<typeof ClientToHub, "bot.update">,
  ): Promise<ResultOf<typeof ClientToHub, "bot.update">> {
    return this.#request("bot.update", params);
  }

  /**
   * Removes one of the caller's own bots and deletes every conversation with it, members'
   * included. Refuses the caller's current primary bot until another bot is set as primary.
   */
  botDelete(botId: BotId): Promise<ResultOf<typeof ClientToHub, "bot.delete">> {
    return this.#request("bot.delete", { botId });
  }

  /**
   * Transfers the caller's primary-bot designation to another private bot they own.
   * Requires an active signed-in session.
   */
  botSetPrimary(
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "bot.setPrimary">> {
    return this.#request("bot.setPrimary", { botId });
  }

  /** Picks the model one of the caller's bots runs on. Bot owner only. */
  botSetModel(
    botId: BotId,
    model: ModelRef,
    opts?: { acknowledgeTosBanRisk?: boolean },
  ): Promise<ResultOf<typeof ClientToHub, "bot.setModel">> {
    return this.#request("bot.setModel", {
      botId,
      model,
      ...(opts?.acknowledgeTosBanRisk !== undefined
        ? { acknowledgeTosBanRisk: opts.acknowledgeTosBanRisk }
        : {}),
    });
  }

  /** The caller's routines (H-30), soonest next run first, paused ones last. */
  routineList(): Promise<ResultOf<typeof ClientToHub, "routine.list">> {
    return this.#request("routine.list", {});
  }

  /**
   * One routine's history: its latest runs, newest first (U-22). `NotFound` for
   * someone else's routine, so a caller must not fall back to a local list of runs.
   */
  routineRuns(
    routineId: RoutineId,
  ): Promise<ResultOf<typeof ClientToHub, "routine.runs">> {
    return this.#request("routine.runs", { routineId });
  }

  /** Runs one of the caller's routines right now without moving its next scheduled time. */
  routineRunNow(
    routineId: RoutineId,
  ): Promise<ResultOf<typeof ClientToHub, "routine.runNow">> {
    return this.#request("routine.runNow", { routineId });
  }

  /** Edits, pauses (`enabled: false`) or resumes one of the caller's routines. */
  routineUpdate(
    params: ParamsIn<typeof ClientToHub, "routine.update">,
  ): Promise<ResultOf<typeof ClientToHub, "routine.update">> {
    return this.#request("routine.update", params);
  }

  /** Creates a scheduled routine on a bot the caller can use. */
  routineCreate(
    params: ParamsIn<typeof ClientToHub, "routine.create">,
  ): Promise<ResultOf<typeof ClientToHub, "routine.create">> {
    return this.#request("routine.create", params);
  }

  /** Deletes one of the caller's routines (past runs stay). */
  routineDelete(
    routineId: RoutineId,
  ): Promise<ResultOf<typeof ClientToHub, "routine.delete">> {
    return this.#request("routine.delete", { routineId });
  }

  /** Multi-user rooms the caller is an active member of, with ToS governance. */
  roomList(): Promise<ResultOf<typeof ClientToHub, "room.list">> {
    return this.#request("room.list", {});
  }

  /** One room: members, bots, governance and the recent transcript. */
  roomGet(
    roomId: RoomId,
    messageLimit?: number,
  ): Promise<ResultOf<typeof ClientToHub, "room.get">> {
    return this.#request("room.get", {
      roomId,
      ...(messageLimit !== undefined ? { messageLimit } : {}),
    });
  }

  /** Creates a room; the caller owns it and may invite members and attach their own bots. */
  roomCreate(
    params: ParamsIn<typeof ClientToHub, "room.create">,
  ): Promise<ResultOf<typeof ClientToHub, "room.create">> {
    return this.#request("room.create", params);
  }

  /** Room owner: title, turn policy, hop cap or archive. */
  roomUpdate(
    params: ParamsIn<typeof ClientToHub, "room.update">,
  ): Promise<ResultOf<typeof ClientToHub, "room.update">> {
    return this.#request("room.update", params);
  }

  /** Room owner: add a Hub user to a room. */
  roomMemberAdd(
    roomId: RoomId,
    userId: UserId,
  ): Promise<ResultOf<typeof ClientToHub, "room.member.add">> {
    return this.#request("room.member.add", { roomId, userId });
  }

  /** Room owner removes anyone; a member may remove only themselves. */
  roomMemberRemove(
    roomId: RoomId,
    userId: UserId,
  ): Promise<ResultOf<typeof ClientToHub, "room.member.remove">> {
    return this.#request("room.member.remove", { roomId, userId });
  }

  /** Attach one of the caller's OWN bots to a room. */
  roomBotAdd(
    roomId: RoomId,
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "room.bot.add">> {
    return this.#request("room.bot.add", { roomId, botId });
  }

  /** Detach a bot (its owner or the room owner). */
  roomBotRemove(
    roomId: RoomId,
    botId: BotId,
  ): Promise<ResultOf<typeof ClientToHub, "room.bot.remove">> {
    return this.#request("room.bot.remove", { roomId, botId });
  }

  /** Posts a message; with `targetBotId` it also asks that bot to take a turn. */
  roomMessageSend(
    params: ParamsIn<typeof ClientToHub, "room.message.send">,
  ): Promise<ResultOf<typeof ClientToHub, "room.message.send">> {
    return this.#request("room.message.send", params);
  }

  /** Asks one room bot to respond (its owner must approve unless the room is autonomous). */
  roomTurnRequest(
    params: ParamsIn<typeof ClientToHub, "room.turn.request">,
  ): Promise<ResultOf<typeof ClientToHub, "room.turn.request">> {
    return this.#request("room.turn.request", params);
  }

  /** Bot owner only: run the caller's own bot's pending turn. */
  roomTurnApprove(
    turnId: RoomTurnId,
  ): Promise<ResultOf<typeof ClientToHub, "room.turn.approve">> {
    return this.#request("room.turn.approve", { turnId });
  }

  /** Bot owner only: decline a pending turn. */
  roomTurnDecline(
    turnId: RoomTurnId,
  ): Promise<ResultOf<typeof ClientToHub, "room.turn.decline">> {
    return this.#request("room.turn.decline", { turnId });
  }

  /** Room owner or bot owner: stop a turn and halt an autonomous chain. */
  roomTurnCancel(
    turnId: RoomTurnId,
  ): Promise<ResultOf<typeof ClientToHub, "room.turn.cancel">> {
    return this.#request("room.turn.cancel", { turnId });
  }

  /**
   * H-85: the Hub's liveness and the downtime gap before this boot. U-43's status strip
   * shows the gap; a failed call leaves the strip without a downtime line rather than a
   * guess.
   */
  hubStatus(): Promise<ResultOf<typeof ClientToHub, "hub.status">> {
    return this.#request("hub.status", {});
  }

  /** Current Hub software update state (owner only). */
  hubUpdateStatus(): Promise<
    ResultOf<typeof ClientToHub, "hub.update.status">
  > {
    return this.#request("hub.update.status", {});
  }

  /** Runs an immediate Hub software update scan (owner only). */
  hubUpdateCheck(): Promise<ResultOf<typeof ClientToHub, "hub.update.check">> {
    return this.#request("hub.update.check", {});
  }

  /** Requests the host updater to apply an available Hub update (owner only, step-up). */
  hubUpdateApply(
    params: ParamsIn<typeof ClientToHub, "hub.update.apply"> = {},
  ): Promise<ResultOf<typeof ClientToHub, "hub.update.apply">> {
    return this.#request("hub.update.apply", params);
  }

  /** Dismisses the prompt for the current available Hub update (owner only). */
  hubUpdateDismiss(
    params: ParamsIn<typeof ClientToHub, "hub.update.dismiss"> = {},
  ): Promise<ResultOf<typeof ClientToHub, "hub.update.dismiss">> {
    return this.#request("hub.update.dismiss", params);
  }

  ping(): Promise<ResultOf<typeof ClientToHub, "ping">> {
    return this.#request("ping", { t: Date.now() });
  }

  /**
   * The Hub's VAPID public key (H-31): the `applicationServerKey` a browser or a UnifiedPush
   * distributor subscribes with.
   */
  pushConfig(): Promise<ResultOf<typeof ClientToHub, "push.config">> {
    return this.#request("push.config", {});
  }

  /**
   * Registers this browser or app for wake-ups (H-31). Content-free by default;
   * `content: "preview"` asks for the bot's name and a cleaned preview (AA-03). The
   * endpoint and its keys are bound to the signed-in user and session, so a revoked
   * session stops being woken.
   */
  pushSubscribe(
    params: ParamsIn<typeof ClientToHub, "push.subscribe">,
  ): Promise<ResultOf<typeof ClientToHub, "push.subscribe">> {
    return this.#request("push.subscribe", params);
  }

  /** Stops waking one endpoint (H-31). `removed` is false if this caller had none. */
  pushUnsubscribe(
    endpoint: string,
  ): Promise<ResultOf<typeof ClientToHub, "push.unsubscribe">> {
    return this.#request("push.unsubscribe", { endpoint });
  }

  /** Reads the signed-in user's per-category push notification preferences. */
  pushPreferencesGet(): Promise<
    ResultOf<typeof ClientToHub, "push.preferences.get">
  > {
    return this.#request("push.preferences.get", {});
  }

  /** Updates one or more of the signed-in user's push notification categories. */
  pushPreferencesSet(
    patch: ParamsIn<typeof ClientToHub, "push.preferences.set">,
  ): Promise<ResultOf<typeof ClientToHub, "push.preferences.set">> {
    return this.#request("push.preferences.set", patch);
  }

  /** Reads the signed-in user's UI appearance preferences (color scheme & mode). */
  async userPreferencesGet(): Promise<
    ResultOf<typeof ClientToHub, "user.preferences.get">
  > {
    const res = await this.#request("user.preferences.get", {});
    this.store.setUiPreferences(res.preferences);
    return res;
  }

  /** Updates one or more of the signed-in user's UI appearance preferences. */
  async userPreferencesSet(
    patch: ParamsIn<typeof ClientToHub, "user.preferences.set">,
  ): Promise<ResultOf<typeof ClientToHub, "user.preferences.set">> {
    const res = await this.#request("user.preferences.set", patch);
    this.store.setUiPreferences(res.preferences);
    return res;
  }

  /** The caller's skill proposals waiting for a decision (H-42), newest first. */
  skillProposals(): Promise<ResultOf<typeof ClientToHub, "skill.proposals">> {
    return this.#request("skill.proposals", {});
  }

  /**
   * Installs a proposal (H-42): a new skill, or a refinement of a learned one. `hash` must be
   * the proposal's, so what was reviewed is exactly what lands. Owner only; needs step-up.
   */
  skillApproveProposal(
    proposalId: SkillProposalId,
    hash: string,
  ): Promise<ResultOf<typeof ClientToHub, "skill.approveProposal">> {
    return this.#request("skill.approveProposal", { proposalId, hash });
  }

  /** Drops a skill proposal (H-42). */
  skillRejectProposal(
    proposalId: SkillProposalId,
  ): Promise<ResultOf<typeof ClientToHub, "skill.rejectProposal">> {
    return this.#request("skill.rejectProposal", { proposalId });
  }

  /**
   * The skills this Hub has installed, as the curator sees them (K-03): every skill's name,
   * with its use and whether it is disabled. Hub owner only. The bots screen offers it to
   * enable a skill on a bot (U-31); the names are the ones `bot.update` accepts.
   */
  skillCuratorStatus(): Promise<
    ResultOf<typeof ClientToHub, "skill.curatorStatus">
  > {
    return this.#request("skill.curatorStatus", {});
  }

  /**
   * Calls any client method the Hub offers, with the protocol's own types. The named
   * methods above are the ones the web UI uses; this one is for a client that needs a
   * method the SDK does not wrap yet (U-21's push registration: `push.config`,
   * `push.subscribe`).
   */
  request<M extends ClientMethod>(
    method: M,
    params: ParamsIn<typeof ClientToHub, M>,
  ): Promise<ResultOf<typeof ClientToHub, M>> {
    return this.#request(method, params);
  }

  /** Clears the client read cache and invalidates in-flight read epoch. */
  #invalidateReadCache(): void {
    this.#cacheEpoch++;
    this.#readCache.clear();
  }

  /** Waits for an authenticated connection, then sends (or serves cached/in-flight reads). */
  async #request<M extends ClientMethod>(
    method: M,
    params: ParamsIn<typeof ClientToHub, M>,
  ): Promise<ResultOf<typeof ClientToHub, M>> {
    if (!this.#wantOpen) {
      throw new ClientError(
        "closed",
        "the client is not connected: call connect()",
      );
    }
    const key = readCacheKey(method, params);
    if (key !== null) {
      const cached = this.#readCache.get(key);
      if (cached && Date.now() - cached.at < READ_CACHE_TTL_MS) {
        return cached.value as ResultOf<typeof ClientToHub, M>;
      }
      const inFlight = this.#readPending.get(key);
      if (inFlight) {
        return inFlight as Promise<ResultOf<typeof ClientToHub, M>>;
      }
      const epoch = this.#cacheEpoch;
      const timeoutMs = this.#o.requestTimeoutMs;
      const run = (async () => {
        const session = await this.#authedSession(timeoutMs);
        const res = await session.request(method, params, timeoutMs);
        const installing =
          key === "runtime.list" &&
          Array.isArray((res as { runtimes?: unknown }).runtimes) &&
          (res as { runtimes: { progress?: unknown }[] }).runtimes.some(
            (r) => r.progress !== undefined,
          );
        if (epoch === this.#cacheEpoch && !installing) {
          this.#readCache.set(key, { at: Date.now(), value: res });
        }
        return res;
      })().finally(() => {
        if (this.#readPending.get(key) === run) this.#readPending.delete(key);
      });
      this.#readPending.set(key, run);
      return run as Promise<ResultOf<typeof ClientToHub, M>>;
    }

    const epoch = this.#cacheEpoch;
    const invalidates = invalidatesReadCache(method);
    if (invalidates) this.#invalidateReadCache();
    const timeoutMs = this.#o.requestTimeoutMs;
    try {
      const session = await this.#authedSession(timeoutMs);
      const res = await session.request(method, params, timeoutMs);
      if (method === "runtime.scan" && epoch === this.#cacheEpoch) {
        this.#readCache.delete("brain.list");
        this.#readCache.set("runtime.scan", { at: Date.now(), value: res });
      }
      return res;
    } finally {
      if (invalidates) this.#invalidateReadCache();
    }
  }

  #authedSession(timeoutMs: number): Promise<Session> {
    const s = this.#session;
    if (s?.authed && !s.closed) return Promise.resolve(s);
    if (!this.#wantOpen) {
      return Promise.reject(
        new ClientError(
          "closed",
          "the client is not connected: call connect()",
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve: (session) => {
          clearTimeout(timer);
          resolve(session);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        reject(new ClientError("timeout", "not connected in time"));
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }

  #releaseWaiters(s: Session): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const w of waiters) w.resolve(s);
  }

  #failWaiters(e: Error): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const w of waiters) w.reject(e);
  }

  // ── Connecting ────────────────────────────────────────────────────────────────

  #openSocket(gen: number): void {
    if (gen !== this.#gen || !this.#wantOpen) return;
    this.#set({
      state: this.#firstAttempt ? "connecting" : "reconnecting",
      retryAt: undefined,
    });
    this.#firstAttempt = false;
    let ws: WebSocket;
    try {
      ws = this.#o.makeSocket(this.url);
    } catch (e) {
      this.#fatal("closed", this.#describe(e), e);
      return;
    }
    const session: Session = new Session(ws, {
      scrub: (message, data) => this.#scrub(message, data),
      onEvent: (event) => this.#onEvent(session, event),
      // RD-01: live-view frames go straight to the overlay, never into the store or cache.
      onTakeoverFrame: (frame) => {
        for (const listener of this.#takeoverFrames) listener(frame);
      },
      onScreenPreviewFrame: (frame) => {
        for (const listener of this.#screenPreviewFrames) listener(frame);
      },
      onTakeoverEnded: (ended) => {
        for (const listener of this.#takeoverEnds) listener(ended);
      },
      onClose: () => this.#onSessionClosed(session),
      onViolation: () =>
        this.#o.onError?.(
          new ClientError("disconnected", "protocol violation"),
        ),
    });
    this.#session = session;
    this.#handshake(gen, session).catch((e) =>
      this.#failAttempt(gen, session, e),
    );
  }

  async #handshake(gen: number, s: Session): Promise<void> {
    const timeout = this.#o.requestTimeoutMs;
    const current = () => gen === this.#gen && this.#session === s && !s.closed;

    await s.opened(timeout);
    if (!current()) return;

    const hello = await s.request(
      "client.hello",
      {
        protocolVersion: PROTOCOL_VERSION,
        client: this.#o.clientInfo,
        // OB-92: this client shows a terminal password card (`SecretUse` `terminal`),
        // and renders live incremental `run.text` streaming updates.
        features: [
          CLIENT_FEATURE_SECRET_TERMINAL,
          CLIENT_FEATURE_SECRET_SUDO,
          CLIENT_FEATURE_RUN_TEXT,
        ],
      },
      timeout,
    );
    if (!current()) return;
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(
        ErrorCode.UnsupportedVersion,
        "the Hub speaks a different protocol version",
      );
    }
    const heartbeatMs = Math.min(
      this.#o.maxHeartbeatMs,
      Math.max(this.#o.minHeartbeatMs, hello.heartbeatMs),
    );

    // INV-18: the app pins the Hub's key and refuses a Hub that names another one. The
    // session token goes out right after this, so the check has to come first.
    await this.#checkHubKey(hello.hubKeyId);

    this.#set({ state: "authenticating" });
    const params =
      this.#getToken !== undefined
        ? ({ method: "token", token: await this.#readToken() } as const)
        : this.#getSessionToken !== undefined
          ? ({
              method: "session",
              token: await this.#readSessionToken(),
            } as const)
          : ({ method: "session" } as const);
    if (!current()) return;
    const auth = await s.request("client.auth", params, timeout).catch((e) => {
      // A token the schema won't even encode (empty, too long) is a bad token.
      if (e instanceof ClientError && e.kind === "invalid") {
        throw new RpcError(ErrorCode.Unauthenticated, "the token is not valid");
      }
      throw e;
    });
    if (!current()) return;
    s.authed = true;
    s.authedAt = Date.now();
    s.startHeartbeat(heartbeatMs, Math.min(timeout, heartbeatMs));

    await this.#bindUser(auth.user.id);
    if (!current()) return;
    this.#set({ state: "syncing", user: auth.user });
    if (this.store.getState().lastSeq === 0) {
      await this.#tryBootstrap(gen, s, timeout);
      if (!current()) return;
    }
    this.#releaseWaiters(s);

    const sub = await this.#subscribe(gen, s, timeout);
    if (!current()) return;
    if (sub.deviceIds !== undefined) {
      this.store.pruneDevices(new Set(sub.deviceIds));
      this.#persistSoon();
    }
    const headSeq = sub.headSeq;
    s.subscribed = true;
    s.headSeq = headSeq;
    this.#set({ headSeq });
    this.#ready?.resolve();
    this.#flush();
    this.#checkLive();
  }

  async #tryBootstrap(
    gen: number,
    s: Session,
    timeout: number,
  ): Promise<boolean> {
    const fetchImpl = this.#o.fetchImpl;
    if (!this.#o.bootstrap || !fetchImpl) return false;
    const current = () => gen === this.#gen && this.#session === s && !s.closed;
    let url: string;
    try {
      url = bootstrapUrlFromWs(this.url);
    } catch {
      return false;
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (
      !this.#o.session &&
      this.#getSessionToken !== undefined &&
      this.#lastToken !== ""
    ) {
      headers.Authorization = `Bearer ${this.#lastToken}`;
    }
    let signal: AbortSignal | undefined;
    if (
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
    ) {
      signal = AbortSignal.timeout(timeout);
    }
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers,
        credentials: this.#o.session ? "same-origin" : "omit",
        redirect: "error",
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (!current() || !res.ok) return false;
      const body: unknown = await res.json();
      if (!current()) return false;
      const snapshot = parseBootstrapSnapshot(body);
      if (!snapshot) return false;
      this.store.hydrate(snapshot);
      const rawPrefs = (body as { uiPreferences?: unknown }).uiPreferences;
      const parsedPrefs = UiPreferences.safeParse(rawPrefs);
      if (parsedPrefs.success) {
        this.store.setUiPreferences(parsedPrefs.data);
      }
      this.#persistSoon();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Compares the key the Hub named with the pinned one (SEC-30, INV-18).
   *
   * A Hub that names another key is refused before the credential is sent, and the client
   * stops: this is not the Hub the app knows, and the token must not go there. A pin that
   * cannot be read is refused the same way: a Hub that cannot be vouched for gets nothing.
   */
  async #checkHubKey(offered: string | undefined): Promise<void> {
    const store = this.#o.hubKeyStore;
    if (!store) return;
    let check: HubKeyCheck;
    try {
      check = await checkHubKey(
        store,
        this.url,
        offered,
        this.#o.hubKeyPinningEnforced,
      );
    } catch (e) {
      // The app gave this store, so it wants the pin enforced. It could not be: stop
      // rather than hand the credential to a Hub we cannot vouch for.
      this.#o.onError?.(e);
      throw new ClientError(
        "hub_key_unavailable",
        "the pinned Hub key could not be checked",
      );
    }
    if (check.kind === "changed") {
      this.#set({
        hubKeyMismatch: { pinned: check.pinned, offered: check.offered },
      });
      throw new ClientError(
        "hub_key_changed",
        "the Hub's key is not the one this client pinned",
      );
    }
    this.#set({ hubKeyMismatch: undefined });
  }

  /** Subscribes from the last applied `seq`. On `CursorExpired`: reset everything, bootstrap if available, and resubscribe. */
  async #subscribe(
    gen: number,
    s: Session,
    timeout: number,
  ): Promise<{ headSeq: number; deviceIds: readonly string[] | undefined }> {
    const current = () => gen === this.#gen && this.#session === s && !s.closed;
    let cursor = this.store.getState().lastSeq;
    let includeTraces = this.#o.includeTraces;
    let bootstrappedAfterExpired = false;
    for (;;) {
      try {
        const params =
          includeTraces === "all" ? { cursor } : { cursor, includeTraces };
        const r = await s.request("client.subscribe", params, timeout);
        return { headSeq: r.headSeq, deviceIds: r.deviceIds };
      } catch (e) {
        if (
          e instanceof RpcError &&
          e.code === ErrorCode.InvalidParams &&
          includeTraces !== "all"
        ) {
          includeTraces = "all";
          continue;
        }
        // From 0 there is nothing left to reset: don't loop.
        if (
          e instanceof RpcError &&
          e.code === ErrorCode.CursorExpired &&
          cursor > 0
        ) {
          await this.#resetLocal();
          if (!current()) {
            return { headSeq: 0, deviceIds: undefined };
          }
          if (!bootstrappedAfterExpired) {
            bootstrappedAfterExpired = true;
            await this.#tryBootstrap(gen, s, timeout);
            if (!current()) {
              return { headSeq: 0, deviceIds: undefined };
            }
          }
          cursor = this.store.getState().lastSeq;
          continue;
        }
        throw e;
      }
    }
  }

  async #readToken(): Promise<string> {
    let token: unknown;
    try {
      token = await this.#getToken?.();
    } catch {
      token = undefined;
    }
    if (typeof token !== "string" || token.length === 0) {
      // No credential to offer: nothing to retry.
      throw new RpcError(ErrorCode.Unauthenticated, "no token available");
    }
    this.#lastToken = token;
    return token;
  }

  /** The session token an app holds (U-21). Same rules as a token: never empty. */
  async #readSessionToken(): Promise<string> {
    let token: unknown;
    try {
      token = await this.#getSessionToken?.();
    } catch {
      token = undefined;
    }
    if (typeof token !== "string" || token.length === 0) {
      throw new RpcError(ErrorCode.Unauthenticated, "no session available");
    }
    this.#lastToken = token;
    return token;
  }

  #failAttempt(gen: number, s: Session, e: unknown): void {
    if (gen !== this.#gen) {
      s.terminate(new ClientError("closed", "superseded"));
      return;
    }
    const error = this.#describe(e);
    const fatal = fatalState(e);
    if (fatal) {
      this.#fatal(fatal, error, e);
    } else if (
      e instanceof ClientError &&
      (e.kind === "hub_key_changed" || e.kind === "hub_key_unavailable")
    ) {
      // The Hub is not the one this app pinned, or the pin could not be checked (INV-18).
      // Retrying would offer the credential again, so the client stops for good.
      this.#fatal("closed", error, e);
    } else if (e instanceof ClientError && e.kind === "closed") {
      // `close()` got there first.
    } else {
      this.#set({ error });
      this.#o.onError?.(e);
      // Closing the socket schedules the retry.
      s.terminate(
        new ClientError("disconnected", "handshake failed"),
        4000,
        "retry",
      );
    }
  }

  #onSessionClosed(s: Session): void {
    if (s !== this.#session) return;
    const fatal = s.fatalError && fatalState(s.fatalError);
    if (s.fatalError && fatal) {
      this.#fatal(fatal, this.#describe(s.fatalError), s.fatalError);
      return;
    }
    this.#session = undefined;
    this.liveText.clearAll();
    this.#invalidateReadCache();
    this.#readPending.clear();
    this.#flush();
    void this.#persistNow();
    if (!this.#wantOpen) return;
    const stable =
      s.authedAt > 0 &&
      Date.now() - s.authedAt >= this.#o.reconnect.stableAfterMs;
    if (stable) this.#attempt = 0;
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    const gen = this.#gen;
    const delay = backoffDelay(
      this.#attempt,
      this.#o.reconnect,
      this.#o.random,
    );
    this.#attempt++;
    this.#set({
      state: "reconnecting",
      attempt: this.#attempt,
      retryAt: Date.now() + delay,
    });
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.#openSocket(gen);
    }, delay);
  }

  /** Text and data from the Hub, without the token in case it echoed it back. */
  #scrub(message: string, data: unknown): { message: string; data: unknown } {
    const token = this.#lastToken;
    if (!token) return { message, data };
    let clean = data;
    try {
      if (data !== undefined && JSON.stringify(data).includes(token)) {
        clean = undefined;
      }
    } catch {
      clean = undefined;
    }
    return { message: message.replaceAll(token, "[redacted]"), data: clean };
  }

  /** What to show about an error: scrubbed of the token and cut short. */
  #describe(e: unknown): ConnectionError {
    const code =
      e instanceof RpcError
        ? e.code
        : e instanceof ClientError
          ? e.kind
          : "error";
    const text = e instanceof Error ? e.message : String(e);
    return {
      code,
      message: this.#scrub(text, undefined).message.slice(0, 200),
    };
  }

  // ── Events ────────────────────────────────────────────────────────────────────

  #onEvent(s: Session, event: Event): void {
    if (s !== this.#session) return;
    if (event.type === "run.text") {
      this.liveText.set(
        event.data.runId,
        event.data.conversationId,
        event.data.text,
      );
      return;
    }
    this.#queue.push(event);
    if (this.#queue.length >= MAX_BATCH) this.#flush();
    else this.#flushTimer ??= setTimeout(() => this.#flush(), 0);
  }

  /** Applies the queued events as one batch (one store notification, one copy per slice). */
  #flush(): void {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    if (this.#queue.length === 0) return;
    const batch = this.#queue;
    this.#queue = [];
    let cursor = this.store.getState().lastSeq;
    let mode: ApprovalMode | undefined;
    for (const e of batch) {
      if (e.seq > cursor) {
        cursor = e.seq;
        if (e.type === "user.approvalMode.changed") mode = e.data.mode;
      }
      if (e.type === "run.finished") {
        this.liveText.clearRun(e.data.run.id);
      } else if (e.type === "conversation.deleted") {
        this.liveText.clearConversation(e.data.conversationId);
      }
    }
    this.store.applyEvents(batch);
    if (mode && this.user)
      this.#set({ user: { ...this.user, approvalMode: mode } });
    if (
      batch.some(
        (e) =>
          e.type === "bot.changed" ||
          e.type.startsWith("runtime.") ||
          e.type.startsWith("provider.") ||
          e.type.startsWith("capability."),
      )
    ) {
      this.#invalidateReadCache();
    }
    for (const event of batch) {
      for (const listener of [...this.#eventListeners]) {
        try {
          listener(event);
        } catch {
          // A screen's listener must never break the feed the rest of the app reads.
        }
      }
    }
    const hasDurableChange = batch.some(
      (e) => e.type !== "trace.step" && e.type !== "run.text",
    );
    if (hasDurableChange) {
      this.#persistSoon();
    }
    this.#checkLive();
  }

  /** Caught up once the head seq the Hub reported at subscribe has been applied. */
  #checkLive(): void {
    const s = this.#session;
    if (!s?.subscribed || this.#conn.state !== "syncing") return;
    if (this.store.getState().lastSeq >= s.headSeq) {
      this.#set({ state: "live", error: undefined, attempt: 0 });
    }
  }

  // ── Local state and the cache ─────────────────────────────────────────────────

  async #loadCache(): Promise<void> {
    try {
      const user = await this.#cache.lastUser();
      if (!user) return;
      const snapshot = await this.#cache.load(user);
      // Never overwrite state that is already there.
      if (this.store.getState().lastSeq > 0) return;
      this.#scopeUser = user;
      if (snapshot) {
        this.store.hydrate(snapshot);
        this.#persisted = this.store.getState();
      }
    } catch {
      // A cache problem must not stop the client.
    }
  }

  /** The authenticated user decides whose cache this is. Another user starts from theirs. */
  async #bindUser(userId: string): Promise<void> {
    if (this.#scopeUser === userId) return;
    this.#queue = [];
    this.store.reset();
    this.#invalidateReadCache();
    this.#readPending.clear();
    this.#scopeUser = userId;
    this.#persisted = undefined;
    const snapshot = await this.#cache.load(userId);
    if (snapshot && this.#scopeUser === userId) {
      this.store.hydrate(snapshot);
      this.#persisted = this.store.getState();
    }
    // Writes the "last user of this Hub" pointer even before the first event.
    this.#persistSoon();
  }

  #persistSoon(): void {
    if (!this.#scopeUser) return;
    const nowMs = Date.now();
    if (this.#persistDeadline === undefined) {
      this.#persistDeadline = nowMs + this.#o.persistMaxWaitMs;
    }
    const remainingMax = Math.max(0, this.#persistDeadline - nowMs);
    const delay = Math.min(this.#o.persistDelayMs, remainingMax);
    clearTimeout(this.#persistTimer);
    this.#persistTimer = setTimeout(() => {
      this.#persistTimer = undefined;
      this.#persistDeadline = undefined;
      void this.#persistNow();
    }, delay);
  }

  /** Writes the current state to the cache if it changed. Resolves when the cache is idle. */
  #persistNow(): Promise<void> {
    clearTimeout(this.#persistTimer);
    this.#persistTimer = undefined;
    this.#persistDeadline = undefined;
    const user = this.#scopeUser;
    const state = this.store.getState();
    if (user && this.#cache.available && state !== this.#persisted) {
      this.#persisted = state;
      const snapshot = toSnapshot(state);
      this.#chain = this.#chain.then(async () => {
        // The user may have logged out or changed since this was queued.
        if (this.#scopeUser !== user) return;
        const saved = await this.#cache.save(user, snapshot);
        if (!saved && this.#persisted === state) this.#persisted = undefined;
      });
    }
    return this.#chain;
  }

  /** CursorExpired: the local copy can't be resumed. Forget it and start again. */
  async #resetLocal(): Promise<void> {
    this.#queue = [];
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    this.store.reset();
    this.#persisted = undefined;
    const user = this.#scopeUser;
    if (user) this.#chain = this.#chain.then(() => this.#cache.clear(user));
    await this.#chain;
    // Whatever arrives next is the new history: keep the cache in step with it.
    this.#persistSoon();
  }

  /** Logout and revoked sessions: the cache (all users of this Hub) and the state. */
  async #wipeLocal(): Promise<void> {
    this.#queue = [];
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    clearTimeout(this.#persistTimer);
    this.#persistTimer = undefined;
    this.#persistDeadline = undefined;
    this.store.reset();
    this.#scopeUser = undefined;
    this.#persisted = undefined;
    this.#chain = this.#chain.then(() => this.#cache.clearHub());
    await this.#chain;
  }

  // ── Browser niceties (all optional) ───────────────────────────────────────────

  readonly #onOnline = (): void => this.reconnectNow();
  readonly #onHide = (): void => {
    void this.#persistNow();
  };
  readonly #onVisibility = (): void => {
    if (globalThis.document?.visibilityState === "hidden") this.#onHide();
  };

  #bindEnvironment(): void {
    if (this.#envBound || typeof globalThis.addEventListener !== "function")
      return;
    this.#envBound = true;
    globalThis.addEventListener("online", this.#onOnline);
    globalThis.addEventListener("pagehide", this.#onHide);
    globalThis.document?.addEventListener?.(
      "visibilitychange",
      this.#onVisibility,
    );
  }

  #unbindEnvironment(): void {
    if (!this.#envBound) return;
    this.#envBound = false;
    globalThis.removeEventListener("online", this.#onOnline);
    globalThis.removeEventListener("pagehide", this.#onHide);
    globalThis.document?.removeEventListener?.(
      "visibilitychange",
      this.#onVisibility,
    );
  }
}
