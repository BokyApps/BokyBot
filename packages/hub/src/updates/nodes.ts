import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ClientToHub,
  type Device,
  DeviceId,
  type DeviceUpdateErrorCode,
  type DeviceUpdateStage,
  type DeviceUpdateUnsupportedReason,
  type DeviceUpdateView,
  ErrorCode,
  NODE_FEATURE_SELF_UPDATE,
  type NodeToHub,
  type NodeUpdateId,
  type NodeUpdateTarget,
  newNonce,
  nodeUpdateSigningInput,
  RpcError,
  type UserId,
  UserId as UserIdSchema,
} from "@bokybot/protocol";
import { z } from "zod";
import type { ClientConnection, NodeConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { NodeCatalog } from "../install/catalog.ts";
import { type Logger, silentLogger } from "../log.ts";
import type { LiveNode, NodeRegistry } from "../nodes/registry.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { NewEvent } from "../storage/events.ts";
import type { Storage } from "../storage/repos.ts";
import { commitsMatch, readSafeJson, sanitizeUpdateText } from "./service.ts";

export const PUSH_TIMEOUT_MS = 180_000;
export const RESTART_TIMEOUT_MS = 90_000;
const SIGNED_FOR_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const QUEUE_FILE = "node-queue.json";
const MAX_QUEUE_BYTES = 256 * 1024;
const PROGRESS_STEP = 10;

const ACTIVE: ReadonlySet<DeviceUpdateStage> = new Set([
  "pushing",
  "downloading",
  "verifying",
  "installing",
  "restarting",
]);

const QueueFile = z.object({
  v: z.literal(1),
  entries: z
    .array(
      z.object({
        deviceId: DeviceId,
        userId: UserIdSchema,
        queuedAt: z.number().int().nonnegative(),
      }),
    )
    .max(1000),
});

interface UpdateState {
  userId: UserId;
  stage: DeviceUpdateStage;
  changedAt: number;
  updateId?: NodeUpdateId;
  progressPct?: number;
  publishedPct?: number;
  errorCode?: DeviceUpdateErrorCode;
  queuedAt?: number;
  targetSha?: string;
  timer?: ReturnType<typeof setTimeout>;
}

export interface NodeUpdatesOptions {
  devices: DevicesRepo;
  registry: NodeRegistry;
  catalog: NodeCatalog;
  hubDeviceId: () => DeviceId | undefined;
  sign: (input: Uint8Array) => Promise<string>;
  events: { publish(userId: UserId, event: NewEvent): unknown };
  audit?: Pick<Storage["audit"], "open" | "close"> | undefined;
  dataDir: string;
  logger?: Logger | undefined;
  now?: (() => number) | undefined;
  pushTimeoutMs?: number | undefined;
  restartTimeoutMs?: number | undefined;
  requestTimeoutMs?: number | undefined;
}

export function createNodeUpdates(options: NodeUpdatesOptions) {
  const { devices, registry, catalog } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const pushTimeoutMs = options.pushTimeoutMs ?? PUSH_TIMEOUT_MS;
  const restartTimeoutMs = options.restartTimeoutMs ?? RESTART_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const updatesDir = join(options.dataDir, "updates");
  const queuePath = join(updatesDir, QUEUE_FILE);
  const states = new Map<DeviceId, UpdateState>();
  let closed = false;

  const liveFor = (device: Device): LiveNode | undefined => {
    const node = registry.get(device.id);
    return node?.userId === device.userId ? node : undefined;
  };

  const current = (userId: UserId, deviceId: DeviceId): Device | undefined => {
    const device = devices.get(userId, deviceId);
    return device?.userId === userId && device.revokedAt === undefined
      ? device
      : undefined;
  };

  const ownDevice = (userId: UserId, deviceId: DeviceId): Device => {
    const d = current(userId, deviceId);
    if (!d) throw new RpcError(ErrorCode.NotFound, "no such device");
    return d;
  };

  const ownedList = (userId: UserId) =>
    devices
      .list(userId)
      .filter((d) => d.revokedAt === undefined && d.userId === userId);

  const outdated = (
    info: NonNullable<Device["info"]>,
    target: NodeUpdateTarget,
    meta: { version: string; commit: string },
  ): boolean => {
    if (info.nodeBinarySha256 && target.sha256)
      return info.nodeBinarySha256 !== target.sha256;
    if (info.nodeVersion === "0.0.0") return true;
    if (info.nodeCommit && meta.commit)
      return !commitsMatch(info.nodeCommit, meta.commit);
    return !(meta.version !== "dev" && info.nodeVersion === meta.version);
  };

  const assess = async (device: Device, live: LiveNode | undefined) => {
    const info = device.info;
    const hubManaged = device.id === options.hubDeviceId();
    const mobile =
      device.kind === "mobile" || info?.os === "android" || info?.os === "ios";
    const [target, meta] = await Promise.all([
      info ? catalog.targetFor(info.os, info.arch) : Promise.resolve(undefined),
      catalog.releaseMeta(),
    ]);
    const available = target?.available === true;
    const updateAvailable =
      !hubManaged &&
      !mobile &&
      info !== undefined &&
      target !== undefined &&
      available &&
      outdated(info, target, meta);

    let reason: DeviceUpdateUnsupportedReason | undefined;
    const self = info?.selfUpdate;
    if (hubManaged) reason = "hub_managed";
    else if (mobile) reason = "mobile_app";
    else if (!info) reason = "offline_unknown";
    else if (!device.publicKey || (live && !live.conn.sessionId))
      reason = "not_joined";
    else if (!available) reason = "no_binary";
    else if ((live && !live.features.has(NODE_FEATURE_SELF_UPDATE)) || !self)
      reason = "node_too_old";
    else if (self.reason === "not_compiled" || self.reason === "unsupported_os")
      reason = self.reason;
    else if (!self.writable || self.reason === "not_writable")
      reason = "not_writable";
    else if (!self.supported) reason = "unsupported_os";
    return { target, updateAvailable, reason };
  };

  const view = async (device: Device): Promise<DeviceUpdateView> => {
    const live = liveFor(device);
    const a = await assess(device, live);
    const s = states.get(device.id);
    const info = device.info;
    return {
      deviceId: device.id,
      online: live !== undefined,
      nodeVersion: info?.nodeVersion ?? null,
      nodeCommit: info?.nodeCommit ?? null,
      targetName: a.target?.available ? a.target.name : null,
      updateAvailable: a.updateAvailable,
      pushSupported: a.reason === undefined,
      ...(a.reason ? { unsupportedReason: a.reason } : {}),
      stage: s?.stage ?? "idle",
      ...(s?.progressPct !== undefined ? { progressPct: s.progressPct } : {}),
      ...(s?.errorCode ? { errorCode: s.errorCode } : {}),
      ...(s?.updateId ? { updateId: s.updateId } : {}),
      ...(s?.queuedAt !== undefined ? { queuedAt: s.queuedAt } : {}),
      ...(s ? { changedAt: s.changedAt } : {}),
    };
  };

  const publish = async (userId: UserId, deviceId: DeviceId): Promise<void> => {
    if (closed) return;
    const device = current(userId, deviceId);
    if (!device) return;
    try {
      const data = { device: await view(device) };
      if (!closed && current(userId, deviceId)) {
        options.events.publish(userId, {
          ts: now(),
          type: "device.update",
          data,
        });
      }
    } catch (err) {
      log.error("device update event failed", { deviceId, err });
    }
  };

  const clearTimer = (s?: UpdateState) => {
    if (s?.timer) {
      clearTimeout(s.timer);
      delete s.timer;
    }
  };

  const setStage = (
    deviceId: DeviceId,
    userId: UserId,
    stage: DeviceUpdateStage,
    patch: Partial<UpdateState> = {},
  ): UpdateState => {
    clearTimer(states.get(deviceId));
    const next: UpdateState = { userId, stage, changedAt: now(), ...patch };
    states.set(deviceId, next);
    return next;
  };

  const fail = (deviceId: DeviceId, errorCode: DeviceUpdateErrorCode): void => {
    const s = states.get(deviceId);
    if (!s) return;
    setStage(deviceId, s.userId, "failed", {
      errorCode,
      ...(s.updateId ? { updateId: s.updateId } : {}),
    });
    void publish(s.userId, deviceId);
  };

  const arm = (
    deviceId: DeviceId,
    state: UpdateState,
    ms: number,
    code: DeviceUpdateErrorCode,
  ): void => {
    clearTimer(state);
    const { updateId } = state;
    state.timer = setTimeout(() => {
      const live = states.get(deviceId);
      if (!live || live.updateId !== updateId || !ACTIVE.has(live.stage))
        return;
      log.warn("a node update timed out", { deviceId, code });
      fail(deviceId, code);
    }, ms);
    state.timer.unref?.();
  };

  // Synchronous atomic update prevents races across concurrent reconnects/cancels.
  const changeQueue = (deviceId: DeviceId, next?: UpdateState) => {
    const prev = states.get(deviceId);
    if (next) states.set(deviceId, next);
    else states.delete(deviceId);
    const tmp = join(updatesDir, `${QUEUE_FILE}.tmp.${randomUUID()}`);
    try {
      const entries = [...states.entries()]
        .filter(([, s]) => s.stage === "queued")
        .map(([id, s]) => ({
          deviceId: id,
          userId: s.userId,
          queuedAt: s.queuedAt ?? s.changedAt,
        }));
      const data = JSON.stringify(QueueFile.parse({ v: 1, entries }));
      if (Buffer.byteLength(data) > MAX_QUEUE_BYTES)
        throw new Error("queue full");
      mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
      renameSync(tmp, queuePath);
    } catch (err) {
      if (prev) states.set(deviceId, prev);
      else states.delete(deviceId);
      try {
        rmSync(tmp, { force: true });
      } catch {}
      log.error("couldn't save the node update queue", { err });
      throw new RpcError(
        ErrorCode.Internal,
        "couldn't save the node update queue",
      );
    }
  };

  const errorCodeFor = (err: unknown): DeviceUpdateErrorCode => {
    if (!(err instanceof RpcError)) return "rejected";
    if (err.code === ErrorCode.PermissionDenied) return "not_writable";
    return err.code === ErrorCode.Conflict ? "busy" : "rejected";
  };

  const dispatch = async (
    device: Device,
    live: LiveNode,
    target: NodeUpdateTarget,
  ): Promise<void> => {
    const { sessionId } = live.conn;
    const { sha256 } = target;
    if (!sessionId || !sha256)
      throw new RpcError(
        ErrorCode.Conflict,
        "this device can't take a remote update",
      );
    const meta = await catalog.releaseMeta();
    const updateId = `nup_${randomUUID().replaceAll("-", "")}` as NodeUpdateId;
    const unsigned = {
      updateId,
      deviceId: device.id,
      targetName: target.name,
      sha256,
      version: meta.version,
      commit: meta.commit,
      nonce: newNonce(),
      expiresAt: now() + SIGNED_FOR_MS,
    };
    if (
      closed ||
      !current(device.userId, device.id) ||
      liveFor(device) !== live
    ) {
      throw new RpcError(ErrorCode.Conflict, "device disconnected");
    }
    if (states.get(device.id)?.stage === "queued") changeQueue(device.id);
    const state = setStage(device.id, device.userId, "pushing", {
      updateId,
      targetSha: sha256,
    });
    arm(device.id, state, pushTimeoutMs, "timeout");
    if (options.audit) {
      try {
        const id = options.audit.open({
          userId: device.userId,
          ts: now(),
          kind: "node.update.push",
          detail: {
            deviceId: device.id,
            updateId,
            targetName: target.name,
            version: meta.version,
          },
        });
        options.audit.close(device.userId, id, {
          status: "finished",
          closedAt: now(),
        });
      } catch (err) {
        log.error("couldn't audit a node update", { err });
      }
    }
    log.info("pushing a node update", {
      deviceId: device.id,
      updateId,
      targetName: target.name,
    });
    try {
      await publish(device.userId, device.id);
      const sig = await options.sign(
        nodeUpdateSigningInput(unsigned, sessionId),
      );
      if (
        closed ||
        states.get(device.id) !== state ||
        state.stage !== "pushing"
      )
        return;
      if (
        !current(device.userId, device.id) ||
        liveFor(device) !== live ||
        device.id === options.hubDeviceId()
      ) {
        return fail(device.id, "rejected");
      }
      await live.conn.request(
        "node.update",
        { ...unsigned, sig },
        { timeoutMs: requestTimeoutMs },
      );
    } catch (error) {
      if (
        closed ||
        states.get(device.id) !== state ||
        state.stage !== "pushing"
      )
        return;
      log.warn("a node refused an update", {
        deviceId: device.id,
        code: error instanceof RpcError ? error.code : "internal",
      });
      fail(device.id, errorCodeFor(error));
    }
  };

  const push = async (
    userId: UserId,
    deviceId: DeviceId,
    queueIfOffline: boolean,
  ): Promise<DeviceUpdateView> => {
    await loaded;
    const device = ownDevice(userId, deviceId);
    const live = liveFor(device);
    const a = await assess(device, live);
    if (closed || liveFor(device) !== live)
      throw new RpcError(ErrorCode.Conflict, "device connection changed");
    ownDevice(userId, deviceId);
    const state = states.get(deviceId);
    if (state && ACTIVE.has(state.stage))
      throw new RpcError(
        ErrorCode.Conflict,
        "an update is already running on this device",
      );
    if (a.reason !== undefined || !a.target) {
      throw new RpcError(
        ErrorCode.Conflict,
        "this device can't take a remote update",
        { reason: a.reason ?? "no_binary" },
      );
    }
    if (!a.updateAvailable) {
      if (state?.stage === "queued") changeQueue(deviceId);
      return view(device);
    }
    if (live) {
      await dispatch(device, live, a.target);
      return view(device);
    }
    if (!queueIfOffline)
      throw new RpcError(ErrorCode.Conflict, "the device is offline");
    if (state?.stage !== "queued") {
      const at = now();
      changeQueue(device.id, {
        userId: device.userId,
        stage: "queued",
        changedAt: at,
        queuedAt: at,
      });
      void publish(device.userId, device.id);
    }
    return view(device);
  };

  const pushAll = async (userId: UserId, queueIfOffline: boolean) => {
    await loaded;
    const pushed: DeviceId[] = [];
    const queued: DeviceId[] = [];
    const skipped: { deviceId: DeviceId; reason: string }[] = [];
    const owned = ownedList(userId);
    await Promise.all(
      owned.map(async (device) => {
        const deviceId = device.id;
        try {
          const v = await view(device);
          if (v.stage === "queued" || ACTIVE.has(v.stage))
            skipped.push({ deviceId, reason: "in_progress" });
          else if (v.unsupportedReason)
            skipped.push({ deviceId, reason: v.unsupportedReason });
          else if (!v.updateAvailable)
            skipped.push({ deviceId, reason: "up_to_date" });
          else if (!v.online && !queueIfOffline)
            skipped.push({ deviceId, reason: "offline" });
          else {
            const res = await push(userId, deviceId, queueIfOffline);
            if (res.stage === "queued") queued.push(deviceId);
            else if (res.stage === "failed")
              skipped.push({ deviceId, reason: res.errorCode ?? "rejected" });
            else pushed.push(deviceId);
          }
        } catch {
          skipped.push({ deviceId, reason: "rejected" });
        }
      }),
    );
    return {
      pushed,
      queued,
      skipped,
      devices: await Promise.all(owned.map(view)),
    };
  };

  const cancel = async (userId: UserId, deviceId: DeviceId) => {
    await loaded;
    const device = ownDevice(userId, deviceId);
    if (states.get(deviceId)?.stage !== "queued")
      return { cancelled: false, device: await view(device) };
    changeQueue(deviceId);
    await publish(userId, deviceId);
    return { cancelled: true, device: await view(device) };
  };

  const status = async (userId: UserId) => {
    await loaded;
    const [meta, targets, deviceViews] = await Promise.all([
      catalog.releaseMeta(),
      catalog.targets(),
      Promise.all(ownedList(userId).map(view)),
    ]);
    return {
      hubVersion: catalog.version,
      hubCommit: catalog.commit || null,
      nodeReleaseVersion: meta.version,
      nodeReleaseCommit: meta.commit || null,
      nodeReleaseTag: meta.tag,
      source: meta.source,
      targets,
      devices: deviceViews,
    };
  };

  const onLive = async (node: LiveNode, device: Device): Promise<void> => {
    await loaded;
    if (
      closed ||
      liveFor(device) !== node ||
      !current(device.userId, device.id)
    )
      return;
    const state = states.get(device.id);
    if (!state || state.userId !== device.userId) return;
    if (state.stage === "restarting") {
      const meta = await catalog.releaseMeta();
      const reported = device.info?.nodeBinarySha256;
      const updated = reported
        ? reported === state.targetSha
        : !!device.info?.nodeCommit &&
          commitsMatch(device.info.nodeCommit, meta.commit || catalog.commit);
      if (updated) {
        log.info("a node came back updated", { deviceId: device.id });
        setStage(device.id, device.userId, "updated", {
          ...(state.updateId ? { updateId: state.updateId } : {}),
        });
        await publish(device.userId, device.id);
      } else {
        log.warn("a node came back with its old binary", {
          deviceId: device.id,
        });
        fail(device.id, "still_old");
      }
      return;
    }
    if (state.stage !== "queued") return;
    const a = await assess(device, node);
    if (
      closed ||
      states.get(device.id) !== state ||
      liveFor(device) !== node ||
      !current(device.userId, device.id)
    )
      return;
    if (a.target?.available && !a.updateAvailable && !a.reason) {
      changeQueue(device.id);
      setStage(device.id, device.userId, "updated");
      return publish(device.userId, device.id);
    }
    if (a.reason !== undefined || !a.target) {
      changeQueue(device.id);
      setStage(device.id, device.userId, "failed", {
        errorCode: "unsupported",
      });
      return publish(device.userId, device.id);
    }
    try {
      await dispatch(device, node, a.target);
    } catch (err) {
      log.warn("a queued node update couldn't be sent", {
        deviceId: device.id,
        err,
      });
      if (states.get(device.id)?.stage !== "queued")
        fail(device.id, "rejected");
    }
  };

  const unsubscribe = registry.onLive((node, device) => {
    void onLive(node, device).catch((err: unknown) =>
      log.error("node update reconnect handling failed", {
        deviceId: device.id,
        err,
      }),
    );
  });

  const loaded: Promise<void> = (async () => {
    const parsed = QueueFile.safeParse(
      await readSafeJson(queuePath, MAX_QUEUE_BYTES),
    );
    if (closed || !parsed.success) return;
    for (const entry of parsed.data.entries) {
      if (
        current(entry.userId, entry.deviceId) &&
        !states.has(entry.deviceId)
      ) {
        states.set(entry.deviceId, {
          userId: entry.userId,
          stage: "queued",
          queuedAt: entry.queuedAt,
          changedAt: entry.queuedAt,
        });
      }
    }
  })().then(() => {
    for (const [deviceId, state] of [...states]) {
      if (state.stage !== "queued") continue;
      const device = current(state.userId, deviceId);
      const live = device ? liveFor(device) : undefined;
      if (device && live) void onLive(live, device).catch(() => {});
    }
  });

  const progress: NonNullable<
    PeerHandler<typeof NodeToHub, NodeConnection>["methods"]
  >["node.update.progress"] = (conn, params) => {
    const deviceId = conn.identity.deviceId;
    const live = registry.get(deviceId);
    const state = states.get(deviceId);
    if (
      closed ||
      live?.conn !== conn ||
      state?.userId !== live.userId ||
      state.updateId !== params.updateId ||
      !ACTIVE.has(state.stage)
    ) {
      throw new RpcError(ErrorCode.NotFound, "no such update");
    }
    const message = sanitizeUpdateText(params.message, 200);
    if (params.stage === "failed") {
      log.warn("a node update failed on the node", {
        deviceId,
        code: params.errorCode ?? "internal",
        ...(message ? { message } : {}),
      });
      fail(deviceId, params.errorCode ?? "internal");
      return { ok: true as const };
    }
    if (message) log.info("node update progress", { deviceId, message });
    if (state.stage !== params.stage) {
      const stages = Array.from(ACTIVE);
      if (stages.indexOf(params.stage) < stages.indexOf(state.stage))
        throw new RpcError(ErrorCode.Conflict, "update stage already passed");
      state.stage = params.stage;
      state.changedAt = now();
      delete state.progressPct;
      delete state.publishedPct;
      if (params.progressPct !== undefined)
        state.progressPct = state.publishedPct = params.progressPct;
      if (params.stage === "restarting")
        arm(deviceId, state, restartTimeoutMs, "restart_timeout");
      void publish(state.userId, deviceId);
      return { ok: true as const };
    }
    if (params.progressPct !== undefined) {
      state.progressPct = params.progressPct;
      if (
        state.publishedPct === undefined ||
        params.progressPct - state.publishedPct >= PROGRESS_STEP
      ) {
        state.publishedPct = params.progressPct;
        void publish(state.userId, deviceId);
      }
    }
    return { ok: true as const };
  };

  return {
    handler: {
      client: {
        methods: {
          "device.update.status": (conn) => status(conn.identity.userId),
          "device.update.push": async (conn, p) => ({
            device: await push(
              conn.identity.userId,
              p.deviceId,
              p.queueIfOffline === true,
            ),
          }),
          "device.update.pushAll": (conn, p) =>
            pushAll(conn.identity.userId, p.queueIfOffline === true),
          "device.update.cancel": (conn, p) =>
            cancel(conn.identity.userId, p.deviceId),
        },
      } satisfies PeerHandler<typeof ClientToHub, ClientConnection>,
      node: { methods: { "node.update.progress": progress } },
    },
    ready: loaded,
    status,
    push,
    pushAll,
    cancel,
    close(): void {
      closed = true;
      unsubscribe();
      for (const s of states.values()) clearTimer(s);
    },
  };
}

export type NodeUpdatesService = ReturnType<typeof createNodeUpdates>;
