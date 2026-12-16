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
  bit,
  compact,
  type Input,
  json,
  pageSize,
  parseInput,
  parseStored,
  readJson,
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
  created_at: number;
  expires_at: number;
  decider_id: string | null;
}

export type NewApproval = Omit<Input<typeof Approval>, "id" | "userId"> & {
  id: ApprovalId;
};

/** How an approval was settled. */
export interface Resolution {
  status: Exclude<ApprovalStatus, "pending">;
  decidedBy?: UserId;
  decidedAt: number;
  scope?: ApprovalScope;
  userVerified?: boolean;
}

/**
 * Approvals. The run and conversation must belong to the same user (composite foreign
 * key). There is no general `update`: an approval only changes by `resolve`, which is a
 * single atomic compare-and-set from `pending`, so a decision is single use (INV-13): the
 * second `resolve` of the same approval, from anywhere, gets `null`. Checking `expiresAt`
 * and the echoed `argsHash` stays with the caller (H-13). An approval lives with its run, but
 * when someone else decides it (`deciderId`, OQ-01) only `getForDecider` finds it for them.
 */
export function approvalsRepo(db: Database) {
  const fromRow = (r: ApprovalRow): Approval =>
    parseStored(
      Approval,
      "approval",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        runId: r.run_id,
        conversationId: r.conversation_id,
        callId: r.call_id,
        deviceId: r.device_id,
        tool: r.tool,
        risk: r.risk,
        summary: r.summary,
        args: readJson(r.args, "approval", r.id, "args"),
        argsHash: r.args_hash,
        reason: r.reason,
        privileged: r.privileged === null ? undefined : r.privileged === 1,
        status: r.status,
        decidedBy: r.decided_by,
        decidedAt: r.decided_at,
        scope: r.scope,
        userVerified: r.user_verified === null ? null : r.user_verified === 1,
        taintSources:
          r.taint_sources === null
            ? null
            : readJson(r.taint_sources, "approval", r.id, "taintSources"),
        bossReason: r.boss_reason,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        deciderId: r.decider_id,
      }),
    );

  const get = (userId: UserId, id: ApprovalId): Approval | null => {
    const row = db
      .query<ApprovalRow, [string, string]>(
        `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args,
                args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified,
                taint_sources, boss_reason, created_at, expires_at, decider_id
         FROM approvals WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewApproval): Approval {
      const a = parseInput(Approval, "approval", { ...input, userId });
      db.query(
        `INSERT INTO approvals
           (id, user_id, run_id, conversation_id, call_id, device_id, card_id, tool, risk, summary, args,
            args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified, taint_sources,
            boss_reason, created_at, expires_at, decider_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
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
        a.privileged === undefined ? null : bit(a.privileged),
        a.status,
        a.decidedBy ?? null,
        a.decidedAt ?? null,
        a.scope ?? null,
        a.userVerified === undefined ? null : bit(a.userVerified),
        a.taintSources === undefined ? null : json(a.taintSources),
        a.bossReason ?? null,
        a.createdAt,
        a.expiresAt,
        // The run's user deciding is NULL, so "someone else decides" is never implied.
        a.deciderId !== undefined && a.deciderId !== a.userId
          ? a.deciderId
          : null,
      );
      return get(userId, a.id) as Approval;
    },

    get,

    /**
     * The approval `deciderId` must answer: one of their own runs' that nobody else decides,
     * or one they were made the decider of (OQ-01). Anyone else gets `null`, the same as for
     * an unknown id, so the run's user can't answer an ask that is the device owner's.
     */
    getForDecider(deciderId: UserId, id: ApprovalId): Approval | null {
      const row = db
        .query<{ user_id: string }, [string, string]>(
          "SELECT user_id FROM approvals WHERE id = ? AND COALESCE(decider_id, user_id) = ?",
        )
        .get(id, deciderId);
      return row ? get(row.user_id as UserId, id) : null;
    },

    /** The user's approvals, newest first, optionally of one status and/or one run. */
    list(
      userId: UserId,
      opts: { status?: ApprovalStatus; runId?: RunId; limit?: number } = {},
    ): Approval[] {
      const status = opts.status ?? null;
      const runId = opts.runId ?? null;
      return db
        .query<
          ApprovalRow,
          [
            string,
            string | null,
            string | null,
            string | null,
            string | null,
            number,
          ]
        >(
          `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args,
                  args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified,
                  taint_sources, boss_reason, created_at, expires_at, decider_id
           FROM approvals
           WHERE user_id = ? AND (? IS NULL OR status = ?) AND (? IS NULL OR run_id = ?)
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(userId, status, status, runId, runId, pageSize(opts.limit))
        .map(fromRow);
    },

    listPendingForConversation(
      userId: UserId,
      conversationId: ConversationId,
    ): Approval[] {
      return db
        .query<ApprovalRow, [string, string]>(
          `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args,
                  args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified,
                  taint_sources, boss_reason, created_at, expires_at, decider_id
           FROM approvals
           WHERE user_id = ? AND conversation_id = ? AND status = 'pending'`,
        )
        .all(userId, conversationId)
        .map(fromRow);
    },

    /** Pending approvals `userId` may decide (own runs or shared-device decider). */
    listPendingForDecider(userId: UserId, limit?: number): Approval[] {
      return db
        .query<ApprovalRow, [string, number]>(
          `SELECT id, user_id, run_id, conversation_id, call_id, device_id, tool, risk, summary, args,
                  args_hash, reason, privileged, status, decided_by, decided_at, scope, user_verified,
                  taint_sources, boss_reason, created_at, expires_at, decider_id
           FROM approvals
           WHERE COALESCE(decider_id, user_id) = ? AND status = 'pending'
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(userId, pageSize(limit, 200, 500))
        .map(fromRow);
    },

    /**
     * Settles a pending approval. Returns the settled approval, or `null` if there is no
     * such approval for this user or it was no longer pending (already decided, expired or
     * cancelled): the caller must treat `null` as "do not act".
     */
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
      const result = db
        .query(
          `UPDATE approvals
           SET status = ?, decided_by = ?, decided_at = ?, scope = ?, user_verified = ?
           WHERE id = ? AND user_id = ? AND status = 'pending'`,
        )
        .run(
          settled.status,
          settled.decidedBy ?? null,
          settled.decidedAt ?? null,
          settled.scope ?? null,
          settled.userVerified === undefined ? null : bit(settled.userVerified),
          id,
          userId,
        );
      return result.changes === 0 ? null : get(userId, id);
    },

    /**
     * At startup: every approval still pending belongs to a run that died with the last
     * process, so none can be acted on. Cancels them and returns them, for events.
     */
    cancelAllPending(at: number): Approval[] {
      const ids = db
        .query<{ id: string; user_id: string }, []>(
          "SELECT id, user_id FROM approvals WHERE status = 'pending'",
        )
        .all();
      db.query(
        "UPDATE approvals SET status = 'cancelled', decided_at = ? WHERE status = 'pending'",
      ).run(at);
      return ids
        .map((r) => get(r.user_id as UserId, r.id as ApprovalId))
        .filter((a): a is Approval => a !== null);
    },

    /** The approval a run raised for one call, if any (H-77: a resumed card run's re-ask). */
    forCall(userId: UserId, runId: RunId, callId: ToolCallId): Approval | null {
      const row = db
        .query<{ id: string }, [string, string, string]>(
          `SELECT id FROM approvals WHERE user_id = ? AND run_id = ? AND call_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(userId, runId, callId);
      return row ? get(userId, row.id as ApprovalId) : null;
    },

    /**
     * Uses an approved approval up: true the first time only, so a decision lets one call
     * through even across a restart (H-77, INV-13). Only until its window ends: a run that
     * resumes weeks later can't use a decision nobody claimed (H-77 review #125).
     */
    claim(userId: UserId, id: ApprovalId, at: number): boolean {
      return (
        db
          .query(
            `UPDATE approvals SET used_at = ?
             WHERE id = ? AND user_id = ? AND status = 'approved' AND used_at IS NULL
               AND ? < expires_at`,
          )
          .run(at, id, userId, at).changes === 1
      );
    },

    /**
     * Each device and risk an "always" approval on one of `botId`'s runs set to auto, on
     * anyone's run (SB-02: a sandbox widening clears them). Not user-scoped: the caller
     * looks each device up under its own id, so it only ever changes its own devices.
     */
    alwaysGrantsForBot(botId: BotId): { deviceId: DeviceId; risk: Risk }[] {
      return db
        .query<{ deviceId: DeviceId; risk: Risk }, [string]>(
          `SELECT DISTINCT a.device_id AS deviceId, a.risk AS risk
           FROM approvals a JOIN runs r ON r.id = a.run_id AND r.user_id = a.user_id
           WHERE r.bot_id = ? AND a.scope = 'always_device' AND a.status = 'approved'
             AND a.device_id IS NOT NULL`,
        )
        .all(botId);
    },

    delete(userId: UserId, id: ApprovalId): boolean {
      return (
        db
          .query("DELETE FROM approvals WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },
  };
}

export type ApprovalsRepo = ReturnType<typeof approvalsRepo>;
