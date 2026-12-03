import type { Database } from "bun:sqlite";
import type {
  AttachmentId,
  AttachmentMediaType,
  UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";

/**
 * The stored half of an attachment (U-23): the metadata. The bytes are a file in the data
 * directory named after the id, so nothing here holds image data and the id is the only
 * thing a client ever sees.
 *
 * OB-47: a person's own upload starts **unclaimed** (`claimedAt` null) and is claimed when
 * the chat message that names it is stored. Every other attachment (a tool's image, a file
 * a bot sent) is claimed from the moment it exists.
 */
export interface AttachmentRow {
  id: AttachmentId;
  userId: UserId;
  /** The tool call that produced it: what ties the image to its run's user (INV-03). */
  callId: string;
  mediaType: AttachmentMediaType;
  size: number;
  name: string | null;
  createdAt: number;
  /** OB-47: when a chat message claimed this upload; null means it is still unclaimed. */
  claimedAt: number | null;
}

export type NewAttachmentRow = Omit<AttachmentRow, "userId">;

interface Row {
  id: string;
  user_id: string;
  call_id: string;
  media_type: string;
  size: number;
  name: string | null;
  created_at: number;
  claimed_at: number | null;
}

/**
 * Attachments (U-23). Every read and write is scoped by `userId`, like every other
 * user-owned table: another user's attachment is invisible, not merely hidden.
 */
export function attachmentsRepo(db: Database) {
  const fromRow = (r: Row): AttachmentRow => ({
    id: r.id as AttachmentId,
    userId: r.user_id as UserId,
    callId: r.call_id,
    mediaType: r.media_type as AttachmentMediaType,
    size: r.size,
    name: r.name,
    createdAt: r.created_at,
    claimedAt: r.claimed_at,
  });

  return {
    create(userId: UserId, input: NewAttachmentRow): AttachmentRow {
      db.query(
        `INSERT INTO attachments
           (id, user_id, call_id, media_type, size, name, created_at, claimed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.id,
        userId,
        input.callId,
        input.mediaType,
        input.size,
        input.name,
        input.createdAt,
        input.claimedAt,
      );
      const row = db
        .query<Row, [string]>(
          `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE id = ?`,
        )
        .get(input.id);
      if (!row) {
        throw new StorageError("invariant", "the attachment was not stored");
      }
      return fromRow(row);
    },

    /** The attachment, if it is this user's. Null for an unknown id or someone else's. */
    get(userId: UserId, id: AttachmentId): AttachmentRow | null {
      const row = db
        .query<Row, [string, string]>(
          `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE id = ? AND user_id = ?`,
        )
        .get(id, userId);
      return row ? fromRow(row) : null;
    },

    /**
     * OB-47: claims every id for one chat message, all or nothing. Any id that is not this
     * user's, does not exist, or is already claimed makes the whole claim fail, so a send
     * either takes exactly the ids it was given or takes none and leaves no partial state.
     */
    claim(
      userId: UserId,
      ids: readonly AttachmentId[],
      at: number,
    ): AttachmentRow[] | null {
      if (ids.length === 0) return [];
      return db.transaction((): AttachmentRow[] | null => {
        const rows: AttachmentRow[] = [];
        for (const id of ids) {
          const row = db
            .query<Row, [string, string]>(
              `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE id = ? AND user_id = ?`,
            )
            .get(id, userId);
          if (!row || row.claimed_at !== null) return null;
          rows.push(fromRow(row));
        }
        const update = db.query(
          "UPDATE attachments SET claimed_at = ? WHERE id = ? AND user_id = ? AND claimed_at IS NULL",
        );
        for (const row of rows) {
          if (update.run(at, row.id, userId).changes !== 1) return null;
        }
        return rows;
      })();
    },

    count(userId: UserId): number {
      const row = db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM attachments WHERE user_id = ?",
        )
        .get(userId);
      return row?.n ?? 0;
    },

    /** OB-31: the bytes the user's attachments hold, for the per-user byte budget. */
    bytes(userId: UserId): number {
      const row = db
        .query<{ n: number | null }, [string]>(
          "SELECT SUM(size) AS n FROM attachments WHERE user_id = ?",
        )
        .get(userId);
      return row?.n ?? 0;
    },

    /**
     * The user's oldest attachment (the eviction victim at the cap, U-23 review 2). Ties on
     * `created_at` break by insertion order.
     */
    oldest(userId: UserId): AttachmentRow | null {
      const row = db
        .query<Row, [string]>(
          `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE user_id = ?
           ORDER BY created_at, rowid LIMIT 1`,
        )
        .get(userId);
      return row ? fromRow(row) : null;
    },

    /**
     * OB-47: uploads nobody ever claimed, older than `before` (epoch ms). Across every user:
     * an abandoned upload is the Hub's own litter whatever account left it.
     */
    unclaimedBefore(before: number): AttachmentRow[] {
      return db
        .query<Row, [number]>(
          `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments
           WHERE claimed_at IS NULL AND created_at < ?`,
        )
        .all(before)
        .map(fromRow);
    },

    /** Deletes the row, if it is this user's. Its file is the caller's to delete. */
    remove(userId: UserId, id: AttachmentId): boolean {
      return (
        db
          .query("DELETE FROM attachments WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    /** Deletes an unclaimed row by id, whoever it belongs to. Only the sweep calls this. */
    removeUnclaimed(id: AttachmentId): boolean {
      return (
        db
          .query("DELETE FROM attachments WHERE id = ? AND claimed_at IS NULL")
          .run(id).changes > 0
      );
    },
  };
}

export type AttachmentsRepo = ReturnType<typeof attachmentsRepo>;
