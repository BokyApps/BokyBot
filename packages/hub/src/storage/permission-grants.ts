import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  type ApprovalId,
  type BotId,
  type BotPermissionGrant,
  BotRepoAccess,
  type BotRepoPermission,
  type ConversationId,
  DeviceId,
  type GitAccountId,
  type RunId,
  type TaskId,
  ToolName,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { StorageError } from "./errors.ts";
import { atomically, json } from "./util.ts";

const REPO_PERMISSION_RANK: Readonly<Record<BotRepoPermission, number>> = {
  read: 0,
  branch_pr: 1,
  write: 2,
};

export function widerRepoPermission(
  a: BotRepoPermission,
  b: BotRepoPermission,
): BotRepoPermission {
  return REPO_PERMISSION_RANK[a] >= REPO_PERMISSION_RANK[b] ? a : b;
}

export function repoTargetKey(
  repo: Pick<BotRepoAccess, "accountId" | "owner" | "name">,
): string {
  return `${repo.accountId}:${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}`;
}

export function permissionGrantTargetKey(
  grant:
    | { kind: "device"; deviceId: DeviceId }
    | { kind: "tool"; tool: string }
    | {
        kind: "repo";
        accountId: GitAccountId;
        owner: string;
        name: string;
      },
): string {
  if (grant.kind === "device") return grant.deviceId;
  if (grant.kind === "tool") return grant.tool;
  return repoTargetKey(grant);
}

const StoredPermissionPayload = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("device"), deviceId: DeviceId }),
  z.object({ kind: z.literal("tool"), tool: ToolName }),
  z.object({ kind: z.literal("repo"), repo: BotRepoAccess }),
]);
export type StoredPermissionPayload = z.infer<typeof StoredPermissionPayload>;

export interface StoredPermissionGrant {
  id: string;
  userId: UserId;
  botId: BotId;
  conversationId: ConversationId;
  taskId?: TaskId;
  runId?: RunId;
  kind: BotPermissionGrant["kind"];
  targetKey: string;
  gitAccountId?: GitAccountId;
  payload: StoredPermissionPayload;
  approvalId: ApprovalId;
  createdAt: number;
}

export interface RemovedRepoGrant {
  userId: UserId;
  botId: BotId;
  repo: BotRepoAccess;
}

export interface PermissionGrantScope {
  conversationId: ConversationId;
  taskId?: TaskId | undefined;
  runId?: RunId | undefined;
}

interface GrantRow {
  id: string;
  user_id: string;
  bot_id: string;
  conversation_id: string;
  task_id: string | null;
  run_id: string | null;
  kind: string;
  target_key: string;
  git_account_id: string | null;
  payload: string;
  approval_id: string;
  created_at: number;
}

function payloadOf(grant: BotPermissionGrant): StoredPermissionPayload {
  if (grant.kind === "device") {
    return { kind: "device", deviceId: grant.deviceId };
  }
  if (grant.kind === "tool") {
    return { kind: "tool", tool: grant.tool };
  }
  return {
    kind: "repo",
    repo: {
      accountId: grant.accountId,
      provider: grant.provider,
      baseUrl: grant.baseUrl,
      owner: grant.owner,
      name: grant.name,
      ...(grant.defaultBranch ? { defaultBranch: grant.defaultBranch } : {}),
      permission: grant.permission,
    },
  };
}

function parseRow(row: GrantRow): StoredPermissionGrant {
  let raw: unknown;
  try {
    raw = JSON.parse(row.payload);
  } catch (cause) {
    throw new StorageError(
      "invalid_data",
      `permission grant ${row.id} has invalid JSON payload`,
      { cause },
    );
  }
  const parsed = StoredPermissionPayload.safeParse(raw);
  if (!parsed.success) {
    throw new StorageError(
      "invalid_data",
      `permission grant ${row.id} has invalid payload`,
      { cause: parsed.error },
    );
  }
  return {
    id: row.id,
    userId: row.user_id as UserId,
    botId: row.bot_id as BotId,
    conversationId: row.conversation_id as ConversationId,
    ...(row.task_id !== null ? { taskId: row.task_id as TaskId } : {}),
    ...(row.run_id !== null ? { runId: row.run_id as RunId } : {}),
    kind: parsed.data.kind,
    targetKey: row.target_key,
    ...(row.git_account_id !== null
      ? { gitAccountId: row.git_account_id as GitAccountId }
      : {}),
    payload: parsed.data,
    approvalId: row.approval_id as ApprovalId,
    createdAt: row.created_at,
  };
}

