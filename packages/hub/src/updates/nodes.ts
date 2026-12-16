/**
 * NU-01: pushing the Hub's node binary to the devices that run an older one.
 *
 * - Only a device's owner may update it: never a device shared with them, a revoked one,
 *   another user's, the Hub's own device (it updates with the Hub's container) or a phone
 *   (it updates through its app).
 * - Whether a device is outdated comes from what it reported: the running binary's SHA-256
 *   against the digest of the build this Hub serves for its OS and CPU (exact for staging
 *   builds and releases alike). An older node without a digest falls back to its commit or
 *   version, and one that reports neither is outdated whenever the Hub has a build for it.
 * - A push is a `node.update` signed with the Hub key, bound to the node's connection and
 *   naming only the allowlisted build and its digest (see `packages/node/src/self-update.ts`
 *   for what the node checks). The node reports progress; once it says "restarting" the Hub
 *   waits for it to reconnect and checks the binary it comes back with.
 * - An update for an offline device waits in `<dataDir>/updates/node-queue.json` (written
 *   atomically, 0600) and goes out when the device reconnects.
 *
 * Nothing a node says reaches a person as text: views carry fixed codes only (INV-21), and the
 * node's own message goes to the log, cleaned.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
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
import { sanitizeUpdateText } from "./service.ts";

/** From the push until the node says "restarting". A slow link downloads ~85 MB in this. */
export const PUSH_TIMEOUT_MS = 180_000;
/** From "restarting" until the node is back. systemd waits 5 s before a restart. */
export const RESTART_TIMEOUT_MS = 90_000;
/** How long a signed `node.update` is good for. */
const SIGNED_FOR_MS = 60_000;
/** How long the node may take to check a request and answer it. */
const REQUEST_TIMEOUT_MS = 20_000;
const QUEUE_FILE = "node-queue.json";
const MAX_QUEUE_BYTES = 256 * 1024;
const MAX_QUEUED = 1000;
/** A download's progress is published in steps at least this big. */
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
    .max(MAX_QUEUED),
});
type QueueFile = z.infer<typeof QueueFile>;

const SHA_RE = /^[0-9a-f]{7,40}$/i;

function commitsMatch(a: string, b: string): boolean {
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!na || !nb) return false;
  if (!SHA_RE.test(na) || !SHA_RE.test(nb)) return na === nb;
  return na.startsWith(nb) || nb.startsWith(na);
}

interface UpdateState {
  userId: UserId;
  stage: DeviceUpdateStage;
  changedAt: number;
  updateId?: NodeUpdateId;
  progressPct?: number;
  /** The last progress published, so a download is published in steps. */
  publishedPct?: number;
  errorCode?: DeviceUpdateErrorCode;
  queuedAt?: number;
  /** The digest the node was told to install. */
  targetSha?: string;
  timer?: ReturnType<typeof setTimeout>;
}

interface Assessment {
  target: NodeUpdateTarget | undefined;
  updateAvailable: boolean;
  reason: DeviceUpdateUnsupportedReason | undefined;
}

export interface NodeUpdatesOptions {
  devices: DevicesRepo;
  registry: NodeRegistry;
  catalog: NodeCatalog;
  /** The Hub's own device (DF-16): never offered a binary. */
  hubDeviceId: () => DeviceId | undefined;
  /** Signs with the Hub key every node pinned. */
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

  // ── Assessment ────────────────────────────────────────────────────────────────

  /** The live connection that speaks for this device and its owner, if any. */
  const liveFor = (device: Device): LiveNode | undefined => {
    const node = registry.get(device.id);
    return node && node.userId === device.userId ? node : undefined;
  };

  const outdated = (
    info: NonNullable<Device["info"]>,
    target: NodeUpdateTarget,
  ): boolean => {
    if (info.nodeBinarySha256 && target.sha256) {
      return info.nodeBinarySha256 !== target.sha256;
    }
    if (info.nodeVersion === "0.0.0") return true;
    if (info.nodeCommit && catalog.commit) {
      return !commitsMatch(info.nodeCommit, catalog.commit);
    }
    // A node from before build stamping says "0.0.0", and "dev" names no release.
    if (catalog.version !== "dev" && info.nodeVersion === catalog.version) {
      return false;
    }
    return true;
  };

