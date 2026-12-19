import type { Database } from "bun:sqlite";
import type {
  AttachmentId,
  AttachmentMediaType,
  UserId,
} from "@bokybot/protocol";
import { atomically, type Bind } from "./util.ts";

export interface AttachmentRow {
  id: AttachmentId;
  userId: UserId;
  callId: string;
  mediaType: AttachmentMediaType;
  size: number;
  name: string | null;
  createdAt: number;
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

  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qGet = db.query<Row, [string, string]>(
    `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE id = ? AND user_id = ?`,
  );
  const qClaim = db.query<void, [number, string, string]>(
    "UPDATE attachments SET claimed_at = ? WHERE id = ? AND user_id = ? AND claimed_at IS NULL",
  );
  const qCount = db.query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM attachments WHERE user_id = ?",
  );
  const qBytes = db.query<{ n: number | null }, [string]>(
    "SELECT SUM(size) AS n FROM attachments WHERE user_id = ?",
  );
  const qOldest = db.query<Row, [string]>(
    `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE user_id = ? ORDER BY created_at, rowid LIMIT 1`,
  );
  const qUnclaimedBefore = db.query<Row, [number]>(
    `SELECT id, user_id, call_id, media_type, size, name, created_at, claimed_at FROM attachments WHERE claimed_at IS NULL AND created_at < ?`,
  );
  const qRemove = db.query<void, [string, string]>(
    "DELETE FROM attachments WHERE id = ? AND user_id = ?",
  );
  const qRemoveUnclaimed = db.query<void, [string]>(
    "DELETE FROM attachments WHERE id = ? AND claimed_at IS NULL",
  );

  return {
    create(userId: UserId, input: NewAttachmentRow): AttachmentRow {
      qInsert.run(
        input.id,
        userId,
        input.callId,
        input.mediaType,
        input.size,
        input.name,
        input.createdAt,
        input.claimedAt,
      );
      return { ...input, userId };
    },

    get(userId: UserId, id: AttachmentId): AttachmentRow | null {
      const row = qGet.get(id, userId);
      return row ? fromRow(row) : null;
    },

    claim(
      userId: UserId,
      ids: readonly AttachmentId[],
      at: number,
    ): AttachmentRow[] | null {
      if (ids.length === 0) return [];
      return atomically(db, (): AttachmentRow[] | null => {
        const rows: AttachmentRow[] = [];
        for (const id of ids) {
          const row = qGet.get(id, userId);
          if (!row || row.claimed_at !== null) return null;
          rows.push(fromRow(row));
        }
        for (const row of rows) {
          if (qClaim.run(at, row.id, userId).changes !== 1) return null;
        }
        return rows;
      });
    },

    count(userId: UserId): number {
      return qCount.get(userId)?.n ?? 0;
    },

    bytes(userId: UserId): number {
      return qBytes.get(userId)?.n ?? 0;
    },

    oldest(userId: UserId): AttachmentRow | null {
      const row = qOldest.get(userId);
      return row ? fromRow(row) : null;
    },

    unclaimedBefore(before: number): AttachmentRow[] {
      return qUnclaimedBefore.all(before).map(fromRow);
    },

    remove(userId: UserId, id: AttachmentId): boolean {
      return qRemove.run(id, userId).changes > 0;
    },

    removeUnclaimed(id: AttachmentId): boolean {
      return qRemoveUnclaimed.run(id).changes > 0;
    },
  };
}

export type AttachmentsRepo = ReturnType<typeof attachmentsRepo>;
