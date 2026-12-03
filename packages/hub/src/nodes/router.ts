import {
  type Attachment,
  type BotId,
  type Device,
  type DeviceId,
  ErrorCode,
  type ErrorInfo,
  LIMITS,
  NODE_FEATURE_SHELL_SUDO,
  newId,
  type Risk,
  RpcError,
  type ToolCallId,
  ToolCallParams,
  type ToolCallSandbox,
  type ToolProgressParams,
  type ToolResultParams,
  type ToolResultStatus,
  type UserId,
} from "@bokybot/protocol";
import type { AttachmentStore } from "../attachments/store.ts";
import { CLOSE, type NodeConnection } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { DisconnectReason, LiveNode, NodeRegistry } from "./registry.ts";

// ── Public types ────────────────────────────────────────────────────────────────

/** What the agent loop (H-05) asks for. Identity is the run's user, never a model argument. */
export interface ToolCallRequest {
  /** The run's user. Access to the device is checked against them (INV-12). */
  userId: UserId;
  /** The device the model (or a rule) picked, already resolved from a handle. */
  deviceId?: DeviceId | undefined;
  /** Used when `deviceId` is absent: the device the user chats from, else the bot's default. */
  defaultDeviceId?: DeviceId | undefined;
  /**
   * The bot's `allowedDevices` (INV-12). Required, so "every device the user can access" is
   * always a stated choice (`"all"`), never an omission.
   */
  allowedDevices: "all" | readonly DeviceId[];
  tool: string;
  /** Already validated against the tool's spec (`validateArgs`) by the caller. */
  args: Record<string, unknown>;
  risk: Risk;
  /**
   * The bot the call belongs to (N-10). The Hub asserts it, never a model argument: a
   * node binds its per-bot state to it (the browser keeps one profile set per bot).
   */
  botId?: BotId | undefined;
  /** How long the node may run it. Default `defaultTimeoutMs`, capped at `maxTimeoutMs`. */
  timeoutMs?: number | undefined;
  /**
   * Streamed output. Best effort, deduplicated, capped at `LIMITS.progressBytesPerCall`. May
   * be async; it is not awaited (output keeps flowing), and a rejection is logged.
   */
  onProgress?: ((progress: ToolProgress) => void | Promise<void>) | undefined;
  /** Abort to cancel: the node gets `tool.cancel` and the call ends `cancelled`. */
  signal?: AbortSignal | undefined;
  /**
   * The callId to use, when the caller minted it already: an approval names the call it
   * authorizes before it is sent (H-13, INV-13). Default: a fresh one.
   */
  callId?: ToolCallId | undefined;
  /**
   * Runs after the target is resolved and the callId is minted, before `tool.call` is sent:
   * the place to write the audit record and the trace step (INV-20). It is awaited. If it
   * throws or rejects, nothing is sent and `call` rejects with that error. Access, online
   * state and the abort signal are checked again after it, since it can take a while.
   * It may return a {@link DispatchRewrite}: what is sent instead, checked like the rest.
   */
  beforeDispatch?:
    | ((
        call: DispatchInfo,
        // biome-ignore lint/suspicious/noConfusingVoidType: most hooks return nothing (audit only)
      ) => void | DispatchRewrite | Promise<void | DispatchRewrite>)
    | undefined;
}

/**
 * What a call becomes once its device and owner are known (SB-03, INV-26): a `sandboxed` or
 * `scoped` run's `shell` is sent as `sandbox`, and its confinement rides along, signed.
 * The node must offer the new tool, or nothing is sent (`unknown_tool`).
 */
export interface DispatchRewrite {
  tool: string;
  /** Already validated against the new tool's spec by the caller. */
  args: Record<string, unknown>;
  sandbox?: ToolCallSandbox | undefined;
  /**
   * OB-95: out-of-band run-scoped sudo password for a host-mode `shell` or `terminal_*`
   * call. Attached and signed ONLY if the live node advertises `shell.sudo`, the caller
   * owns the device, and `sandbox` is absent; never logged or echoed.
   */
  sudo?: { secret: string } | undefined;
}

export interface DispatchInfo {
  callId: ToolCallId;
  deviceId: DeviceId;
  /** The device's owner (differs from the run's user for a shared device). */
  ownerId: UserId;
  tool: string;
  risk: Risk;
  issuedAt: number;
  expiresAt: number;
  timeoutMs: number;
}