  const assess = async (
    device: Device,
    live: LiveNode | undefined,
  ): Promise<Assessment> => {
    const info = device.info;
    const hubManaged = device.id === options.hubDeviceId();
    const mobile =
      device.kind === "mobile" || info?.os === "android" || info?.os === "ios";
    const target = info
      ? await catalog.targetFor(info.os, info.arch)
      : undefined;
    const available = target?.available === true;
    const updateAvailable =
      !hubManaged &&
      !mobile &&
      info !== undefined &&
      target !== undefined &&
      available &&
      outdated(info, target);

    let reason: DeviceUpdateUnsupportedReason | undefined;
    const self = info?.selfUpdate;
    if (hubManaged) reason = "hub_managed";
    else if (mobile) reason = "mobile_app";
    else if (!info) reason = "offline_unknown";
    else if (!device.publicKey || (live && !live.conn.sessionId))
      reason = "not_joined";
    else if (!available) reason = "no_binary";
    else if (live && !live.features.has(NODE_FEATURE_SELF_UPDATE))
      reason = "node_too_old";
    else if (!self) reason = "node_too_old";
    else if (self.reason === "not_compiled") reason = "not_compiled";
    else if (self.reason === "unsupported_os") reason = "unsupported_os";
    else if (!self.writable || self.reason === "not_writable")
      reason = "not_writable";
    else if (!self.supported) reason = "unsupported_os";
    return { target, updateAvailable, reason };
  };

