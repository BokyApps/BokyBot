import type { Database } from "bun:sqlite";
import {
  type BotId,
  Conversation,
  type ConversationExternalApp,
  type ConversationId,
  type ExternalAppId,
  type UserId,
} from "@bokybot/protocol";
import {
  applyPatch,
  atomically,
  type Clock,
  compact,
  type Input,
  json,
  type Patch,
  pageSize,
  parseInput,
  parseStored,
} from "./util.ts";

interface ConversationRow {
  id: string;
  user_id: string;
  bot_id: string;
  title: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  kind: string | null;
  expiry_days: number | null;
}

export type NewConversation = Omit<
  Input<typeof Conversation>,
  "id" | "userId"
> & { id: ConversationId };
export type ConversationPatch = Patch<
  Conversation,
  "title" | "updatedAt" | "archivedAt" | "expiryDays"
>;
const MUTABLE = ["title", "updatedAt", "archivedAt", "expiryDays"];

/**
 * Conversations. Always one user's: a shared bot gets a separate conversation per user
 * (PR-31). The database refuses a conversation against a bot the user can't see (another
 * user's personal bot). `update` stamps `updatedAt` unless the patch sets it; `botId` never
 * changes. Deleting a conversation cascades to its messages, runs, trace steps and
 * approvals (its events are H-03's to purge).
 */
