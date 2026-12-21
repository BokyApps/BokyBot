import type { Database } from "bun:sqlite";
import {
  Approval,
  type ApprovalId,
  type ApprovalScope,
  type ApprovalStatus,
  type BotId,
  type ConversationId,
  type DeviceId,
  type Risk,
  type RunId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  atomically,
  type Bind,
  compact,
  fromOptBit,
  type Input,
  json,
  optBit,
  pageSize,
  parseInput,
  rowMapper,
} from "./util.ts";

interface ApprovalRow {
  id: string;
  user_id: string;
  run_id: string;
  conversation_id: string;
  call_id: string;
  device_id: string | null;
  tool: string;
  risk: string;
  summary: string;
  args: string;
  args_hash: string;
  reason: string;
  privileged: number | null;
  status: string;
  decided_by: string | null;
  decided_at: number | null;
  scope: string | null;
  user_verified: number | null;
  taint_sources: string | null;
  boss_reason: string | null;
  permission_grant: string | null;
  created_at: number;
  expires_at: number;
  decider_id: string | null;
}

export type NewApproval = Omit<Input<typeof Approval>, "id" | "userId"> & {
  id: ApprovalId;
};

export interface Resolution {
  status: Exclude<ApprovalStatus, "pending">;
  decidedBy?: UserId;
  decidedAt: number;
  scope?: ApprovalScope;
  userVerified?: boolean;
}

