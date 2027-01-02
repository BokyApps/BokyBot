import type { Database } from "bun:sqlite";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { User, type UserId } from "@bokybot/protocol";
import {
  type Bind,
  bit,
  type Input,
  type Patch,
  parseInput,
  patchEntity,
  rowMapper,
} from "./util.ts";

interface UserRow {
  id: string;
  display_name: string;
  role: string;
  created_at: number;
  disabled: number;
  approval_mode: string | null;
  avatar: string | null;
}

interface DiskCleanup {
  attachmentIds: string[];
  deletedBotIds: string[];
  runtimeAccounts: Array<{ runtime_id: string; id: string }>;
}

const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;

function isSafePathSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value) && value !== "." && value !== "..";
}

function safeUserSegment(userId: string): string {
  const cleaned = userId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".."
    ? cleaned
    : "unknown";
}

function removeQuietly(target: string, recursive = false): void {
  try {
    rmSync(target, { recursive, force: true });
  } catch {
    // A stale or already-missing file on disk is never a hard error after DB commit.
  }
}

function cleanupUserDiskFiles(
  dataDir: string,
  userId: UserId,
  cleanup: DiskCleanup,
): void {
  for (const id of cleanup.attachmentIds) {
    if (isSafePathSegment(id)) {
      removeQuietly(join(dataDir, "attachments", id));
    }
  }
  if (isSafePathSegment(userId)) {
    removeQuietly(join(dataDir, "wiki", userId), true);
  }
  removeQuietly(join(dataDir, "ssh", safeUserSegment(userId)), true);
  for (const botId of cleanup.deletedBotIds) {
    if (isSafePathSegment(botId)) {
      removeQuietly(join(dataDir, "bots", botId), true);
    }
  }
  if (isSafePathSegment(userId)) {
    const botsDir = join(dataDir, "bots");
    try {
      for (const entry of readdirSync(botsDir)) {
        if (!isSafePathSegment(entry)) continue;
        removeQuietly(join(botsDir, entry, "rules", userId), true);
        removeQuietly(join(botsDir, entry, "task-rules", userId), true);
      }
    } catch {
      // Bots directory may not exist yet.
    }
  }
  for (const account of cleanup.runtimeAccounts) {
    if (
      isSafePathSegment(account.runtime_id) &&
      isSafePathSegment(account.id)
    ) {
      removeQuietly(
        join(dataDir, "runtimes", account.runtime_id, "accounts", account.id),
        true,
      );
    }
  }
}

export type NewUser = Omit<Input<typeof User>, "id"> & { id: UserId };
export type UserPatch = Patch<
  User,
  "displayName" | "role" | "disabled" | "approvalMode" | "avatar"
>;
const MUTABLE = ["displayName", "role", "disabled", "approvalMode", "avatar"];

