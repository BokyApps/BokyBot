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
  type Bind,
  fromOptBit,
  jsonOrNull,
  optBit,
  parseInput,
  rowMapper,
} from "./util.ts";

const MAX_DETAIL_CHARS = 8 * 1024;
const Short = z.string().min(1).max(64);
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

const StoredEntry = AuditEntry.extend({
  userId: UserId,
  approverUserId: UserId.optional(),
  userVerified: z.boolean().optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});

export type AuditRecord = z.infer<typeof StoredEntry>;
export type NewAuditEntry = z.input<typeof NewEntry>;
export type AuditOutcome = z.input<typeof Outcome>;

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
  const fromRow = rowMapper<AuditRow, AuditRecord>(
    StoredEntry,
    "audit entry",
    (r) => String(r.id),
    (r, j) => ({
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
      userVerified: fromOptBit(r.user_verified),
      status: r.status,
      closedAt: r.closed_at,
      summary: r.summary ?? undefined,
      detail: j("detail", r.detail),
    }),
  );

  const qOpen = db.query<void, Bind[]>(
    `INSERT INTO audit_log
       (user_id, ts, kind, bot_id, run_id, call_id, device_id, tool, args_hash,
        approval_id, decision, approver_user_id, user_verified, summary, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qClose = db.query<
    void,
    [string, number, string | null, number, string]
  >(
    `UPDATE audit_log SET status = ?, closed_at = ?, detail = COALESCE(?, detail)
     WHERE id = ? AND user_id = ? AND closed_at IS NULL`,
  );
  const qList = db.query<AuditRow, (string | number | null)[]>(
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
     ORDER BY id DESC LIMIT ?`,
  );

  return {
    open(entry: NewAuditEntry): number {
      const e = parseInput(NewEntry, "audit entry", entry);
      const result = qOpen.run(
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
        optBit(e.userVerified),
        e.summary ?? null,
        jsonOrNull(e.detail),
      );
      return Number(result.lastInsertRowid);
    },

    close(userId: UserId, id: number, outcome: AuditOutcome): boolean {
      const o = parseInput(Outcome, "audit outcome", outcome);
      return (
        qClose.run(o.status, o.closedAt, jsonOrNull(o.detail), id, userId)
          .changes > 0
      );
    },

    list(userId: UserId, filter: AuditFilter = {}): AuditRecord[] {
      const botId = filter.botId ?? null;
      const kind = filter.kind ?? null;
      const runId = filter.runId ?? null;
      const deviceId = filter.deviceId ?? null;
      const tool = filter.tool ?? null;
      const since = filter.since ?? null;
      const until = filter.until ?? null;
      const beforeId = filter.beforeId ?? null;
      return qList
        .all(
          userId,
          botId,
          botId,
          kind,
          kind,
          runId,
          runId,
          deviceId,
          deviceId,
          tool,
          tool,
          since,
          since,
          until,
          until,
          beforeId,
          beforeId,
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