export interface ToolProgress {
  callId: ToolCallId;
  deviceId: DeviceId;
  chunk: number;
  stream: ToolProgressParams["stream"];
  /** Untrusted node output. */
  data: string;
}

/**
 * The outcome of a call that reached a node. Everything but `callId` and `deviceId` comes
 * from the node and is **untrusted** (source `tool_output`): label and fence it before it
 * goes near a prompt (SEC-21). The Hub makes its own results for a timeout (`timeout`,
 * error code `timeout`), a cancel (`cancelled`), shutdown (`cancelled`, code `shutdown`) and
 * a device the Hub cut off (`error`, code `device_revoked` or `device_disconnected`).
 */
export interface ToolResult {
  callId: ToolCallId;
  deviceId: DeviceId;
  status: ToolResultStatus;
  output: string;
  truncated: boolean;
  exitCode?: number;
  error?: ErrorInfo;
  durationMs: number;
  /** Images the result references (U-23), already claimed for the run's user. */
  attachments?: Attachment[];
  /**
   * OB-95: what a call sent the run's sudo password did with it (`ToolResultParams.sudo`).
   * The node is the password's consumer, so this is the one node field the Hub acts on:
   * it only ever lowers what the run may do (counts toward the cap, or retires it).
   */
  sudo?: ToolResultParams["sudo"];
}

/**
 * Why a call never ran. `device_not_found` covers "doesn't exist", "isn't yours", "is
 * revoked" and "the bot may not use it" alike, so the router is no existence oracle
 * (PR-29). `device_offline` is only reported for a device the user may access.
 */
export type ToolRouteErrorCode =
  | "invalid_request"
  | "no_device"
  | "device_not_found"
  | "device_offline"
  | "unknown_tool"
  | "busy"
  | "wrong_device"
  | "conflict"
  | "refused"
  | "sandbox_confined"
  | "desktop_owner_only"
  | "sudo_password_dropped"
  | "cancelled"
  | "closed";

const ROUTE_MESSAGES: Record<ToolRouteErrorCode, string> = {
  invalid_request: "invalid tool call",
  no_device: "no device given and no default device",
  device_not_found: "no such device",
  device_offline: "device is offline",
  unknown_tool: "the device does not have this tool",
  busy: "too many calls running on this device",
  wrong_device: "the node refused a call addressed to another device",
  conflict: "the node refused a reused call id",
  refused: "the node refused the call",
  sandbox_confined: "this tool cannot run in a confined run",
  desktop_owner_only:
    "only the device's owner can use its desktop box; use the browser without desktop",
  sudo_password_dropped:
    "this run's sudo password was forgotten; ask the user for it again before running sudo here",
  cancelled: "cancelled before it was sent",
  closed: "the router is shut down",
};

/**
 * RD-04: a call that would drive the desktop box: the box's own browser (`browser`
 * `desktop: true`), or any action of the `desktop` tool itself. SEC-G5 G5-H1: the `desktop`
 * tool's screenshot, click, type, key, scroll, open and start drive the same owner's window
 * and logins as the box's browser, so a sharee is refused them here too, the same way the
 * Hub's `desktop.*` RPCs refuse a sharee, rather than leaving only the owner's approval
 * prompt in the way.
 */
function drivesDesktopBox(tool: string, args: unknown): boolean {
  if (tool === "desktop") return true;
  return (
    tool === "browser" &&
    typeof args === "object" &&
    args !== null &&
    (args as { desktop?: unknown }).desktop === true
  );
}

/**
 * `call` rejects with this when nothing ran: the call was refused by the Hub, or by the node
 * before it accepted. Its message is fixed per code and never carries node text.
 */
export class ToolRouteError extends Error {
  constructor(
    readonly code: ToolRouteErrorCode,
    /** The node's JSON-RPC error code, for `refused`, `unknown_tool`, `wrong_device`, `conflict`. */
    readonly rpcCode?: number,
    /** The Hub's own wording, when it knows better than the fixed message (SB-03b). */
    message?: string,
  ) {
    super(message ?? ROUTE_MESSAGES[code]);
    this.name = "ToolRouteError";
  }
}

