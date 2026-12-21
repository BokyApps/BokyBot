import { expect, test } from "bun:test";
import {
  type ConversationId,
  type DeviceId,
  ErrorCode,
  NODE_FEATURE_SCREEN_PREVIEW,
  type ScreenPreviewClientFrame,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createScreenPreview } from "./screen-preview.ts";

function fakeClient(userId: UserId, notifyOk = true) {
  const frames: ScreenPreviewClientFrame[] = [];
  const conn = {
    identity: { userId, sessionId: "s1" },
    notify: (_method: string, params: ScreenPreviewClientFrame) => {
      if (!notifyOk) return false;
      frames.push(params);
      return true;
    },
  } as unknown as ClientConnection;
  return { conn, frames };
}

test("enforces owner check, active screen_session, feature flag, ephemeral forwarding, and instant stop", async () => {
  const ownerId = "usr_owner" as UserId;
  const otherId = "usr_other" as UserId;
  const deviceId = "dev_laptop1" as DeviceId;
  const conversationId = "cnv_chat1" as ConversationId;
  let sessionExpiresAt: number | null = 999_999;
  const nodeRequests: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];
  let features = new Set<string>([NODE_FEATURE_SCREEN_PREVIEW]);

  const preview = createScreenPreview({
    storage: {
      devices: {
        get: (uid: UserId, did: DeviceId) =>
          uid === ownerId && did === deviceId
            ? ({ id: deviceId, userId: ownerId } as never)
            : null,
      } as never,
    },
    registry: {
      get: (did: DeviceId) =>
        did === deviceId
          ? ({
              features,
              conn: {
                request: async (
                  method: string,
                  params: Record<string, unknown>,
                ) => {
                  nodeRequests.push({ method, params });
                  return { ok: true };
                },
              },
            } as never)
          : undefined,
    },
    hasActiveScreenSession: (uid, did, cid) =>
      uid === ownerId && did === deviceId && cid === conversationId
        ? sessionExpiresAt
        : null,
    logger: silentLogger,
    now: () => 1000,
  });

  // Non-owner receives NotFound (no existence oracle).
  const intruder = fakeClient(otherId);
  const clientMethods = preview.handler.client?.methods;
  if (!clientMethods) throw new Error("missing client methods");
  const watch = clientMethods["screen.preview.watch"] as (
    conn: ClientConnection,
    params: { deviceId: DeviceId; conversationId: ConversationId },
  ) => Promise<{ ok: boolean; expiresAt: number | null }>;
  await expect(
    watch(intruder.conn, { deviceId, conversationId }),
  ).rejects.toMatchObject({
    code: ErrorCode.NotFound,
  });

  // Missing active screen_session refuses streaming.
  const owner = fakeClient(ownerId);
  sessionExpiresAt = null;
  expect(await watch(owner.conn, { deviceId, conversationId })).toEqual({
    ok: false,
    expiresAt: null,
  });

  // Missing node feature returns ok: false without calling node.
  sessionExpiresAt = 999_999;
  features = new Set();
  expect(await watch(owner.conn, { deviceId, conversationId })).toEqual({
    ok: false,
    expiresAt: 999_999,
  });
  expect(nodeRequests).toHaveLength(0);

  // Valid owner + session + feature starts preview.
  features = new Set([NODE_FEATURE_SCREEN_PREVIEW]);
  expect(await watch(owner.conn, { deviceId, conversationId })).toEqual({
    ok: true,
    expiresAt: 999_999,
  });
  expect(nodeRequests[0]?.method).toBe("screen.preview.start");
  const sessionId = nodeRequests[0]!.params.sessionId as string;

  // Frame from matching device forwards ephemerally; stale seq is dropped.
  const nodeMethods = preview.handler.node?.methods;
  if (!nodeMethods) throw new Error("missing node methods");
  const onFrame = nodeMethods["screen.preview.frame"] as (
    conn: unknown,
    params: Record<string, unknown>,
  ) => void;
  onFrame(
    { identity: { deviceId } },
    {
      sessionId,
      seq: 1,
      ts: 1001,
      status: "frame",
      mediaType: "image/png",
      data: "aGVsbG8=",
      width: 640,
      height: 360,
    },
  );
  onFrame(
    { identity: { deviceId } },
    {
      sessionId,
      seq: 1,
      ts: 1002,
      status: "frame",
      mediaType: "image/png",
      data: "aGVsbG8=",
      width: 640,
      height: 360,
    },
  );
  expect(owner.frames).toHaveLength(1);
  expect(owner.frames[0]?.status).toBe("frame");

  // Ending screen session stops streaming immediately and sends ended status.
  preview.endScreenSession(ownerId, deviceId, conversationId);
  expect(preview.activeSessionCount()).toBe(0);
  expect(owner.frames.at(-1)?.status).toBe("ended");
  expect(nodeRequests.at(-1)?.method).toBe("screen.preview.stop");
  expect(nodeRequests.at(-1)?.params.reason).toBe("session_ended");
});

