/** Shared-brain grants (`brain_shares`) and what each recipient spent (`brain_spend_ledger`). */
import type { Database } from "bun:sqlite";
import {
  BrainShare,
  type BrainShareId,
  type BrainShareTargetKind,
  newId,
  type UserId,
} from "@bokybot/protocol";
import {
  atomically,
  type Bind,
  json,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

const ENTITY = "brain share";

interface ShareRow {
  id: string;
  brain_id: string;
  owner_user_id: string;
  target_kind: string;
  target_user_id: string | null;
  allowed_models: string | null;
  daily_limit_usd: number | null;
  monthly_limit_usd: number | null;
  tos_risk_ack_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface BrainShareInput {
  brainId: string;
  targetKind: BrainShareTargetKind;
  targetUserId?: UserId | undefined;
  allowedModels: string[] | null;
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  tosRiskAckAt?: number | undefined;
  at: number;
}

export interface BrainSpendEntry {
  brainId: string;
  ownerUserId: UserId;
  consumerUserId: UserId;
  runId?: string | undefined;
  botId?: string | undefined;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  at: number;
}

export interface BrainSpendWindows {
  dayStart: number;
  monthStart: number;
}

export interface BrainSpendTotals {
  dailyUsd: number;
  monthlyUsd: number;
}

export interface RecipientSpendRow extends BrainSpendTotals {
  brainId: string;
  consumerUserId: UserId;
  totalUsd: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  runCount: number;
}

interface OwnerSpendRow {
  brain_id: string;
  consumer_user_id: string;
  daily_usd: number;
  monthly_usd: number;
  total_usd: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  run_count: number;
}

/** The current UTC day and month, as spend-cap windows. */
export function brainSpendWindows(now: number): BrainSpendWindows {
  const d = new Date(now);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  return {
    dayStart: Date.UTC(year, month, d.getUTCDate()),
    monthStart: Date.UTC(year, month, 1),
  };
}

export function brainSharesRepo(db: Database) {
  const fromRow = (r: ShareRow): BrainShare =>
    parseStored(BrainShare, ENTITY, r.id, {
      id: r.id,
      brainId: r.brain_id,
      ownerUserId: r.owner_user_id,
      targetKind: r.target_kind,
      targetUserId: r.target_user_id ?? undefined,
      allowedModels:
        r.allowed_models === null
          ? null
          : readJson(r.allowed_models, ENTITY, r.id, "allowed_models"),
      dailyLimitUsd: r.daily_limit_usd,
      monthlyLimitUsd: r.monthly_limit_usd,
      tosRiskAckAt: r.tos_risk_ack_at ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });

  const qGet = db.query<ShareRow, [string, string]>(
    "SELECT * FROM brain_shares WHERE id = ? AND owner_user_id = ?",
  );
  const qList = db.query<ShareRow, [string]>(
    "SELECT * FROM brain_shares WHERE owner_user_id = ? ORDER BY brain_id, target_kind, created_at, id",
  );
  const qExisting = db.query<ShareRow, [string, string, string, string | null]>(
    "SELECT * FROM brain_shares WHERE brain_id = ? AND owner_user_id = ? AND target_kind = ? AND target_user_id IS ?",
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO brain_shares
       (id, brain_id, owner_user_id, target_kind, target_user_id, allowed_models,
        daily_limit_usd, monthly_limit_usd, tos_risk_ack_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE brain_shares
        SET allowed_models = ?, daily_limit_usd = ?, monthly_limit_usd = ?,
            tos_risk_ack_at = ?, updated_at = ?
      WHERE id = ? AND owner_user_id = ?`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM brain_shares WHERE id = ? AND owner_user_id = ?",
  );
  const qDeleteBrain = db.query<void, [string, string]>(
    "DELETE FROM brain_shares WHERE brain_id = ? AND owner_user_id = ?",
  );
  // A grant to the person wins over the one for all members, so its caps and models apply.
  const qGrant = db.query<ShareRow, [string, string, string]>(
    `SELECT s.* FROM brain_shares s
       JOIN users o ON o.id = s.owner_user_id AND o.disabled = 0
       JOIN users c ON c.id = ? AND c.disabled = 0
      WHERE s.brain_id = ? AND s.owner_user_id <> c.id
        AND (s.target_kind = 'all_members' OR s.target_user_id = ?)
      ORDER BY s.target_kind = 'all_members' LIMIT 1`,
  );
  const qReceived = db.query<ShareRow, [string, string]>(
    `SELECT s.* FROM brain_shares s
       JOIN users o ON o.id = s.owner_user_id AND o.disabled = 0
       JOIN users c ON c.id = ? AND c.disabled = 0
      WHERE s.owner_user_id <> c.id
        AND (s.target_kind = 'all_members' OR s.target_user_id = ?)
      ORDER BY s.target_kind = 'all_members', s.created_at, s.id`,
  );

  const qRunRow = db.query<{ brain_id: string }, [string]>(
    "SELECT brain_id FROM brain_spend_ledger WHERE run_id = ?",
  );
  const qAddSpend = db.query<void, Bind[]>(
    `INSERT INTO brain_spend_ledger
       (id, brain_id, owner_user_id, consumer_user_id, run_id, bot_id, model,
        input_tokens, output_tokens, cached_input_tokens, cost_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (run_id) WHERE run_id IS NOT NULL DO UPDATE SET
       model = excluded.model,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
       cost_usd = cost_usd + excluded.cost_usd,
       created_at = MAX(created_at, excluded.created_at)`,
  );
  const qSpent = db.query<
    { daily_usd: number; monthly_usd: number },
    [number, string, string, number]
  >(
    `SELECT COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END), 0) AS daily_usd,
            COALESCE(SUM(cost_usd), 0) AS monthly_usd
       FROM brain_spend_ledger
      WHERE brain_id = ? AND consumer_user_id = ? AND created_at >= ?`,
  );
  const qOwnerSpend = db.query<OwnerSpendRow, [number, number, string]>(
    `SELECT brain_id, consumer_user_id,
            SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END) AS daily_usd,
            SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END) AS monthly_usd,
            SUM(cost_usd) AS total_usd,
            SUM(input_tokens) AS input_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(cached_input_tokens) AS cached_input_tokens,
            COUNT(run_id) AS run_count
       FROM brain_spend_ledger
      WHERE owner_user_id = ?
      GROUP BY brain_id, consumer_user_id
      ORDER BY brain_id, monthly_usd DESC, consumer_user_id`,
  );

  /** The owner's existing grant for this brain and target, if any. */
  function find(
    ownerUserId: UserId,
    target: Pick<BrainShareInput, "brainId" | "targetKind" | "targetUserId">,
  ): BrainShare | null {
    const row = qExisting.get(
      target.brainId,
      ownerUserId,
      target.targetKind,
      target.targetUserId ?? null,
    );
    return row ? fromRow(row) : null;
  }

  return {
    get(ownerUserId: UserId, id: BrainShareId): BrainShare | null {
      const row = qGet.get(id, ownerUserId);
      return row ? fromRow(row) : null;
    },

    list(ownerUserId: UserId): BrainShare[] {
      return qList.all(ownerUserId).map(fromRow);
    },

    find,

    upsert(ownerUserId: UserId, input: BrainShareInput): BrainShare {
      return atomically(db, () => {
        const before = find(ownerUserId, input);
        const share = parseInput(BrainShare, ENTITY, {
          id: before?.id ?? newId("brainShare"),
          brainId: input.brainId,
          ownerUserId,
          targetKind: input.targetKind,
          targetUserId: input.targetUserId,
          allowedModels: input.allowedModels,
          dailyLimitUsd: input.dailyLimitUsd,
          monthlyLimitUsd: input.monthlyLimitUsd,
          tosRiskAckAt: input.tosRiskAckAt ?? before?.tosRiskAckAt,
          createdAt: before?.createdAt ?? input.at,
          updatedAt: input.at,
        });
        const models = share.allowedModels ? json(share.allowedModels) : null;
        if (before) {
          qUpdate.run(
            models,
            share.dailyLimitUsd,
            share.monthlyLimitUsd,
            share.tosRiskAckAt ?? null,
            share.updatedAt,
            share.id,
            ownerUserId,
          );
        } else {
          qInsert.run(
            share.id,
            share.brainId,
            ownerUserId,
            share.targetKind,
            share.targetUserId ?? null,
            models,
            share.dailyLimitUsd,
            share.monthlyLimitUsd,
            share.tosRiskAckAt ?? null,
            share.createdAt,
            share.updatedAt,
          );
        }
        return share;
      });
    },

    remove(ownerUserId: UserId, id: BrainShareId): boolean {
      return qDelete.run(id, ownerUserId).changes > 0;
    },

    /** Drops every grant on a brain its owner removed. The spend ledger stays. */
    removeForBrain(ownerUserId: UserId, brainId: string): number {
      return qDeleteBrain.run(brainId, ownerUserId).changes;
    },

    /**
     * The one grant that lets `userId` use someone else's brain now, or null. A disabled
     * owner or recipient has none.
     */
    grantFor(userId: UserId, brainId: string): BrainShare | null {
      const row = qGrant.get(userId, brainId, userId);
      return row ? fromRow(row) : null;
    },

    /** Every brain others share with `userId`, one effective grant each. */
    received(userId: UserId): BrainShare[] {
      const byBrain = new Map<string, BrainShare>();
      for (const row of qReceived.all(userId, userId)) {
        if (!byBrain.has(row.brain_id)) byBrain.set(row.brain_id, fromRow(row));
      }
      return [...byBrain.values()];
    },

    /**
     * Adds one model call's spend. Calls of a run add up in that run's single row, dated by
     * its latest call, so the ledger already holds a live run's spend and a crash loses none.
     */
    addSpend(entry: BrainSpendEntry): void {
      atomically(db, () => {
        const existing = entry.runId ? qRunRow.get(entry.runId) : null;
        // A run that failed over to a second shared brain keeps a row for each.
        const runKey =
          existing && existing.brain_id !== entry.brainId
            ? `${entry.runId}|${entry.brainId}`
            : (entry.runId ?? null);
        qAddSpend.run(
          newId("brainSpend"),
          entry.brainId,
          entry.ownerUserId,
          entry.consumerUserId,
          runKey,
          entry.botId ?? null,
          entry.model,
          entry.inputTokens,
          entry.outputTokens,
          entry.cachedInputTokens,
          entry.costUsd,
          entry.at,
        );
      });
    },

    spent(
      consumerUserId: UserId,
      brainId: string,
      windows: BrainSpendWindows,
    ): BrainSpendTotals {
      const row = qSpent.get(
        windows.dayStart,
        brainId,
        consumerUserId,
        windows.monthStart,
      );
      return {
        dailyUsd: row?.daily_usd ?? 0,
        monthlyUsd: row?.monthly_usd ?? 0,
      };
    },

    /** Spend on every brain `ownerUserId` shares or shared, one row per brain and recipient. */
    ownerSpend(
      ownerUserId: UserId,
      windows: BrainSpendWindows,
    ): RecipientSpendRow[] {
      return qOwnerSpend
        .all(windows.dayStart, windows.monthStart, ownerUserId)
        .map((r) => ({
          brainId: r.brain_id,
          consumerUserId: r.consumer_user_id as UserId,
          dailyUsd: r.daily_usd,
          monthlyUsd: r.monthly_usd,
          totalUsd: r.total_usd,
          inputTokens: r.input_tokens,
          outputTokens: r.output_tokens,
          cachedInputTokens: r.cached_input_tokens,
          runCount: r.run_count,
        }));
    },
  };
}

export type BrainSharesRepo = ReturnType<typeof brainSharesRepo>;