export interface ToolRouterOptions {
  devices: DevicesRepo;
  /**
   * Signs a `tool.call` for a node that authenticated by signature (H-12, PR-12): Ed25519
   * by the Hub key over `toolCallSigningInput(call, sessionId)`. Such a node refuses an
   * unsigned call. Token-authenticated nodes (setup only) get unsigned calls.
   */
  signToolCall?: (call: ToolCallParams, sessionId: string) => Promise<string>;
  logger?: Logger;
  now?: () => number;
  /** Default `newId("toolCall")`. */
  newCallId?: () => ToolCallId;
  /** Default 60 s. */
  defaultTimeoutMs?: number;
  /** Default 30 min; the protocol allows up to 24 h. */
  maxTimeoutMs?: number;
  /** `expiresAt - issuedAt`: how long a node may wait before starting the call (PR-12). Default 30 s. */
  startDeadlineMs?: number;
  /**
   * After `timeoutMs`, how long to wait for the node's own `timeout` result (it carries
   * partial output) before the Hub gives up, cancels and reports `timeout`. Default 2 s.
   */
  resultGraceMs?: number;
  /** After a cancel, how long to wait for the node's `cancelled` result. Default 1 s. */
  cancelGraceMs?: number;
  /** Concurrent calls per device (T2.11). Default 16. */
  maxConcurrentPerDevice?: number;
  /** Progress chunks forwarded per call, so empty chunks can't flood. Default 131072. */
  maxProgressChunks?: number;
  /** How long a finished callId is remembered, to ack resends quietly. Default 10 min. */
  completedRetentionMs?: number;
  /** At most this many finished callIds are remembered. Default 10000. */
  maxCompleted?: number;
  /**
   * Results or progress for calls a connection's device never received, before the Hub
   * closes it (1008, audited). The first few are logged; the rest are counted. Default 64:
   * well above the handful of stale results a node may resend after a Hub restart.
   */
  maxSuspiciousPerConnection?: number;
  /** How often progress re-checks that the device isn't revoked. Default 250 ms. */
  revocationCheckMs?: number;
  /**
   * Where a `tool.result`'s image references are validated and stored (U-23). Without it, a
   * result's `attachments` are dropped rather than trusted.
   */
  attachments?: AttachmentStore;
}

// ── Internals ───────────────────────────────────────────────────────────────────

interface PendingCall {
  callId: ToolCallId;
  deviceId: DeviceId;
  ownerId: UserId;
  /** The run's user: who owns any attachment this call's result references (INV-03). */
  userId: UserId;
  startedAt: number;
  timeoutMs: number;
  onProgress: ToolCallRequest["onProgress"];
  lastChunk: number;
  progressBytes: number;
  progressChunks: number;
  progressCapped: boolean;
  revocationCheckedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  cancelRequested: boolean;
  detach: () => void;
  resolve(result: ToolResult): void;
  reject(error: unknown): void;
}

interface Completed {
  deviceId: DeviceId;
  at: number;
}

const CANCEL_REQUEST_TIMEOUT_MS = 5_000;
/** Suspicious frames logged one by one per connection before the rest are only counted. */
const LOGGED_SUSPICIOUS = 3;

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}

/**
 * Routes `tool.call` to devices and collects their results (H-06).
 *
 * Accepting results (INV-02, PR-13, PR-14):
 * - a `tool.result` or `tool.progress` counts only if it comes from the live connection of
 *   the device the call was sent to, while the call is pending, and the device isn't
 *   revoked; the first result ends the call;
 * - everything else is acked `{ ok: true }` and dropped: a resend of a finished call
 *   quietly, a frame for a call this device never received as suspicious (logged, counted,
 *   and the connection closed past a threshold). The reply is the same either way, so a
 *   node can't probe for other devices' callIds.
 *
 * A call stays pending if its node disconnects, until its timeout, so a node that
 * reconnects can deliver the result from its outbox. If the Hub cuts the device off
 * (`failDevice`, from `registry.disconnect`), its calls end at once.
 */