test("stops stream when stopped_override arrives or when active screen call is only authorization", async () => {
  const ownerId = "usr_owner" as UserId;
  const deviceId = "dev_laptop2" as DeviceId;
  const conversationId = "cnv_chat2" as ConversationId;
  const nodeRequests: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];

  const preview = createScreenPreview({
    storage: {
      devices: {
        get: () => ({ id: deviceId, userId: ownerId }) as never,
      } as never,
    },
    registry: {
      get: () =>
        ({
          features: new Set([NODE_FEATURE_SCREEN_PREVIEW]),
          conn: {
            request: async (
              method: string,
              params: Record<string, unknown>,
            ) => {
              nodeRequests.push({ method, params });
              return { ok: true };
            },
          },
        }) as never,
    },
    hasActiveScreenSession: () => null,
    logger: silentLogger,
    now: () => 2000,
  });

  const endCall = preview.beginScreenCall(ownerId, deviceId, conversationId);
  const owner = fakeClient(ownerId);
  const clientMethods = preview.handler.client?.methods;
  if (!clientMethods) throw new Error("missing client methods");
  const watch = clientMethods["screen.preview.watch"] as (
    conn: ClientConnection,
    params: { deviceId: DeviceId; conversationId: ConversationId },
  ) => Promise<{ ok: boolean; expiresAt: number | null }>;
  expect(await watch(owner.conn, { deviceId, conversationId })).toEqual({
    ok: true,
    expiresAt: null,
  });
  const sessionId = nodeRequests[0]!.params.sessionId as string;

  const nodeMethods = preview.handler.node?.methods;
  if (!nodeMethods) throw new Error("missing node methods");
  const onFrame = nodeMethods["screen.preview.frame"] as (
    conn: unknown,
    params: Record<string, unknown>,
  ) => void;
  onFrame(
    { identity: { deviceId } },
    { sessionId, seq: 2, ts: 2001, status: "stopped_override" },
  );
  expect(owner.frames.at(-1)?.status).toBe("stopped_override");
  expect(preview.activeSessionCount()).toBe(0);
  endCall();
});

