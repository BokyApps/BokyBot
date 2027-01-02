import {
  type Attachment,
  type BotId,
  CONFINABLE_TOOLS,
  type DeviceId,
  ErrorCode,
  type ErrorInfo,
  isToolAllowedByDeviceShare,
  LIMITS,
  NODE_FEATURE_SHELL_SUDO,
  newId,
  type Risk,
  RpcError,
  SANDBOX_LINKED_TOOLS,
  type ToolCallId,
  ToolCallParams,
  type ToolCallSandbox,
  type ToolProgressParams,
  type ToolResultParams,
  type ToolResultStatus,
  type UserId,
} from "@bokybot/protocol";
import { insideFolder } from "../agent/sandbox.ts";
import { isPrivilegedDiagnostics } from "../approvals/privileged.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import {
  type InheritedDeviceScope,
  inheritedDevice,
} from "../bots/inherited-devices.ts";
import { CLOSE, type NodeConnection } from "../connection.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { DisconnectReason, LiveNode, NodeRegistry } from "./registry.ts";

export type ToolRewrite = DispatchRewrite;

export interface ToolCallRequest {
  userId: UserId;
  deviceId?: DeviceId | undefined;
  defaultDeviceId?: DeviceId | undefined;
  allowedDevices: "all" | readonly DeviceId[];
  tool: string;
  args: Record<string, unknown>;
  risk: Risk;
  botId?: BotId | undefined;
  /**
   * Multi-user S3: the Hub-verified devices this call may reach only because `botId` is a
   * bot shared with `userId` that inherits them from its owner. Calls to them must run
   * confined (a sandbox rewrite), never with sudo and never on a desktop box.
   */
  inherited?: InheritedDeviceScope | undefined;
  /**
   * Hub-verified Sandbox Runtime Host routing: `deviceId` is the Hub's Sandbox Runtime Host
   * powering a Sandboxed bot's own isolated `(userId, botId)` container without paired
   * device access. Enforced fail-closed: only `CONFINABLE_TOOLS` with `sandbox.isolated === true`,
   * `sandbox.user === userId`, and `sandbox.roots.length === 0` may ever dispatch.
   */
  sandboxHost?: boolean | undefined;
  /** Owner of the Sandbox Runtime Host when `sandboxHost` is true (verified against live node). */
  sandboxHostOwnerId?: UserId | undefined;
  timeoutMs?: number | undefined;
  onProgress?: ((progress: ToolProgress) => void | Promise<void>) | undefined;
  signal?: AbortSignal | undefined;
  callId?: ToolCallId | undefined;
  beforeDispatch?:
    | ((
        call: DispatchInfo,
        // biome-ignore lint/suspicious/noConfusingVoidType: most hooks return nothing (audit only)
      ) => void | DispatchRewrite | Promise<void | DispatchRewrite>)
    | undefined;
}

export interface DispatchRewrite {
  tool: string;
  args: Record<string, unknown>;
  sandbox?: ToolCallSandbox | undefined;
  sudo?: { secret: string } | undefined;
}

export interface DispatchInfo {
  callId: ToolCallId;
  deviceId: DeviceId;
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
  data: string;
}

export interface ToolResult {
  callId: ToolCallId;
  deviceId: DeviceId;
  status: ToolResultStatus;
  output: string;
  truncated: boolean;
  exitCode?: number;
  error?: ErrorInfo;
  durationMs: number;
  attachments?: Attachment[];
  sudo?: ToolResultParams["sudo"];
}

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
  | "path_outside_sandbox"
  | "path_read_only"
  | "invalid_path"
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
  path_outside_sandbox: "path: outside this bot's folders",
  path_read_only: "path: this bot may only read that folder",
  invalid_path: "path: empty or invalid",
  desktop_owner_only:
    "only the device's owner can use its desktop box; use the browser without desktop",
  sudo_password_dropped:
    "this run's sudo password was forgotten; ask the user for it again before running sudo here",
  cancelled: "cancelled before it was sent",
  closed: "the router is shut down",
};

const drivesDesktopBox = (tool: string, args: unknown): boolean =>
  tool === "desktop" ||
  (tool === "browser" &&
    typeof args === "object" &&
    args !== null &&
    (args as { desktop?: unknown }).desktop === true);

