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
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { CLOSE } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { StorageError } from "../storage/errors.ts";
import type { Storage } from "../storage/repos.ts";
import type { Clock, DistributiveOmit } from "../storage/util.ts";
import { atomically } from "../storage/util.ts";

/*
 * The client event stream (H-03): the per-user event log plus fan-out and cursor replay.
 *
 * Rules (docs/protocol.md "The event stream", threat model INV-05, INV-23, PR-20, PR-27, G7):
 * - A connection only ever receives events from the log of the user it authenticated as.
 *   The cursor is the only thing a client chooses.
 * - Writes go through `commit`, which must be the outermost transaction and synchronous.
 *   After it commits, what actually committed is read back from the log and fanned out, so
 *   an event from a rolled-back savepoint never reaches a client, and a late `emit` throws.
 * - An event that can't be encoded into one frame is refused inside the transaction.
 * - `client.subscribe` replies `{ headSeq }`, replays `seq > cursor` in pages (pausing on
 *   socket backpressure), then goes live. Live events that arrive during replay are picked
 *   up by the replay itself, so each connection gets strictly increasing `seq`s with no
 *   gaps. A subscription the stream can't keep consistent is closed, never left silent.
 * - Deletion (G7): deleting a conversation purges its events and appends a
 *   `conversation.deleted` tombstone in one transaction, and from then on no event for that
 *   conversation is accepted. Only `deleteConversation` emits a tombstone.
 * - Device events go to the owner and current sharees (PR-27); a sharee's copy has
 *   `sharedWith` emptied, and replay skips device events the user can no longer see. To
 *   unshare or revoke, emit the sharees' events *before* the change in the same commit
 *   (afterwards they no longer see the device).
 * - Retention: nothing expires yet. `CursorExpired` means the cursor is ahead of the log
 *   (another Hub, or a reset data dir), so the client starts over.
 */

/** An event to append: `seq` is assigned by the log, and `ts` defaults to now. */
export type EventInput = DistributiveOmit<Event, "seq" | "ts"> & {
  ts?: number;
};

/** Queues an event for one user's log inside `commit`. */
export type Emit = (userId: UserId, event: EventInput) => void;

export interface EventStreamOptions {
  storage: Pick<Storage, "db" | "events" | "conversations" | "devices">;
  logger: Logger;
  now?: Clock;
  /** Events per replay page; the stream yields to the event loop between pages. */
  replayPageSize?: number;
  /**
   * Observes the events a commit actually wrote, per user, after fan-out (H-31 uses it to
   * send push wake-ups). Best effort: it runs after the transaction, must not throw, and
   * never affects replay. Replayed and already-seen events are not reported.
   */
  onEvents?: (userId: UserId, events: readonly Event[]) => void;
}

type IncludeTracesMode = "all" | "live" | "none";

interface Subscriber {
  conn: ClientConnection;
  userId: UserId;
  /** The highest `seq` sent on this connection. */
  lastSent: number;
  /** While true, live fan-out skips this subscriber: the replay loop will catch up. */
  replaying: boolean;
  /** Bumped by a re-subscribe, so a stale replay loop stops. */
  generation: number;
  /** Trace-step filter requested on `client.subscribe` (default `"all"`). */
  includeTraces: IncludeTracesMode;
  /**
   * The log head at subscribe time: for `includeTraces: "live"`, `trace.step` events with
   * `seq <= replayCutoff` are skipped as historical, while those with `seq > replayCutoff`
   * are delivered live even if they commit while replay is still running.
   */
  replayCutoff: number;
}