test("re-checks authorization on every frame, tears down on natural expiry, and handles slow viewers cleanly", async () => {
  const ownerId = "usr_owner" as UserId;
  const deviceId = "dev_laptop3" as DeviceId;
  const conversationId = "cnv_chat3" as ConversationId;
  let nowMs = 1_000;
  let sessionExpiresAt: number | null = 1_040;
  const nodeRequests: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];

  const preview = createScreenPreview({
    storage: {
      devices: {
        get: () => ({ id: deviceId, userId: ownerId }) as never,
      } as never,
    },
    registry: {
      get: () =>
        ({
          features: new Set([NODE_FEATURE_SCREEN_PREVIEW]),
          conn: {
            request: async (
              method: string,
              params: Record<string, unknown>,
            ) => {
              nodeRequests.push({ method, params });
              return { ok: true };
            },
          },
        }) as never,
    },
    hasActiveScreenSession: () =>
      sessionExpiresAt !== null && sessionExpiresAt > nowMs
        ? sessionExpiresAt
        : null,
    logger: silentLogger,
    now: () => nowMs,
    leaseRenewMs: 0,
  });

  const clientMethods = preview.handler.client?.methods;
  const nodeMethods = preview.handler.node?.methods;
  if (!clientMethods || !nodeMethods) throw new Error("missing methods");
  const watch = clientMethods["screen.preview.watch"] as (
    conn: ClientConnection,
    params: { deviceId: DeviceId; conversationId: ConversationId },
  ) => Promise<{ ok: boolean; expiresAt: number | null }>;
  const onFrame = nodeMethods["screen.preview.frame"] as (
    conn: unknown,
    params: Record<string, unknown>,
  ) => void;

  // 1) Natural expiry timer tears down session when expiresAt passes.
  const viewer1 = fakeClient(ownerId);
  expect(await watch(viewer1.conn, { deviceId, conversationId })).toEqual({
    ok: true,
    expiresAt: 1_040,
  });
  nowMs = 1_050;
  await Bun.sleep(60);
  expect(preview.activeSessionCount()).toBe(0);
  expect(viewer1.frames.at(-1)?.status).toBe("ended");
  expect(nodeRequests.at(-1)?.method).toBe("screen.preview.stop");

  // 2) Frame handler re-checks authorization and tears down immediately if revoked mid-stream.
  nowMs = 2_000;
  sessionExpiresAt = 20_000;
  const viewer2 = fakeClient(ownerId);
  expect(await watch(viewer2.conn, { deviceId, conversationId })).toEqual({
    ok: true,
    expiresAt: 20_000,
  });
  const sid2 = nodeRequests.at(-1)!.params.sessionId as string;
  sessionExpiresAt = null;
  onFrame(
    { identity: { deviceId } },
    {
      sessionId: sid2,
      seq: 1,
      ts: 2_001,
      status: "frame",
      mediaType: "image/png",
      data: "aGVsbG8=",
      width: 640,
      height: 360,
    },
  );
  expect(preview.activeSessionCount()).toBe(0);
  expect(viewer2.frames.at(-1)?.status).toBe("ended");
  expect(nodeRequests.at(-1)?.method).toBe("screen.preview.stop");

  // 3) Slow viewer gets drop-oldest tolerance then clean ended notification on persistent failure.
  nowMs = 3_000;
  sessionExpiresAt = 30_000;
  let notifyCalls = 0;
  const slowFrames: ScreenPreviewClientFrame[] = [];
  const slowConn = {
    identity: { userId: ownerId, sessionId: "s-slow" },
    notify: (_method: string, params: ScreenPreviewClientFrame) => {
      notifyCalls++;
      if (params.status === "ended") {
        slowFrames.push(params);
        return true;
      }
      return false;
    },
  } as unknown as ClientConnection;
  expect(await watch(slowConn, { deviceId, conversationId })).toEqual({
    ok: true,
    expiresAt: 30_000,
  });
  const sid3 = nodeRequests.at(-1)!.params.sessionId as string;
  for (let seq = 1; seq <= 3; seq++) {
    onFrame(
      { identity: { deviceId } },
      {
        sessionId: sid3,
        seq,
        ts: 3_000 + seq,
        status: "frame",
        mediaType: "image/png",
        data: "aGVsbG8=",
        width: 640,
        height: 360,
      },
    );
  }
  expect(notifyCalls).toBe(4); // 3 failed frames + 1 ended notification
  expect(slowFrames.at(-1)?.status).toBe("ended");
  expect(preview.activeSessionCount()).toBe(0);
});
