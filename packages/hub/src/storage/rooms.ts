import type { Database } from "bun:sqlite";
import {
  BotId,
  MultiUserRoom,
  RoomId,
  type RoomMemberRole,
  type RoomMemberStatus,
  RoomMessageId,
  type RoomSenderKind,
  type RoomStatus,
  RoomTurnId,
  type RoomTurnPolicy,
  type RoomTurnStatus,
  RunId,
  UserId,
} from "@bokybot/protocol";
import { atomically, json, parseStored, rowMapper } from "./util.ts";

/**
 * Storage for multi-user bot-to-bot rooms (`v155` tables). Rows only; names, brain risk and
 * governance are layered on by the Hub's room service. Every statement is a plain string
 * literal (no interpolation) per the storage SQL rule.
 */

interface RoomRow {
  id: string;
  title: string;
  created_by_user_id: string;
  turn_policy: string;
  max_autonomous_hops: number;
  autonomous_hops_used: number;
  status: string;
  created_at: number;
  updated_at: number;
}

interface MemberRow {
  room_id: string;
  user_id: string;
  role: string;
  status: string;
  joined_at: number;
}

interface BotRow {
  room_id: string;
  bot_id: string;
  owner_user_id: string;
  autonomous_consent: number;
  added_at: number;
}

interface MessageRow {
  id: string;
  room_id: string;
  sender_kind: string;
  sender_user_id: string | null;
  sender_bot_id: string | null;
  run_id: string | null;
  text: string;
  metadata: string | null;
  created_at: number;
}