export function approvalsRepo(db: Database) {
  const fromRow = rowMapper<ApprovalRow, Approval>(
    Approval,
    "approval",
    (r) => r.id,
    (r, j) => ({
      id: r.id,
      userId: r.user_id,
      runId: r.run_id,
      conversationId: r.conversation_id,
      callId: r.call_id,
      deviceId: r.device_id,
      tool: r.tool,
      risk: r.risk,
      summary: r.summary,
      args: j("args", r.args),
      argsHash: r.args_hash,
      reason: r.reason,
      privileged: fromOptBit(r.privileged),
      status: r.status,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at,
      scope: r.scope,
      userVerified: r.user_verified === null ? null : r.user_verified === 1,
      taintSources:
        r.taint_sources === null ? null : j("taintSources", r.taint_sources),
      bossReason: r.boss_reason,
      permissionGrant:
        r.permission_grant === null
          ? null
          : j("permissionGrant", r.permission_grant),
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      deciderId: r.decider_id,
    }),
  );

  const qGet = db.query<ApprovalRow, [string, string]>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals WHERE id = ? AND user_id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO approvals
       (id, user_id, run_id, conversation_id, call_id, device_id, card_id, tool, risk, summary, args,
        args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources,
        boss_reason, permission_grant, created_at, expires_at, decider_id)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qForDecider = db.query<ApprovalRow, [string, string]>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals WHERE id = ? AND COALESCE(decider_id, user_id) = ?`,
  );
  const qList = db.query<ApprovalRow, Bind[]>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals
     WHERE user_id = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR run_id = ?)
     ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  );
  const qListPendingConv = db.query<ApprovalRow, [string, string]>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals
     WHERE user_id = ? AND conversation_id = ? AND status = 'pending'`,
  );
  const qListPendingDecider = db.query<ApprovalRow, [string, number]>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals
     WHERE COALESCE(decider_id, user_id) = ? AND status = 'pending'
     ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  );
  const qResolve = db.query<void, Bind[]>(
    `UPDATE approvals
     SET status = ?, decided_by = ?, decided_at = ?, scope = ?, user_verified = ?
     WHERE id = ? AND user_id = ? AND status = 'pending'`,
  );
  const qListAllPending = db.query<ApprovalRow, []>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals WHERE status = 'pending'`,
  );
  const qCancelAllPending = db.query<void, [number]>(
    "UPDATE approvals SET status = 'cancelled', decided_at = ? WHERE status = 'pending'",
  );
  const qForCall = db.query<ApprovalRow, [string, string, string]>(
    `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args, args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources, boss_reason, permission_grant, created_at, expires_at, decider_id FROM approvals WHERE user_id = ? AND run_id = ? AND call_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const qClaim = db.query<void, [number, string, string, number]>(
    `UPDATE approvals SET used_at = ?
     WHERE id = ? AND user_id = ? AND status = 'approved' AND used_at IS NULL AND ? < expires_at`,
  );
  const qAlwaysGrants = db.query<{ deviceId: DeviceId; risk: Risk }, [string]>(
    `SELECT DISTINCT a.device_id AS deviceId, a.risk AS risk
     FROM approvals a JOIN runs r ON r.id = a.run_id AND r.user_id = a.user_id
     WHERE r.bot_id = ? AND a.scope = 'always_device' AND a.status = 'approved'
       AND a.device_id IS NOT NULL`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM approvals WHERE id = ? AND user_id = ?",
  );

  const get = (userId: UserId, id: ApprovalId): Approval | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewApproval): Approval {
      const a = parseInput(Approval, "approval", { ...input, userId });
      const deciderId =
        a.deciderId !== undefined && a.deciderId !== a.userId
          ? a.deciderId
          : null;
      qInsert.run(
        a.id,
        a.userId,
        a.runId,
        a.conversationId,
        a.callId,
        a.deviceId ?? null,
        a.tool,
        a.risk,
        a.summary,
        json(a.args),
        a.argsHash,
        a.reason,
        optBit(a.privileged),
        a.status,
        a.decidedBy ?? null,
        a.decidedAt ?? null,
        a.scope ?? null,
        optBit(a.userVerified),
        a.taintSources === undefined ? null : json(a.taintSources),
        a.bossReason ?? null,
        a.permissionGrant === undefined ? null : json(a.permissionGrant),
        a.createdAt,
        a.expiresAt,
        deciderId,
      );
      return compact({
        ...a,
        deciderId: deciderId ?? undefined,
      }) as Approval;
    },

    get,

    getForDecider(deciderId: UserId, id: ApprovalId): Approval | null {
      const row = qForDecider.get(id, deciderId);
      return row ? fromRow(row) : null;
    },

    list(
      userId: UserId,
      opts: { status?: ApprovalStatus; runId?: RunId; limit?: number } = {},
    ): Approval[] {
      const status = opts.status ?? null;
      const runId = opts.runId ?? null;
      return qList
        .all(userId, status, status, runId, runId, pageSize(opts.limit))
        .map(fromRow);
    },

    listPendingForConversation(
      userId: UserId,
      conversationId: ConversationId,
    ): Approval[] {
      return qListPendingConv.all(userId, conversationId).map(fromRow);
    },

    listPendingForDecider(userId: UserId, limit?: number): Approval[] {
      return qListPendingDecider
        .all(userId, pageSize(limit, 200, 500))
        .map(fromRow);
    },

    resolve(
      userId: UserId,
      id: ApprovalId,
      resolution: Resolution,
    ): Approval | null {
      const current = get(userId, id);
      if (!current) return null;
      if ((resolution.status as string) === "pending") {
        throw new StorageError("invalid_input", "resolve needs a final status");
      }
      const settled = parseInput(Approval, "approval", {
        ...current,
        ...resolution,
      });
      const res = qResolve.run(
        settled.status,
        settled.decidedBy ?? null,
        settled.decidedAt ?? null,
        settled.scope ?? null,
        optBit(settled.userVerified),
        id,
        userId,
      );
      return res.changes === 0 ? null : settled;
    },

    cancelAllPending(at: number): Approval[] {
      return atomically(db, () => {
        const pending = qListAllPending.all().map(fromRow);
        if (pending.length === 0) return [];
        qCancelAllPending.run(at);
        return pending.map((a) => ({
          ...a,
          status: "cancelled" as const,
          decidedAt: at,
        }));
      });
    },

    forCall(userId: UserId, runId: RunId, callId: ToolCallId): Approval | null {
      const row = qForCall.get(userId, runId, callId);
      return row ? fromRow(row) : null;
    },

    claim(userId: UserId, id: ApprovalId, at: number): boolean {
      return qClaim.run(at, id, userId, at).changes === 1;
    },

    alwaysGrantsForBot(botId: BotId): { deviceId: DeviceId; risk: Risk }[] {
      return qAlwaysGrants.all(botId);
    },

    delete(userId: UserId, id: ApprovalId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },
  };
}

export type ApprovalsRepo = ReturnType<typeof approvalsRepo>;
