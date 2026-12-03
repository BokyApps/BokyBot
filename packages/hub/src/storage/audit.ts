import type { Database } from "bun:sqlite";
import {
  ApprovalId,
  ArgsHash,
  AuditEntry,
  BotId,
  DeviceId,
  RunId,
  Timestamp,
  ToolCallId,
  ToolName,
  UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { StorageError } from "./errors.ts";
import {
  bit,
  compact,
  jsonOrNull,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

/**
 * The audit log (H-14, INV-20): one row per tool call, written BEFORE dispatch with
 * `open` and closed after with `close`. Rows are append-only. There is deliberately no
 * delete and no general update: `close` is the only write to an existing row, and it only
 * touches a row that is still open. The table's triggers enforce the same rules underneath.
 *
 * Every read and write takes the `userId` the action is attributed to, and scopes by it.
 * `detail` is a small JSON object for the Hub's own use; it is never part of the protocol's
 * `AuditEntry`, and `args_hash` holds the hash of the arguments, never the arguments.
 */

/** The largest `detail` the log accepts. A row is a record of a decision, not a payload. */
const MAX_DETAIL_CHARS = 8 * 1024;

const Short = z.string().min(1).max(64);
/** The readable line an owner reads (SB-07). The Hub writes it; it never carries an argument. */
const Summary = z.string().min(1).max(240);
const Detail = z
  .record(z.string(), z.unknown())
  .refine((d) => JSON.stringify(d).length <= MAX_DETAIL_CHARS, {
    message: `detail must be at most ${MAX_DETAIL_CHARS} characters of JSON`,
  });

const NewEntry = z.object({
  userId: UserId,
  ts: Timestamp,
  kind: Short,
  botId: BotId.optional(),
  runId: RunId.optional(),
  callId: ToolCallId.optional(),
  deviceId: DeviceId.optional(),
  tool: ToolName.optional(),
  argsHash: ArgsHash.optional(),
  approvalId: ApprovalId.optional(),
  decision: Short.optional(),
  approverUserId: UserId.optional(),
  userVerified: z.boolean().optional(),
  summary: Summary.optional(),
  detail: Detail.optional(),
});

const Outcome = z.object({
  status: Short,
  closedAt: Timestamp,
  detail: Detail.optional(),
});

/** A stored row: the client's view plus what the Hub keeps to itself. */
const StoredEntry = AuditEntry.extend({
  userId: UserId,
  approverUserId: UserId.optional(),
  userVerified: z.boolean().optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});

export type AuditRecord = z.infer<typeof StoredEntry>;

export type NewAuditEntry = z.input<typeof NewEntry>;
export type AuditOutcome = z.input<typeof Outcome>;

/**
 * `since` and `until` are inclusive epoch ms. `beforeId` returns rows older than that id
 * (the paging cursor). `limit` defaults to 100 and is clamped to 1..500. `botId` and `kind`
 * narrow the log to one bot's activity (SB-07); they only ever narrow the caller's own rows.
 */
export interface AuditFilter {
  botId?: BotId | undefined;
  kind?: string | undefined;
  runId?: RunId | undefined;
  deviceId?: DeviceId | undefined;
  tool?: ToolName | undefined;
  since?: number | undefined;
  until?: number | undefined;
  beforeId?: number | undefined;
  limit?: number | undefined;
}

interface AuditRow {
  id: number;
  user_id: string;
  ts: number;
  kind: string;
  bot_id: string | null;
  run_id: string | null;
  call_id: string | null;
  device_id: string | null;
  tool: string | null;
  args_hash: string | null;
  approval_id: string | null;
  decision: string | null;
  approver_user_id: string | null;
  user_verified: number | null;
  status: string | null;
  closed_at: number | null;
  summary: string | null;
  detail: string | null;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

export function auditRepo(db: Database) {
  const fromRow = (r: AuditRow): AuditRecord =>
    parseStored(
      StoredEntry,
      "audit entry",
      String(r.id),
      compact({
        id: r.id,
        userId: r.user_id,
        ts: r.ts,
        kind: r.kind,
        botId: r.bot_id,
        runId: r.run_id,
        callId: r.call_id,
        deviceId: r.device_id,
        tool: r.tool,
        argsHash: r.args_hash,
        approvalId: r.approval_id,
        decision: r.decision,
        approverUserId: r.approver_user_id,
        userVerified:
          r.user_verified === null ? undefined : r.user_verified === 1,
        status: r.status,
        closedAt: r.closed_at,
        summary: r.summary ?? undefined,
        detail: readJson(r.detail, "audit entry", String(r.id), "detail"),
      }),
    );

  return {
    /**
     * Writes an open row (closed_at NULL) and returns its id. Call it before the tool is
     * dispatched, so a crash mid-call leaves a visible open row rather than no record.
     */
    open(entry: NewAuditEntry): number {
      const e = parseInput(NewEntry, "audit entry", entry);
      const result = db
        .query(
          `INSERT INTO audit_log
             (user_id, ts, kind, bot_id, run_id, call_id, device_id, tool, args_hash,
              approval_id, decision, approver_user_id, user_verified, summary, detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          e.userId,
          e.ts,
          e.kind,
          e.botId ?? null,
          e.runId ?? null,
          e.callId ?? null,
          e.deviceId ?? null,
          e.tool ?? null,
          e.argsHash ?? null,
          e.approvalId ?? null,
          e.decision ?? null,
          e.approverUserId ?? null,
          e.userVerified === undefined ? null : bit(e.userVerified),
          e.summary ?? null,
          jsonOrNull(e.detail),
        );
      return Number(result.lastInsertRowid);
    },

    /**
     * Closes an open row of `userId`'s. Only status, closed_at and detail change, and only
     * while the row is still open, so a closed row never changes again. An omitted `detail`
     * keeps the one written at open. Returns false if no open row matched, including when
     * the id belongs to another user (which must look the same as a missing row).
     */
    close(userId: UserId, id: number, outcome: AuditOutcome): boolean {
      const o = parseInput(Outcome, "audit outcome", outcome);
      return (
        db
          .query(
            `UPDATE audit_log SET status = ?, closed_at = ?, detail = COALESCE(?, detail)
             WHERE id = ? AND user_id = ? AND closed_at IS NULL`,
          )
          .run(o.status, o.closedAt, jsonOrNull(o.detail), id, userId).changes >
        0
      );
    },

    /** The user's own rows, newest first. Never another user's, whatever the filter says. */
    list(userId: UserId, filter: AuditFilter = {}): AuditRecord[] {
      // One literal statement: an absent filter binds NULL and matches everything. The
      // table's `user_id` predicate always applies, so the filters can only narrow.
      const f = {
        botId: filter.botId ?? null,
        kind: filter.kind ?? null,
        runId: filter.runId ?? null,
        deviceId: filter.deviceId ?? null,
        tool: filter.tool ?? null,
        since: filter.since ?? null,
        until: filter.until ?? null,
        beforeId: filter.beforeId ?? null,
      };
      return db
        .query<AuditRow, (string | number | null)[]>(
          `SELECT id, user_id, ts, kind, bot_id, run_id, call_id, device_id, tool,
             args_hash, approval_id, decision, approver_user_id, user_verified, status,
             closed_at, summary, detail
           FROM audit_log
           WHERE user_id = ?
             AND (? IS NULL OR bot_id = ?)
             AND (? IS NULL OR kind = ?)
             AND (? IS NULL OR run_id = ?)
             AND (? IS NULL OR device_id = ?)
             AND (? IS NULL OR tool = ?)
             AND (? IS NULL OR ts >= ?)
             AND (? IS NULL OR ts <= ?)
             AND (? IS NULL OR id < ?)
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(
          userId,
          f.botId,
          f.botId,
          f.kind,
          f.kind,
          f.runId,
          f.runId,
          f.deviceId,
          f.deviceId,
          f.tool,
          f.tool,
          f.since,
          f.since,
          f.until,
          f.until,
          f.beforeId,
          f.beforeId,
          clampLimit(filter.limit),
        )
        .map(fromRow);
    },
  };
}

export type AuditRepo = ReturnType<typeof auditRepo>;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isFinite(limit)) {
    throw new StorageError("invalid_input", "limit must be a number");
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}