export function usersRepo(db: Database, dataDir?: string) {
  const fromRow = rowMapper<UserRow, User>(
    User,
    "user",
    (r) => r.id,
    (r) => ({
      id: r.id,
      displayName: r.display_name,
      avatar: r.avatar,
      role: r.role,
      createdAt: r.created_at,
      disabled: r.disabled === 1,
      approvalMode: r.approval_mode,
    }),
  );

  const qById = db.query<UserRow, [string]>(
    `SELECT id, display_name, role, created_at, disabled, approval_mode, avatar
       FROM users
      WHERE id = ? AND deleted_at IS NULL`,
  );
  const qInsert = db.query<void, Bind[]>(
    "INSERT INTO users (id, created_at, display_name, role, disabled, approval_mode, avatar) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const qAll = db.query<UserRow, []>(
    `SELECT id, display_name, role, created_at, disabled, approval_mode, avatar
       FROM users
      WHERE deleted_at IS NULL
      ORDER BY created_at, id`,
  );
  const qUpdate = db.query<void, Bind[]>(
    "UPDATE users SET display_name = ?, role = ?, disabled = ?, approval_mode = ?, avatar = ? WHERE id = ? AND deleted_at IS NULL",
  );
  const qAttachmentIds = db.query<{ id: string }, [string]>(
    "SELECT id FROM attachments WHERE user_id = ?",
  );
  const qOwnedBots = db.query<{ id: string }, [string]>(
    "SELECT id FROM bots WHERE user_id = ?",
  );
  const qRuntimeAccounts = db.query<
    { runtime_id: string; id: string },
    [string]
  >("SELECT runtime_id, id FROM runtime_accounts WHERE owner_user_id = ?");
  const qHasAudit = db.query<{ n: number }, [string]>(
    "SELECT 1 AS n FROM audit_log WHERE user_id = ? LIMIT 1",
  );
  const qBotConvOther = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM conversations WHERE bot_id = ? AND user_id != ? LIMIT 1",
  );
  const qBotRunOther = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM runs WHERE bot_id = ? AND user_id != ? LIMIT 1",
  );
  const qBotMemoryOther = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM memories WHERE bot_id = ? AND user_id != ? LIMIT 1",
  );
  const qBotPartOther = db.query<{ n: number }, [string, string]>(
    "SELECT 1 AS n FROM conversation_participant_bots WHERE bot_id = ? AND user_id != ? LIMIT 1",
  );
  const qDelete = db.query<void, [string]>("DELETE FROM users WHERE id = ?");

  const mutableArgs = (u: User): Bind[] => [
    u.displayName,
    u.role,
    bit(u.disabled),
    u.approvalMode ?? null,
    u.avatar ?? null,
  ];

  const get = (userId: UserId): User | null => {
    const row = qById.get(userId);
    return row ? fromRow(row) : null;
  };

  function isBotReferencedByOthers(botId: string, ownerId: string): boolean {
    return (
      qBotConvOther.get(botId, ownerId) !== null ||
      qBotRunOther.get(botId, ownerId) !== null ||
      qBotMemoryOther.get(botId, ownerId) !== null ||
      qBotPartOther.get(botId, ownerId) !== null
    );
  }

  /**
   * Purge every user-owned row across all tables except immutable `audit_log` and
   * `users` (which is tombstoned). Uses exclusively static SQL literals so no
   * statement ever builds SQL from strings.
   */
  function purgeUserRowsForTombstone(
    userId: UserId,
    deletableBotIds: readonly string[],
    nowMs: number,
  ): void {
    // 1. Nullify ON DELETE SET NULL references to this user.
    db.query(
      "UPDATE invites SET used_by_user_id = NULL WHERE used_by_user_id = ?",
    ).run(userId);
    db.query(
      "UPDATE multi_user_room_messages SET sender_user_id = NULL WHERE sender_user_id = ?",
    ).run(userId);

    // 2. Delete auth credentials & sessions immediately (frees login_name).
    db.query("DELETE FROM accounts WHERE user_id = ?").run(userId);
    db.query("DELETE FROM sessions WHERE user_id = ?").run(userId);
    db.query("DELETE FROM passkeys WHERE user_id = ?").run(userId);
    db.query("DELETE FROM invites WHERE user_id = ?").run(userId);
    db.query("DELETE FROM push_subscriptions WHERE user_id = ?").run(userId);

    // 3. Delete conversations, runs, memories, tasks, rooms, and events.
    db.query("DELETE FROM conversation_participant_bots WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM trace_steps WHERE user_id = ?").run(userId);
    db.query("DELETE FROM runs WHERE user_id = ?").run(userId);
    db.query("DELETE FROM messages WHERE user_id = ?").run(userId);
    db.query("DELETE FROM conversations WHERE user_id = ?").run(userId);
    db.query("DELETE FROM memories WHERE user_id = ?").run(userId);
    db.query("DELETE FROM memory_pending WHERE user_id = ? OR holder = ?").run(
      userId,
      userId,
    );
    db.query("DELETE FROM wiki_pending WHERE user_id = ?").run(userId);
    db.query("DELETE FROM profile_migrations WHERE user_id = ?").run(userId);
    db.query("DELETE FROM tasks WHERE user_id = ?").run(userId);
    db.query("DELETE FROM routines WHERE user_id = ?").run(userId);
    db.query(
      "DELETE FROM multi_user_room_turns WHERE requested_by_user_id = ? OR target_owner_user_id = ?",
    ).run(userId, userId);
    db.query("DELETE FROM multi_user_room_bots WHERE owner_user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM multi_user_room_members WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM multi_user_rooms WHERE created_by_user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM events WHERE user_id = ?").run(userId);
    db.query("DELETE FROM event_seq WHERE user_id = ?").run(userId);

    // 4. Delete approvals, attachments, vault, secrets, and quarantine rows.
    db.query("DELETE FROM approvals WHERE user_id = ? OR decider_id = ?").run(
      userId,
      userId,
    );
    db.query("DELETE FROM attachments WHERE user_id = ?").run(userId);
    db.query("DELETE FROM secret_quarantines WHERE user_id = ?").run(userId);
    db.query("DELETE FROM secret_requests WHERE user_id = ?").run(userId);
    db.query("DELETE FROM secret_sources WHERE user_id = ?").run(userId);
    db.query("DELETE FROM user_secrets WHERE user_id = ?").run(userId);
    db.query("DELETE FROM vault_items WHERE user_id = ?").run(userId);
    db.query("DELETE FROM vault_entries WHERE user_id = ?").run(userId);

    // 5. Delete bots (except any shared bot still referenced by another user) and bot-linked rows.
    db.query("DELETE FROM bot_device_approval_modes WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM bot_followups WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_gateway_approvals WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_gateway_auth_state WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM bot_gateway_blocked WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_gateway_dedupe WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_gateway_threads WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_gateways WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_order WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_permission_grants WHERE user_id = ?").run(userId);
    db.query("DELETE FROM bot_proactive_state WHERE user_id = ?").run(userId);
    db.query("DELETE FROM starter_bots WHERE user_id = ?").run(userId);
    db.query("DELETE FROM agentmail_messages WHERE user_id = ?").run(userId);
    db.query("DELETE FROM agentmail_seen WHERE user_id = ?").run(userId);
    db.query("DELETE FROM agentmail_sends WHERE user_id = ?").run(userId);
    db.query("DELETE FROM agentmail_threads WHERE user_id = ?").run(userId);
    db.query("DELETE FROM agentmail_inboxes WHERE user_id = ?").run(userId);
    db.query("DELETE FROM agentmail_owner_addresses WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM agentmail_accounts WHERE user_id = ?").run(userId);
    db.query("DELETE FROM purelymail_messages WHERE user_id = ?").run(userId);
    db.query("DELETE FROM purelymail_seen WHERE user_id = ?").run(userId);
    db.query("DELETE FROM purelymail_threads WHERE user_id = ?").run(userId);
    db.query("DELETE FROM purelymail_inboxes WHERE user_id = ?").run(userId);
    for (const botId of deletableBotIds) {
      db.query("DELETE FROM bots WHERE id = ? AND user_id = ?").run(
        botId,
        userId,
      );
    }

    // 6. Delete devices, connectors, providers, runtimes, skills, recipes, usage, and preferences.
    db.query("DELETE FROM device_pending_updates WHERE user_id = ?").run(
      userId,
    );
    db.query(
      "DELETE FROM device_shares WHERE user_id = ? OR shared_with_user_id = ?",
    ).run(userId, userId);
    db.query("DELETE FROM devices WHERE user_id = ?").run(userId);
    db.query(
      "DELETE FROM brain_shares WHERE owner_user_id = ? OR target_user_id = ?",
    ).run(userId, userId);
    db.query(
      "DELETE FROM brain_spend_ledger WHERE owner_user_id = ? OR consumer_user_id = ?",
    ).run(userId, userId);
    db.query("DELETE FROM capability_settings WHERE user_id = ?").run(userId);
    db.query("DELETE FROM composio_tool_risk WHERE user_id = ?").run(userId);
    db.query("DELETE FROM composio_links WHERE user_id = ?").run(userId);
    db.query("DELETE FROM composio_accounts WHERE user_id = ?").run(userId);
    db.query("DELETE FROM connector_connections WHERE user_id = ?").run(userId);
    db.query("DELETE FROM external_app_messages WHERE user_id = ?").run(userId);
    db.query("DELETE FROM external_apps WHERE user_id = ?").run(userId);
    db.query("DELETE FROM git_accounts WHERE user_id = ?").run(userId);
    db.query("DELETE FROM llm_budgets WHERE user_id = ?").run(userId);
    db.query("DELETE FROM llm_usage WHERE user_id = ?").run(userId);
    db.query("DELETE FROM mcp_connector_tool_risk WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM mcp_oauth_pending WHERE user_id = ?").run(userId);
    db.query("DELETE FROM mcp_connectors WHERE user_id = ?").run(userId);
    db.query("DELETE FROM mcp_pins WHERE user_id = ?").run(userId);
    db.query("DELETE FROM mcp_servers WHERE user_id = ?").run(userId);
    db.query("DELETE FROM model_presets WHERE user_id = ?").run(userId);
    db.query("DELETE FROM providers WHERE user_id = ?").run(userId);
    db.query("DELETE FROM recipe_versions WHERE user_id = ?").run(userId);
    db.query("DELETE FROM recipes WHERE user_id = ?").run(userId);
    db.query("DELETE FROM run_telemetry WHERE user_id = ?").run(userId);
    db.query("DELETE FROM tool_telemetry WHERE user_id = ?").run(userId);
    db.query("DELETE FROM runtime_sessions WHERE user_id = ?").run(userId);
    db.query("DELETE FROM runtime_accounts WHERE owner_user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM skill_curator_proposals WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM skill_proposals WHERE user_id = ?").run(userId);
    db.query("DELETE FROM user_google_oauth_clients WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM user_notification_preferences WHERE user_id = ?").run(
      userId,
    );
    db.query("DELETE FROM user_ui_preferences WHERE user_id = ?").run(userId);

    // 7. Tombstone the users row so immutable audit_log FKs remain valid.
    db.query(
      `UPDATE users
          SET display_name = 'Deleted user',
              disabled = 1,
              avatar = NULL,
              approval_mode = NULL,
              deleted_at = ?
        WHERE id = ?`,
    ).run(nowMs, userId);
  }

  return {
    create(input: NewUser): User {
      const u = parseInput(User, "user", input);
      qInsert.run(u.id, u.createdAt, ...mutableArgs(u));
      return u;
    },

    get,

    list(actingUserId: UserId): User[] {
      const actor = qById.get(actingUserId);
      if (!actor) return [];
      return (actor.role === "owner" ? qAll.all() : [actor]).map(fromRow);
    },

    /**
     * Multi-user S3: the other enabled users `actingUserId` may share a bot they own with, by
     * display name only — never a role, sign-in name or account state.
     */
    shareTargets(
      actingUserId: UserId,
    ): { userId: UserId; displayName: string }[] {
      if (!qById.get(actingUserId)) return [];
      return qAll
        .all()
        .map(fromRow)
        .filter((u) => u.id !== actingUserId && !u.disabled)
        .map((u) => ({ userId: u.id, displayName: u.displayName }));
    },

    update(userId: UserId, patch: UserPatch): User | null {
      const next = patchEntity("user", User, get(userId), patch, MUTABLE);
      if (!next) return null;
      qUpdate.run(...mutableArgs(next), userId);
      return next;
    },

    /**
     * Hard-delete a user row. Intentionally respects SQLite's `ON DELETE RESTRICT` on
     * `audit_log` and `NO ACTION` on shared bots still referenced by other users.
     */
    delete(userId: UserId): boolean {
      const cleanup: DiskCleanup | null = dataDir
        ? {
            attachmentIds: qAttachmentIds.all(userId).map((r) => r.id),
            deletedBotIds: qOwnedBots.all(userId).map((r) => r.id),
            runtimeAccounts: qRuntimeAccounts.all(userId),
          }
        : null;
      const changed = qDelete.run(userId).changes;
      if (changed > 0 && dataDir && cleanup) {
        cleanupUserDiskFiles(dataDir, userId, cleanup);
      }
      return changed > 0;
    },

    /**
     * Admin member deletion: atomically hard-deletes the user when they have no
     * `audit_log` rows or shared bots in use by others; otherwise purges every
     * user-owned row (including `accounts` to free the login name) and tombstones
     * `users` (`deleted_at`, `disabled = 1`) so immutable `audit_log` stays intact.
     * Disk cleanup runs strictly after the DB transaction commits.
     */
    removeMember(userId: UserId): boolean {
      const cleanup = db
        .transaction((): DiskCleanup | null => {
          const existing = qById.get(userId);
          if (!existing || existing.role === "owner") return null;
          const nowMs = Date.now();
          const attachmentIds = dataDir
            ? qAttachmentIds.all(userId).map((r) => r.id)
            : [];
          const ownedBotIds = qOwnedBots.all(userId).map((r) => r.id);
          const runtimeAccounts = dataDir ? qRuntimeAccounts.all(userId) : [];

          // Remove this user's own NO ACTION references to bots first so owned bots can delete.
          db.query(
            "DELETE FROM conversation_participant_bots WHERE user_id = ?",
          ).run(userId);
          db.query("DELETE FROM runs WHERE user_id = ?").run(userId);
          db.query("DELETE FROM memories WHERE user_id = ?").run(userId);
          db.query("DELETE FROM conversations WHERE user_id = ?").run(userId);

          const archivedBotIds = new Set<string>();
          for (const botId of ownedBotIds) {
            if (isBotReferencedByOthers(botId, userId)) {
              archivedBotIds.add(botId);
              db.query(
                `UPDATE bots
                    SET archived_at = COALESCE(archived_at, ?),
                        visibility = 'personal',
                        shared_with = '[]'
                  WHERE id = ? AND user_id = ?`,
              ).run(nowMs, botId, userId);
            }
          }
          const deletableBotIds = ownedBotIds.filter(
            (id) => !archivedBotIds.has(id),
          );

          const hasAudit = qHasAudit.get(userId) !== null;
          if (!hasAudit && archivedBotIds.size === 0) {
            qDelete.run(userId);
          } else {
            purgeUserRowsForTombstone(userId, deletableBotIds, nowMs);
          }
          return {
            attachmentIds,
            deletedBotIds: deletableBotIds,
            runtimeAccounts,
          };
        })
        .immediate();

      if (!cleanup) return false;
      if (dataDir) cleanupUserDiskFiles(dataDir, userId, cleanup);
      return true;
    },
  };
}

export type UsersRepo = ReturnType<typeof usersRepo>;