  const viewOf = (
    device: Device,
    a: Assessment,
    live: LiveNode | undefined,
  ): DeviceUpdateView => {
    const state = states.get(device.id);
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
      stage: state?.stage ?? "idle",
      ...(state?.progressPct !== undefined
        ? { progressPct: state.progressPct }
        : {}),
      ...(state?.errorCode ? { errorCode: state.errorCode } : {}),
      ...(state?.updateId ? { updateId: state.updateId } : {}),
      ...(state?.queuedAt !== undefined ? { queuedAt: state.queuedAt } : {}),
      ...(state ? { changedAt: state.changedAt } : {}),
    };
  };

  const view = async (device: Device): Promise<DeviceUpdateView> => {
    const live = liveFor(device);
    return viewOf(device, await assess(device, live), live);
  };

  /** The caller's own, unrevoked device; anything else reads as missing (INV-04). */
  const ownDevice = (userId: UserId, deviceId: DeviceId): Device => {
    const device = devices.get(userId, deviceId);
    if (!device || device.userId !== userId || device.revokedAt !== undefined) {
      throw new RpcError(ErrorCode.NotFound, "no such device");
    }
    return device;
  };

  /** The device as its owner sees it now, or undefined once it is gone or revoked. */
  const current = (userId: UserId, deviceId: DeviceId): Device | undefined => {
    const device = devices.get(userId, deviceId);
    return device && device.userId === userId && device.revokedAt === undefined
      ? device
      : undefined;
  };

  // ── State, events and the queue ───────────────────────────────────────────────

  const publish = async (userId: UserId, deviceId: DeviceId): Promise<void> => {
    if (closed) return;
    const device = current(userId, deviceId);
    if (!device) return;
    try {
      const data = { device: await view(device) };
      if (closed || !current(userId, deviceId)) return;
      options.events.publish(userId, {
        ts: now(),
        type: "device.update",
        data,
      });
    } catch (err) {
      log.error("device update event failed", { deviceId, err });
    }
  };

  const clearTimer = (state: UpdateState | undefined): void => {
    if (state?.timer) {
      clearTimeout(state.timer);
      delete state.timer;
    }
  };

  const arm = (
    deviceId: DeviceId,
    state: UpdateState,
    ms: number,
    code: DeviceUpdateErrorCode,
  ): void => {
    clearTimer(state);
    const updateId = state.updateId;
    state.timer = setTimeout(() => {
      const live = states.get(deviceId);
      if (!live || live.updateId !== updateId || !ACTIVE.has(live.stage))
        return;
      log.warn("a node update timed out", { deviceId, code });
      fail(deviceId, code);
    }, ms);
    state.timer.unref?.();
  };

  const setStage = (
    deviceId: DeviceId,
    userId: UserId,
    stage: DeviceUpdateStage,
    patch: Partial<UpdateState> = {},
  ): UpdateState => {
    const previous = states.get(deviceId);
    clearTimer(previous);
    const next: UpdateState = {
      userId,
      stage,
      changedAt: now(),
      ...patch,
    };
    states.set(deviceId, next);
    return next;
  };

  const fail = (deviceId: DeviceId, code: DeviceUpdateErrorCode): void => {
    const state = states.get(deviceId);
    if (!state) return;
    setStage(deviceId, state.userId, "failed", {
      errorCode: code,
      ...(state.updateId ? { updateId: state.updateId } : {}),
    });
    void publish(state.userId, deviceId);
  };

  const queueSnapshot = (): QueueFile => ({
    v: 1,
    entries: [...states.entries()]
      .filter(([, s]) => s.stage === "queued")
      .map(([deviceId, s]) => ({
        deviceId,
        userId: s.userId,
        queuedAt: s.queuedAt ?? s.changedAt,
      })),
  });

  // Only queued intent survives a Hub restart. Commit this bounded file and the in-memory
  // change together, without yielding to a reconnect, cancel or another queue mutation.
  const changeQueue = (deviceId: DeviceId, next?: UpdateState) => {
    const previous = states.get(deviceId);
    if (next) states.set(deviceId, next);
    else states.delete(deviceId);
    const tmp = join(updatesDir, `${QUEUE_FILE}.tmp.${randomUUID()}`);
    try {
      const data = JSON.stringify(QueueFile.parse(queueSnapshot()));
      if (Buffer.byteLength(data) > MAX_QUEUE_BYTES)
        throw new Error("queue full");
      mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
      renameSync(tmp, queuePath);
    } catch (err) {
      if (previous) states.set(deviceId, previous);
      else states.delete(deviceId);
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* Best effort. */
      }
      log.error("couldn't save the node update queue", { err });
      throw new RpcError(
        ErrorCode.Internal,
        "couldn't save the node update queue",
      );
    }
  };

  const readQueue = async (): Promise<QueueFile | null> => {
    try {
      const st = await lstat(queuePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_QUEUE_BYTES)
        return null;
      const parsed = QueueFile.safeParse(
        JSON.parse(await readFile(queuePath, "utf8")) as unknown,
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  // ── Pushing ───────────────────────────────────────────────────────────────────

  const errorCodeFor = (error: unknown): DeviceUpdateErrorCode => {
    if (!(error instanceof RpcError)) return "rejected";
    if (error.code === ErrorCode.PermissionDenied) return "not_writable";
    if (error.code === ErrorCode.Conflict) return "busy";
    return "rejected";
  };

  /** Sends one signed `node.update` and waits for the node's answer. */
  const dispatch = async (
    device: Device,
    live: LiveNode,
    target: NodeUpdateTarget,
  ): Promise<void> => {
    const sessionId = live.conn.sessionId;
    const sha256 = target.sha256;
    if (!sessionId || !sha256) {
      throw new RpcError(
        ErrorCode.Conflict,
        "this device can't take a remote update",
      );
    }
    const updateId = `nup_${randomUUID().replaceAll("-", "")}` as NodeUpdateId;
    const unsigned = {
      updateId,
      deviceId: device.id,
      targetName: target.name,
      sha256,
      version: catalog.version,
      commit: catalog.commit,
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
    // Reserve the device before signing, which yields to concurrent RPCs.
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
            version: catalog.version,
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
        fail(device.id, "rejected");
        return;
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

  const enqueue = (device: Device): void => {
    const at = now();
    changeQueue(device.id, {
      userId: device.userId,
      stage: "queued",
      changedAt: at,
      queuedAt: at,
    });
    void publish(device.userId, device.id);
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
    if (state && ACTIVE.has(state.stage)) {
      throw new RpcError(
        ErrorCode.Conflict,
        "an update is already running on this device",
      );
    }
    if (a.reason !== undefined || !a.target) {
      throw new RpcError(
        ErrorCode.Conflict,
        "this device can't take a remote update",
        { reason: a.reason ?? "no_binary" },
      );
    }
    if (!a.updateAvailable) {
      if (state?.stage === "queued") {
        changeQueue(deviceId);
      }
      return view(device);
    }
    if (live) {
      await dispatch(device, live, a.target);
      return view(device);
    }
    if (!queueIfOffline) {
      throw new RpcError(ErrorCode.Conflict, "the device is offline");
    }
    if (state?.stage !== "queued") enqueue(device);
    return view(device);
  };

  const pushAll = async (userId: UserId, queueIfOffline: boolean) => {
    await loaded;
    const pushed: DeviceId[] = [];
    const queued: DeviceId[] = [];
    const skipped: { deviceId: DeviceId; reason: string }[] = [];
    const owned = devices
      .list(userId)
      .filter((d) => d.revokedAt === undefined && d.userId === userId);
    await Promise.all(
      owned.map(async (device) => {
        const deviceId = device.id;
        try {
          const initial = await view(device);
          if (initial.stage === "queued" || ACTIVE.has(initial.stage)) {
            skipped.push({ deviceId, reason: "in_progress" });
          } else if (initial.unsupportedReason) {
            skipped.push({ deviceId, reason: initial.unsupportedReason });
          } else if (!initial.updateAvailable) {
            skipped.push({ deviceId, reason: "up_to_date" });
          } else if (!initial.online && !queueIfOffline) {
            skipped.push({ deviceId, reason: "offline" });
          } else {
            const result = await push(userId, deviceId, queueIfOffline);
            if (result.stage === "queued") queued.push(deviceId);
            else if (result.stage === "failed")
              skipped.push({
                deviceId,
                reason: result.errorCode ?? "rejected",
              });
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
    if (state?.stage !== "queued") {
      return { cancelled: false, device: await view(device) };
    }
    changeQueue(deviceId);
    await publish(userId, deviceId);
    return { cancelled: true, device: await view(device) };
  };

  const status = async (userId: UserId) => {
    await loaded;
    const owned = devices
      .list(userId)
      .filter((d) => d.revokedAt === undefined && d.userId === userId);
    return {
      hubVersion: catalog.version,
      hubCommit: catalog.commit || null,
      targets: await catalog.targets(),
      devices: await Promise.all(owned.map(view)),
    };
  };

  // ── Reconnects ────────────────────────────────────────────────────────────────

  /** A device just went live: finish a restart, or send what was queued for it. */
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
      const reported = device.info?.nodeBinarySha256;
      const updated = reported
        ? reported === state.targetSha
        : !!device.info?.nodeCommit &&
          commitsMatch(device.info.nodeCommit, catalog.commit);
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
      await publish(device.userId, device.id);
      return;
    }
    if (a.reason !== undefined || !a.target) {
      changeQueue(device.id);
      setStage(device.id, device.userId, "failed", {
        errorCode: "unsupported",
      });
      await publish(device.userId, device.id);
      return;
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
    const file = await readQueue();
    if (closed || !file) return;
    for (const entry of file.entries) {
      const device = current(entry.userId, entry.deviceId);
      if (!device || states.has(entry.deviceId)) continue;
      states.set(entry.deviceId, {
        userId: entry.userId,
        stage: "queued",
        queuedAt: entry.queuedAt,
        changedAt: entry.queuedAt,
      });
    }
  })().then(async () => {
    // A queued device that is already connected (a restart of the service alone) goes now.
    for (const [deviceId, state] of [...states]) {
      if (state.stage !== "queued") continue;
      const device = current(state.userId, deviceId);
      const live = device ? liveFor(device) : undefined;
      if (device && live) {
        void onLive(live, device).catch(() => {});
      }
    }
  });

  // ── Handlers ──────────────────────────────────────────────────────────────────

  const progress: NonNullable<
    PeerHandler<typeof NodeToHub, NodeConnection>["methods"]
  >["node.update.progress"] = (conn, params) => {
    const deviceId = conn.identity.deviceId;
    const live = registry.get(deviceId);
    const state = states.get(deviceId);
    // Only the device's live connection, and only for the update the Hub has running.
    if (
      closed ||
      !live ||
      live.conn !== conn ||
      !state ||
      state.userId !== live.userId ||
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
    const changed = state.stage !== params.stage;
    if (changed) {
      // Only a restart gets a new deadline. Progress must never extend the push timer.
      if (
        Array.from(ACTIVE).indexOf(params.stage) <
        Array.from(ACTIVE).indexOf(state.stage)
      ) {
        throw new RpcError(ErrorCode.Conflict, "update stage already passed");
      }
      state.stage = params.stage;
      state.changedAt = now();
      delete state.progressPct;
      delete state.publishedPct;
      if (params.progressPct !== undefined) {
        state.progressPct = state.publishedPct = params.progressPct;
      }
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

  const client: PeerHandler<typeof ClientToHub, ClientConnection> = {
    methods: {
      "device.update.status": (conn) => status(conn.identity.userId),
      "device.update.push": async (conn, params) => ({
        device: await push(
          conn.identity.userId,
          params.deviceId,
          params.queueIfOffline === true,
        ),
      }),
      "device.update.pushAll": (conn, params) =>
        pushAll(conn.identity.userId, params.queueIfOffline === true),
      "device.update.cancel": (conn, params) =>
        cancel(conn.identity.userId, params.deviceId),
    },
  };

  return {
    handler: {
      client,
      node: { methods: { "node.update.progress": progress } },
    },
    /** Resolves once the saved queue has been read. */
    ready: loaded,
    status,
    push,
    pushAll,
    cancel,
    close(): void {
      closed = true;
      unsubscribe();
      for (const state of states.values()) clearTimer(state);
    },
  };
}

export type NodeUpdatesService = ReturnType<typeof createNodeUpdates>;
