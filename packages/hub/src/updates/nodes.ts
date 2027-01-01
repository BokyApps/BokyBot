import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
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
import type {
  DevicePendingUpdate,
  DevicePendingUpdatesRepo,
} from "../storage/device-pending-updates.ts";
import type { DevicesRepo } from "../storage/devices.ts";
import type { NewEvent } from "../storage/events.ts";
import type { Storage } from "../storage/repos.ts";
import { commitsMatch, readSafeJson, sanitizeUpdateText } from "./service.ts";

export const PUSH_TIMEOUT_MS = 180_000;
export const RESTART_TIMEOUT_MS = 90_000;
export const MAX_AUTO_UPDATE_ATTEMPTS = 2;
export const AUTO_UPDATE_RETRY_COOLDOWN_MS = 60_000;

const SIGNED_FOR_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const LEGACY_QUEUE_FILE = "node-queue.json";
const MAX_LEGACY_QUEUE_BYTES = 256 * 1024;
const PROGRESS_STEP = 10;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/;

const ACTIVE: ReadonlySet<DeviceUpdateStage> = new Set([
  "pushing",
  "downloading",
  "verifying",
  "installing",
  "restarting",
]);

const NON_RETRYABLE_ERRORS: ReadonlySet<DeviceUpdateErrorCode> = new Set([
  "unsupported",
  "not_writable",
]);

