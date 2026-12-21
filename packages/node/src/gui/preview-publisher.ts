/**
 * Demand-driven live screen preview publisher (Node -> Hub -> UI).
 *
 * - Captures ZERO frames until the Hub sends `screen.preview.start`.
 * - Enforces at most 1 helper `preview_frame` poll in flight at a time, capped at
 *   `maxFps` (default 2 FPS -> 500 ms interval), `maxWidth` (default 960), and
 *   `maxBytes` (default 256 KiB).
 * - Static screens (`status: "unchanged"`) emit 0 WebSocket frames.
 * - Drop-oldest backpressure: if outbound WS `bufferedAmount > 512 KiB`, frames are
 *   dropped immediately without queuing.
 * - SEC-40 fail-closed: protected windows emit pixel-free `paused_protected`, physical
 *   override / kill switch emits pixel-free `stopped_override` and halts the loop.
 * - Instant teardown on `screen.preview.stop`, Hub disconnect, or `close()`.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { Node } from "../node.ts";
import type { GuiToolOptions } from "./gui.ts";
import {
  callHelper,
  checkGuiEndpoint,
  defaultGuiEndpoint,
  type HelperTransport,
  socketTransport,
} from "./helper.ts";
import {
  NODE_FEATURE_SCREEN_PREVIEW,
  SCREEN_PREVIEW_FRAME_METHOD,
  SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
  SCREEN_PREVIEW_START_METHOD,
  SCREEN_PREVIEW_STOP_METHOD,
  type ScreenPreviewFrameParams,
  ScreenPreviewFrameParamsSchema,
  type ScreenPreviewStartParams,
  ScreenPreviewStartParamsSchema,
  type ScreenPreviewStopParams,
} from "./preview-wire.ts";

/** Node-side bounded preview lease: auto-stops unless renewed by another `screen.preview.start`. */
export const DEFAULT_PREVIEW_LEASE_MS = 65_000;

export interface ScreenPreviewPublisherHandle {
  /** Stops any active preview stream and unsubscribes disconnect hooks. Idempotent. */
  close(): void;
  /** Currently active preview session id, if streaming (for tests/diagnostics). */
  activeSessionId(): string | undefined;
}

export interface ScreenPreviewPublisherOptions extends GuiToolOptions {
  /** Injectable clock for deterministic tests. Default: `Date.now`. */
  now?: () => number;
  /** Helper per-tick timeout (ms). Default: 4_000. */
  tickTimeoutMs?: number;
  /** Override backpressure byte threshold. Default: 512 KiB. */
  maxBufferedBytes?: number;
  /** Bounded node-side lease duration (ms) before auto-stop. Default: 65_000. */
  leaseMs?: number;
}

interface ActiveSession {
  readonly sessionId: string;
  display: string | undefined;
  intervalMs: number;
  maxWidth: number;
  maxBytes: number;
  readonly abort: AbortController;
  readonly linkSignal: AbortSignal | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  leaseTimer: ReturnType<typeof setTimeout> | undefined;
  inFlight: boolean;
  polled: boolean;
  stopped: boolean;
  sinceSeq: number | undefined;
  lastEmittedSeq: number;
  lastStatus: "none" | "frame" | "paused_protected";
}

interface ResolvedPreviewDeps {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly present: boolean;
  readonly check: (endpoint: string) => boolean;
  readonly transport: HelperTransport;
  readonly now: () => number;
  readonly tickTimeoutMs: number;
  readonly maxBufferedBytes: number;
  readonly leaseMs?: number;
}

function resolvePreviewDeps(
  options: ScreenPreviewPublisherOptions,
): ResolvedPreviewDeps {
  const platform = options.platform ?? process.platform;
  const uid =
    options.uid !== undefined
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : undefined;
  const endpoint =
    options.endpoint ??
    defaultGuiEndpoint({
      platform,
      uid,
      home: options.home ?? homedir(),
      env: options.env ?? process.env,
    });
  const check =
    options.checkEndpoint ??
    ((path: string) => checkGuiEndpoint(path, platform, uid));
  return {
    enabled: options.enabled === true,
    endpoint,
    present: check(endpoint),
    check,
    transport: options.transport ?? socketTransport,
    now: options.now ?? Date.now,
    tickTimeoutMs: options.tickTimeoutMs ?? 4_000,
    maxBufferedBytes:
      options.maxBufferedBytes ?? SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
    leaseMs: options.leaseMs ?? DEFAULT_PREVIEW_LEASE_MS,
  };
}

export interface PreviewNotifyTarget {
  notifyFrame(
    params: ScreenPreviewFrameParams,
    maxBufferedBytes: number,
  ): boolean;
}

/**
 * Core demand-driven preview loop, decoupled from `Node` WebSocket plumbing so it can be
 * tested directly as well as registered onto a live `Node`.
 */
export class ScreenPreviewPublisher implements ScreenPreviewPublisherHandle {
  private readonly deps: ResolvedPreviewDeps;
  private readonly target: PreviewNotifyTarget;
  private session: ActiveSession | undefined;
  private closed = false;