export interface EventStream {
  /** The client half of the connection handler: `client.subscribe` and cleanup on close. */
  readonly handler: ConnectionHandler;
  /**
   * Writes state changes and their events in one transaction, then fans the events out.
   * `fn` must be synchronous and calls `emit` for each event. Throws (and sends nothing) if
   * `fn` throws or returns a promise, or if a transaction is already open: fan-out must
   * wait for the outermost commit. (Writes an async `fn` makes after its first `await` run
   * outside any transaction; the throw is the caller's only warning.)
   */
  commit<T>(fn: (emit: Emit) => T): T;
  /** `commit` with a single event. Returns it with its `seq`. */
  publish(userId: UserId, event: EventInput): Event;
  /**
   * Fans out a live-only ephemeral event (like `run.text` streaming deltas) directly to
   * live subscribers without persisting to SQLite or advancing the user's `seq`.
   */
  emitLive?(userId: UserId, event: EventInput): void;
  /**
   * Deletes a conversation the user owns, purges its events and appends the tombstone.
   * False if there is no such conversation for this user.
   */
  deleteConversation(userId: UserId, conversationId: ConversationId): boolean;
  /** Live subscriptions, for one user or in total. */
  subscriberCount(userId?: UserId): number;
  /**
   * OB-95: whether at least one live subscribed client of `userId` advertised `feature`
   * in its `client.hello.features`.
   */
  hasClientFeature(userId: UserId, feature: string): boolean;
}

const DEFAULT_PAGE = 500;

const yieldToLoop = () => new Promise<void>((r) => setTimeout(r, 0));