const LegacyQueueFile = z.object({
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
  targetVersion?: string | null;
  attemptCount?: number;
  autoRetryExhausted?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Compares two strict release labels (`v?x.y.z.a` or legacy 3-part `v?x.y.z`, treated as
 * `x.y.z.0`). Returns positive if `a > b`, negative if `a < b`, 0 if equal, or null if
 * either is not a release version.
 */
export function compareSemver(a: string, b: string): number | null {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return null;
  const aParts = [
    BigInt(ma[1] ?? 0),
    BigInt(ma[2] ?? 0),
    BigInt(ma[3] ?? 0),
    BigInt(ma[4] ?? 0),
  ];
  const bParts = [
    BigInt(mb[1] ?? 0),
    BigInt(mb[2] ?? 0),
    BigInt(mb[3] ?? 0),
    BigInt(mb[4] ?? 0),
  ];
  for (let i = 0; i < 4; i += 1) {
    const diff = (aParts[i] ?? 0n) - (bParts[i] ?? 0n);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  return 0;
}

export interface NodeUpdatesOptions {
  devices: DevicesRepo;
  pendingUpdates: DevicePendingUpdatesRepo;
  registry: NodeRegistry;
  catalog: NodeCatalog;
  hubDeviceId: () => DeviceId | undefined;
  sign: (input: Uint8Array) => Promise<string>;
  events: { publish(userId: UserId, event: NewEvent): unknown };
  audit?: Pick<Storage["audit"], "open" | "close"> | undefined;
  dataDir?: string | undefined;
  logger?: Logger | undefined;
  now?: (() => number) | undefined;
  pushTimeoutMs?: number | undefined;
  restartTimeoutMs?: number | undefined;
  requestTimeoutMs?: number | undefined;
  maxAutoAttempts?: number | undefined;
  retryCooldownMs?: number | undefined;
}

export function createNodeUpdates(options: NodeUpdatesOptions) {
  const { devices, pendingUpdates, registry, catalog } = options;
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const pushTimeoutMs = options.pushTimeoutMs ?? PUSH_TIMEOUT_MS;
  const restartTimeoutMs = options.restartTimeoutMs ?? RESTART_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxAutoAttempts = Math.max(
    1,
    options.maxAutoAttempts ?? MAX_AUTO_UPDATE_ATTEMPTS,
  );
  const retryCooldownMs = Math.max(
    0,
    options.retryCooldownMs ?? AUTO_UPDATE_RETRY_COOLDOWN_MS,
  );
  const legacyQueuePath = options.dataDir
    ? join(options.dataDir, "updates", LEGACY_QUEUE_FILE)
    : undefined;
  const states = new Map<DeviceId, UpdateState>();
  const dispatching = new Set<DeviceId>();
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
    if (info.nodeVersion === "0.0.0") return true;
    if (info.nodeVersion && meta.version && meta.version !== "dev") {
      const cmp = compareSemver(info.nodeVersion, meta.version);
      if (cmp !== null) {
        if (cmp > 0) return false;
        if (cmp < 0) return true;
      }
    }
    if (info.nodeBinarySha256 && target.sha256)
      return info.nodeBinarySha256 !== target.sha256;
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
    return { target, meta, updateAvailable, reason };
  };

  const stateFromPending = (pending: DevicePendingUpdate): UpdateState => {
    const exhausted = pending.attemptCount >= maxAutoAttempts;
    if (pending.lastErrorCode !== null) {
      return {
        userId: pending.userId,
        stage: "failed",
        changedAt: pending.updatedAt,
        queuedAt: pending.requestedAt,
        errorCode: pending.lastErrorCode,
        targetVersion: pending.targetVersion,
        attemptCount: pending.attemptCount,
        autoRetryExhausted: exhausted,
      };
    }
    if (exhausted) {
      return {
        userId: pending.userId,
        stage: "failed",
        changedAt: pending.updatedAt,
        queuedAt: pending.requestedAt,
        errorCode: "timeout",
        targetVersion: pending.targetVersion,
        attemptCount: pending.attemptCount,
        autoRetryExhausted: true,
      };
    }
    return {
      userId: pending.userId,
      stage: "queued",
      changedAt: pending.updatedAt,
      queuedAt: pending.requestedAt,
      targetVersion: pending.targetVersion,
      attemptCount: pending.attemptCount,
      autoRetryExhausted: false,
    };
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
      ...(s?.targetVersion !== undefined
        ? { targetVersion: s.targetVersion }
        : {}),
      ...(s?.attemptCount !== undefined && s.attemptCount > 0
        ? { attemptCount: s.attemptCount }
        : {}),
      ...(s?.autoRetryExhausted ? { autoRetryExhausted: true } : {}),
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
    let pending: DevicePendingUpdate | null = null;
    try {
      const existing = pendingUpdates.get(s.userId, deviceId);
      if (existing) {
        const minAttemptCount = NON_RETRYABLE_ERRORS.has(errorCode)
          ? maxAutoAttempts
          : 0;
        pending = pendingUpdates.recordError(
          s.userId,
          deviceId,
          errorCode,
          now(),
          { minAttemptCount },
        );
      }
    } catch (err) {
      log.error("couldn't persist node update failure", { deviceId, err });
    }
    const attempts = pending?.attemptCount ?? s.attemptCount;
    const exhausted =
      pending !== null
        ? pending.attemptCount >= maxAutoAttempts
        : s.autoRetryExhausted;
    setStage(deviceId, s.userId, "failed", {
      errorCode,
      ...(s.updateId ? { updateId: s.updateId } : {}),
      ...(pending
        ? {
            queuedAt: pending.requestedAt,
            targetVersion: pending.targetVersion,
          }
        : s.queuedAt !== undefined
          ? { queuedAt: s.queuedAt }
          : {}),
      ...(attempts !== undefined ? { attemptCount: attempts } : {}),
      ...(exhausted !== undefined ? { autoRetryExhausted: exhausted } : {}),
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

  const errorCodeFor = (err: unknown): DeviceUpdateErrorCode => {
    if (!(err instanceof RpcError)) return "rejected";
    if (err.code === ErrorCode.PermissionDenied) return "not_writable";
    return err.code === ErrorCode.Conflict ? "busy" : "rejected";
  };

  const persistPending = (
    device: Device,
    target: NodeUpdateTarget,
    meta: { version: string; commit: string; tag: string | null },
  ): DevicePendingUpdate => {
    const at = now();
    try {
      return pendingUpdates.upsert({
        userId: device.userId,
        deviceId: device.id,
        targetVersion: meta.version || null,
        targetCommit: meta.commit || null,
        targetSha256: target.sha256 ?? null,
        targetTag: meta.tag ?? null,
        requestedAt: at,
        updatedAt: at,
      });
    } catch (err) {
      log.error("couldn't save the node update queue", {
        deviceId: device.id,
        err,
      });
      throw new RpcError(
        ErrorCode.Internal,
        "couldn't save the node update queue",
      );
    }
  };

  const clearPendingSafe = (userId: UserId, deviceId: DeviceId): boolean => {
    try {
      return pendingUpdates.clear(userId, deviceId);
    } catch (err) {
      log.error("couldn't clear pending node update", { deviceId, err });
      throw new RpcError(
        ErrorCode.Internal,
        "couldn't save the node update queue",
      );
    }
  };

  const dispatch = async (
    device: Device,
    live: LiveNode,
    target: NodeUpdateTarget,
    opts: { pending?: DevicePendingUpdate } = {},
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
    const pending = opts.pending;
    const state = setStage(device.id, device.userId, "pushing", {
      updateId,
      targetSha: sha256,
      ...(pending
        ? {
            queuedAt: pending.requestedAt,
            targetVersion: pending.targetVersion ?? (meta.version || null),
            attemptCount: pending.attemptCount,
            autoRetryExhausted: false,
          }
        : {}),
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
      clearPendingSafe(userId, deviceId);
      if (state?.stage === "queued" || state?.stage === "failed") {
        clearTimer(state);
        states.delete(deviceId);
      }
      return view(device);
    }
    if (live) {
      clearPendingSafe(userId, deviceId);
      await dispatch(device, live, a.target);
      return view(device);
    }
    if (!queueIfOffline)
      throw new RpcError(ErrorCode.Conflict, "the device is offline");
    const persisted = persistPending(device, a.target, a.meta);
    clearTimer(state);
    states.set(device.id, stateFromPending(persisted));
    void publish(device.userId, device.id);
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
          else if (!v.updateAvailable) {
            clearPendingSafe(userId, deviceId);
            skipped.push({ deviceId, reason: "up_to_date" });
          } else if (!v.online && !queueIfOffline)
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
    const state = states.get(deviceId);
    if (state && ACTIVE.has(state.stage))
      return { cancelled: false, device: await view(device) };
    const hadPending = clearPendingSafe(userId, deviceId);
    const wasQueued = state?.stage === "queued";
    if (!hadPending && !wasQueued)
      return { cancelled: false, device: await view(device) };
    clearTimer(state);
    states.delete(deviceId);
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
    if (
      state &&
      state.userId === device.userId &&
      state.stage === "restarting"
    ) {
      const meta = await catalog.releaseMeta();
      const reported = device.info?.nodeBinarySha256;
      const semverAhead =
        device.info?.nodeVersion &&
        meta.version &&
        meta.version !== "dev" &&
        (compareSemver(device.info.nodeVersion, meta.version) ?? -1) > 0;
      const updated =
        semverAhead ||
        (reported
          ? reported === state.targetSha
          : !!device.info?.nodeCommit &&
            commitsMatch(
              device.info.nodeCommit,
              meta.commit || catalog.commit,
            ));
      if (updated) {
        log.info("a node came back updated", { deviceId: device.id });
        try {
          pendingUpdates.clear(device.userId, device.id);
        } catch (err) {
          log.error("couldn't clear completed pending update", {
            deviceId: device.id,
            err,
          });
        }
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

    if (state && ACTIVE.has(state.stage)) return;
    const pending = pendingUpdates.get(device.userId, device.id);
    if (!pending) return;
    if (dispatching.has(device.id)) return;
    dispatching.add(device.id);
    try {
      const a = await assess(device, node);
      if (
        closed ||
        liveFor(device) !== node ||
        !current(device.userId, device.id)
      )
        return;
      const latestPending = pendingUpdates.get(device.userId, device.id);
      if (!latestPending) return;
      const latestState = states.get(device.id);
      if (latestState && ACTIVE.has(latestState.stage)) return;

      if (a.target?.available && !a.updateAvailable && !a.reason) {
        pendingUpdates.clear(device.userId, device.id);
        setStage(device.id, device.userId, "updated");
        await publish(device.userId, device.id);
        return;
      }

      if (a.reason !== undefined || !a.target) {
        const errorCode: DeviceUpdateErrorCode =
          a.reason === "not_writable" ? "not_writable" : "unsupported";
        const recorded = pendingUpdates.recordError(
          device.userId,
          device.id,
          errorCode,
          now(),
          { minAttemptCount: maxAutoAttempts },
        );
        if (recorded) {
          clearTimer(latestState);
          states.set(device.id, stateFromPending(recorded));
        } else {
          setStage(device.id, device.userId, "failed", {
            errorCode,
            autoRetryExhausted: true,
          });
        }
        await publish(device.userId, device.id);
        return;
      }

      if (latestPending.attemptCount >= maxAutoAttempts) {
        const synced = stateFromPending(latestPending);
        if (
          latestState?.stage !== synced.stage ||
          latestState.errorCode !== synced.errorCode ||
          latestState.autoRetryExhausted !== synced.autoRetryExhausted
        ) {
          clearTimer(latestState);
          states.set(device.id, synced);
          await publish(device.userId, device.id);
        }
        return;
      }

      if (
        latestPending.lastAttemptAt !== null &&
        now() - latestPending.lastAttemptAt < retryCooldownMs
      ) {
        log.debug("skipping auto node update during retry cooldown", {
          deviceId: device.id,
          attemptCount: latestPending.attemptCount,
        });
        return;
      }

      const attempted = pendingUpdates.recordAttempt(
        device.userId,
        device.id,
        now(),
      );
      if (!attempted) return;

      try {
        await dispatch(device, node, a.target, { pending: attempted });
      } catch (err) {
        log.warn("a queued node update couldn't be sent", {
          deviceId: device.id,
          err,
        });
        if (!ACTIVE.has(states.get(device.id)?.stage ?? "idle")) {
          const errorCode = errorCodeFor(err);
          const recorded = pendingUpdates.recordError(
            device.userId,
            device.id,
            errorCode,
            now(),
            {
              minAttemptCount: NON_RETRYABLE_ERRORS.has(errorCode)
                ? maxAutoAttempts
                : 0,
            },
          );
          if (recorded) {
            clearTimer(states.get(device.id));
            states.set(device.id, stateFromPending(recorded));
            await publish(device.userId, device.id);
          }
        }
      }
    } finally {
      dispatching.delete(device.id);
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
    if (legacyQueuePath) {
      const parsed = LegacyQueueFile.safeParse(
        await readSafeJson(legacyQueuePath, MAX_LEGACY_QUEUE_BYTES),
      );
      if (!closed && parsed.success) {
        for (const entry of parsed.data.entries) {
          if (
            current(entry.userId, entry.deviceId) &&
            !pendingUpdates.get(entry.userId, entry.deviceId)
          ) {
            try {
              pendingUpdates.upsert({
                userId: entry.userId,
                deviceId: entry.deviceId,
                requestedAt: entry.queuedAt,
                updatedAt: entry.queuedAt,
              });
            } catch (err) {
              log.warn("couldn't migrate legacy queued node update", {
                deviceId: entry.deviceId,
                err,
              });
            }
          }
        }
        try {
          rmSync(legacyQueuePath, { force: true });
        } catch {}
      }
    }
    if (closed) return;
    for (const entry of pendingUpdates.listAll()) {
      if (!current(entry.userId, entry.deviceId)) {
        try {
          pendingUpdates.clear(entry.userId, entry.deviceId);
        } catch {}
        continue;
      }
      if (!states.has(entry.deviceId)) {
        if (
          entry.lastErrorCode === null &&
          entry.attemptCount >= maxAutoAttempts
        ) {
          const marked = pendingUpdates.recordError(
            entry.userId,
            entry.deviceId,
            "timeout",
            now(),
            { minAttemptCount: maxAutoAttempts },
          );
          states.set(entry.deviceId, stateFromPending(marked ?? entry));
        } else {
          states.set(entry.deviceId, stateFromPending(entry));
        }
      }
    }
  })().then(() => {
    if (closed) return;
    for (const [deviceId, state] of [...states]) {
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
