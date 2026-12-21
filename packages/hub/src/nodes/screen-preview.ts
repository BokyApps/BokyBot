/**
 * Demand-driven ephemeral live screen preview broker (Node -> Hub -> Owner UI).
 *
 * Security invariants:
 * - Only the device OWNER may watch (`device.userId === conn.identity.userId`).
 *   Non-owners receive `NotFound` (no existence oracle).
 * - Requires an active `screen_session` grant (`hasActiveScreenSession`) OR an active
 *   in-flight screen tool call (`beginScreenCall`) for `(userId, deviceId, conversationId)`.
 * - Never persists frames to SQLite, events, or attachments.
 * - Immediately stops streaming (`screen.preview.stop`) on `screen_session` end, run end,
 *   device disconnect, last viewer close, or `stopped_override` / `stopped_error`.
 * - Drop-oldest backpressure: if `viewer.notify` returns `false`, the viewer is removed.
 */
import { randomUUID } from "node:crypto";
import {
  type ConversationId,
  type DeviceId,
  ErrorCode,
  NODE_FEATURE_SCREEN_PREVIEW,
  RpcError,
  type ScreenPreviewClientFrame,
  type ScreenPreviewStopReason,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import type { NodeRegistry } from "./registry.ts";

export interface ScreenPreviewDeps {
  storage: Pick<Storage, "devices">;
  registry: Pick<NodeRegistry, "get">;
  hasActiveScreenSession: (
    userId: UserId,
    deviceId: DeviceId,
    conversationId: ConversationId,
  ) => number | null;
  logger: Logger;
  now?: () => number;
}

interface PreviewSession {
  sessionId: string;
  key: string;
  userId: UserId;
  deviceId: DeviceId;
  conversationId: ConversationId;
  viewers: Set<ClientConnection>;
  lastSeq: number;
  stopped: boolean;
}

const MAX_FPS = 2;
const MAX_WIDTH = 960;
const MAX_BYTES = 262_144;
const STOP_TIMEOUT_MS = 2_000;

function sessionKey(
  userId: UserId,
  deviceId: DeviceId,
  conversationId: ConversationId,
): string {
  return `${userId}:${deviceId}:${conversationId}`;
}

export function createScreenPreview(deps: ScreenPreviewDeps) {
  const now = deps.now ?? Date.now;
  const byKey = new Map<string, PreviewSession>();
  const bySessionId = new Map<string, PreviewSession>();
  const activeScreenCalls = new Map<string, number>();

  const hasActiveScreenCall = (
    userId: UserId,
    deviceId: DeviceId,
    conversationId: ConversationId,
  ): boolean =>
    (activeScreenCalls.get(sessionKey(userId, deviceId, conversationId)) ?? 0) >
    0;

  const stopNodeStream = (
    deviceId: DeviceId,
    sessionId: string,
    reason: ScreenPreviewStopReason,
  ): void => {
    const node = deps.registry.get(deviceId);
    if (!node) return;
    void node.conn
      .request(
        "screen.preview.stop",
        { sessionId, reason },
        { timeoutMs: STOP_TIMEOUT_MS },
      )
      .catch(() => {
        // Node may already be offline or stopped; never throw on cleanup.
      });
  };

  const teardownSession = (
    session: PreviewSession,
    reason: ScreenPreviewStopReason,
    notifyViewers = true,
  ): void => {
    if (session.stopped) return;
    session.stopped = true;
    byKey.delete(session.key);
    bySessionId.delete(session.sessionId);
    if (notifyViewers) {
      const frame: ScreenPreviewClientFrame = {
        deviceId: session.deviceId,
        conversationId: session.conversationId,
        seq: session.lastSeq + 1,
        ts: now(),
        status: "ended",
      };
      for (const viewer of session.viewers) {
        try {
          viewer.notify("screen.preview.frame", frame);
        } catch {
          // Viewer already closed.
        }
      }
    }
    session.viewers.clear();
    stopNodeStream(session.deviceId, session.sessionId, reason);
  };

  const handler: ConnectionHandler = {
    node: {
      methods: {
        "screen.preview.frame": (conn, params) => {
          const session = bySessionId.get(params.sessionId);
          if (
            !session ||
            session.stopped ||
            session.deviceId !== conn.identity.deviceId ||
            params.seq <= session.lastSeq
          ) {
            return;
          }
          session.lastSeq = params.seq;
          const out: ScreenPreviewClientFrame = {
            deviceId: session.deviceId,
            conversationId: session.conversationId,
            seq: params.seq,
            ts: params.ts,
            status: params.status,
            ...(params.status === "frame"
              ? {
                  mediaType: params.mediaType,
                  data: params.data,
                  width: params.width,
                  height: params.height,
                }
              : {}),
          };
          for (const viewer of [...session.viewers]) {
            if (!viewer.notify("screen.preview.frame", out)) {
              session.viewers.delete(viewer);
            }
          }
          if (
            params.status === "stopped_override" ||
            params.status === "stopped_error"
          ) {
            teardownSession(session, "revoked", false);
          } else if (session.viewers.size === 0) {
            teardownSession(session, "unwatched", false);
          }
        },
      },
    },
    client: {
      methods: {
        "screen.preview.watch": async (conn, params) => {
          const userId = conn.identity.userId;
          const device = deps.storage.devices.get(userId, params.deviceId);
          // Strict owner check: shared users receive NotFound (no existence oracle).
          if (
            !device ||
            device.userId !== userId ||
            device.revokedAt !== undefined
          ) {
            throw new RpcError(ErrorCode.NotFound, "device not found");
          }

          const expiresAt = deps.hasActiveScreenSession(
            userId,
            params.deviceId,
            params.conversationId,
          );
          const inCall = hasActiveScreenCall(
            userId,
            params.deviceId,
            params.conversationId,
          );
          if (expiresAt === null && !inCall) {
            return { ok: false, expiresAt: null };
          }

          const node = deps.registry.get(params.deviceId);
          if (!node || !node.features.has(NODE_FEATURE_SCREEN_PREVIEW)) {
            return { ok: false, expiresAt };
          }

          const key = sessionKey(
            userId,
            params.deviceId,
            params.conversationId,
          );
          const existing = byKey.get(key);
          if (existing && !existing.stopped) {
            existing.viewers.add(conn);
            return { ok: true, expiresAt };
          }

          const session: PreviewSession = {
            sessionId: `sp_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
            key,
            userId,
            deviceId: params.deviceId,
            conversationId: params.conversationId,
            viewers: new Set([conn]),
            lastSeq: -1,
            stopped: false,
          };
          byKey.set(key, session);
          bySessionId.set(session.sessionId, session);

          try {
            const reply = await node.conn.request(
              "screen.preview.start",
              {
                sessionId: session.sessionId,
                maxFps: MAX_FPS,
                maxWidth: MAX_WIDTH,
                maxBytes: MAX_BYTES,
              },
              { timeoutMs: 3_000 },
            );
            if (!reply.ok || session.stopped || session.viewers.size === 0) {
              if (!session.stopped) {
                teardownSession(session, "unwatched", false);
              }
              return { ok: false, expiresAt };
            }
            return { ok: true, expiresAt };
          } catch (e) {
            deps.logger.debug("screen preview start failed", {
              deviceId: params.deviceId,
              error: e instanceof Error ? e.name : typeof e,
            });
            teardownSession(session, "unwatched", false);
            return { ok: false, expiresAt };
          }
        },
        "screen.preview.unwatch": (conn, params) => {
          const key = sessionKey(
            conn.identity.userId,
            params.deviceId,
            params.conversationId,
          );
          const session = byKey.get(key);
          if (session) {
            session.viewers.delete(conn);
            if (session.viewers.size === 0) {
              teardownSession(session, "unwatched", false);
            }
          }
          return { ok: true as const };
        },
      },
      onClose: (conn) => {
        for (const session of [...bySessionId.values()]) {
          if (!session.viewers.delete(conn)) continue;
          if (session.viewers.size === 0) {
            teardownSession(session, "unwatched", false);
          }
        }
      },
    },
  };

  return {
    handler,
    beginScreenCall(
      userId: UserId,
      deviceId: DeviceId,
      conversationId: ConversationId,
    ): () => void {
      const key = sessionKey(userId, deviceId, conversationId);
      activeScreenCalls.set(key, (activeScreenCalls.get(key) ?? 0) + 1);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const next = (activeScreenCalls.get(key) ?? 1) - 1;
        if (next <= 0) activeScreenCalls.delete(key);
        else activeScreenCalls.set(key, next);
      };
    },
    endScreenSession(
      userId: UserId,
      deviceId: DeviceId,
      conversationId: ConversationId,
    ): void {
      const session = byKey.get(sessionKey(userId, deviceId, conversationId));
      if (session) teardownSession(session, "session_ended", true);
    },
    runEnded(userId: UserId, conversationId: ConversationId): void {
      for (const session of [...bySessionId.values()]) {
        if (
          session.userId !== userId ||
          session.conversationId !== conversationId
        ) {
          continue;
        }
        const stillGranted = deps.hasActiveScreenSession(
          userId,
          session.deviceId,
          conversationId,
        );
        if (stillGranted === null) {
          teardownSession(session, "run_ended", true);
        }
      }
    },
    deviceGone(deviceId: DeviceId): void {
      for (const session of [...bySessionId.values()]) {
        if (session.deviceId === deviceId) {
          teardownSession(session, "revoked", true);
        }
      }
    },
    activeSessionCount: () => bySessionId.size,
  };
}

export type ScreenPreviewService = ReturnType<typeof createScreenPreview>;
