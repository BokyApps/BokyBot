/**
 * Secret requests and the secrets they filled, in SQLite (H-61). Every statement is scoped by
 * `user_id`, except `cancelAllPending`, the startup sweep: no run outlives the process, so
 * no request from before it can still be answered. Neither table holds a value: that is in
 * `vault_entries`, and a `user_secrets` row goes with its vault entry.
 */
import type { Database } from "bun:sqlite";
import {
  type RunId,
  SecretRequest,
  type SecretRequestId,
  type UserId,
  UserSecret,
} from "@bokybot/protocol";
import {
  bit,
  compact,
  json,
  jsonOrNull,
  parseInput,
  parseStored,
  readJson,
} from "../storage/util.ts";

interface RequestRow {
  id: string;
  user_id: string;
  bot_id: string;
  run_id: string;
  conversation_id: string;
  call_id: string;
  label: string;
  purpose: string;
  binding: string;
  item: string | null;
  tainted: number;
  taint_sources: string | null;
  status: string;
  delivery: string | null;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

interface SecretRow {
  id: string;
  bot_id: string;
  label: string;
  binding: string;
  created_at: number;
}

const REQUEST_COLUMNS =
  "id, user_id, bot_id, run_id, conversation_id, call_id, label, purpose, binding, item, tainted, taint_sources, status, delivery, created_at, expires_at, resolved_at";

export function secretsRepo(db: Database) {
  const requestFrom = (r: RequestRow): SecretRequest =>
    parseStored(
      SecretRequest,
      "secret request",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        botId: r.bot_id,
        runId: r.run_id,
        conversationId: r.conversation_id,
        callId: r.call_id,
        label: r.label,
        purpose: r.purpose,
        use: readJson(r.binding, "secret request", r.id, "binding"),
        item: readJson(r.item, "secret request", r.id, "item"),
        tainted: r.tainted === 1,
        taintSources: readJson(
          r.taint_sources,
          "secret request",
          r.id,
          "taint_sources",
        ),
        status: r.status,
        delivery: r.delivery,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        resolvedAt: r.resolved_at,
      }),
    );
  const secretFrom = (r: SecretRow): UserSecret =>
    parseStored(UserSecret, "user secret", r.id, {
      handle: r.id,
      label: r.label,
      use: readJson(r.binding, "user secret", r.id, "binding"),
      botId: r.bot_id,
      createdAt: r.created_at,
    });

  return {
    createRequest(input: SecretRequest): SecretRequest {
      const q = parseInput(SecretRequest, "secret request", input);
      db.query(
        `INSERT INTO secret_requests (${REQUEST_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        q.id,
        q.userId,
        q.botId,
        q.runId,
        q.conversationId,
        q.callId,
        q.label,
        q.purpose,
        json(q.use),
        jsonOrNull(q.item),
        bit(q.tainted),
        jsonOrNull(q.taintSources),
        q.status,
        q.delivery ?? null,
        q.createdAt,
        q.expiresAt,
        q.resolvedAt ?? null,
      );
      return q;
    },

    getRequest(userId: UserId, id: SecretRequestId): SecretRequest | null {
      const row = db
        .query<RequestRow, [string, string]>(
          `SELECT ${REQUEST_COLUMNS} FROM secret_requests WHERE id = ? AND user_id = ?`,
        )
        .get(id, userId);
      return row ? requestFrom(row) : null;
    },

    /** Pending or active-delivery secret requests for `userId` (newest first). */
    listPendingRequests(userId: UserId, limit = 200): SecretRequest[] {
      return db
        .query<RequestRow, [string, number]>(
          `SELECT ${REQUEST_COLUMNS} FROM secret_requests
           WHERE user_id = ? AND (status = 'pending' OR delivery = 'submitting')
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(userId, Math.max(1, Math.min(limit, 500)))
        .map(requestFrom);
    },

    /** How many requests a run has raised, and how many of them are still pending. */
    countForRun(
      userId: UserId,
      runId: RunId,
    ): { total: number; pending: number } {
      const row = db
        .query<{ total: number; pending: number | null }, [string, string]>(
          `SELECT COUNT(*) AS total, SUM(status = 'pending') AS pending
           FROM secret_requests WHERE user_id = ? AND run_id = ?`,
        )
        .get(userId, runId);
      return { total: row?.total ?? 0, pending: row?.pending ?? 0 };
    },

    /**
     * Settles a pending request: a compare-and-set from `pending`, so a request is answered
     * once. Null if it wasn't this user's or wasn't pending any more. OB-92: a request whose
     * value is being typed (`delivery = 'submitting'`) isn't settled here: only its
     * delivery's own answer settles it (`finishDelivery`).
     */
    resolve(
      userId: UserId,
      id: SecretRequestId,
      status: "submitted" | "cancelled" | "expired",
      at: number,
    ): SecretRequest | null {
      const row = db
        .query<RequestRow, [string, number, string, string]>(
          `UPDATE secret_requests SET status = ?, resolved_at = ?
           WHERE id = ? AND user_id = ? AND status = 'pending' AND delivery IS NULL
           RETURNING ${REQUEST_COLUMNS}`,
        )
        .get(status, at, id, userId);
      return row ? requestFrom(row) : null;
    },

    /**
     * OB-92: marks a pending terminal request `submitting`, once: a compare-and-set, so a
     * second submit (another tab) can't start a second delivery. Null otherwise.
     */
    beginDelivery(userId: UserId, id: SecretRequestId): SecretRequest | null {
      const row = db
        .query<RequestRow, [string, string]>(
          `UPDATE secret_requests SET delivery = 'submitting'
           WHERE id = ? AND user_id = ? AND status = 'pending' AND delivery IS NULL
           RETURNING ${REQUEST_COLUMNS}`,
        )
        .get(id, userId);
      return row ? requestFrom(row) : null;
    },

    /**
     * OB-92: settles a `submitting` request with what the node answered. Null if it wasn't
     * submitting (it was already settled).
     */
    /**
     * OB-95: settles a pending request with a `delivery` outcome in one compare-and-set
     * (used for `use: { kind: "sudo" }`, where storing in memory is synchronous and never
     * needs a `submitting` state). Null if it wasn't pending.
     */
    resolveDelivery(
      userId: UserId,
      id: SecretRequestId,
      status: "submitted" | "cancelled",
      delivery: "entered" | "not_entered",
      at: number,
    ): SecretRequest | null {
      const row = db
        .query<RequestRow, [string, string, number, string, string]>(
          `UPDATE secret_requests SET status = ?, delivery = ?, resolved_at = ?
           WHERE id = ? AND user_id = ? AND status = 'pending' AND delivery IS NULL
           RETURNING ${REQUEST_COLUMNS}`,
        )
        .get(status, delivery, at, id, userId);
      return row ? requestFrom(row) : null;
    },

    finishDelivery(
      userId: UserId,
      id: SecretRequestId,
      outcome: "entered" | "not_entered" | "unknown",
      at: number,
    ): SecretRequest | null {
      const row = db
        .query<RequestRow, [string, string, number, string, string]>(
          `UPDATE secret_requests SET status = ?, delivery = ?, resolved_at = ?
           WHERE id = ? AND user_id = ? AND status = 'pending' AND delivery = 'submitting'
           RETURNING ${REQUEST_COLUMNS}`,
        )
        .get(
          outcome === "not_entered" ? "cancelled" : "submitted",
          outcome,
          at,
          id,
          userId,
        );
      return row ? requestFrom(row) : null;
    },

    /**
     * Cancels every pending request (startup: nothing waits on them any more). OB-92: one
     * whose value was being typed when the Hub stopped may have reached the terminal, so it
     * ends `submitted` with delivery `unknown`, never "cancelled, nothing typed".
     */
    cancelAllPending(at: number): SecretRequest[] {
      const unknown = db
        .query<RequestRow, [number]>(
          `UPDATE secret_requests SET status = 'submitted', delivery = 'unknown', resolved_at = ?
           WHERE status = 'pending' AND delivery = 'submitting' RETURNING ${REQUEST_COLUMNS}`,
        )
        .all(at)
        .map(requestFrom);
      const cancelled = db
        .query<RequestRow, [number]>(
          `UPDATE secret_requests SET status = 'cancelled', resolved_at = ?
           WHERE status = 'pending' RETURNING ${REQUEST_COLUMNS}`,
        )
        .all(at)
        .map(requestFrom);
      return [...unknown, ...cancelled];
    },

    addSecret(userId: UserId, input: UserSecret): void {
      const s = parseInput(UserSecret, "user secret", input);
      db.query(
        `INSERT INTO user_secrets (id, user_id, bot_id, label, binding, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(s.handle, userId, s.botId, s.label, json(s.use), s.createdAt);
    },

    getSecret(userId: UserId, handle: string): UserSecret | null {
      const row = db
        .query<SecretRow, [string, string]>(
          `SELECT id, bot_id, label, binding, created_at FROM user_secrets
           WHERE id = ? AND user_id = ?`,
        )
        .get(handle, userId);
      return row ? secretFrom(row) : null;
    },

    listSecrets(userId: UserId, limit: number): UserSecret[] {
      return db
        .query<SecretRow, [string, number]>(
          `SELECT id, bot_id, label, binding, created_at FROM user_secrets
           WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit)
        .map(secretFrom);
    },

    /**
     * Every secret of the user's, for Emergency Purge (SV-02): the list method caps at
     * `LIMITS.list`, but a purge must leave nothing behind.
     */
    listAllSecrets(userId: UserId): UserSecret[] {
      return db
        .query<SecretRow, [string]>(
          `SELECT id, bot_id, label, binding, created_at FROM user_secrets
           WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
        )
        .all(userId)
        .map(secretFrom);
    },
  };
}

export type SecretsRepo = ReturnType<typeof secretsRepo>;