interface TurnRow {
  id: string;
  room_id: string;
  target_bot_id: string;
  target_owner_user_id: string;
  requested_by_user_id: string;
  source_message_id: string | null;
  mode: string;
  hop_number: number;
  status: string;
  prompt_note: string | null;
  run_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoredRoomMember {
  roomId: RoomId;
  userId: UserId;
  role: RoomMemberRole;
  status: RoomMemberStatus;
  joinedAt: number;
}

export interface StoredRoomBot {
  roomId: RoomId;
  botId: BotId;
  ownerUserId: UserId;
  autonomousConsent: boolean;
  addedAt: number;
}

export interface StoredRoomMessage {
  id: RoomMessageId;
  roomId: RoomId;
  senderKind: RoomSenderKind;
  senderUserId?: UserId;
  senderBotId?: BotId;
  runId?: RunId;
  text: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface StoredRoomTurn {
  id: RoomTurnId;
  roomId: RoomId;
  targetBotId: BotId;
  targetOwnerUserId: UserId;
  requestedByUserId: UserId;
  sourceMessageId?: RoomMessageId;
  mode: RoomTurnPolicy;
  hopNumber: number;
  status: RoomTurnStatus;
  promptNote?: string;
  runId?: RunId;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface NewRoom {
  id: RoomId;
  title: string;
  createdByUserId: UserId;
  turnPolicy: RoomTurnPolicy;
  maxAutonomousHops: number;
  at: number;
}

export interface RoomPatch {
  title?: string;
  turnPolicy?: RoomTurnPolicy;
  maxAutonomousHops?: number;
  status?: RoomStatus;
  autonomousHopsUsed?: number;
}

export interface NewRoomMessage {
  id: RoomMessageId;
  roomId: RoomId;
  senderKind: RoomSenderKind;
  senderUserId?: UserId | undefined;
  senderBotId?: BotId | undefined;
  runId?: RunId | undefined;
  text: string;
  metadata?: Record<string, unknown> | undefined;
  at: number;
}

export interface NewRoomTurn {
  id: RoomTurnId;
  roomId: RoomId;
  targetBotId: BotId;
  targetOwnerUserId: UserId;
  requestedByUserId: UserId;
  sourceMessageId?: RoomMessageId | undefined;
  mode: RoomTurnPolicy;
  hopNumber: number;
  status: RoomTurnStatus;
  promptNote?: string | undefined;
  at: number;
}

export interface TurnTransition {
  runId?: RunId | undefined;
  error?: string | undefined;
  at: number;
}

export function roomsRepo(db: Database) {
  const roomFromRow = rowMapper<RoomRow, MultiUserRoom>(
    MultiUserRoom,
    "room",
    (r) => r.id,
    (r) => ({
      id: r.id,
      title: r.title,
      createdByUserId: r.created_by_user_id,
      turnPolicy: r.turn_policy,
      maxAutonomousHops: r.max_autonomous_hops,
      autonomousHopsUsed: r.autonomous_hops_used,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }),
  );

  const memberFromRow = (r: MemberRow): StoredRoomMember => ({
    roomId: parseStored(RoomId, "room member", r.room_id, r.room_id),
    userId: parseStored(UserId, "room member", r.room_id, r.user_id),
    role: r.role as RoomMemberRole,
    status: r.status as RoomMemberStatus,
    joinedAt: r.joined_at,
  });

  const botFromRow = (r: BotRow): StoredRoomBot => ({
    roomId: parseStored(RoomId, "room bot", r.room_id, r.room_id),
    botId: parseStored(BotId, "room bot", r.room_id, r.bot_id),
    ownerUserId: parseStored(UserId, "room bot", r.room_id, r.owner_user_id),
    autonomousConsent: r.autonomous_consent === 1,
    addedAt: r.added_at,
  });

  const messageFromRow = (r: MessageRow): StoredRoomMessage => {
    const metadata = parseMetadata(r.metadata);
    return {
      id: parseStored(RoomMessageId, "room message", r.id, r.id),
      roomId: parseStored(RoomId, "room message", r.id, r.room_id),
      senderKind: r.sender_kind as RoomSenderKind,
      ...(r.sender_user_id
        ? {
            senderUserId: parseStored(
              UserId,
              "room message",
              r.id,
              r.sender_user_id,
            ),
          }
        : {}),
      ...(r.sender_bot_id
        ? {
            senderBotId: parseStored(
              BotId,
              "room message",
              r.id,
              r.sender_bot_id,
            ),
          }
        : {}),
      ...(r.run_id
        ? { runId: parseStored(RunId, "room message", r.id, r.run_id) }
        : {}),
      text: r.text,
      ...(metadata ? { metadata } : {}),
      createdAt: r.created_at,
    };
  };

  const turnFromRow = (r: TurnRow): StoredRoomTurn => ({
    id: parseStored(RoomTurnId, "room turn", r.id, r.id),
    roomId: parseStored(RoomId, "room turn", r.id, r.room_id),
    targetBotId: parseStored(BotId, "room turn", r.id, r.target_bot_id),
    targetOwnerUserId: parseStored(
      UserId,
      "room turn",
      r.id,
      r.target_owner_user_id,
    ),
    requestedByUserId: parseStored(
      UserId,
      "room turn",
      r.id,
      r.requested_by_user_id,
    ),
    ...(r.source_message_id
      ? {
          sourceMessageId: parseStored(
            RoomMessageId,
            "room turn",
            r.id,
            r.source_message_id,
          ),
        }
      : {}),
    mode: r.mode as RoomTurnPolicy,
    hopNumber: r.hop_number,
    status: r.status as RoomTurnStatus,
    ...(r.prompt_note ? { promptNote: r.prompt_note } : {}),
    ...(r.run_id
      ? { runId: parseStored(RunId, "room turn", r.id, r.run_id) }
      : {}),
    ...(r.error ? { error: r.error } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

  const qRoom = db.query<RoomRow, [string]>(
    `SELECT id, title, created_by_user_id, turn_policy, max_autonomous_hops,
            autonomous_hops_used, status, created_at, updated_at
     FROM multi_user_rooms WHERE id = ?`,
  );

  return {
    // --- rooms -------------------------------------------------------------
    insertRoom(input: NewRoom): MultiUserRoom {
      return atomically(db, () => {
        db.query<
          void,
          [string, string, string, string, number, number, number]
        >(
          "INSERT INTO multi_user_rooms (id, title, created_by_user_id, turn_policy, max_autonomous_hops, autonomous_hops_used, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 'active', ?, ?)",
        ).run(
          input.id,
          input.title,
          input.createdByUserId,
          input.turnPolicy,
          input.maxAutonomousHops,
          input.at,
          input.at,
        );
        db.query<void, [string, string, number]>(
          "INSERT INTO multi_user_room_members (room_id, user_id, role, status, joined_at) VALUES (?, ?, 'owner', 'active', ?)",
        ).run(input.id, input.createdByUserId, input.at);
        const row = qRoom.get(input.id);
        if (!row) throw new Error("room vanished");
        return roomFromRow(row);
      });
    },

    getRoom(id: RoomId): MultiUserRoom | null {
      const row = qRoom.get(id);
      return row ? roomFromRow(row) : null;
    },

    /** Rooms the user is an ACTIVE member of, most recently updated first. */
    listRoomsFor(userId: UserId): MultiUserRoom[] {
      return db
        .query<RoomRow, [string]>(
          `SELECT r.id, r.title, r.created_by_user_id, r.turn_policy, r.max_autonomous_hops,
                  r.autonomous_hops_used, r.status, r.created_at, r.updated_at
           FROM multi_user_rooms r
           JOIN multi_user_room_members m ON m.room_id = r.id
           WHERE m.user_id = ? AND m.status = 'active'
           ORDER BY r.updated_at DESC, r.id`,
        )
        .all(userId)
        .map(roomFromRow);
    },

    updateRoom(id: RoomId, patch: RoomPatch, at: number): MultiUserRoom | null {
      return atomically(db, () => {
        const row = qRoom.get(id);
        if (!row) return null;
        db.query<
          void,
          [string, string, number, number, string, number, string]
        >(
          "UPDATE multi_user_rooms SET title = ?, turn_policy = ?, max_autonomous_hops = ?, autonomous_hops_used = ?, status = ?, updated_at = ? WHERE id = ?",
        ).run(
          patch.title ?? row.title,
          patch.turnPolicy ?? row.turn_policy,
          patch.maxAutonomousHops ?? row.max_autonomous_hops,
          patch.autonomousHopsUsed ?? row.autonomous_hops_used,
          patch.status ?? row.status,
          at,
          id,
        );
        const next = qRoom.get(id);
        return next ? roomFromRow(next) : null;
      });
    },

    /** A person spoke: the autonomous chain starts over. */
    resetHops(id: RoomId, at: number): void {
      db.query<void, [number, string]>(
        "UPDATE multi_user_rooms SET autonomous_hops_used = 0, updated_at = ? WHERE id = ?",
      ).run(at, id);
    },

    /** Atomically spend one autonomous hop. False when the room is out of hops. */
    claimHop(id: RoomId, at: number): boolean {
      const res = db
        .query<void, [number, string]>(
          "UPDATE multi_user_rooms SET autonomous_hops_used = autonomous_hops_used + 1, updated_at = ? WHERE id = ? AND autonomous_hops_used < max_autonomous_hops",
        )
        .run(at, id);
      return res.changes > 0;
    },

    /** Halt the chain: no hops left until a person speaks again. */
    exhaustHops(id: RoomId, at: number): void {
      db.query<void, [number, string]>(
        "UPDATE multi_user_rooms SET autonomous_hops_used = max_autonomous_hops, updated_at = ? WHERE id = ?",
      ).run(at, id);
    },

    // --- members -----------------------------------------------------------
    getMember(roomId: RoomId, userId: UserId): StoredRoomMember | null {
      const row = db
        .query<MemberRow, [string, string]>(
          "SELECT room_id, user_id, role, status, joined_at FROM multi_user_room_members WHERE room_id = ? AND user_id = ?",
        )
        .get(roomId, userId);
      return row ? memberFromRow(row) : null;
    },

    isActiveMember(roomId: RoomId, userId: UserId): boolean {
      return (
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM multi_user_room_members WHERE room_id = ? AND user_id = ? AND status = 'active'",
          )
          .get(roomId, userId) !== null
      );
    },

    listActiveMembers(roomId: RoomId): StoredRoomMember[] {
      return db
        .query<MemberRow, [string]>(
          "SELECT room_id, user_id, role, status, joined_at FROM multi_user_room_members WHERE room_id = ? AND status = 'active' ORDER BY joined_at, user_id",
        )
        .all(roomId)
        .map(memberFromRow);
    },

    /** Add a member, or bring a former member back; an owner stays an owner. */
    upsertMember(
      roomId: RoomId,
      userId: UserId,
      role: RoomMemberRole,
      status: RoomMemberStatus,
      at: number,
    ): StoredRoomMember {
      db.query<void, [string, string, string, string, number]>(
        "INSERT INTO multi_user_room_members (room_id, user_id, role, status, joined_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (room_id, user_id) DO UPDATE SET status = excluded.status, joined_at = excluded.joined_at",
      ).run(roomId, userId, role, status, at);
      const member = this.getMember(roomId, userId);
      if (!member) throw new Error("room member vanished");
      return member;
    },

    setMemberStatus(
      roomId: RoomId,
      userId: UserId,
      status: RoomMemberStatus,
    ): void {
      db.query<void, [string, string, string]>(
        "UPDATE multi_user_room_members SET status = ? WHERE room_id = ? AND user_id = ?",
      ).run(status, roomId, userId);
    },

    // --- bots --------------------------------------------------------------
    listBots(roomId: RoomId): StoredRoomBot[] {
      return db
        .query<BotRow, [string]>(
          "SELECT room_id, bot_id, owner_user_id, autonomous_consent, added_at FROM multi_user_room_bots WHERE room_id = ? ORDER BY added_at, bot_id",
        )
        .all(roomId)
        .map(botFromRow);
    },

    getBot(roomId: RoomId, botId: BotId): StoredRoomBot | null {
      const row = db
        .query<BotRow, [string, string]>(
          "SELECT room_id, bot_id, owner_user_id, autonomous_consent, added_at FROM multi_user_room_bots WHERE room_id = ? AND bot_id = ?",
        )
        .get(roomId, botId);
      return row ? botFromRow(row) : null;
    },

    addBot(
      roomId: RoomId,
      botId: BotId,
      ownerUserId: UserId,
      at: number,
      autonomousConsent = false,
    ): void {
      db.query<void, [string, string, string, number, number]>(
        "INSERT OR IGNORE INTO multi_user_room_bots (room_id, bot_id, owner_user_id, autonomous_consent, added_at) VALUES (?, ?, ?, ?, ?)",
      ).run(roomId, botId, ownerUserId, autonomousConsent ? 1 : 0, at);
    },

    setBotAutonomousConsent(
      roomId: RoomId,
      botId: BotId,
      consent: boolean,
    ): void {
      db.query<void, [number, string, string]>(
        "UPDATE multi_user_room_bots SET autonomous_consent = ? WHERE room_id = ? AND bot_id = ?",
      ).run(consent ? 1 : 0, roomId, botId);
    },

    clearAutonomousConsent(roomId: RoomId, keepOwnerUserId?: UserId): void {
      if (keepOwnerUserId !== undefined) {
        db.query<void, [string, string]>(
          "UPDATE multi_user_room_bots SET autonomous_consent = 0 WHERE room_id = ? AND owner_user_id <> ?",
        ).run(roomId, keepOwnerUserId);
        return;
      }
      db.query<void, [string]>(
        "UPDATE multi_user_room_bots SET autonomous_consent = 0 WHERE room_id = ?",
      ).run(roomId);
    },

    removeBot(roomId: RoomId, botId: BotId): boolean {
      return (
        db
          .query<void, [string, string]>(
            "DELETE FROM multi_user_room_bots WHERE room_id = ? AND bot_id = ?",
          )
          .run(roomId, botId).changes > 0
      );
    },

    removeBotEverywhere(botId: BotId): RoomId[] {
      const rows = db
        .query<{ room_id: string }, [string]>(
          "SELECT DISTINCT room_id FROM multi_user_room_bots WHERE bot_id = ?",
        )
        .all(botId);
      db.query<void, [string]>(
        "DELETE FROM multi_user_room_bots WHERE bot_id = ?",
      ).run(botId);
      return rows.map((r) =>
        parseStored(RoomId, "room bot", r.room_id, r.room_id),
      );
    },

    removeBotsOwnedBy(roomId: RoomId, ownerUserId: UserId): BotId[] {
      const rows = db
        .query<{ bot_id: string }, [string, string]>(
          "SELECT bot_id FROM multi_user_room_bots WHERE room_id = ? AND owner_user_id = ?",
        )
        .all(roomId, ownerUserId);
      db.query<void, [string, string]>(
        "DELETE FROM multi_user_room_bots WHERE room_id = ? AND owner_user_id = ?",
      ).run(roomId, ownerUserId);
      return rows.map((r) => r.bot_id as BotId);
    },

    // --- messages ----------------------------------------------------------
    addMessage(input: NewRoomMessage): StoredRoomMessage {
      db.query<
        void,
        [
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
          string,
          string | null,
          number,
        ]
      >(
        "INSERT INTO multi_user_room_messages (id, room_id, sender_kind, sender_user_id, sender_bot_id, run_id, text, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        input.id,
        input.roomId,
        input.senderKind,
        input.senderUserId ?? null,
        input.senderBotId ?? null,
        input.runId ?? null,
        input.text,
        input.metadata ? json(input.metadata) : null,
        input.at,
      );
      db.query<void, [number, string]>(
        "UPDATE multi_user_rooms SET updated_at = ? WHERE id = ?",
      ).run(input.at, input.roomId);
      const row = db
        .query<MessageRow, [string]>(
          "SELECT id, room_id, sender_kind, sender_user_id, sender_bot_id, run_id, text, metadata, created_at FROM multi_user_room_messages WHERE id = ?",
        )
        .get(input.id);
      if (!row) throw new Error("room message vanished");
      return messageFromRow(row);
    },

    /** The newest `limit` messages, oldest first. */
    listMessages(roomId: RoomId, limit: number): StoredRoomMessage[] {
      return db
        .query<MessageRow, [string, number]>(
          `SELECT id, room_id, sender_kind, sender_user_id, sender_bot_id, run_id, text, metadata, created_at
           FROM (
             SELECT rowid AS rid, id, room_id, sender_kind, sender_user_id, sender_bot_id, run_id, text, metadata, created_at
             FROM multi_user_room_messages WHERE room_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, rid`,
        )
        .all(roomId, limit)
        .map(messageFromRow);
    },

    /**
     * True when anyone but `ownerUserId` (another user, another user's bot, or a sender whose
     * account is gone) has spoken in the room. Such a room's content is untrusted for them.
     */
    hasMessageFromOthers(roomId: RoomId, ownerUserId: UserId): boolean {
      return (
        db
          .query<{ one: number }, [string, string]>(
            "SELECT 1 AS one FROM multi_user_room_messages WHERE room_id = ? AND sender_kind IN ('user', 'bot') AND (sender_user_id IS NULL OR sender_user_id <> ?) LIMIT 1",
          )
          .get(roomId, ownerUserId) !== null
      );
    },

    /** Bot replies posted since the last person spoke, oldest first (loop detection). */
    botRepliesSinceHuman(roomId: RoomId): string[] {
      return db
        .query<{ text: string }, [string, string]>(
          `SELECT text FROM multi_user_room_messages
           WHERE room_id = ? AND sender_kind = 'bot'
             AND rowid > COALESCE(
               (SELECT MAX(rowid) FROM multi_user_room_messages WHERE room_id = ? AND sender_kind = 'user'),
               0)
           ORDER BY rowid`,
        )
        .all(roomId, roomId)
        .map((r) => r.text);
    },

    // --- turns -------------------------------------------------------------
    insertTurn(input: NewRoomTurn): StoredRoomTurn {
      db.query<
        void,
        [
          string,
          string,
          string,
          string,
          string,
          string | null,
          string,
          number,
          string,
          string | null,
          number,
          number,
        ]
      >(
        "INSERT INTO multi_user_room_turns (id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id, mode, hop_number, status, prompt_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        input.id,
        input.roomId,
        input.targetBotId,
        input.targetOwnerUserId,
        input.requestedByUserId,
        input.sourceMessageId ?? null,
        input.mode,
        input.hopNumber,
        input.status,
        input.promptNote ?? null,
        input.at,
        input.at,
      );
      const turn = this.getTurn(input.id);
      if (!turn) throw new Error("room turn vanished");
      return turn;
    },

    getTurn(id: RoomTurnId): StoredRoomTurn | null {
      const row = db
        .query<TurnRow, [string]>(
          "SELECT id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id, mode, hop_number, status, prompt_note, run_id, error, created_at, updated_at FROM multi_user_room_turns WHERE id = ?",
        )
        .get(id);
      return row ? turnFromRow(row) : null;
    },

    /** The newest `limit` turns, oldest first. */
    listTurns(roomId: RoomId, limit: number): StoredRoomTurn[] {
      return db
        .query<TurnRow, [string, number]>(
          `SELECT id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id,
                  mode, hop_number, status, prompt_note, run_id, error, created_at, updated_at
           FROM (
             SELECT rowid AS rid, * FROM multi_user_room_turns WHERE room_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           ) ORDER BY created_at, rid`,
        )
        .all(roomId, limit)
        .map(turnFromRow);
    },

    /** Pending or running turns of one room (oldest first). */
    openTurns(roomId: RoomId): StoredRoomTurn[] {
      return db
        .query<TurnRow, [string]>(
          "SELECT id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id, mode, hop_number, status, prompt_note, run_id, error, created_at, updated_at FROM multi_user_room_turns WHERE room_id = ? AND status IN ('pending_owner', 'running') ORDER BY created_at, rowid",
        )
        .all(roomId)
        .map(turnFromRow);
    },

    /** Every turn the Hub believes is running (boot-time crash recovery). */
    runningTurns(): StoredRoomTurn[] {
      return db
        .query<TurnRow, []>(
          "SELECT id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id, mode, hop_number, status, prompt_note, run_id, error, created_at, updated_at FROM multi_user_room_turns WHERE status = 'running'",
        )
        .all()
        .map(turnFromRow);
    },

    turnByRunId(runId: RunId): StoredRoomTurn | null {
      const row = db
        .query<TurnRow, [string]>(
          "SELECT id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id, mode, hop_number, status, prompt_note, run_id, error, created_at, updated_at FROM multi_user_room_turns WHERE run_id = ?",
        )
        .get(runId);
      return row ? turnFromRow(row) : null;
    },

    /** Number of turns per room awaiting this user's approval. */
    pendingCountsFor(userId: UserId): Map<RoomId, number> {
      const rows = db
        .query<{ room_id: string; n: number }, [string]>(
          "SELECT room_id, COUNT(*) AS n FROM multi_user_room_turns WHERE target_owner_user_id = ? AND status = 'pending_owner' GROUP BY room_id",
        )
        .all(userId);
      return new Map(
        rows.map((r) => [
          parseStored(RoomId, "room turn", r.room_id, r.room_id),
          r.n,
        ]),
      );
    },

    /**
     * Move a turn from one of `from` to `to`, only if it is still in that state (so two
     * racing approvals can't both start the bot). Null when it already moved on.
     */
    transitionTurn(
      id: RoomTurnId,
      from: readonly RoomTurnStatus[],
      to: RoomTurnStatus,
      change: TurnTransition,
    ): StoredRoomTurn | null {
      for (const status of from) {
        const res = db
          .query<
            void,
            [string, string | null, string | null, number, string, string]
          >(
            "UPDATE multi_user_room_turns SET status = ?, run_id = COALESCE(?, run_id), error = COALESCE(?, error), updated_at = ? WHERE id = ? AND status = ?",
          )
          .run(
            to,
            change.runId ?? null,
            change.error ?? null,
            change.at,
            id,
            status,
          );
        if (res.changes > 0) return this.getTurn(id);
      }
      return null;
    },

    /** Record the run a turn started (status unchanged). */
    setTurnRun(id: RoomTurnId, runId: RunId, at: number): void {
      db.query<void, [string, number, string]>(
        "UPDATE multi_user_room_turns SET run_id = ?, updated_at = ? WHERE id = ?",
      ).run(runId, at, id);
    },
  };
}

function parseMetadata(
  text: string | null,
): Record<string, unknown> | undefined {
  if (text === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export type RoomsRepo = ReturnType<typeof roomsRepo>;