/**
 * The ordinary device-call deadline (RD-05's fix round, PR #524): what a `tool.call` gets
 * when its sender names no `timeoutMs`. Exported so the node's own bounded waits can be
 * checked against it — a wait that equals it never gets to answer.
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

export function createToolRouter(
  registry: NodeRegistry,
  options: ToolRouterOptions,
) {
  const { devices } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const newCallId = options.newCallId ?? (() => newId("toolCall"));
  const defaultTimeoutMs = positiveInt(
    options.defaultTimeoutMs,
    DEFAULT_TOOL_TIMEOUT_MS,
  );
  const maxTimeoutMs = Math.min(
    positiveInt(options.maxTimeoutMs, 30 * 60_000),
    24 * 60 * 60_000,
  );
  const startDeadlineMs = positiveInt(options.startDeadlineMs, 30_000);
  const resultGraceMs = positiveInt(options.resultGraceMs, 2_000);
  const cancelGraceMs = positiveInt(options.cancelGraceMs, 1_000);
  const maxConcurrent = positiveInt(options.maxConcurrentPerDevice, 16);
  const maxProgressChunks = positiveInt(options.maxProgressChunks, 131_072);
  const retentionMs = positiveInt(options.completedRetentionMs, 10 * 60_000);
  const maxCompleted = positiveInt(options.maxCompleted, 10_000);
  const maxSuspicious = positiveInt(options.maxSuspiciousPerConnection, 64);
  const revocationCheckMs = positiveInt(options.revocationCheckMs, 250);
  const attachmentStore = options.attachments;

  const pending = new Map<ToolCallId, PendingCall>();
  const completed = new Map<ToolCallId, Completed>();
  const perDevice = new Map<DeviceId, number>();
  const suspicious = new WeakMap<NodeConnection, number>();
  let closed = false;

  const takeSlot = (deviceId: DeviceId): void => {
    perDevice.set(deviceId, (perDevice.get(deviceId) ?? 0) + 1);
  };
  const freeSlot = (deviceId: DeviceId): void => {
    const left = (perDevice.get(deviceId) ?? 1) - 1;
    if (left > 0) perDevice.set(deviceId, left);
    else perDevice.delete(deviceId);
  };

  const remember = (callId: ToolCallId, deviceId: DeviceId): void => {
    const at = now();
    completed.delete(callId);
    completed.set(callId, { deviceId, at });
    // Insertion order is age order: trim from the front.
    for (const [id, entry] of completed) {
      if (completed.size <= maxCompleted && at - entry.at <= retentionMs) break;
      completed.delete(id);
    }
  };

  /** Ends a pending call exactly once. Returns false if it had already ended. */
  const finish = (
    call: PendingCall,
    outcome: { result: ToolResult } | { error: unknown },
  ): boolean => {
    if (pending.get(call.callId) !== call) return false;
    pending.delete(call.callId);
    // Nothing can claim this call's staged uploads any more (U-23 review 4).
    attachmentStore?.dropCall(call.callId);
    clearTimeout(call.timer);
    call.detach();
    freeSlot(call.deviceId);
    remember(call.callId, call.deviceId);
    if ("result" in outcome) call.resolve(outcome.result);
    else call.reject(outcome.error);
    return true;
  };

  const synthetic = (
    call: PendingCall,
    status: "timeout" | "cancelled" | "error",
    error?: ErrorInfo,
  ): ToolResult => ({
    callId: call.callId,
    deviceId: call.deviceId,
    status,
    output: "",
    truncated: false,
    ...(error ? { error } : {}),
    durationMs: Math.max(0, Math.round(now() - call.startedAt)),
  });

  /** Best effort: a node that is offline gets nothing, and a refusal is only logged. */
  const sendCancel = (
    call: PendingCall,
    reason: "timeout" | "run_cancelled" | "shutdown",
  ): void => {
    const node = registry.get(call.deviceId);
    if (!node) return;
    node.conn
      .request(
        "tool.cancel",
        { callId: call.callId, reason },
        { timeoutMs: CANCEL_REQUEST_TIMEOUT_MS },
      )
      .catch((err: unknown) =>
        log.debug("tool.cancel failed", { callId: call.callId, err }),
      );
  };

  const onTimeout = (call: PendingCall): void => {
    if (!pending.has(call.callId)) return;
    log.info("tool call timed out on the hub", {
      callId: call.callId,
      deviceId: call.deviceId,
    });
    sendCancel(call, "timeout");
    finish(call, {
      result: synthetic(call, "timeout", {
        code: "timeout",
        message: `no result within ${call.timeoutMs}ms`,
      }),
    });
  };

  const onAbort = (call: PendingCall): void => {
    if (!pending.has(call.callId) || call.cancelRequested) return;
    call.cancelRequested = true;
    sendCancel(call, "run_cancelled");
    // Give the node a moment to report `cancelled` itself, with any partial output.
    clearTimeout(call.timer);
    call.timer = setTimeout(
      () => finish(call, { result: synthetic(call, "cancelled") }),
      cancelGraceMs,
    );
  };

  /** The node answered `tool.call` with an error: nothing ran. */
  const refusalFor = (err: unknown): ToolRouteError => {
    if (!(err instanceof RpcError)) return new ToolRouteError("refused");
    switch (err.code) {
      case ErrorCode.UnknownTool:
        return new ToolRouteError("unknown_tool", err.code);
      case ErrorCode.WrongDevice:
        return new ToolRouteError("wrong_device", err.code);
      case ErrorCode.Conflict:
        return new ToolRouteError("conflict", err.code);
      default:
        return new ToolRouteError("refused", err.code);
    }
  };

  /** True if `conn` is the live connection of the device it authenticated as. */
  const isLive = (conn: NodeConnection): boolean =>
    registry.get(conn.identity.deviceId)?.conn === conn;

  /** Revoked, or gone: either way its output no longer counts. Owner-scoped read. */
  const isRevoked = (conn: NodeConnection): boolean => {
    const row = devices.get(conn.identity.userId, conn.identity.deviceId);
    return !row || row.revokedAt !== undefined;
  };

  /** Ends every pending call of a device now, with a Hub-made `error` result. */
  const failDevice = (deviceId: DeviceId, reason: DisconnectReason): number => {
    let ended = 0;
    for (const call of [...pending.values()]) {
      if (call.deviceId !== deviceId) continue;
      if (
        finish(call, {
          result: synthetic(call, "error", {
            code: `device_${reason}`,
            message:
              reason === "revoked"
                ? "the device was revoked"
                : "the device was disconnected",
          }),
        })
      ) {
        ended++;
      }
    }
    if (ended > 0) log.info("ended a device's calls", { deviceId, reason });
    return ended;
  };

  /** A revoked device's frame: drop it, end its calls and cut the connection. */
  const onRevoked = (conn: NodeConnection): void => {
    log.warn("dropped output from a revoked device", {
      conn: conn.id,
      deviceId: conn.identity.deviceId,
    });
    // registry.disconnect ends the calls through onDisconnect; failDevice covers a router
    // used without the service wiring.
    failDevice(conn.identity.deviceId, "revoked");
    registry.disconnect(conn.identity.deviceId, "revoked");
  };

  /**
   * INV-02: a frame for a call this connection's device never received. Logged for the first
   * few, counted after that, and past `maxSuspicious` the connection is closed and audited.
   */
  const onSuspicious = (
    conn: NodeConnection,
    what: "tool.result" | "tool.progress",
    callId: ToolCallId,
  ): void => {
    const count = (suspicious.get(conn) ?? 0) + 1;
    suspicious.set(conn, count);
    const fields = {
      conn: conn.id,
      deviceId: conn.identity.deviceId,
      callId,
      count,
    };
    if (count <= LOGGED_SUSPICIOUS) {
      log.warn(`dropped a ${what} for a call this device never received`, {
        ...fields,
        ...(count === LOGGED_SUSPICIOUS
          ? { note: "further ones on this connection are only counted" }
          : {}),
      });
    }
    if (count >= maxSuspicious && !conn.closed) {
      log.warn("node connection closed by the hub", {
        audit: "connection.closed",
        conn: conn.id,
        role: "node",
        userId: conn.identity.userId,
        deviceId: conn.identity.deviceId,
        reason: "too many frames for calls it never received",
        count,
        ip: conn.remoteAddress,
      });
      conn.close(CLOSE.policy, "too many frames for unknown calls");
    }
  };

  /**
   * Who may get this call right now (INV-12), checked at dispatch and again after
   * `beforeDispatch` (an await reopens the window). Throws `ToolRouteError`.
   */
  const resolveTarget = (
    req: ToolCallRequest,
    target: DeviceId,
    tool = req.tool,
  ): { device: Device; node: LiveNode } => {
    if (closed) throw new ToolRouteError("closed");
    if (req.signal?.aborted) throw new ToolRouteError("cancelled");
    if (req.allowedDevices !== "all" && !req.allowedDevices.includes(target)) {
      throw new ToolRouteError("device_not_found");
    }
    // Owned or shared, and not revoked, read now.
    const device = devices.getAccessible(req.userId, target);
    if (!device) throw new ToolRouteError("device_not_found");
    const node = registry.get(target);
    if (!node) throw new ToolRouteError("device_offline");
    // The live connection must have authenticated as the device's owner. A mismatch means
    // an authenticator or registry bug: refuse rather than run on a stranger's node.
    if (node.userId !== device.userId) {
      log.warn("live node's owner doesn't match the device", {
        deviceId: target,
        conn: node.conn.id,
      });
      throw new ToolRouteError("device_not_found");
    }
    // An `mcp_` name routes only as a pinned MCP tool: a node naming one in `hello.tools`
    // would otherwise skip the pins (SEC-41 review).
    const routable = tool.startsWith("mcp_")
      ? node.mcp.has(tool)
      : node.tools.has(tool);
    if (!routable) {
      throw new ToolRouteError("unknown_tool");
    }
    return { device, node };
  };

  return {
    /**
     * Sends a tool call to a device and resolves with its result.
     *
     * Rejects with `ToolRouteError` when nothing ran (no such device, offline, refused by the
     * node, aborted before sending, router closed), or with `beforeDispatch`'s own error.
     * Once the node has the call it always resolves: with the node's result, or with a
     * Hub-made one (see `ToolResult`).
     */
    async call(req: ToolCallRequest): Promise<ToolResult> {
      const timeoutMs = req.timeoutMs ?? defaultTimeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw new ToolRouteError("invalid_request");
      }
      // An explicit device never falls back to the default: a typo must not run elsewhere.
      const target = req.deviceId ?? req.defaultDeviceId;
      if (target === undefined) {
        if (closed) throw new ToolRouteError("closed");
        throw new ToolRouteError("no_device");
      }
      const first = resolveTarget(req, target);
      // RD-04: the desktop box belongs to the device's owner. A `browser` call that drives
      // the box's own browser (their window, their logins) runs only for that owner, read
      // from the run's authenticated user and the device row, never from an argument
      // (INV-03/INV-04). Every path reaches the node through here: the agent loop, the
      // vault tools and card runs alike.
      if (
        drivesDesktopBox(req.tool, req.args) &&
        req.userId !== first.device.userId
      ) {
        throw new ToolRouteError("desktop_owner_only");
      }
      if ((perDevice.get(target) ?? 0) >= maxConcurrent) {
        throw new ToolRouteError("busy");
      }

      const issuedAt = now();
      const parsed = ToolCallParams.safeParse({
        callId: req.callId ?? newCallId(),
        deviceId: target,
        tool: req.tool,
        args: req.args,
        risk: req.risk,
        issuedAt,
        expiresAt: issuedAt + startDeadlineMs,
        timeoutMs: Math.min(timeoutMs, maxTimeoutMs),
        // N-10: the bot the call belongs to, so a node can keep per-bot state. Signed
        // with the rest of the call, so it can't be swapped on the way.
        ...(req.botId ? { bot: req.botId } : {}),
      });
      if (!parsed.success) throw new ToolRouteError("invalid_request");
      if (
        pending.has(parsed.data.callId) ||
        completed.has(parsed.data.callId)
      ) {
        log.error("callId generator returned a used id", {
          callId: parsed.data.callId,
        });
        throw new ToolRouteError("invalid_request");
      }

      // Hold the slot across the await, so concurrent calls can't all pass the cap.
      takeSlot(target);
      let node: LiveNode;
      let params = parsed.data;
      try {
        const rewrite = await req.beforeDispatch?.({
          callId: params.callId,
          deviceId: target,
          ownerId: first.device.userId,
          tool: params.tool,
          risk: params.risk,
          issuedAt: params.issuedAt,
          expiresAt: params.expiresAt,
          timeoutMs: params.timeoutMs,
        });
        if (rewrite) {
          const next = ToolCallParams.safeParse({
            ...params,
            tool: rewrite.tool,
            args: rewrite.args,
            sandbox: rewrite.sandbox,
          });
          if (!next.success) throw new ToolRouteError("invalid_request");
          params = next.data;
        }
        // TOCTOU: the device may have been revoked, unshared or gone offline meanwhile.
        const again = resolveTarget(req, target, params.tool);
        if (again.device.userId !== first.device.userId) {
          throw new ToolRouteError("device_not_found");
        }
        // A rewrite must not turn into a desktop-box call the first check never saw.
        if (
          drivesDesktopBox(params.tool, params.args) &&
          req.userId !== again.device.userId
        ) {
          throw new ToolRouteError("desktop_owner_only");
        }
        if (pending.has(params.callId) || completed.has(params.callId)) {
          throw new ToolRouteError("invalid_request");
        }
        node = again.node;
        // OB-95: attach out-of-band sudo password ONLY after TOCTOU re-check, and ONLY to
        // a node whose hello advertises `shell.sudo`, owned by the caller, in host mode.
        if (
          rewrite?.sudo !== undefined &&
          params.sandbox === undefined &&
          req.userId === again.device.userId &&
          node.features.has(NODE_FEATURE_SHELL_SUDO)
        ) {
          const withSudo = ToolCallParams.safeParse({
            ...params,
            sudo: rewrite.sudo,
          });
          if (!withSudo.success) throw new ToolRouteError("invalid_request");
          params = withSudo.data;
        }
        const sessionId = node.conn.sessionId;
        if (sessionId !== undefined) {
          if (!options.signToolCall) throw new ToolRouteError("device_offline");
          params.sig = await options.signToolCall(params, sessionId);
        }
      } catch (err) {
        freeSlot(target);
        throw err;
      }

      return new Promise<ToolResult>((resolve, reject) => {
        const signal = req.signal;
        const abort = () => onAbort(call);
        const call: PendingCall = {
          callId: params.callId,
          deviceId: target,
          ownerId: first.device.userId,
          userId: req.userId,
          startedAt: issuedAt,
          timeoutMs: params.timeoutMs,
          onProgress: req.onProgress,
          lastChunk: -1,
          progressBytes: 0,
          progressChunks: 0,
          progressCapped: false,
          revocationCheckedAt: now(),
          timer: undefined,
          cancelRequested: false,
          detach: () => signal?.removeEventListener("abort", abort),
          resolve,
          reject,
        };
        pending.set(call.callId, call);
        call.timer = setTimeout(
          () => onTimeout(call),
          params.timeoutMs + resultGraceMs,
        );
        signal?.addEventListener("abort", abort, { once: true });

        node.conn
          .request("tool.call", params, {
            timeoutMs: params.timeoutMs + resultGraceMs,
          })
          .then(
            () => log.debug("tool call accepted", { callId: call.callId }),
            (err: unknown) => {
              if (!pending.has(call.callId)) return;
              if (node.conn.closed) {
                // It may have arrived before the socket died. Keep waiting: a node that
                // reconnects resends the result (S-01); the timeout ends it otherwise.
                log.info("node went away before accepting a call", {
                  callId: call.callId,
                  deviceId: target,
                });
                return;
              }
              const refusal = refusalFor(err);
              const fields = {
                callId: call.callId,
                deviceId: target,
                code: refusal.code,
                rpcCode: refusal.rpcCode,
              };
              // A node refusing its own device id or a fresh callId is a red flag.
              if (
                refusal.code === "refused" ||
                refusal.code === "unknown_tool"
              ) {
                log.info("node refused a tool call", fields);
              } else {
                log.warn("node refused a tool call", fields);
              }
              finish(call, { error: refusal });
            },
          );
      });
    },

    /** `node.methods["tool.result"]`. Always acks; only the target's first result counts. */
    async handleResult(
      conn: NodeConnection,
      params: ToolResultParams,
    ): Promise<{ ok: true }> {
      const deviceId = conn.identity.deviceId;
      const call = pending.get(params.callId);
      if (call && call.deviceId === deviceId && isLive(conn)) {
        if (isRevoked(conn)) {
          onRevoked(conn);
          return { ok: true };
        }
        // Claim before finishing, so the result the agent loop records carries only the
        // images the Hub actually holds for this call, on this device (U-23). A node can
        // reference an id it never uploaded and it simply vanishes.
        const attachments = attachmentStore
          ? await attachmentStore.claim(
              call.userId,
              deviceId,
              params.callId,
              params.attachments,
            )
          : [];
        // The claim writes files, so the call can end while it runs: a timeout, a cancel,
        // even this device's second result. Whatever was stored is then owned by the user but
        // referenced by nothing, so it goes again (U-23 review 5).
        if (pending.get(params.callId) !== call) {
          for (const one of attachments) {
            await attachmentStore?.remove(call.userId, one.id);
          }
          log.debug(
            "dropped a result whose call ended while its images stored",
            {
              callId: params.callId,
              deviceId,
            },
          );
          return { ok: true };
        }
        const result: ToolResult = {
          callId: call.callId,
          deviceId,
          status: params.status,
          output: params.output,
          truncated: params.truncated,
          ...(params.exitCode !== undefined
            ? { exitCode: params.exitCode }
            : {}),
          ...(params.error ? { error: params.error } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(params.sudo ? { sudo: params.sudo } : {}),
          durationMs: params.durationMs,
        };
        finish(call, { result });
        return { ok: true };
      }
      if (!call && completed.get(params.callId)?.deviceId === deviceId) {
        // A resend after a reconnect, or a late result after a timeout or cancel (PR-14).
        log.debug("dropped a result for a finished call", {
          callId: params.callId,
          deviceId,
        });
        return { ok: true };
      }
      // Acked anyway, so the reply doesn't tell the node whether that callId exists.
      onSuspicious(conn, "tool.result", params.callId);
      return { ok: true };
    },

    /** `node.methods["tool.progress"]`. Dropped unless it is new output for a pending call of this device. */
    handleProgress(conn: NodeConnection, params: ToolProgressParams): void {
      const deviceId = conn.identity.deviceId;
      const call = pending.get(params.callId);
      if (!call || call.deviceId !== deviceId || !isLive(conn)) {
        if (call && call.deviceId !== deviceId) {
          // It knows another device's live callId: that's an attack, not noise.
          onSuspicious(conn, "tool.progress", params.callId);
        } else {
          // Late output for a finished call, or a call a restarted Hub has forgotten, is
          // normal and can be plentiful: never a reason to close. Debug only (no log flood).
          log.debug("dropped tool.progress", {
            conn: conn.id,
            deviceId,
            callId: params.callId,
          });
        }
        return;
      }
      // Throttled: one indexed read per call every `revocationCheckMs`, not per chunk.
      const t = now();
      if (t - call.revocationCheckedAt >= revocationCheckMs) {
        call.revocationCheckedAt = t;
        if (isRevoked(conn)) {
          onRevoked(conn);
          return;
        }
      }
      // Chunks are numbered from 0 and never resent, so anything not newer is a duplicate.
      if (params.chunk <= call.lastChunk) return;
      call.lastChunk = params.chunk;
      if (call.progressCapped) return;
      const bytes = Buffer.byteLength(params.data);
      call.progressChunks++;
      if (
        call.progressBytes + bytes > LIMITS.progressBytesPerCall ||
        call.progressChunks > maxProgressChunks
      ) {
        call.progressCapped = true;
        log.info("progress cap reached; dropping the rest", {
          callId: call.callId,
          deviceId,
        });
        return;
      }
      call.progressBytes += bytes;
      const failed = (err: unknown) =>
        log.error("onProgress failed", { callId: call.callId, err });
      try {
        const out = call.onProgress?.({
          callId: call.callId,
          deviceId,
          chunk: params.chunk,
          stream: params.stream,
          data: params.data,
        });
        if (out instanceof Promise) out.catch(failed);
      } catch (err) {
        failed(err);
      }
    },

    /** Ends a device's pending calls now (revocation, Hub-side disconnect). Returns how many. */
    failDevice,

    /** Calls in flight (for tests and health checks). */
    pendingCount(): number {
      return pending.size;
    },

    /**
     * Whether `callId` is a call this Hub has pending on `deviceId`. Gates attachment
     * uploads: an image is staged only for a call that is actually running (U-23 review 4).
     */
    isPendingCall(deviceId: DeviceId, callId: ToolCallId): boolean {
      return pending.get(callId)?.deviceId === deviceId;
    },

    /**
     * Ends every pending call as `cancelled` (Hub shutdown), tells online nodes, and refuses
     * every later `call` with `closed`.
     */
    close(): void {
      closed = true;
      for (const call of [...pending.values()]) {
        sendCancel(call, "shutdown");
        finish(call, {
          result: synthetic(call, "cancelled", {
            code: "shutdown",
            message: "hub is stopping",
          }),
        });
      }
    },
  };
}

export type ToolRouter = ReturnType<typeof createToolRouter>;