function extractRemovedRepos(rows: readonly GrantRow[]): RemovedRepoGrant[] {
  const out: RemovedRepoGrant[] = [];
  for (const row of rows) {
    if (row.kind !== "repo") continue;
    try {
      const parsed = parseRow(row);
      if (parsed.payload.kind === "repo") {
        out.push({
          userId: parsed.userId,
          botId: parsed.botId,
          repo: parsed.payload.repo,
        });
      }
    } catch {
      // Ignore corrupt rows during cleanup so deletion never fails.
    }
  }
  return out;
}

export function permissionGrantsRepo(db: Database) {
  const qFindExisting = db.query<
    GrantRow,
    [string, string, string, string, string]
  >(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants
     WHERE user_id = ? AND bot_id = ? AND conversation_id = ? AND kind = ? AND target_key = ?`,
  );
  const qInsert = db.query<
    void,
    [
      string,
      string,
      string,
      string,
      string | null,
      string | null,
      string,
      string,
      string | null,
      string,
      string,
      number,
    ]
  >(
    `INSERT INTO bot_permission_grants
       (id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qUpdate = db.query<
    void,
    [
      string | null,
      string | null,
      string | null,
      string,
      string,
      number,
      string,
    ]
  >(
    `UPDATE bot_permission_grants
     SET task_id = ?, run_id = ?, git_account_id = ?, payload = ?, approval_id = ?, created_at = ?
     WHERE id = ?`,
  );
  const qListActive = db.query<
    GrantRow,
    [
      string,
      string,
      string,
      string | null,
      string | null,
      string | null,
      string | null,
    ]
  >(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants
     WHERE user_id = ? AND bot_id = ? AND conversation_id = ?
       AND ((? IS NOT NULL AND task_id = ?) OR (? IS NOT NULL AND run_id = ?))
     ORDER BY created_at ASC, rowid ASC`,
  );
  const qHasDevice = db.query<
    { n: number },
    [
      string,
      string,
      string,
      string,
      string | null,
      string | null,
      string | null,
      string | null,
    ]
  >(
    `SELECT 1 AS n
     FROM bot_permission_grants
     WHERE user_id = ? AND bot_id = ? AND conversation_id = ? AND kind = 'device' AND target_key = ?
       AND ((? IS NOT NULL AND task_id = ?) OR (? IS NOT NULL AND run_id = ?))
     LIMIT 1`,
  );

  const qSelectForTask = db.query<GrantRow, [string, string]>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND task_id = ?`,
  );
  const qDeleteForTask = db.query<void, [string, string]>(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND task_id = ?",
  );

  const qSelectForTaskBot = db.query<GrantRow, [string, string, string]>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND task_id = ? AND bot_id = ?`,
  );
  const qDeleteForTaskBot = db.query<void, [string, string, string]>(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND task_id = ? AND bot_id = ?",
  );

  const qSelectForRun = db.query<GrantRow, [string, string]>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND run_id = ?`,
  );
  const qDeleteForRun = db.query<void, [string, string]>(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND run_id = ?",
  );

  const qSelectForConversation = db.query<GrantRow, [string, string]>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND conversation_id = ?`,
  );
  const qDeleteForConversation = db.query<void, [string, string]>(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND conversation_id = ?",
  );

  const qSelectForBot = db.query<GrantRow, [string, string]>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND bot_id = ?`,
  );
  const qDeleteForBot = db.query<void, [string, string]>(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND bot_id = ?",
  );

  const qDeleteForDevice = db.query<void, [string]>(
    "DELETE FROM bot_permission_grants WHERE kind = 'device' AND target_key = ?",
  );

  const qSelectForGitAccount = db.query<GrantRow, [string, string]>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND git_account_id = ?`,
  );
  const qDeleteForGitAccount = db.query<void, [string, string]>(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND git_account_id = ?",
  );

  const qSelectMatchingTarget = db.query<
    GrantRow,
    [string, string, string, string]
  >(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants WHERE user_id = ? AND bot_id = ? AND kind = ? AND target_key = ?`,
  );
  const qDeleteMatchingTarget = db.query<
    void,
    [string, string, string, string]
  >(
    "DELETE FROM bot_permission_grants WHERE user_id = ? AND bot_id = ? AND kind = ? AND target_key = ?",
  );

  const qSelectOrphaned = db.query<GrantRow, []>(
    `SELECT id, user_id, bot_id, conversation_id, task_id, run_id, kind, target_key, git_account_id, payload, approval_id, created_at
     FROM bot_permission_grants
     WHERE run_id IS NOT NULL
        OR task_id IS NULL
        OR task_id NOT IN (SELECT id FROM tasks WHERE state = 'working')`,
  );
  const qDeleteOrphaned = db.query<void, []>(
    `DELETE FROM bot_permission_grants
     WHERE run_id IS NOT NULL
        OR task_id IS NULL
        OR task_id NOT IN (SELECT id FROM tasks WHERE state = 'working')`,
  );

  return {
    upsert(input: {
      userId: UserId;
      botId: BotId;
      conversationId: ConversationId;
      taskId?: TaskId | null | undefined;
      runId?: RunId | null | undefined;
      grant: BotPermissionGrant;
      approvalId: ApprovalId;
      createdAt: number;
    }): StoredPermissionGrant {
      const taskId = input.taskId ?? null;
      const runId = taskId !== null ? null : (input.runId ?? null);
      if ((taskId === null) === (runId === null)) {
        throw new StorageError(
          "invalid_input",
          "permission grant requires exactly one of taskId or runId",
        );
      }
      const targetKey = permissionGrantTargetKey(input.grant);
      const incomingPayload = payloadOf(input.grant);
      const gitAccountId =
        input.grant.kind === "repo" ? input.grant.accountId : null;

      return atomically(db, () => {
        const existingRow = qFindExisting.get(
          input.userId,
          input.botId,
          input.conversationId,
          input.grant.kind,
          targetKey,
        );
        if (existingRow) {
          const existing = parseRow(existingRow);
          let nextPayload = incomingPayload;
          if (
            existing.payload.kind === "repo" &&
            incomingPayload.kind === "repo"
          ) {
            const mergedPerm = widerRepoPermission(
              existing.payload.repo.permission,
              incomingPayload.repo.permission,
            );
            nextPayload = {
              kind: "repo",
              repo: {
                ...existing.payload.repo,
                ...incomingPayload.repo,
                permission: mergedPerm,
              },
            };
          }
          const nextTaskId = taskId ?? existing.taskId ?? null;
          const nextRunId = nextTaskId !== null ? null : runId;
          qUpdate.run(
            nextTaskId,
            nextRunId,
            gitAccountId,
            json(nextPayload),
            input.approvalId,
            input.createdAt,
            existing.id,
          );
          return {
            id: existing.id,
            userId: input.userId,
            botId: input.botId,
            conversationId: input.conversationId,
            ...(nextTaskId !== null ? { taskId: nextTaskId } : {}),
            ...(nextRunId !== null ? { runId: nextRunId } : {}),
            kind: input.grant.kind,
            targetKey,
            ...(gitAccountId !== null ? { gitAccountId } : {}),
            payload: nextPayload,
            approvalId: input.approvalId,
            createdAt: input.createdAt,
          };
        }

        const id = `bpg_${randomBytes(16).toString("hex")}`;
        qInsert.run(
          id,
          input.userId,
          input.botId,
          input.conversationId,
          taskId,
          runId,
          input.grant.kind,
          targetKey,
          gitAccountId,
          json(incomingPayload),
          input.approvalId,
          input.createdAt,
        );
        return {
          id,
          userId: input.userId,
          botId: input.botId,
          conversationId: input.conversationId,
          ...(taskId !== null ? { taskId } : {}),
          ...(runId !== null ? { runId } : {}),
          kind: input.grant.kind,
          targetKey,
          ...(gitAccountId !== null ? { gitAccountId } : {}),
          payload: incomingPayload,
          approvalId: input.approvalId,
          createdAt: input.createdAt,
        };
      });
    },

    listActive(
      userId: UserId,
      botId: BotId,
      scope: PermissionGrantScope,
    ): StoredPermissionGrant[] {
      const taskId = scope.taskId ?? null;
      const runId = scope.runId ?? null;
      if (taskId === null && runId === null) return [];
      return qListActive
        .all(userId, botId, scope.conversationId, taskId, taskId, runId, runId)
        .map(parseRow);
    },

    hasDevice(
      userId: UserId,
      botId: BotId,
      scope: PermissionGrantScope,
      deviceId: DeviceId,
    ): boolean {
      const taskId = scope.taskId ?? null;
      const runId = scope.runId ?? null;
      if (taskId === null && runId === null) return false;
      return (
        qHasDevice.get(
          userId,
          botId,
          scope.conversationId,
          deviceId,
          taskId,
          taskId,
          runId,
          runId,
        ) !== null
      );
    },

    deleteForTask(userId: UserId, taskId: TaskId): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectForTask.all(userId, taskId);
        if (rows.length === 0) return [];
        qDeleteForTask.run(userId, taskId);
        return extractRemovedRepos(rows);
      });
    },

    deleteForTaskBot(
      userId: UserId,
      taskId: TaskId,
      botId: BotId,
    ): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectForTaskBot.all(userId, taskId, botId);
        if (rows.length === 0) return [];
        qDeleteForTaskBot.run(userId, taskId, botId);
        return extractRemovedRepos(rows);
      });
    },

    deleteForRun(userId: UserId, runId: RunId): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectForRun.all(userId, runId);
        if (rows.length === 0) return [];
        qDeleteForRun.run(userId, runId);
        return extractRemovedRepos(rows);
      });
    },

    deleteForConversation(
      userId: UserId,
      conversationId: ConversationId,
    ): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectForConversation.all(userId, conversationId);
        if (rows.length === 0) return [];
        qDeleteForConversation.run(userId, conversationId);
        return extractRemovedRepos(rows);
      });
    },

    deleteForBot(userId: UserId, botId: BotId): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectForBot.all(userId, botId);
        if (rows.length === 0) return [];
        qDeleteForBot.run(userId, botId);
        return extractRemovedRepos(rows);
      });
    },

    listForBot(userId: UserId, botId: BotId): StoredPermissionGrant[] {
      return qSelectForBot.all(userId, botId).map(parseRow);
    },

    deleteForDevice(deviceId: DeviceId): number {
      return qDeleteForDevice.run(deviceId).changes;
    },

    deleteForGitAccount(
      userId: UserId,
      accountId: GitAccountId,
    ): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectForGitAccount.all(userId, accountId);
        if (rows.length === 0) return [];
        qDeleteForGitAccount.run(userId, accountId);
        return extractRemovedRepos(rows);
      });
    },

    deleteMatchingTarget(
      userId: UserId,
      botId: BotId,
      kind: BotPermissionGrant["kind"],
      targetKey: string,
    ): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectMatchingTarget.all(userId, botId, kind, targetKey);
        if (rows.length === 0) return [];
        qDeleteMatchingTarget.run(userId, botId, kind, targetKey);
        return extractRemovedRepos(rows);
      });
    },

    deleteOrphanedOnBoot(): RemovedRepoGrant[] {
      return atomically(db, () => {
        const rows = qSelectOrphaned.all();
        if (rows.length === 0) return [];
        qDeleteOrphaned.run();
        return extractRemovedRepos(rows);
      });
    },
  };
}

export type PermissionGrantsRepo = ReturnType<typeof permissionGrantsRepo>;