export function conversationsRepo(
  db: Database,
  now: Clock,
  /** DF-65: the owner's `sharing` switch, as `botsRepo` reads it. */
  sharing: () => boolean = () => true,
) {
  /**
   * H-51: participants, lead first, only bots the conversation's user can still see. The
   * row is written only for a visible bot, but its owner can make it private or archive it
   * afterwards, so the row alone is not enough (INV-04, review 90 #7). Position 0 is the
   * lead: it is the conversation's own `botId` and always stays, even if it was archived
   * afterwards (review 90 #9).
   */
  const participantsOf = (userId: string, conversationId: string): BotId[] =>
    db
      .query<{ bot_id: string }, [string, string, number]>(
        `SELECT p.bot_id FROM conversation_participant_bots p
         JOIN bots b ON b.id = p.bot_id
         WHERE p.user_id = ? AND p.conversation_id = ? AND p.removed_at IS NULL
           AND (p.position = 0 OR (
             b.archived_at IS NULL
             AND (b.user_id = p.user_id OR (? = 1 AND b.visibility = 'shared'
               AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = p.user_id)
               AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)))))
         ORDER BY p.position, p.rowid`,
      )
      .all(userId, conversationId, sharing() ? 1 : 0)
      .map((r) => r.bot_id as BotId);

  /**
   * Participants for several conversations in one query (review 90 #7, #8). The caller has
   * already scoped `ids` to conversations it may read, so no per-conversation user is needed.
   * A JSON array keeps one bound parameter whatever the page size.
   */
  const participantsFor = (ids: readonly string[]): Map<string, BotId[]> => {
    const out = new Map<string, BotId[]>();
    if (ids.length === 0) return out;
    const rows = db
      .query<{ conversation_id: string; bot_id: string }, [string, number]>(
        `SELECT p.conversation_id, p.bot_id FROM conversation_participant_bots p
         JOIN bots b ON b.id = p.bot_id
         WHERE p.conversation_id IN (SELECT value FROM json_each(?))
           AND p.removed_at IS NULL
           AND (p.position = 0 OR (
             b.archived_at IS NULL
             AND (b.user_id = p.user_id OR (? = 1 AND b.visibility = 'shared'
               AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = p.user_id)
               AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)))))
         ORDER BY p.position, p.rowid`,
      )
      .all(json(ids), sharing() ? 1 : 0);
    for (const r of rows) {
      const list = out.get(r.conversation_id);
      if (list) list.push(r.bot_id as BotId);
      else out.set(r.conversation_id, [r.bot_id as BotId]);
    }
    return out;
  };

  /**
   * External Bot Bridge: the external app each conversation is the dedicated thread of, in
   * one query for a page. Only an app of the conversation's own user counts, so a thread
   * row can never attach another user's app to a chat.
   */
  const externalAppsFor = (
    ids: readonly string[],
  ): Map<string, ConversationExternalApp> => {
    const out = new Map<string, ConversationExternalApp>();
    if (ids.length === 0) return out;
    const rows = db
      .query<
        { conversation_id: string; id: string; name: string; slug: string },
        [string]
      >(
        `SELECT t.conversation_id, a.id, a.name, a.slug
         FROM external_app_threads t
         JOIN external_apps a ON a.id = t.app_id
         JOIN conversations c ON c.id = t.conversation_id AND c.user_id = a.user_id
         WHERE t.conversation_id IN (SELECT value FROM json_each(?))`,
      )
      .all(json(ids));
    for (const r of rows) {
      out.set(r.conversation_id, {
        id: r.id as ExternalAppId,
        name: r.name,
        slug: r.slug,
      });
    }
    return out;
  };

  const fromRow = (
    r: ConversationRow,
    participants?: BotId[],
    external?: ConversationExternalApp | null,
  ): Conversation => {
    const ids = participants ?? participantsOf(r.user_id, r.id);
    const externalApp =
      external === undefined
        ? (externalAppsFor([r.id]).get(r.id) ?? null)
        : external;
    const kind =
      r.kind === "main"
        ? ("main" as const)
        : r.kind === "topic"
          ? ("topic" as const)
          : undefined;
    const raw = compact({
      id: r.id,
      userId: r.user_id,
      botId: r.bot_id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      archivedAt: r.archived_at,
      // Omitted rather than empty: the schema wants at least one participant.
      ...(ids.length > 0 ? { participantBotIds: ids } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(r.expiry_days !== null ? { expiryDays: r.expiry_days } : {}),
      ...(externalApp !== null ? { externalApp } : {}),
    });
    // OB-61: a topic's `null` is "never", not the absent field's 7-day default: `compact`
    // drops nulls, so it is put back after it.
    if (r.expiry_days === null && kind === "topic") raw.expiryDays = null;
    return parseStored(Conversation, "conversation", r.id, raw);
  };

  const get = (userId: UserId, id: ConversationId): Conversation | null => {
    const row = db
      .query<ConversationRow, [string, string]>(
        `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at,
           kind, expiry_days
         FROM conversations WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  const conversations = {
    create(
      userId: UserId,
      input: NewConversation,
      /**
       * OB-66: `runRecord` marks a card run's own conversation (`runCard`). It is not a chat:
       * it is archived from the start, never listed, and the one-time purge and every expiry
       * sweep leave it alone. Internal only; the wire `Conversation` never carries it.
       */
      options: { runRecord?: boolean } = {},
    ): Conversation {
      const c = parseInput(Conversation, "conversation", { ...input, userId });
      // H-51: the lead is a participant from the start (position 0). A group adds its extras
      // in the same transaction, so creation never deletes and re-inserts the lead
      // (review 6). `participantBotIds` may name the lead too; it stays first, once.
      const participants = [c.botId, ...(c.participantBotIds ?? [])].filter(
        (id, i, all) => all.indexOf(id) === i,
      );
      atomically(db, () => {
        db.query(
          `INSERT INTO conversations
             (id, user_id, bot_id, title, created_at, updated_at, archived_at, kind,
              expiry_days, run_record)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          c.id,
          c.userId,
          c.botId,
          c.title,
          c.createdAt,
          c.updatedAt,
          c.archivedAt ?? null,
          c.kind ?? null,
          c.expiryDays ?? null,
          options.runRecord ? 1 : null,
        );
        const insert = db.query(
          `INSERT INTO conversation_participant_bots
             (user_id, conversation_id, bot_id, position, added_at)
           VALUES (?, ?, ?, ?, ?)`,
        );
        participants.forEach((id, position) => {
          insert.run(userId, c.id, id, position, c.createdAt);
        });
      });
      return get(userId, c.id) as Conversation;
    },

    get,

    /** H-51: who may take a turn, lead first. Empty only in a corrupt database. */
    participants(userId: UserId, conversationId: ConversationId): BotId[] {
      return participantsOf(userId, conversationId);
    },

    /**
     * H-51: replaces the participants with `botIds`, keeping the lead (`botId`) first. The
     * lead is retained even if the caller omits it, so a conversation can never lose it.
     * Returns the ordered list, or null when the conversation isn't the caller's. The
     * database refuses a bot the caller can't see, on every insert path (INV-04,
     * `conversation_participant_bots_bot_visible`).
     */
    setParticipants(
      userId: UserId,
      conversationId: ConversationId,
      botIds: readonly BotId[],
    ): BotId[] | null {
      const conversation = get(userId, conversationId);
      if (!conversation) return null;
      const ordered: BotId[] = [];
      for (const id of [conversation.botId, ...botIds]) {
        if (!ordered.includes(id)) ordered.push(id);
      }
      // A removed bot's row is kept with `removed_at`, not deleted, so owner-read still
      // finds a group the shared bot once joined (review 90 secd3 B1). Re-adding it goes
      // through the INSERT, so the visibility trigger checks it again.
      atomically(db, () => {
        db.query(
          `UPDATE conversation_participant_bots SET removed_at = ?
           WHERE user_id = ? AND conversation_id = ? AND removed_at IS NULL`,
        ).run(now(), userId, conversationId);
        const insert = db.query(
          `INSERT INTO conversation_participant_bots
             (user_id, conversation_id, bot_id, position, added_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, bot_id) DO UPDATE SET
             position = excluded.position, added_at = excluded.added_at,
             removed_at = NULL`,
        );
        ordered.forEach((id, position) => {
          insert.run(userId, conversationId, id, position, now());
        });
      });
      return ordered;
    },

    /**
     * Reassigns a task conversation's lead bot (`bot_id`) to `newBotId`, validating that the
     * target bot is active and visible to `userId`, and placing `newBotId` first in
     * `conversation_participant_bots`.
     */
    reassignLead(
      userId: UserId,
      conversationId: ConversationId,
      newBotId: BotId,
    ): Conversation | null {
      return atomically(db, () => {
        const conversation = get(userId, conversationId);
        if (!conversation) return null;
        const visibleBot = db
          .query<{ id: string }, [string, string, number]>(
            `SELECT id FROM bots
             WHERE id = ?1 AND archived_at IS NULL
               AND (user_id = ?2 OR (?3 = 1 AND visibility = 'shared'
                 AND EXISTS (SELECT 1 FROM json_each(shared_with) WHERE value = ?2)
                 AND EXISTS (SELECT 1 FROM users u WHERE u.id = bots.user_id AND u.disabled = 0)))`,
          )
          .get(newBotId, userId, sharing() ? 1 : 0);
        if (!visibleBot) return null;
        const ts = now();
        db.query(
          "UPDATE conversations SET bot_id = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        ).run(newBotId, ts, conversationId, userId);
        const existing = participantsOf(userId, conversationId);
        const ordered: BotId[] = [newBotId];
        for (const id of existing) {
          if (!ordered.includes(id)) ordered.push(id);
        }
        db.query(
          `UPDATE conversation_participant_bots SET removed_at = ?
           WHERE user_id = ? AND conversation_id = ? AND removed_at IS NULL`,
        ).run(ts, userId, conversationId);
        const insert = db.query(
          `INSERT INTO conversation_participant_bots
             (user_id, conversation_id, bot_id, position, added_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id, bot_id) DO UPDATE SET
             position = excluded.position, added_at = excluded.added_at,
             removed_at = NULL`,
        );
        ordered.forEach((id, position) => {
          insert.run(userId, conversationId, id, position, ts);
        });
        return get(userId, conversationId);
      });
    },

    /** The user's conversations, most recently updated first. */
    list(
      userId: UserId,
      opts: { includeArchived?: boolean; limit?: number } = {},
    ): Conversation[] {
      const rows = db
        .query<ConversationRow, [string, number, number]>(
          `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at,
           kind, expiry_days
           FROM conversations WHERE user_id = ? AND (? = 1 OR archived_at IS NULL)
           ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
        )
        .all(userId, opts.includeArchived ? 1 : 0, pageSize(opts.limit));
      const byId = participantsFor(rows.map((r) => r.id));
      const external = externalAppsFor(rows.map((r) => r.id));
      return rows.map((r) =>
        fromRow(r, byId.get(r.id) ?? [], external.get(r.id) ?? null),
      );
    },

    update(
      userId: UserId,
      id: ConversationId,
      patch: ConversationPatch,
    ): Conversation | null {
      const current = get(userId, id);
      if (!current) return null;
      const merged = applyPatch("conversation", current, patch, MUTABLE);
      if (!("updatedAt" in patch)) merged.updatedAt = now();
      const next = parseInput(Conversation, "conversation", merged);
      db.query(
        `UPDATE conversations SET title = ?, updated_at = ?, archived_at = ?,
           expiry_days = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        next.title,
        next.updatedAt,
        next.archivedAt ?? null,
        next.expiryDays ?? null,
        id,
        userId,
      );
      return get(userId, id);
    },

    /**
     * OB-61: the user's one live, continuous chat with `botId`, or null before the first
     * use. An archived one is not the live chat: if a row is archived by hand, a new main is
     * made, which the partial index allows because it covers only unarchived rows. (OB-66
     * deletes chats and bots rather than archiving them, so in normal use there is none.)
     */
    main(userId: UserId, botId: BotId): Conversation | null {
      const row = db
        .query<ConversationRow, [string, string]>(
          `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at,
           kind, expiry_days FROM conversations
           WHERE user_id = ? AND bot_id = ? AND kind = 'main'
             AND archived_at IS NULL
           ORDER BY created_at, rowid LIMIT 1`,
        )
        .get(userId, botId);
      return row ? fromRow(row) : null;
    },

    /**
     * OB-61: the main chat, created on first use in one transaction, so two concurrent
     * first sends can't make two. The caller passes the id and title (the bot's name) it
     * wants; an existing row always wins.
     */
    getOrCreateMain(
      userId: UserId,
      input: { id: ConversationId; botId: BotId; title: string; at: number },
    ): Conversation {
      return atomically(db, () => {
        const existing = conversations.main(userId, input.botId);
        if (existing) return existing;
        return conversations.create(userId, {
          id: input.id,
          botId: input.botId,
          title: input.title,
          createdAt: input.at,
          updatedAt: input.at,
          kind: "main",
        });
      });
    },

    /**
     * OB-66: the topical chats idle past their own expiry, as rows for the sweep to delete.
     * A `NULL` expiry never expires; a chat with a run going or an approval waiting is left
     * for a later sweep, so a turn is never cut off mid-run. This only selects: the sweep
     * deletes each through the event stream, so its events go with it and every open client
     * gets the tombstone.
     */
    expiredTopics(at: number): Conversation[] {
      const rows = db
        .query<ConversationRow, [number]>(
          `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at,
           kind, expiry_days FROM conversations c
             WHERE c.kind = 'topic' AND c.archived_at IS NULL
               AND c.expiry_days IS NOT NULL
               AND c.updated_at < ? - c.expiry_days * 86400000
               AND NOT EXISTS (
                 SELECT 1 FROM runs r WHERE r.conversation_id = c.id
                   AND r.status IN ('queued', 'running', 'awaiting_approval')
               )
               AND NOT EXISTS (
                 SELECT 1 FROM approvals a WHERE a.conversation_id = c.id
                   AND a.status = 'pending'
               )`,
        )
        .all(at);
      return rows.map((row) => fromRow(row));
    },

    /**
     * OB-66: the card-run marker, so `conversation.delete` can refuse a run's own record.
     * A conversation that was never marked is false, as is another user's.
     */
    isRunRecord(userId: UserId, id: ConversationId): boolean {
      return (
        db
          .query<{ run_record: number | null }, [string, string]>(
            "SELECT run_record FROM conversations WHERE id = ? AND user_id = ?",
          )
          .get(id, userId)?.run_record === 1
      );
    },

    /**
     * Every conversation led by `botId`, whoever holds it (OB-66). The one read here that
     * crosses users: it is for the bot's owner deleting the bot, so the caller checks that
     * the bot is theirs first. Archived rows are included: nothing of a deleted bot is kept.
     */
    listAllWithBot(botId: BotId): Conversation[] {
      const rows = db
        .query<ConversationRow, [string]>(
          `SELECT id, user_id, bot_id, title, created_at, updated_at, archived_at,
           kind, expiry_days
           FROM conversations WHERE bot_id = ?`,
        )
        .all(botId);
      const byId = participantsFor(rows.map((r) => r.id));
      const external = externalAppsFor(rows.map((r) => r.id));
      return rows.map((r) =>
        fromRow(r, byId.get(r.id) ?? [], external.get(r.id) ?? null),
      );
    },

    /**
     * OB-66: takes `botId` out of every group it is a participant of, current or removed,
     * and returns the conversations it left. Crosses users like `listAllWithBot`: a shared
     * bot's owner deleting it. The conversations themselves stay, and each remaining
     * participant keeps its row.
     */
    dropBotFromParticipants(
      botId: BotId,
    ): { userId: UserId; conversationId: ConversationId }[] {
      const rows = db
        .query<{ user_id: string; conversation_id: string }, [string]>(
          `SELECT DISTINCT user_id, conversation_id FROM conversation_participant_bots
           WHERE bot_id = ?`,
        )
        .all(botId);
      db.query(
        "DELETE FROM conversation_participant_bots WHERE bot_id = ?",
      ).run(botId);
      return rows.map((r) => ({
        userId: r.user_id as UserId,
        conversationId: r.conversation_id as ConversationId,
      }));
    },

    /**
     * Other users' live conversations with `botId` *started* at or after `since`, newest
     * first: what a shared bot's owner may read once they turned that on (H-20). A
     * conversation begun earlier stays out entirely: its title is its first message, and
     * every later answer is written from its whole history (#36 review F1). Crosses users
     * like `listAllWithBot`: the caller checks the bot is `ownerId`'s and the setting is on.
     *
     * A group (H-51), current or former, is no exception: the owner reads everything with
     * their bot, and the member is told so (decisions.md 2026-10-14, owner-read row). So
     * "with their bot" is the lead or a participant, current or removed since, not just
     * `conversations.bot_id` (review 90 secd2 B1). Not a bot that only ran there: an H-41
     * `delegate` target never joined, and a member's own chat is no group (secd3 B1). A
     * participant row shares the conversation's user (its foreign key), so matching on
     * the conversation id alone stays inside it.
     */
    listOthersWithBot(
      botId: BotId,
      ownerId: UserId,
      since: number,
      limit = 200,
    ): Conversation[] {
      const rows = db
        .query<ConversationRow, [string, string, number, number]>(
          `SELECT c.id, c.user_id, c.bot_id, c.title, c.created_at, c.updated_at,
             c.archived_at, c.kind, c.expiry_days
           FROM conversations c
           WHERE (c.bot_id = ?1
             OR c.id IN (SELECT conversation_id FROM conversation_participant_bots
                         WHERE bot_id = ?1))
             AND c.user_id != ?2 AND c.archived_at IS NULL AND c.created_at >= ?3
           ORDER BY c.updated_at DESC, c.rowid DESC LIMIT ?4`,
        )
        .all(botId, ownerId, since, pageSize(limit, 200, 200));
      // One participants query for the page, not one per row (review 90 #8).
      const byId = participantsFor(rows.map((r) => r.id));
      const external = externalAppsFor(rows.map((r) => r.id));
      return rows.map((r) =>
        fromRow(r, byId.get(r.id) ?? [], external.get(r.id) ?? null),
      );
    },

    /** One of those conversations by id, or null (same checks as `listOthersWithBot`). */
    getOtherWithBot(
      botId: BotId,
      ownerId: UserId,
      id: ConversationId,
      since: number,
    ): Conversation | null {
      const row = db
        .query<ConversationRow, [string, string, string, number]>(
          `SELECT c.id, c.user_id, c.bot_id, c.title, c.created_at, c.updated_at,
             c.archived_at, c.kind, c.expiry_days
           FROM conversations c
           WHERE (c.bot_id = ?1
             OR c.id IN (SELECT conversation_id FROM conversation_participant_bots
                         WHERE bot_id = ?1))
             AND c.id = ?2 AND c.user_id != ?3 AND c.archived_at IS NULL
             AND c.created_at >= ?4`,
        )
        .get(botId, id, ownerId, since);
      return row ? fromRow(row) : null;
    },

    delete(userId: UserId, id: ConversationId): boolean {
      return (
        db
          .query("DELETE FROM conversations WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },
  };
  return conversations;
}

export type ConversationsRepo = ReturnType<typeof conversationsRepo>;