  constructor(deps: ResolvedPreviewDeps, target: PreviewNotifyTarget) {
    this.deps = deps;
    this.target = target;
  }

  activeSessionId(): string | undefined {
    return this.session?.stopped === false ? this.session.sessionId : undefined;
  }

  start(
    params: ScreenPreviewStartParams,
    linkSignal?: AbortSignal,
  ): { ok: boolean } {
    if (this.closed) return { ok: false };
    if (linkSignal?.aborted) return { ok: false };
    if (
      !this.deps.enabled ||
      !this.deps.present ||
      !this.deps.check(this.deps.endpoint)
    ) {
      return { ok: false };
    }

    const intervalMs = Math.max(
      200,
      Math.round(1000 / Math.min(5, Math.max(1, params.maxFps))),
    );

    // Lease renewal for the same active session on the same connection.
    const existing = this.session;
    if (
      existing !== undefined &&
      !existing.stopped &&
      existing.sessionId === params.sessionId &&
      (existing.linkSignal === undefined || existing.linkSignal === linkSignal)
    ) {
      existing.display = params.display;
      existing.intervalMs = intervalMs;
      existing.maxWidth = params.maxWidth;
      existing.maxBytes = params.maxBytes;
      this.armLease(existing);
      return { ok: true };
    }

    this.stopActive();

    const active: ActiveSession = {
      sessionId: params.sessionId,
      display: params.display,
      intervalMs,
      maxWidth: params.maxWidth,
      maxBytes: params.maxBytes,
      abort: new AbortController(),
      linkSignal,
      timer: undefined,
      leaseTimer: undefined,
      inFlight: false,
      polled: false,
      stopped: false,
      sinceSeq: undefined,
      lastEmittedSeq: 0,
      lastStatus: "none",
    };

    if (linkSignal !== undefined) {
      const onAbort = () => {
        if (this.session === active) this.stopActive();
      };
      linkSignal.addEventListener("abort", onAbort, { once: true });
      active.abort.signal.addEventListener(
        "abort",
        () => linkSignal.removeEventListener("abort", onAbort),
        { once: true },
      );
    }

    this.session = active;
    this.armLease(active);
    // Start first tick immediately on next microtask so start() replies { ok: true } first.
    active.timer = setTimeout(() => {
      void this.tick(active);
    }, 0);
    active.timer.unref?.();
    return { ok: true };
  }

  private armLease(active: ActiveSession): void {
    if (active.leaseTimer !== undefined) {
      clearTimeout(active.leaseTimer);
    }
    const leaseMs = Math.max(10, this.deps.leaseMs ?? DEFAULT_PREVIEW_LEASE_MS);
    active.leaseTimer = setTimeout(() => {
      if (this.session === active) {
        this.stopActive();
      }
    }, leaseMs);
    active.leaseTimer.unref?.();
  }

  stop(params: ScreenPreviewStopParams): { ok: true } {
    if (
      this.session !== undefined &&
      this.session.sessionId === params.sessionId
    ) {
      this.stopActive();
    }
    return { ok: true };
  }

  stopActive(): void {
    const cur = this.session;
    this.session = undefined;
    if (cur === undefined || cur.stopped) return;
    cur.stopped = true;
    if (cur.timer !== undefined) {
      clearTimeout(cur.timer);
      cur.timer = undefined;
    }
    if (cur.leaseTimer !== undefined) {
      clearTimeout(cur.leaseTimer);
      cur.leaseTimer = undefined;
    }
    cur.abort.abort();
    if (
      cur.polled &&
      this.deps.enabled &&
      this.deps.check(this.deps.endpoint)
    ) {
      void callHelper(
        { id: randomUUID(), op: "preview_stop" },
        {
          endpoint: this.deps.endpoint,
          timeoutMs: 1_000,
          signal: new AbortController().signal,
          transport: this.deps.transport,
        },
      ).catch(() => {});
    }
  }

  close(): void {
    this.closed = true;
    this.stopActive();
  }

  private scheduleNext(active: ActiveSession, startedAt: number): void {
    if (active.stopped || this.session !== active || this.closed) return;
    const elapsed = Math.max(0, this.deps.now() - startedAt);
    const delay = Math.max(10, active.intervalMs - elapsed);
    active.timer = setTimeout(() => {
      void this.tick(active);
    }, delay);
    active.timer.unref?.();
  }

  private emit(payload: ScreenPreviewFrameParams): boolean {
    const validated = ScreenPreviewFrameParamsSchema.parse(payload);
    return this.target.notifyFrame(validated, this.deps.maxBufferedBytes);
  }