export function createEventStream(options: EventStreamOptions): EventStream {
  const { storage, logger } = options;
  const { db } = storage;
  const now = options.now ?? Date.now;
  const pageSize = options.replayPageSize ?? DEFAULT_PAGE;

  const byUser = new Map<UserId, Set<Subscriber>>();
  const byConn = new Map<number, Subscriber>();

  function drop(sub: Subscriber): void {
    byConn.delete(sub.conn.id);
    const set = byUser.get(sub.userId);
    set?.delete(sub);
    if (set?.size === 0) byUser.delete(sub.userId);
  }

  /**
   * Ends a subscription the stream can no longer keep consistent (a failed send, an event
   * it can't encode). The client reconnects and resumes from its last applied `seq`, which
   * beats a silent gap.
   */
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

  function encode(event: Event): string | null {
    try {
      return encodeNotification(HubToClient, "event", event);
    } catch {
      return null;
    }
  }

  /**
   * OB-92: an event this connection's client can't parse. A client before OB-92 parses
   * `secret.*` strictly and has no `terminal` use, and five frames it can't parse close the
   * connection, so a terminal password card goes only to a client whose hello says it can
   * show one (`secret.terminal`). An older one never sees it; the card can be answered from
   * any up-to-date client of the same user.
   */
  function unreadable(
    sub: Pick<Subscriber, "conn">,
    event: EventInput,
  ): boolean {
    if (event.type !== "secret.requested" && event.type !== "secret.resolved") {
      return false;
    }
    const kind = event.data.request.use.kind;
    if (kind === "terminal") {
      return !sub.conn.hello?.features?.includes(
        CLIENT_FEATURE_SECRET_TERMINAL,
      );
    }
    if (kind === "sudo") {
      return !sub.conn.hello?.features?.includes(CLIENT_FEATURE_SECRET_SUDO);
    }
    return false;
  }

  /** Sends one event if it is newer than what this connection has. False if the sub died. */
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

  /** Never throws: it runs after the commit, so a throw would misreport a committed write. */
  function fanOut(userId: UserId, events: readonly Event[]): void {
    const subs = byUser.get(userId);
    if (!subs || subs.size === 0) return;
    for (const event of events) {
      const frame = encode(event);
      for (const sub of [...subs]) {
        if (sub.replaying) continue;
        if (sub.includeTraces === "none" && event.type === "trace.step") {
          sub.lastSent = Math.max(sub.lastSent, event.seq);
          continue;
        }
        if (frame === null) fail(sub, "event could not be encoded");
        else deliver(sub, event, frame);
      }
    }
  }

  /** The owner, or a current sharee of a device that isn't revoked. */
  function canSeeDevice(userId: UserId, deviceId: Device["id"]): boolean {
    return (
      storage.devices.get(userId, deviceId) !== null ||
      storage.devices.getAccessible(userId, deviceId) !== null
    );
  }

  function deviceOf(event: EventInput): Device["id"] | undefined {
    if (event.type === "device.status") return event.data.deviceId;
    if (event.type === "device.updated") return event.data.device.id;
    if (event.type === "screen_session.changed") return event.data.deviceId;
    return undefined;
  }

  async function replay(sub: Subscriber, generation: number): Promise<void> {
    // Let the `client.subscribe` reply go out before the first event.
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
        // A row that no longer parses. Skipping it would leave the client silently wrong.
        fail(sub, "event replay failed", err);
        return;
      }
      let yielded = false;
      for (const event of page) {
        // PR-20: replay filters by today's audience. A device event stays in an ex-sharee's
        // log, but is never replayed to them once the share or the device is gone.
        const deviceId = deviceOf(event);
        if (deviceId !== undefined && !canSeeDevice(sub.userId, deviceId)) {
          sub.lastSent = Math.max(sub.lastSent, event.seq);
          continue;
        }
        const frame = encode(event);
        if (frame === null) {
          fail(sub, "stored event could not be encoded");
          return;
        }
        if (!deliver(sub, event, frame)) return;
        if (sub.conn.backpressured()) {
          // Bun closes a socket whose buffer hits the hard limit; a big log must be paced.
          yielded = true;
          await sub.conn.drained();
          if (sub.generation !== generation || sub.conn.closed) return;
        }
      }
      if (inHistoricalPhase) {
        if (page.length < pageSize) {
          // Finished replaying historical non-trace events up to replayCutoff; now catch up
          // any live events (including live trace.step) appended after subscribe time.
          sub.lastSent = Math.max(sub.lastSent, sub.replayCutoff);
        }
        await yieldToLoop();
        continue;
      }
      if (page.length < pageSize && !yielded) {
        // Same tick as the last read: nothing can be appended in between.
        if (sub.includeTraces === "none") {
          sub.lastSent = Math.max(sub.lastSent, snapshotHead);
        }
        sub.replaying = false;
        return;
      }
      await yieldToLoop();
    }
  }

  /**
   * The newest `seq` replay would send this user. Scans back past device events they can
   * no longer see; after a bounded scan it gives up and returns the counter.
   */
  function lastDeliverableSeq(
    userId: UserId,
    counter: number,
    sub: Pick<Subscriber, "conn" | "includeTraces">,
  ): number {
    const excludeTraceSteps = sub.includeTraces !== "all";
    let before: number | undefined;
    for (let scanned = 0; scanned < 2000; ) {
      const page = storage.events.latest(userId, {
        limit: 200,
        ...(before === undefined ? {} : { before }),
        excludeTraceSteps,
      });
      if (page.length === 0) return 0;
      for (const event of page) {
        const deviceId = deviceOf(event);
        if (unreadable(sub, event)) continue;
        if (deviceId === undefined || canSeeDevice(userId, deviceId))
          return event.seq;
      }
      scanned += page.length;
      before = (page.at(-1) as Event).seq;
    }
    return counter;
  }

  /** The conversation an event belongs to, for the existence check. */
  function conversationOf(event: EventInput): ConversationId | undefined {
    switch (event.type) {
      case "conversation.created":
      case "conversation.updated":
        return event.data.conversation.id;
      case "message.created":
      case "message.updated":
        return event.data.message.conversationId;
      case "run.started":
      case "run.updated":
      case "run.finished":
        return event.data.run.conversationId;
      case "run.text":
        return event.data.conversationId;
      case "trace.step":
        return event.data.step.conversationId;
      case "approval.requested":
      case "approval.resolved": {
        // Sent to a device owner deciding someone else's call (OQ-01): not their conversation.
        const a = event.data.approval;
        return a.deciderId !== undefined && a.deciderId !== a.userId
          ? undefined
          : a.conversationId;
      }
      case "screen_session.changed":
        return event.data.conversationId;
      case "browser.help":
        return event.data.help.conversationId;
      default:
        return undefined;
    }
  }

  /** Audience checks that the log itself can't make (INV-05, PR-27, G7). */
  function prepare(userId: UserId, input: EventInput): EventInput {
    if (input.type === "conversation.deleted") {
      throw new StorageError(
        "invariant",
        "conversation.deleted is only emitted by deleteConversation",
      );
    }
    const conversationId = conversationOf(input);
    // G7: once a conversation is deleted, nothing about it may enter the log again (a run
    // still streaming when the user deletes the chat, say).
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
        const device: Device = { ...input.data.device, sharedWith: [] };
        return { ...input, data: { device } };
      }
    }
    return input;
  }

  function append(userId: UserId, input: EventInput): Event {
    const { ts, ...rest } = input;
    // Its own savepoint: if the size check throws, this row is gone even when the caller
    // catches the error and carries on with a truncated event.
    return atomically(db, () => {
      const event = storage.events.append(userId, {
        ...rest,
        ts: ts ?? now(),
      } as Parameters<typeof storage.events.append>[1]);
      // INV-23: an event that can't travel in one frame would stall every replay at its seq.
      if (encode(event) === null) {
        throw new StorageError(
          "invalid_input",
          "event too large for one frame; truncate it before publishing",
        );
      }
      return event;
    });
  }

  const isThenable = (v: unknown): boolean =>
    typeof (v as { then?: unknown } | null)?.then === "function";

  /**
   * One transaction: `fn` writes state and appends events. After the commit, what actually
   * committed is read back from the log and fanned out. Reading the log (not a list kept in
   * memory) means an event appended inside a savepoint that later rolled back is never sent.
   * `unchecked` skips `prepare`, for the tombstone only.
   */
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
    /** Each touched user's head before this transaction appended anything. */
    const heads = new Map<UserId, number>();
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
        if (!heads.has(userId))
          heads.set(userId, storage.events.headSeq(userId));
        append(userId, check ? prepare(userId, input) : input);
      };
    let result: T;
    try {
      result = atomically(db, () => {
        heads.clear();
        const r = fn(emitter(true), emitter(false));
        if (isThenable(r)) {
          // Bun would commit the synchronous part and let later emits escape fan-out.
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
      const events: Event[] = [];
      let after = before;
      for (;;) {
        const page = storage.events.list(userId, { after, limit: 1000 });
        events.push(...page);
        if (page.length < 1000) break;
        after = (page.at(-1) as Event).seq;
      }
      committed.set(userId, events);
      fanOut(userId, events);
      try {
        options.onEvents?.(userId, events);
      } catch (err) {
        // An observer (a push wake-up, say) must never affect the write that already
        // committed; a throw here would misreport a successful commit as a failure.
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
          // INV-05: the user is the connection's, never a param.
          const userId = conn.identity.userId;
          const counter = storage.events.headSeq(userId);
          if (cursor > counter) {
            throw new RpcError(
              ErrorCode.CursorExpired,
              "cursor is ahead of this hub's log; start again from 0",
            );
          }
          const mode: IncludeTracesMode = includeTraces ?? "all";
          // The client is "live" once it has applied headSeq, so headSeq must be a seq it
          // will actually receive: not one replay skips (an ex-sharee's device event, or
          // historical trace.step when includeTraces !== "all").
          // OB-92: nor one this client can't read.
          const headSeq = Math.max(
            cursor,
            lastDeliverableSeq(userId, counter, { conn, includeTraces: mode }),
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
          const deviceIds = [
            ...new Set([
              ...storage.devices.list(userId).map((d) => d.id),
              ...storage.devices.listAccessible(userId).map((d) => d.id),
            ]),
          ];
          return { headSeq, deviceIds };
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
      const event = { ...input, seq: 0, ts: input.ts ?? now() } as Event;
      const frame = encode(event);
      if (frame === null) return;
      for (const sub of [...subs]) {
        if (sub.replaying) continue;
        if (
          input.type === "run.text" &&
          !sub.conn.hello?.features?.includes(CLIENT_FEATURE_RUN_TEXT)
        ) {
          continue;
        }
        // Best-effort: drop live streaming frames if the socket is backpressured.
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
