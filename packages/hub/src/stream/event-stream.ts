/**
 * Per-user client event stream (H-03): strict `seq` monotonicity, savepoint-safe
 * fan-out, cursor replay with backpressure, `conversation.deleted` tombstones (G7),
 * and device-sharee redaction (PR-27).
 */
import {
  CLIENT_FEATURE_RUN_TEXT,
  CLIENT_FEATURE_SECRET_SUDO,
  CLIENT_FEATURE_SECRET_TERMINAL,
  type ConversationId,
  type Device,
  ErrorCode,
  type Event,
  encodeNotification,
  HubToClient,
  LIMITS,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { CLOSE } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { StorageError } from "../storage/errors.ts";
import { describeEvent } from "../storage/events.ts";
import type { Storage } from "../storage/repos.ts";
import type { Clock, DistributiveOmit } from "../storage/util.ts";
import { atomically } from "../storage/util.ts";

export type EventInput = DistributiveOmit<Event, "seq" | "ts"> & {
  ts?: number;
};
export type Emit = (userId: UserId, event: EventInput) => void;

export interface EventStreamOptions {
  storage: Pick<Storage, "db" | "events" | "conversations" | "devices">;
  logger: Logger;
  now?: Clock;
  replayPageSize?: number;
  onEvents?: (userId: UserId, events: readonly Event[]) => void;
}

type IncludeTracesMode = "all" | "live" | "none";

interface Subscriber {
  conn: ClientConnection;
  userId: UserId;
  lastSent: number;
  replaying: boolean;
  generation: number;
  includeTraces: IncludeTracesMode;
  replayCutoff: number;
}

interface StagedEvent {
  event: Event;
  frame: string;
}

export interface EventStream {
  readonly handler: ConnectionHandler;
  commit<T>(fn: (emit: Emit) => T): T;
  publish(userId: UserId, event: EventInput): Event;
  emitLive?(userId: UserId, event: EventInput): void;
  deleteConversation(userId: UserId, conversationId: ConversationId): boolean;
  subscriberCount(userId?: UserId): number;
  hasClientFeature(userId: UserId, feature: string): boolean;
}

const DEFAULT_PAGE = 500;
const NEAR_LIMIT_MARGIN = 4096;
const MAX_HEAD_SCAN_PAGES = 50;
const yieldToLoop = () => new Promise<void>((r) => setTimeout(r, 0));

function canDeliverRawRow(
  sub: { conn: ClientFeaturesConn; includeTraces: IncludeTracesMode },
  row: { type: string; data: string },
  canSeeDevice: (deviceId: Device["id"]) => boolean,
): boolean {
  if (sub.includeTraces === "none" && row.type === "trace.step") {
    return false;
  }
  if (
    row.type === "run.text" &&
    !sub.conn.hello?.features?.includes(CLIENT_FEATURE_RUN_TEXT)
  ) {
    return false;
  }
  if (row.type === "secret.requested" || row.type === "secret.resolved") {
    try {
      const parsed = JSON.parse(row.data) as {
        request?: { use?: { kind?: unknown } };
      };
      const kind = parsed?.request?.use?.kind;
      if (kind === "terminal") {
        return Boolean(
          sub.conn.hello?.features?.includes(CLIENT_FEATURE_SECRET_TERMINAL),
        );
      }
      if (kind === "sudo") {
        return Boolean(
          sub.conn.hello?.features?.includes(CLIENT_FEATURE_SECRET_SUDO),
        );
      }
    } catch {
      return false;
    }
    return true;
  }
  if (
    row.type === "device.status" ||
    row.type === "device.updated" ||
    row.type === "screen_session.changed"
  ) {
    try {
      const parsed = JSON.parse(row.data) as {
        deviceId?: unknown;
        device?: { id?: unknown };
      };
      const rawId =
        row.type === "device.updated" ? parsed?.device?.id : parsed?.deviceId;
      if (typeof rawId === "string") {
        return canSeeDevice(rawId as Device["id"]);
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** Serializes an already Zod-validated Event without re-running Zod. */
function encodeTrusted(event: Event): string | null {
  try {
    const text = JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: event,
    });
    return Buffer.byteLength(text, "utf8") > LIMITS.frameBytes ? null : text;
  } catch {
    return null;
  }
}

function encodeValidated(event: Event): string | null {
  try {
    return encodeNotification(HubToClient, "event", event);
  } catch {
    return null;
  }
}

function deviceOf(event: EventInput): Device["id"] | undefined {
  if (event.type === "device.status") return event.data.deviceId;
  if (event.type === "device.updated") return event.data.device.id;
  if (event.type === "screen_session.changed") return event.data.deviceId;
  return undefined;
}

type ClientFeaturesConn = {
  hello?: { features?: readonly string[] | undefined } | undefined;
};

function unreadable(
  sub: { conn: ClientFeaturesConn },
  event: EventInput,
): boolean {
  if (event.type !== "secret.requested" && event.type !== "secret.resolved") {
    return false;
  }
  const kind = event.data.request.use.kind;
  if (kind === "terminal") {
    return !sub.conn.hello?.features?.includes(CLIENT_FEATURE_SECRET_TERMINAL);
  }
  if (kind === "sudo") {
    return !sub.conn.hello?.features?.includes(CLIENT_FEATURE_SECRET_SUDO);
  }
  return false;
}

export function canDeliverEvent(
  sub: {
    conn: ClientFeaturesConn;
    includeTraces: IncludeTracesMode;
  },
  event: EventInput,
  canSeeDevice: (deviceId: Device["id"]) => boolean,
): boolean {
  if (sub.includeTraces === "none" && event.type === "trace.step") {
    return false;
  }
  if (unreadable(sub, event)) return false;
  if (
    event.type === "run.text" &&
    !sub.conn.hello?.features?.includes(CLIENT_FEATURE_RUN_TEXT)
  ) {
    return false;
  }
  const deviceId = deviceOf(event);
  if (deviceId !== undefined && !canSeeDevice(deviceId)) {
    return false;
  }
  return true;
}

export function createEventStream(options: EventStreamOptions): EventStream {
  const { storage, logger } = options;
  const { db } = storage;
  const now = options.now ?? Date.now;
  const pageSize = options.replayPageSize ?? DEFAULT_PAGE;

  const byUser = new Map<UserId, Set<Subscriber>>();
  const byConn = new Map<number, Subscriber>();
  const qCommittedMeta = db.query<
    { seq: number; ts: number; type: string },
    [string, number]
  >(
    "SELECT seq, ts, type FROM events WHERE user_id = ? AND seq > ? ORDER BY seq",
  );

  function drop(sub: Subscriber): void {
    byConn.delete(sub.conn.id);
    const set = byUser.get(sub.userId);
    set?.delete(sub);
    if (set?.size === 0) byUser.delete(sub.userId);
  }

  function fail(sub: Subscriber, why: string, err?: unknown): void {
    sub.generation++;
    drop(sub);
    logger.error("event stream closed a subscription", {
      conn: sub.conn.id,
      why,
      ...(err === undefined ? {} : { err }),
    });
    sub.conn.close(CLOSE.internal, "internal error");
  }

  function deliver(sub: Subscriber, event: Event, frame: string): boolean {
    if (event.seq <= sub.lastSent) return true;
    if (unreadable(sub, event)) {
      sub.lastSent = event.seq;
      return true;
    }
    if (!sub.conn.sendEncoded(frame)) {
      fail(sub, "send failed");
      return false;
    }
    sub.lastSent = event.seq;
    return true;
  }

  function fanOut(userId: UserId, entries: readonly StagedEvent[]): void {
    const subs = byUser.get(userId);
    if (!subs || subs.size === 0) return;
    const live = [...subs].filter((s) => !s.replaying);
    if (live.length === 0) return;
    for (const entry of entries) {
      const { event } = entry;
      const isTrace = event.type === "trace.step";
      let anyNeedsFrame = false;
      for (const sub of live) {
        if (sub.includeTraces === "none" && isTrace) {
          sub.lastSent = Math.max(sub.lastSent, event.seq);
        } else {
          anyNeedsFrame = true;
        }
      }
      if (!anyNeedsFrame) continue;
      const frame = entry.frame || encodeTrusted(event);
      for (const sub of live) {
        if (sub.includeTraces === "none" && isTrace) continue;
        if (frame === null) fail(sub, "event could not be encoded");
        else deliver(sub, event, frame);
      }
    }
  }

  function visibleDeviceSet(userId: UserId): Set<string> {
    const ids = new Set<string>();
    for (const d of storage.devices.list(userId)) ids.add(d.id);
    for (const d of storage.devices.listAccessible(userId)) ids.add(d.id);
    return ids;
  }

  function canSeeDevice(userId: UserId, deviceId: Device["id"]): boolean {
    return (
      storage.devices.get(userId, deviceId) !== null ||
      storage.devices.getAccessible(userId, deviceId) !== null
    );
  }

  async function replay(sub: Subscriber, generation: number): Promise<void> {
    await yieldToLoop();
    for (;;) {
      if (sub.generation !== generation || sub.conn.closed) return;
      const inHistoricalPhase =
        sub.includeTraces === "live" && sub.lastSent < sub.replayCutoff;
      const excludeTraceSteps =
        sub.includeTraces === "none" || inHistoricalPhase;
      let snapshotHead: number;
      let page: Event[];
      try {
        snapshotHead = storage.events.headSeq(sub.userId);
        page = storage.events.list(sub.userId, {
          after: sub.lastSent,
          ...(inHistoricalPhase ? { maxSeq: sub.replayCutoff } : {}),
          limit: pageSize,
          excludeTraceSteps,
        });
      } catch (err) {
        fail(sub, "event replay failed", err);
        return;
      }
      let visibleDevices: Set<string> | undefined;
      let yielded = false;
      for (const event of page) {
        const deviceId = deviceOf(event);
        if (deviceId !== undefined) {
          visibleDevices ??= visibleDeviceSet(sub.userId);
          if (!visibleDevices.has(deviceId)) {
            sub.lastSent = Math.max(sub.lastSent, event.seq);
            continue;
          }
        }
        const frame = encodeTrusted(event);
        if (frame === null) {
          fail(sub, "stored event could not be encoded");
          return;
        }
        if (!deliver(sub, event, frame)) return;
        if (sub.conn.backpressured()) {
          yielded = true;
          await sub.conn.drained();
          if (sub.generation !== generation || sub.conn.closed) return;
        }
      }
      if (inHistoricalPhase) {
        if (page.length < pageSize) {
          sub.lastSent = Math.max(sub.lastSent, sub.replayCutoff);
        }
        await yieldToLoop();
        continue;
      }
      if (page.length < pageSize && !yielded) {
        if (sub.includeTraces === "none") {
          sub.lastSent = Math.max(sub.lastSent, snapshotHead);
        }
        sub.replaying = false;
        return;
      }
      await yieldToLoop();
    }
  }

  function lastDeliverableSeq(
    userId: UserId,
    counter: number,
    cursor: number,
    sub: Pick<Subscriber, "conn" | "includeTraces">,
  ): number {
    if (counter <= cursor) return 0;
    const excludeTraceSteps = sub.includeTraces !== "all";
    let visibleDevices: Set<string> | undefined;
    const checkDevice = (deviceId: Device["id"]): boolean => {
      visibleDevices ??= visibleDeviceSet(userId);
      return visibleDevices.has(deviceId);
    };
    let before = counter + 1;
    const latestRaw =
      typeof storage.events.latestRaw === "function"
        ? storage.events.latestRaw.bind(storage.events)
        : undefined;
    for (let pageIdx = 0; pageIdx < MAX_HEAD_SCAN_PAGES; pageIdx++) {
      if (latestRaw) {
        const rows = latestRaw(userId, {
          after: cursor,
          before,
          limit: 500,
          excludeTraceSteps,
        });
        if (rows.length === 0) return 0;
        for (const row of rows) {
          if (row.seq <= cursor) return 0;
          if (canDeliverRawRow(sub, row, checkDevice)) {
            return row.seq;
          }
        }
        const oldestSeq = (rows.at(-1) as { seq: number }).seq;
        if (oldestSeq <= cursor + 1) return 0;
        before = oldestSeq;
        continue;
      }
      const page = storage.events.latest(userId, {
        after: cursor,
        before,
        limit: 500,
        excludeTraceSteps,
      });
      if (page.length === 0) return 0;
      for (const event of page) {
        if (event.seq <= cursor) return 0;
        if (canDeliverEvent(sub, event, checkDevice)) {
          return event.seq;
        }
      }
      const oldestSeq = (page.at(-1) as Event).seq;
      if (oldestSeq <= cursor + 1) return 0;
      before = oldestSeq;
    }
    return 0;
  }

  function prepare(userId: UserId, input: EventInput): EventInput {
    if (input.type === "conversation.deleted") {
      throw new StorageError(
        "invariant",
        "conversation.deleted is only emitted by deleteConversation",
      );
    }
    const { conversationId } = describeEvent(input);
    if (
      conversationId !== undefined &&
      storage.conversations.get(userId, conversationId) === null
    ) {
      throw new StorageError(
        "invariant",
        "refusing an event for a conversation the user doesn't have",
      );
    }
    const deviceId = deviceOf(input);
    if (deviceId !== undefined) {
      const owned = storage.devices.get(userId, deviceId) !== null;
      if (!owned && !canSeeDevice(userId, deviceId)) {
        throw new StorageError(
          "invariant",
          "refusing a device event for a user who can't see the device",
        );
      }
      if (input.type === "device.updated" && !owned) {
        const device: Device =
          typeof storage.devices.viewFor === "function"
            ? storage.devices.viewFor(userId, input.data.device)
            : { ...input.data.device, sharedWith: [] };
        return { ...input, data: { device } };
      }
    }
    return input;
  }

  function append(userId: UserId, input: EventInput): StagedEvent {
    const { ts, ...rest } = input;
    const eventTs = ts ?? now();
    const probe = encodeTrusted({
      ...rest,
      seq: Number.MAX_SAFE_INTEGER,
      ts: eventTs,
    } as Event);
    if (probe === null) {
      throw new StorageError(
        "invalid_input",
        "event too large for one frame; truncate it before publishing",
      );
    }
    const nearLimit =
      Buffer.byteLength(probe, "utf8") > LIMITS.frameBytes - NEAR_LIMIT_MARGIN;
    const runAppend = (): StagedEvent => {
      const event = storage.events.append(userId, {
        ...rest,
        ts: eventTs,
      } as Parameters<typeof storage.events.append>[1]);
      const frame = encodeTrusted(event);
      if (frame === null) {
        throw new StorageError(
          "invalid_input",
          "event too large for one frame; truncate it before publishing",
        );
      }
      return { event, frame };
    };
    return nearLimit ? atomically(db, runAppend) : runAppend();
  }

  const isThenable = (v: unknown): boolean =>
    typeof (v as { then?: unknown } | null)?.then === "function";

  function run<T>(fn: (emit: Emit, unchecked: Emit) => T): {
    result: T;
    committed: Map<UserId, Event[]>;
  } {
    if (db.inTransaction) {
      throw new StorageError(
        "invariant",
        "event-stream writes must be the outermost transaction",
      );
    }
    const heads = new Map<UserId, number>();
    const staged = new Map<UserId, Map<number, StagedEvent>>();
    let open = true;
    const emitter =
      (check: boolean): Emit =>
      (userId, input) => {
        if (!open) {
          throw new StorageError(
            "invariant",
            "emit called after the transaction ended (was the commit callback async?)",
          );
        }
        if (!heads.has(userId)) {
          heads.set(userId, storage.events.headSeq(userId));
        }
        const entry = append(userId, check ? prepare(userId, input) : input);
        let bySeq = staged.get(userId);
        if (!bySeq) {
          bySeq = new Map();
          staged.set(userId, bySeq);
        }
        bySeq.set(entry.event.seq, entry);
      };
    let result: T;
    try {
      result = atomically(db, () => {
        heads.clear();
        staged.clear();
        const r = fn(emitter(true), emitter(false));
        if (isThenable(r)) {
          (r as Promise<unknown>).then(undefined, () => {});
          throw new StorageError(
            "invariant",
            "event-stream commit callbacks must be synchronous",
          );
        }
        return r;
      });
    } finally {
      open = false;
    }
    const committed = new Map<UserId, Event[]>();
    for (const [userId, before] of heads) {
      const bySeq = staged.get(userId);
      const rows = qCommittedMeta.all(userId, before);
      const entries: StagedEvent[] = [];
      const events: Event[] = [];
      for (const row of rows) {
        const cached = bySeq?.get(row.seq);
        if (
          cached &&
          cached.event.ts === row.ts &&
          cached.event.type === row.type
        ) {
          entries.push(cached);
          events.push(cached.event);
        } else {
          const event = storage.events.list(userId, {
            after: row.seq - 1,
            maxSeq: row.seq,
            limit: 1,
          })[0];
          if (event) {
            entries.push({ event, frame: "" });
            events.push(event);
          }
        }
      }
      committed.set(userId, events);
      fanOut(userId, entries);
      try {
        options.onEvents?.(userId, events);
      } catch (err) {
        logger.error("an event-stream observer threw", { userId, err });
      }
    }
    return { result, committed };
  }

  const handler: ConnectionHandler = {
    client: {
      onClose(conn) {
        const sub = byConn.get(conn.id);
        if (sub) {
          sub.generation++;
          drop(sub);
        }
      },
      methods: {
        "client.subscribe"(conn, { cursor, includeTraces }) {
          const userId = conn.identity.userId;
          const counter = storage.events.headSeq(userId);
          if (cursor > counter) {
            throw new RpcError(
              ErrorCode.CursorExpired,
              "cursor is ahead of this hub's log; start again from 0",
            );
          }
          const mode: IncludeTracesMode = includeTraces ?? "all";
          const headSeq = Math.max(
            cursor,
            lastDeliverableSeq(userId, counter, cursor, {
              conn,
              includeTraces: mode,
            }),
          );
          const previous = byConn.get(conn.id);
          if (previous) {
            previous.generation++;
            drop(previous);
          }
          const sub: Subscriber = {
            conn,
            userId,
            lastSent: cursor,
            replaying: true,
            generation: (previous?.generation ?? 0) + 1,
            includeTraces: mode,
            replayCutoff: counter,
          };
          byConn.set(conn.id, sub);
          const set = byUser.get(userId);
          if (set) set.add(sub);
          else byUser.set(userId, new Set([sub]));
          void replay(sub, sub.generation);
          return { headSeq, deviceIds: [...visibleDeviceSet(userId)] };
        },
      },
    },
  };

  return {
    handler,
    commit: (fn) => run((emit) => fn(emit)).result,
    publish(userId, event) {
      const { committed } = run((emit) => emit(userId, event));
      const out = committed.get(userId)?.[0];
      if (!out) throw new StorageError("invariant", "published event missing");
      return out;
    },
    emitLive(userId, input) {
      const subs = byUser.get(userId);
      if (!subs || subs.size === 0) return;
      let payload = input;
      const deviceId = deviceOf(payload);
      let deviceVisible = true;
      if (deviceId !== undefined) {
        const owned = storage.devices.get(userId, deviceId) !== null;
        deviceVisible = owned || canSeeDevice(userId, deviceId);
        if (!deviceVisible) return;
        if (payload.type === "device.updated" && !owned) {
          const device: Device =
            typeof storage.devices.viewFor === "function"
              ? storage.devices.viewFor(userId, payload.data.device)
              : { ...payload.data.device, sharedWith: [] };
          payload = { ...payload, data: { device } };
        }
      }
      const event = { ...payload, seq: 0, ts: payload.ts ?? now() } as Event;
      const frame = encodeValidated(event);
      if (frame === null) return;
      for (const sub of [...subs]) {
        if (sub.replaying) continue;
        if (!canDeliverEvent(sub, event, () => deviceVisible)) continue;
        if (sub.conn.backpressured()) continue;
        sub.conn.sendEncoded(frame);
      }
    },
    deleteConversation(userId, conversationId) {
      return run((_emit, unchecked) => {
        if (!storage.conversations.delete(userId, conversationId)) return false;
        storage.events.purgeConversation(userId, conversationId);
        unchecked(userId, {
          type: "conversation.deleted",
          data: { conversationId },
        });
        return true;
      }).result;
    },
    subscriberCount(userId) {
      return userId ? (byUser.get(userId)?.size ?? 0) : byConn.size;
    },
    hasClientFeature(userId, feature) {
      const subs = byUser.get(userId);
      if (!subs || subs.size === 0) return false;
      for (const sub of subs) {
        if (sub.conn.hello?.features?.includes(feature)) return true;
      }
      return false;
    },
  };
}