export class ToolRouteError extends Error {
  constructor(
    readonly code: ToolRouteErrorCode,
    readonly rpcCode?: number,
    message?: string,
  ) {
    super(message ?? ROUTE_MESSAGES[code]);
    this.name = "ToolRouteError";
  }
}

export interface ToolRouterOptions {
  devices: DevicesRepo;
  signToolCall?: (call: ToolCallParams, sessionId: string) => Promise<string>;
  logger?: Logger;
  now?: () => number;
  newCallId?: () => ToolCallId;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  startDeadlineMs?: number;
  resultGraceMs?: number;
  cancelGraceMs?: number;
  maxConcurrentPerDevice?: number;
  maxProgressChunks?: number;
  completedRetentionMs?: number;
  maxCompleted?: number;
  maxSuspiciousPerConnection?: number;
  revocationCheckMs?: number;
  attachments?: AttachmentStore;
}

interface PendingCall {
  callId: ToolCallId;
  deviceId: DeviceId;
  ownerId: UserId;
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

const CANCEL_TIMEOUT_MS = 5_000;
const LOGGED_SUSPICIOUS = 3;
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

const posInt = (v: number | undefined, fb: number) =>
  v !== undefined && Number.isSafeInteger(v) && v > 0 ? v : fb;

export function createToolRouter(
  registry: NodeRegistry,
  options: ToolRouterOptions,
) {
  const { devices } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const newCallId = options.newCallId ?? (() => newId("toolCall"));
  const defaultTimeoutMs = posInt(
    options.defaultTimeoutMs,
    DEFAULT_TOOL_TIMEOUT_MS,
  );
  const maxTimeoutMs = Math.min(
    posInt(options.maxTimeoutMs, 30 * 60_000),
    24 * 60 * 60_000,
  );
  const startDeadlineMs = posInt(options.startDeadlineMs, 30_000);
  const resultGraceMs = posInt(options.resultGraceMs, 2_000);
  const cancelGraceMs = posInt(options.cancelGraceMs, 1_000);
  const maxConcurrent = posInt(options.maxConcurrentPerDevice, 16);
  const maxProgressChunks = posInt(options.maxProgressChunks, 131_072);
  const retentionMs = posInt(options.completedRetentionMs, 10 * 60_000);
  const maxCompleted = posInt(options.maxCompleted, 10_000);
  const maxSuspicious = posInt(options.maxSuspiciousPerConnection, 64);
  const revocationCheckMs = posInt(options.revocationCheckMs, 250);
  const attachmentStore = options.attachments;

  const pending = new Map<ToolCallId, PendingCall>();
  const completed = new Map<ToolCallId, { deviceId: DeviceId; at: number }>();
  const perDevice = new Map<DeviceId, number>();
  const suspicious = new WeakMap<NodeConnection, number>();
  let closed = false;

  const takeSlot = (id: DeviceId) =>
    perDevice.set(id, (perDevice.get(id) ?? 0) + 1);
  const freeSlot = (id: DeviceId) => {
    const left = (perDevice.get(id) ?? 1) - 1;
    if (left > 0) perDevice.set(id, left);
    else perDevice.delete(id);
  };

  const remember = (callId: ToolCallId, deviceId: DeviceId) => {
    const at = now();
    completed.delete(callId);
    completed.set(callId, { deviceId, at });
    for (const [id, entry] of completed) {
      if (completed.size <= maxCompleted && at - entry.at <= retentionMs) break;
      completed.delete(id);
    }
  };

  const finish = (
    call: PendingCall,
    outcome: { result: ToolResult } | { error: unknown },
  ): boolean => {
    if (pending.get(call.callId) !== call) return false;
    pending.delete(call.callId);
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

  const sendCancel = (
    call: PendingCall,
    reason: "timeout" | "run_cancelled" | "shutdown",
  ) => {
    registry
      .get(call.deviceId)
      ?.conn.request(
        "tool.cancel",
        { callId: call.callId, reason },
        { timeoutMs: CANCEL_TIMEOUT_MS },
      )
      .catch((err: unknown) =>
        log.debug("tool.cancel failed", { callId: call.callId, err }),
      );
  };

  const onTimeout = (call: PendingCall) => {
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

  const onAbort = (call: PendingCall) => {
    if (!pending.has(call.callId) || call.cancelRequested) return;
    call.cancelRequested = true;
    sendCancel(call, "run_cancelled");
    clearTimeout(call.timer);
    call.timer = setTimeout(
      () => finish(call, { result: synthetic(call, "cancelled") }),
      cancelGraceMs,
    );
  };

  const refusalFor = (err: unknown): ToolRouteError => {
    if (!(err instanceof RpcError)) return new ToolRouteError("refused");
    const map: Record<number, ToolRouteErrorCode> = {
      [ErrorCode.UnknownTool]: "unknown_tool",
      [ErrorCode.WrongDevice]: "wrong_device",
      [ErrorCode.Conflict]: "conflict",
    };
    return new ToolRouteError(map[err.code] ?? "refused", err.code);
  };

  const isLive = (conn: NodeConnection) =>
    registry.get(conn.identity.deviceId)?.conn === conn;
  const isRevoked = (conn: NodeConnection) => {
    const row = devices.get(conn.identity.userId, conn.identity.deviceId);
    return !row || row.revokedAt !== undefined;
  };

  const failDevice = (deviceId: DeviceId, reason: DisconnectReason): number => {
    let ended = 0;
    const msg =
      reason === "revoked"
        ? "the device was revoked"
        : "the device was disconnected";
    for (const call of [...pending.values()]) {
      if (
        call.deviceId === deviceId &&
        finish(call, {
          result: synthetic(call, "error", {
            code: `device_${reason}`,
            message: msg,
          }),
        })
      ) {
        ended++;
      }
    }
    if (ended > 0) log.info("ended a device's calls", { deviceId, reason });
    return ended;
  };

  const onRevoked = (conn: NodeConnection) => {
    log.warn("dropped output from a revoked device", {
      conn: conn.id,
      deviceId: conn.identity.deviceId,
    });
    failDevice(conn.identity.deviceId, "revoked");
    registry.disconnect(conn.identity.deviceId, "revoked");
  };

  const onSuspicious = (
    conn: NodeConnection,
    what: "tool.result" | "tool.progress",
    callId: ToolCallId,
  ) => {
    const count = (suspicious.get(conn) ?? 0) + 1;
    suspicious.set(conn, count);
    if (count <= LOGGED_SUSPICIOUS) {
      log.warn(`dropped a ${what} for a call this device never received`, {
        conn: conn.id,
        deviceId: conn.identity.deviceId,
        callId,
        count,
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

  const resolveTarget = (
    req: ToolCallRequest,
    target: DeviceId,
    tool = req.tool,
    args = req.args,
    sandbox?: ToolCallSandbox,
  ) => {
    if (closed) throw new ToolRouteError("closed");
    if (req.signal?.aborted) throw new ToolRouteError("cancelled");
    if (req.sandboxHost === true) {
      if (!SANDBOX_LINKED_TOOLS.has(tool)) {
        throw new ToolRouteError("sandbox_confined");
      }
      const ownerId = req.sandboxHostOwnerId;
      const device =
        ownerId !== undefined ? devices.get(ownerId, target) : null;
      if (!device || device.revokedAt !== undefined) {
        throw new ToolRouteError("device_not_found");
      }
      const node = registry.get(target);
      if (!node) throw new ToolRouteError("device_offline");
      if (node.userId !== device.userId) {
        log.warn("live sandbox host node's owner doesn't match the device", {
          deviceId: target,
          conn: node.conn.id,
        });
        throw new ToolRouteError("device_not_found");
      }
      if (!node.tools.has(tool)) throw new ToolRouteError("unknown_tool");
      return { device, node, inherited: false, sandboxHost: true };
    }
    if (req.allowedDevices !== "all" && !req.allowedDevices.includes(target))
      throw new ToolRouteError("device_not_found");
    const accessible = devices.getAccessible(req.userId, target);
    const inherited =
      accessible === null &&
      req.inherited !== undefined &&
      req.botId !== undefined &&
      req.inherited.botId === req.botId
        ? inheritedDevice(devices, req.userId, req.inherited, target)
        : null;
    const device = accessible ?? inherited;
    if (!device) throw new ToolRouteError("device_not_found");
    const node = registry.get(target);
    if (!node) throw new ToolRouteError("device_offline");
    if (node.userId !== device.userId) {
      log.warn("live node's owner doesn't match the device", {
        deviceId: target,
        conn: node.conn.id,
      });
      throw new ToolRouteError("device_not_found");
    }
    if (!(tool.startsWith("mcp_") ? node.mcp.has(tool) : node.tools.has(tool)))
      throw new ToolRouteError("unknown_tool");
    const isConfinedUserSandbox =
      sandbox !== undefined &&
      sandbox.isolated === true &&
      sandbox.user === req.userId;
    if (
      drivesDesktopBox(tool, args) &&
      req.userId !== device.userId &&
      !isConfinedUserSandbox &&
      !(req.beforeDispatch !== undefined && sandbox === undefined)
    )
      throw new ToolRouteError("desktop_owner_only");
    return { device, node, inherited: inherited !== null, sandboxHost: false };
  };

  const parseParams = (raw: unknown) => {
    const res = ToolCallParams.safeParse(raw);
    if (!res.success) throw new ToolRouteError("invalid_request");
    return res.data;
  };

  return {
    async call(req: ToolCallRequest): Promise<ToolResult> {
      const timeoutMs = req.timeoutMs ?? defaultTimeoutMs;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
        throw new ToolRouteError("invalid_request");
      const target = req.deviceId ?? req.defaultDeviceId;
      if (target === undefined)
        throw new ToolRouteError(closed ? "closed" : "no_device");
      const first = resolveTarget(req, target);
      if ((perDevice.get(target) ?? 0) >= maxConcurrent)
        throw new ToolRouteError("busy");

      const issuedAt = now();
      let params = parseParams({
        callId: req.callId ?? newCallId(),
        deviceId: target,
        tool: req.tool,
        args: req.args,
        risk: req.risk,
        issuedAt,
        expiresAt: issuedAt + startDeadlineMs,
        timeoutMs: Math.min(timeoutMs, maxTimeoutMs),
        ...(req.botId ? { bot: req.botId } : {}),
      });
      if (pending.has(params.callId) || completed.has(params.callId)) {
        log.error("callId generator returned a used id", {
          callId: params.callId,
        });
        throw new ToolRouteError("invalid_request");
      }

      takeSlot(target);
      let node: LiveNode;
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
        if (rewrite)
          params = parseParams({
            ...params,
            tool: rewrite.tool,
            args: rewrite.args,
            sandbox: rewrite.sandbox,
          });
        const again = resolveTarget(
          req,
          target,
          params.tool,
          params.args,
          params.sandbox,
        );
        if (again.device.userId !== first.device.userId)
          throw new ToolRouteError("device_not_found");
        // Hard fail-closed gate for Sandbox Runtime Host calls: MUST be a confinable tool
        // with signed `isolated: true`, caller-matched `user`, and zero host folder mounts.
        if (req.sandboxHost === true) {
          if (
            !CONFINABLE_TOOLS.has(params.tool) ||
            params.sandbox === undefined ||
            params.sandbox.isolated !== true ||
            params.sandbox.user !== req.userId ||
            params.sandbox.roots.length > 0
          ) {
            throw new ToolRouteError("sandbox_confined");
          }
        }
        if (
          drivesDesktopBox(params.tool, params.args) &&
          req.userId !== again.device.userId &&
          (params.sandbox === undefined ||
            params.sandbox.isolated !== true ||
            params.sandbox.user !== req.userId)
        )
          throw new ToolRouteError("desktop_owner_only");
        // S3: an inherited device is only ever reached inside the shared bot's sandbox.
        if (
          (first.inherited || again.inherited) &&
          params.sandbox === undefined
        )
          throw new ToolRouteError("sandbox_confined");
        // Multi-user direct device share ceiling (fail-closed defense-in-depth).
        if (
          req.sandboxHost !== true &&
          !first.inherited &&
          !again.inherited &&
          req.userId !== again.device.userId
        ) {
          const share = devices.getShare(target, req.userId);
          if (!share) throw new ToolRouteError("device_not_found");
          if (
            !isToolAllowedByDeviceShare(req.tool, share) ||
            !isToolAllowedByDeviceShare(params.tool, share)
          ) {
            throw new ToolRouteError(
              "sandbox_confined",
              undefined,
              share.level === "read_only"
                ? "this shared device is read-only"
                : "this tool is not allowed on a folder-scoped shared device",
            );
          }
          if (
            share.level === "read_only" &&
            (req.risk !== "read" ||
              isPrivilegedDiagnostics({ tool: req.tool, args: req.args }))
          ) {
            throw new ToolRouteError(
              "path_read_only",
              undefined,
              "this shared device is read-only",
            );
          }
          if (
            rewrite?.sudo !== undefined &&
            (share.level === "read_only" || share.scope === "folders")
          ) {
            throw new ToolRouteError("sandbox_confined");
          }
          if (share.scope === "folders") {
            const allowedFolders = share.allowedFolders ?? [];
            if (
              params.sandbox === undefined ||
              params.sandbox.strictRoots !== true ||
              params.sandbox.roots.length === 0 ||
              params.sandbox.roots.some(
                (r) =>
                  (share.level === "read_only" && !r.ro) ||
                  !allowedFolders.some((f) => insideFolder(f, r.path)),
              )
            ) {
              throw new ToolRouteError(
                "sandbox_confined",
                undefined,
                "this shared device is restricted to specific folders",
              );
            }
          }
        }
        if (pending.has(params.callId) || completed.has(params.callId))
          throw new ToolRouteError("invalid_request");
        node = again.node;
        if (
          rewrite?.sudo !== undefined &&
          params.sandbox === undefined &&
          req.userId === again.device.userId &&
          node.features.has(NODE_FEATURE_SHELL_SUDO)
        ) {
          params = parseParams({ ...params, sudo: rewrite.sudo });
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
              if (node.conn.closed)
                return void log.info("node went away before accepting a call", {
                  callId: call.callId,
                  deviceId: target,
                });
              const refusal = refusalFor(err);
              const fields = {
                callId: call.callId,
                deviceId: target,
                code: refusal.code,
                rpcCode: refusal.rpcCode,
              };
              if (refusal.code === "refused" || refusal.code === "unknown_tool")
                log.info("node refused a tool call", fields);
              else log.warn("node refused a tool call", fields);
              finish(call, { error: refusal });
            },
          );
      });
    },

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
        const attachments = attachmentStore
          ? await attachmentStore.claim(
              call.userId,
              deviceId,
              params.callId,
              params.attachments,
            )
          : [];
        if (pending.get(call.callId) !== call) {
          for (const one of attachments)
            await attachmentStore?.remove(call.userId, one.id);
          log.debug(
            "dropped a result whose call ended while its images stored",
            { callId: params.callId, deviceId },
          );
          return { ok: true };
        }
        finish(call, {
          result: {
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
          },
        });
        return { ok: true };
      }
      if (!call && completed.get(params.callId)?.deviceId === deviceId) {
        log.debug("dropped a result for a finished call", {
          callId: params.callId,
          deviceId,
        });
        return { ok: true };
      }
      onSuspicious(conn, "tool.result", params.callId);
      return { ok: true };
    },

    handleProgress(conn: NodeConnection, params: ToolProgressParams): void {
      const deviceId = conn.identity.deviceId;
      const call = pending.get(params.callId);
      if (!call || call.deviceId !== deviceId || !isLive(conn)) {
        if (call && call.deviceId !== deviceId)
          onSuspicious(conn, "tool.progress", params.callId);
        else
          log.debug("dropped tool.progress", {
            conn: conn.id,
            deviceId,
            callId: params.callId,
          });
        return;
      }
      const t = now();
      if (t - call.revocationCheckedAt >= revocationCheckMs) {
        call.revocationCheckedAt = t;
        if (isRevoked(conn)) {
          onRevoked(conn);
          return;
        }
      }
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
        return void log.info("progress cap reached; dropping the rest", {
          callId: call.callId,
          deviceId,
        });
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

    failDevice,
    pendingCount: () => pending.size,
    isPendingCall: (deviceId: DeviceId, callId: ToolCallId) =>
      pending.get(callId)?.deviceId === deviceId,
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