  private async tick(active: ActiveSession): Promise<void> {
    if (active.stopped || active.inFlight || this.session !== active) return;
    active.inFlight = true;
    active.timer = undefined;
    const startedAt = this.deps.now();

    try {
      if (!this.deps.enabled || !this.deps.check(this.deps.endpoint)) {
        this.emit({
          sessionId: active.sessionId,
          seq: active.lastEmittedSeq + 1,
          ts: this.deps.now(),
          status: "stopped_error",
        });
        this.stopActive();
        return;
      }

      active.polled = true;
      const res = await callHelper(
        {
          id: randomUUID(),
          op: "preview_frame",
          ...(active.sinceSeq !== undefined
            ? { sinceSeq: active.sinceSeq }
            : {}),
          ...(active.display !== undefined ? { display: active.display } : {}),
          maxWidth: active.maxWidth,
          maxBytes: active.maxBytes,
        },
        {
          endpoint: this.deps.endpoint,
          timeoutMs: this.deps.tickTimeoutMs,
          signal: active.abort.signal,
          transport: this.deps.transport,
        },
      );

      if (active.stopped || this.session !== active) return;

      if (!res.ok) {
        const code = res.error.code;
        if (code === "kill_switch" || code === "user_intervened") {
          active.lastEmittedSeq += 1;
          this.emit({
            sessionId: active.sessionId,
            seq: active.lastEmittedSeq,
            ts: this.deps.now(),
            status: "stopped_override",
          });
          this.stopActive();
          return;
        }
        if (code === "gui_protected_app" || code === "no_window_list") {
          if (active.lastStatus !== "paused_protected") {
            active.lastEmittedSeq += 1;
            active.lastStatus = "paused_protected";
            this.emit({
              sessionId: active.sessionId,
              seq: active.lastEmittedSeq,
              ts: this.deps.now(),
              status: "paused_protected",
            });
          }
          return;
        }
        active.lastEmittedSeq += 1;
        this.emit({
          sessionId: active.sessionId,
          seq: active.lastEmittedSeq,
          ts: this.deps.now(),
          status: "stopped_error",
        });
        this.stopActive();
        return;
      }

      if (res.reply.kind !== "preview_frame") return;
      const reply = res.reply;
      active.sinceSeq = reply.seq;

      switch (reply.status) {
        case "unchanged":
          // Static screen: emit zero WebSocket frames.
          return;

        case "frame": {
          if (
            reply.bytes === undefined ||
            reply.width === undefined ||
            reply.height === undefined
          ) {
            return;
          }
          const b64 = Buffer.from(reply.bytes).toString("base64");
          if (b64.length > 524_288) {
            return;
          }
          active.lastEmittedSeq = Math.max(
            active.lastEmittedSeq + 1,
            reply.seq,
          );
          active.lastStatus = "frame";
          // Drop-oldest backpressure: if socket bufferedAmount > 512 KiB, notifyFrame
          // returns false and we simply drop this frame without queuing.
          this.emit({
            sessionId: active.sessionId,
            seq: active.lastEmittedSeq,
            ts: this.deps.now(),
            status: "frame",
            mediaType: "image/png",
            data: b64,
            width: reply.width,
            height: reply.height,
          });
          return;
        }

        case "paused_protected": {
          if (active.lastStatus !== "paused_protected") {
            active.lastEmittedSeq = Math.max(
              active.lastEmittedSeq + 1,
              reply.seq,
            );
            active.lastStatus = "paused_protected";
            this.emit({
              sessionId: active.sessionId,
              seq: active.lastEmittedSeq,
              ts: this.deps.now(),
              status: "paused_protected",
            });
          }
          return;
        }

        case "stopped_override": {
          active.lastEmittedSeq = Math.max(
            active.lastEmittedSeq + 1,
            reply.seq,
          );
          this.emit({
            sessionId: active.sessionId,
            seq: active.lastEmittedSeq,
            ts: this.deps.now(),
            status: "stopped_override",
          });
          this.stopActive();
          return;
        }
      }
    } finally {
      active.inFlight = false;
      this.scheduleNext(active, startedAt);
    }
  }
}

/**
 * Registers the `screen.preview.start` and `screen.preview.stop` Hub RPC handlers on `node`
 * and advertises `NODE_FEATURE_SCREEN_PREVIEW` (`"screen.preview"`) when GUI control is
 * enabled and a verified helper socket is present.
 */
export function registerScreenPreviewPublisher(
  node: Node,
  options: ScreenPreviewPublisherOptions = {},
): ScreenPreviewPublisherHandle {
  const deps = resolvePreviewDeps(options);
  const publisher = new ScreenPreviewPublisher(deps, {
    notifyFrame(params, maxBufferedBytes) {
      return node.notifyCustomHub(
        SCREEN_PREVIEW_FRAME_METHOD,
        params,
        maxBufferedBytes,
      );
    },
  });

  if (deps.enabled && deps.present) {
    node.advertiseFeature(NODE_FEATURE_SCREEN_PREVIEW);
  }

  node.onHubRequest(SCREEN_PREVIEW_START_METHOD, async (params, link) =>
    publisher.start(ScreenPreviewStartParamsSchema.parse(params), link.signal),
  );

  node.onHubRequest(SCREEN_PREVIEW_STOP_METHOD, async (params) =>
    publisher.stop(params),
  );

  const offDisconnect = node.on("disconnected", () => {
    publisher.stopActive();
  });

  return {
    close() {
      offDisconnect();
      publisher.close();
    },
    activeSessionId() {
      return publisher.activeSessionId();
    },
  };
}
