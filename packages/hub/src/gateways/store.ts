/** Per-Bot Messaging Gateways SQLite repository (100% static literal SQL per schema.test.ts). */
import type { Database } from "bun:sqlite";
import {
  type ApprovalId,
  type BotGatewayId,
  type BotGatewayView,
  type BotId,
  BridgeReadScope,
  type ConversationId,
  GATEWAY_MAX_BLOCKED,
  type GatewayBlockedAttemptView,
  type GatewayBlockedReason,
  type GatewayChatMode,
  type GatewayConnectionStatus,
  type GatewayCreateParams,
  GatewayGroupRule,
  type GatewayGroupTriggerMode,
  type GatewayPlatform,
  GatewayPlatformConfig,
  type GatewayUpdateParams,
  newId,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";
import { atomically } from "../storage/util.ts";
import type { EventStream } from "../stream/index.ts";

export interface GatewayRow {
  id: BotGatewayId;
  user_id: UserId;
  bot_id: BotId;
  platform: GatewayPlatform;
  label: string;
  enabled: number;
  vault_ref: string | null;
  auth_hint: string | null;
  config_json: string;
  chat_mode: GatewayChatMode;
  group_trigger_mode: GatewayGroupTriggerMode;
  allowed_senders_json: string;
  approver_senders_json: string;
  allowed_groups_json: string;
  read_scopes_json: string;
  forward_owner_replies: number;
  allow_private_host: number;
  cursor_text: string | null;
  account_label: string | null;
  last_connected_at: number | null;
  last_message_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface GatewayAuthEntryRow {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

export interface GatewayThreadRow {
  user_id: UserId;
  gateway_id: BotGatewayId;
  bot_id: BotId;
  external_chat_id: string;
  external_thread_id: string;
  chat_kind: "dm" | "group";
  chat_title: string | null;
  conversation_id: ConversationId;
  created_at: number;
  updated_at: number;
}

export type GatewayApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled";

export interface GatewayApprovalRow {
  approval_id: ApprovalId;
  user_id: UserId;
  gateway_id: BotGatewayId;
  bot_id: BotId;
  conversation_id: ConversationId;
  run_id: RunId;
  external_chat_id: string;
  external_thread_id: string;
  external_message_id: string | null;
  short_code: string;
  callback_mac: string;
  status: GatewayApprovalStatus;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

export interface GatewayBlockedRow {
  id: string;
  user_id: UserId;
  gateway_id: BotGatewayId;
  sender_id: string;
  sender_label: string | null;
  external_chat_id: string;
  chat_label: string | null;
  chat_kind: "dm" | "group";
  reason: GatewayBlockedReason;
  attempt_count: number;
  last_seen_at: number;
}

export function gatewayStore(db: Database) {
  return {
    get: (userId: UserId, id: BotGatewayId): GatewayRow | null =>
      db
        .query<GatewayRow, [string, string]>(
          "SELECT id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json, chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json, allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host, cursor_text, account_label, last_connected_at, last_message_at, last_error, created_at, updated_at FROM bot_gateways WHERE id = ? AND user_id = ?",
        )
        .get(id, userId),

    getById: (id: BotGatewayId): GatewayRow | null =>
      db
        .query<GatewayRow, [string]>(
          "SELECT id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json, chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json, allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host, cursor_text, account_label, last_connected_at, last_message_at, last_error, created_at, updated_at FROM bot_gateways WHERE id = ?",
        )
        .get(id),

    listByUser: (userId: UserId, botId?: BotId): GatewayRow[] =>
      botId === undefined
        ? db
            .query<GatewayRow, [string]>(
              "SELECT id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json, chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json, allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host, cursor_text, account_label, last_connected_at, last_message_at, last_error, created_at, updated_at FROM bot_gateways WHERE user_id = ? ORDER BY created_at ASC, id ASC",
            )
            .all(userId)
        : db
            .query<GatewayRow, [string, string]>(
              "SELECT id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json, chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json, allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host, cursor_text, account_label, last_connected_at, last_message_at, last_error, created_at, updated_at FROM bot_gateways WHERE user_id = ? AND bot_id = ? ORDER BY created_at ASC, id ASC",
            )
            .all(userId, botId),

    listByBot: (botId: BotId): GatewayRow[] =>
      db
        .query<GatewayRow, [string]>(
          "SELECT id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json, chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json, allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host, cursor_text, account_label, last_connected_at, last_message_at, last_error, created_at, updated_at FROM bot_gateways WHERE bot_id = ? ORDER BY created_at ASC, id ASC",
        )
        .all(botId),

    listEnabled: (): GatewayRow[] =>
      db
        .query<GatewayRow, []>(
          "SELECT id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json, chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json, allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host, cursor_text, account_label, last_connected_at, last_message_at, last_error, created_at, updated_at FROM bot_gateways WHERE enabled = 1 ORDER BY created_at ASC, id ASC",
        )
        .all(),

    countByBot: (userId: UserId, botId: BotId): number =>
      db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM bot_gateways WHERE user_id = ? AND bot_id = ?",
        )
        .get(userId, botId)?.n ?? 0,

    countByUser: (userId: UserId): number =>
      db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM bot_gateways WHERE user_id = ?",
        )
        .get(userId)?.n ?? 0,

    insert: (row: GatewayRow): void => {
      db.query(
        `INSERT INTO bot_gateways
           (id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json,
            chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json,
            allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host,
            cursor_text, account_label, last_connected_at, last_message_at, last_error,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.user_id,
        row.bot_id,
        row.platform,
        row.label,
        row.enabled,
        row.vault_ref,
        row.auth_hint,
        row.config_json,
        row.chat_mode,
        row.group_trigger_mode,
        row.allowed_senders_json,
        row.approver_senders_json,
        row.allowed_groups_json,
        row.read_scopes_json,
        row.forward_owner_replies,
        row.allow_private_host,
        row.cursor_text,
        row.account_label,
        row.last_connected_at,
        row.last_message_at,
        row.last_error,
        row.created_at,
        row.updated_at,
      );
    },

    update: (row: GatewayRow): boolean =>
      db
        .query(
          `UPDATE bot_gateways
           SET label = ?, enabled = ?, vault_ref = ?, auth_hint = ?, config_json = ?,
               chat_mode = ?, group_trigger_mode = ?, allowed_senders_json = ?,
               approver_senders_json = ?, allowed_groups_json = ?, read_scopes_json = ?,
               forward_owner_replies = ?, allow_private_host = ?, cursor_text = ?,
               account_label = ?, last_connected_at = ?, last_message_at = ?,
               last_error = ?, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          row.label,
          row.enabled,
          row.vault_ref,
          row.auth_hint,
          row.config_json,
          row.chat_mode,
          row.group_trigger_mode,
          row.allowed_senders_json,
          row.approver_senders_json,
          row.allowed_groups_json,
          row.read_scopes_json,
          row.forward_owner_replies,
          row.allow_private_host,
          row.cursor_text,
          row.account_label,
          row.last_connected_at,
          row.last_message_at,
          row.last_error,
          row.updated_at,
          row.id,
          row.user_id,
        ).changes > 0,

    setVaultRef: (
      userId: UserId,
      id: BotGatewayId,
      vaultRef: string | null,
      authHint: string | null,
      updatedAt: number,
    ): boolean =>
      db
        .query(
          "UPDATE bot_gateways SET vault_ref = ?, auth_hint = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        )
        .run(vaultRef, authHint, updatedAt, id, userId).changes > 0,

    saveCursor: (
      id: BotGatewayId,
      cursor: string | null,
      updatedAt: number,
    ): void => {
      db.query(
        "UPDATE bot_gateways SET cursor_text = ?, updated_at = ? WHERE id = ?",
      ).run(cursor, updatedAt, id);
    },

    saveRuntimeStatus: (
      id: BotGatewayId,
      accountLabel: string | null,
      lastConnectedAt: number | null,
      lastError: string | null,
      updatedAt: number,
    ): void => {
      db.query(
        "UPDATE bot_gateways SET account_label = ?, last_connected_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
      ).run(accountLabel, lastConnectedAt, lastError, updatedAt, id);
    },

    touchLastMessage: (id: BotGatewayId, at: number): void => {
      db.query(
        "UPDATE bot_gateways SET last_message_at = ?, updated_at = ? WHERE id = ?",
      ).run(at, at, id);
    },

    delete: (userId: UserId, id: BotGatewayId): boolean =>
      db
        .query("DELETE FROM bot_gateways WHERE id = ? AND user_id = ?")
        .run(id, userId).changes > 0,

    // --- Encrypted WhatsApp / stateful adapter auth KV ---

    getAuthEntry: (
      userId: UserId,
      gatewayId: BotGatewayId,
      category: string,
      entryId: string,
    ): GatewayAuthEntryRow | null =>
      db
        .query<GatewayAuthEntryRow, [string, string, string, string]>(
          "SELECT nonce, ciphertext FROM bot_gateway_auth_state WHERE user_id = ? AND gateway_id = ? AND category = ? AND entry_id = ?",
        )
        .get(userId, gatewayId, category, entryId),

    upsertAuthEntry: (
      userId: UserId,
      gatewayId: BotGatewayId,
      category: string,
      entryId: string,
      nonce: Uint8Array,
      ciphertext: Uint8Array,
      updatedAt: number,
    ): void => {
      db.query(
        `INSERT INTO bot_gateway_auth_state
           (user_id, gateway_id, category, entry_id, nonce, ciphertext, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, gateway_id, category, entry_id)
         DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
      ).run(userId, gatewayId, category, entryId, nonce, ciphertext, updatedAt);
    },

    deleteAuthEntry: (
      userId: UserId,
      gatewayId: BotGatewayId,
      category: string,
      entryId: string,
    ): void => {
      db.query(
        "DELETE FROM bot_gateway_auth_state WHERE user_id = ? AND gateway_id = ? AND category = ? AND entry_id = ?",
      ).run(userId, gatewayId, category, entryId);
    },

    listAuthIds: (
      userId: UserId,
      gatewayId: BotGatewayId,
      category: string,
    ): string[] =>
      db
        .query<{ entry_id: string }, [string, string, string]>(
          "SELECT entry_id FROM bot_gateway_auth_state WHERE user_id = ? AND gateway_id = ? AND category = ? ORDER BY entry_id ASC",
        )
        .all(userId, gatewayId, category)
        .map((r) => r.entry_id),

    countAuthEntries: (userId: UserId, gatewayId: BotGatewayId): number =>
      db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM bot_gateway_auth_state WHERE user_id = ? AND gateway_id = ?",
        )
        .get(userId, gatewayId)?.n ?? 0,

    clearAuthState: (userId: UserId, gatewayId: BotGatewayId): number =>
      db
        .query(
          "DELETE FROM bot_gateway_auth_state WHERE user_id = ? AND gateway_id = ?",
        )
        .run(userId, gatewayId).changes,

    // --- Thread <-> Conversation mappings ---

    getThread: (
      userId: UserId,
      gatewayId: BotGatewayId,
      externalChatId: string,
      externalThreadId: string,
    ): GatewayThreadRow | null =>
      db
        .query<GatewayThreadRow, [string, string, string, string]>(
          "SELECT user_id, gateway_id, bot_id, external_chat_id, external_thread_id, chat_kind, chat_title, conversation_id, created_at, updated_at FROM bot_gateway_threads WHERE user_id = ? AND gateway_id = ? AND external_chat_id = ? AND external_thread_id = ?",
        )
        .get(userId, gatewayId, externalChatId, externalThreadId),

    getThreadByConversation: (
      conversationId: ConversationId,
    ): GatewayThreadRow | null =>
      db
        .query<GatewayThreadRow, [string]>(
          "SELECT user_id, gateway_id, bot_id, external_chat_id, external_thread_id, chat_kind, chat_title, conversation_id, created_at, updated_at FROM bot_gateway_threads WHERE conversation_id = ?",
        )
        .get(conversationId),

    listThreads: (gatewayId: BotGatewayId): GatewayThreadRow[] =>
      db
        .query<GatewayThreadRow, [string]>(
          "SELECT user_id, gateway_id, bot_id, external_chat_id, external_thread_id, chat_kind, chat_title, conversation_id, created_at, updated_at FROM bot_gateway_threads WHERE gateway_id = ? ORDER BY updated_at DESC",
        )
        .all(gatewayId),

    countThreads: (gatewayId: BotGatewayId): number =>
      db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM bot_gateway_threads WHERE gateway_id = ?",
        )
        .get(gatewayId)?.n ?? 0,

    insertThread: (row: GatewayThreadRow): void => {
      db.query(
        `INSERT INTO bot_gateway_threads
           (user_id, gateway_id, bot_id, external_chat_id, external_thread_id, chat_kind, chat_title, conversation_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.user_id,
        row.gateway_id,
        row.bot_id,
        row.external_chat_id,
        row.external_thread_id,
        row.chat_kind,
        row.chat_title,
        row.conversation_id,
        row.created_at,
        row.updated_at,
      );
    },

    touchThread: (
      userId: UserId,
      gatewayId: BotGatewayId,
      externalChatId: string,
      externalThreadId: string,
      chatTitle: string | null,
      updatedAt: number,
    ): void => {
      db.query(
        "UPDATE bot_gateway_threads SET chat_title = COALESCE(?, chat_title), updated_at = ? WHERE user_id = ? AND gateway_id = ? AND external_chat_id = ? AND external_thread_id = ?",
      ).run(
        chatTitle,
        updatedAt,
        userId,
        gatewayId,
        externalChatId,
        externalThreadId,
      );
    },

    // --- Event deduplication ---

    claimEvent: (
      userId: UserId,
      gatewayId: BotGatewayId,
      externalEventId: string,
      seenAt: number,
    ): boolean =>
      db
        .query(
          "INSERT OR IGNORE INTO bot_gateway_dedupe (user_id, gateway_id, external_event_id, seen_at) VALUES (?, ?, ?, ?)",
        )
        .run(userId, gatewayId, externalEventId, seenAt).changes > 0,

    pruneDedupe: (gatewayId: BotGatewayId, before: number): number =>
      db
        .query(
          "DELETE FROM bot_gateway_dedupe WHERE gateway_id = ? AND seen_at < ?",
        )
        .run(gatewayId, before).changes,

    // --- Approvals ---

    insertApproval: (row: GatewayApprovalRow): void => {
      db.query(
        `INSERT INTO bot_gateway_approvals
           (approval_id, user_id, gateway_id, bot_id, conversation_id, run_id,
            external_chat_id, external_thread_id, external_message_id, short_code,
            callback_mac, status, created_at, expires_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.approval_id,
        row.user_id,
        row.gateway_id,
        row.bot_id,
        row.conversation_id,
        row.run_id,
        row.external_chat_id,
        row.external_thread_id,
        row.external_message_id,
        row.short_code,
        row.callback_mac,
        row.status,
        row.created_at,
        row.expires_at,
        row.resolved_at,
      );
    },

    setApprovalMessageId: (
      approvalId: ApprovalId,
      externalMessageId: string,
    ): void => {
      db.query(
        "UPDATE bot_gateway_approvals SET external_message_id = ? WHERE approval_id = ?",
      ).run(externalMessageId, approvalId);
    },

    getApproval: (approvalId: ApprovalId): GatewayApprovalRow | null =>
      db
        .query<GatewayApprovalRow, [string]>(
          "SELECT approval_id, user_id, gateway_id, bot_id, conversation_id, run_id, external_chat_id, external_thread_id, external_message_id, short_code, callback_mac, status, created_at, expires_at, resolved_at FROM bot_gateway_approvals WHERE approval_id = ?",
        )
        .get(approvalId),

    getPendingApprovalByCode: (
      gatewayId: BotGatewayId,
      shortCode: string,
    ): GatewayApprovalRow | null =>
      db
        .query<GatewayApprovalRow, [string, string]>(
          "SELECT approval_id, user_id, gateway_id, bot_id, conversation_id, run_id, external_chat_id, external_thread_id, external_message_id, short_code, callback_mac, status, created_at, expires_at, resolved_at FROM bot_gateway_approvals WHERE gateway_id = ? AND short_code = ? AND status = 'pending'",
        )
        .get(gatewayId, shortCode),

    transitionApproval: (
      approvalId: ApprovalId,
      nextStatus: Exclude<GatewayApprovalStatus, "pending">,
      resolvedAt: number,
    ): boolean =>
      db
        .query(
          "UPDATE bot_gateway_approvals SET status = ?, resolved_at = ? WHERE approval_id = ? AND status = 'pending'",
        )
        .run(nextStatus, resolvedAt, approvalId).changes > 0,

    // --- Blocked attempts (metadata only, capped at GATEWAY_MAX_BLOCKED) ---

    recordBlocked: (row: Omit<GatewayBlockedRow, "attempt_count">): void => {
      atomically(db, () => {
        db.query(
          `INSERT INTO bot_gateway_blocked
             (id, user_id, gateway_id, sender_id, sender_label, external_chat_id, chat_label, chat_kind, reason, attempt_count, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT (gateway_id, sender_id, external_chat_id, reason)
           DO UPDATE SET
             attempt_count = bot_gateway_blocked.attempt_count + 1,
             sender_label = COALESCE(excluded.sender_label, bot_gateway_blocked.sender_label),
             chat_label = COALESCE(excluded.chat_label, bot_gateway_blocked.chat_label),
             last_seen_at = excluded.last_seen_at`,
        ).run(
          row.id,
          row.user_id,
          row.gateway_id,
          row.sender_id,
          row.sender_label,
          row.external_chat_id,
          row.chat_label,
          row.chat_kind,
          row.reason,
          row.last_seen_at,
        );
        db.query(
          `DELETE FROM bot_gateway_blocked
           WHERE gateway_id = ? AND id NOT IN (
             SELECT id FROM bot_gateway_blocked
             WHERE gateway_id = ?
             ORDER BY last_seen_at DESC, id DESC
             LIMIT ?
           )`,
        ).run(row.gateway_id, row.gateway_id, GATEWAY_MAX_BLOCKED);
      });
    },

    listBlocked: (
      userId: UserId,
      gatewayId: BotGatewayId,
    ): GatewayBlockedRow[] =>
      db
        .query<GatewayBlockedRow, [string, string, number]>(
          "SELECT id, user_id, gateway_id, sender_id, sender_label, external_chat_id, chat_label, chat_kind, reason, attempt_count, last_seen_at FROM bot_gateway_blocked WHERE user_id = ? AND gateway_id = ? ORDER BY last_seen_at DESC, id DESC LIMIT ?",
        )
        .all(userId, gatewayId, GATEWAY_MAX_BLOCKED),

    countBlocked: (gatewayId: BotGatewayId): number =>
      db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM bot_gateway_blocked WHERE gateway_id = ?",
        )
        .get(gatewayId)?.n ?? 0,

    clearBlocked: (userId: UserId, gatewayId: BotGatewayId): number =>
      db
        .query(
          "DELETE FROM bot_gateway_blocked WHERE user_id = ? AND gateway_id = ?",
        )
        .run(userId, gatewayId).changes,
  };
}

export type GatewayStore = ReturnType<typeof gatewayStore>;

export function parseGatewayStringList(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string" && x !== "*")
      : [];
  } catch {
    return [];
  }
}

export function parseGatewayGroups(raw: string): GatewayGroupRule[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    const out: GatewayGroupRule[] = [];
    for (const item of v) {
      const parsed = GatewayGroupRule.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  } catch {
    return [];
  }
}

export function parseGatewayReadScopes(raw: string): BridgeReadScope[] {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    const out: BridgeReadScope[] = [];
    for (const item of v) {
      const parsed = BridgeReadScope.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

export function parseGatewayConfig(row: GatewayRow): GatewayPlatformConfig {
  try {
    const parsed = GatewayPlatformConfig.safeParse(JSON.parse(row.config_json));
    if (parsed.success && parsed.data.platform === row.platform) {
      return parsed.data;
    }
  } catch {
    // fall through to safe platform default
  }
  switch (row.platform) {
    case "telegram":
      return { platform: "telegram" };
    case "discord":
      return { platform: "discord" };
    case "slack":
      return { platform: "slack" };
    case "whatsapp":
      return { platform: "whatsapp" };
    case "matrix":
      return { platform: "matrix", homeserverUrl: "https://invalid.local" };
    case "ntfy":
      return {
        platform: "ntfy",
        serverUrl: "https://invalid.local",
        inboundTopic: "invalid",
        outboundTopic: "invalid",
      };
  }
}

export function blockedAttemptViewOf(
  row: GatewayBlockedRow,
): GatewayBlockedAttemptView {
  return {
    id: row.id,
    gatewayId: row.gateway_id,
    senderId: row.sender_id,
    senderLabel: row.sender_label,
    externalChatId: row.external_chat_id,
    chatLabel: row.chat_label,
    chatKind: row.chat_kind,
    reason: row.reason,
    attemptCount: row.attempt_count,
    lastSeenAt: row.last_seen_at,
  };
}

export function gatewayViewOf(
  store: GatewayStore,
  row: GatewayRow,
  runtime: {
    status: GatewayConnectionStatus;
    lastError: string | null;
    qrAvailable: boolean;
    qrUpdatedAt: number | null;
    qrExpiresAt: number | null;
  },
): BotGatewayView {
  const hasCredentials =
    row.platform === "whatsapp"
      ? row.vault_ref !== null &&
        store.countAuthEntries(row.user_id, row.id) > 0
      : row.vault_ref !== null;
  return {
    id: row.id,
    userId: row.user_id,
    botId: row.bot_id,
    platform: row.platform,
    label: row.label,
    enabled: row.enabled === 1,
    status: runtime.status,
    hasCredentials,
    authHint: row.auth_hint,
    accountLabel: row.account_label,
    config: parseGatewayConfig(row),
    chatMode: row.chat_mode,
    groupTriggerMode: row.group_trigger_mode,
    allowedSenders: parseGatewayStringList(row.allowed_senders_json),
    approverSenders: parseGatewayStringList(row.approver_senders_json),
    allowedGroups: parseGatewayGroups(row.allowed_groups_json),
    readScopes: parseGatewayReadScopes(row.read_scopes_json),
    forwardOwnerReplies: row.forward_owner_replies === 1,
    allowPrivateHost: row.allow_private_host === 1,
    qrAvailable: runtime.qrAvailable,
    qrUpdatedAt: runtime.qrUpdatedAt,
    qrExpiresAt: runtime.qrExpiresAt,
    blockedCount: store.countBlocked(row.id),
    threadCount: store.countThreads(row.id),
    lastConnectedAt: row.last_connected_at,
    lastMessageAt: row.last_message_at,
    lastError: runtime.lastError ?? row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function buildNewGatewayRow(
  userId: UserId,
  params: GatewayCreateParams,
  sealed: { vaultRef: string | null; authHint: string | null },
  at: number,
): GatewayRow {
  return {
    id: newId("botGateway"),
    user_id: userId,
    bot_id: params.botId,
    platform: params.config.platform,
    label: params.label,
    enabled: params.enabled === true ? 1 : 0,
    vault_ref: sealed.vaultRef,
    auth_hint: sealed.authHint,
    config_json: JSON.stringify(params.config),
    chat_mode: params.chatMode ?? "dm_only",
    group_trigger_mode: params.groupTriggerMode ?? "mention_or_reply",
    allowed_senders_json: JSON.stringify(params.allowedSenders ?? []),
    approver_senders_json: JSON.stringify(params.approverSenders ?? []),
    allowed_groups_json: JSON.stringify(params.allowedGroups ?? []),
    read_scopes_json: JSON.stringify([...new Set(params.readScopes ?? [])]),
    forward_owner_replies: params.forwardOwnerReplies === true ? 1 : 0,
    allow_private_host: params.allowPrivateHost === true ? 1 : 0,
    cursor_text: null,
    account_label: null,
    last_connected_at: null,
    last_message_at: null,
    last_error: null,
    created_at: at,
    updated_at: at,
  };
}

export function applyGatewayUpdateRow(
  cur: GatewayRow,
  params: GatewayUpdateParams,
  at: number,
): { next: GatewayRow; transportChanged: boolean } {
  const nextConfigJson =
    params.config !== undefined
      ? JSON.stringify(params.config)
      : cur.config_json;
  const nextAllowPrivate =
    params.allowPrivateHost !== undefined
      ? params.allowPrivateHost
        ? 1
        : 0
      : cur.allow_private_host;
  const next: GatewayRow = {
    ...cur,
    ...(params.label !== undefined ? { label: params.label } : {}),
    enabled:
      params.enabled !== undefined ? (params.enabled ? 1 : 0) : cur.enabled,
    config_json: nextConfigJson,
    ...(params.chatMode !== undefined ? { chat_mode: params.chatMode } : {}),
    ...(params.groupTriggerMode !== undefined
      ? { group_trigger_mode: params.groupTriggerMode }
      : {}),
    ...(params.allowedSenders !== undefined
      ? { allowed_senders_json: JSON.stringify(params.allowedSenders) }
      : {}),
    ...(params.approverSenders !== undefined
      ? { approver_senders_json: JSON.stringify(params.approverSenders) }
      : {}),
    ...(params.allowedGroups !== undefined
      ? { allowed_groups_json: JSON.stringify(params.allowedGroups) }
      : {}),
    ...(params.readScopes !== undefined
      ? { read_scopes_json: JSON.stringify([...new Set(params.readScopes)]) }
      : {}),
    ...(params.forwardOwnerReplies !== undefined
      ? { forward_owner_replies: params.forwardOwnerReplies ? 1 : 0 }
      : {}),
    allow_private_host: nextAllowPrivate,
    updated_at: at,
  };
  return {
    next,
    transportChanged:
      nextConfigJson !== cur.config_json ||
      nextAllowPrivate !== cur.allow_private_host,
  };
}

/** Finds or atomically creates the BokyBot conversation mapped to a gateway chat/thread. */
export function resolveOrCreateGatewayConversation(input: {
  store: GatewayStore;
  conversations: Pick<Storage, "conversations">["conversations"];
  stream: Pick<EventStream, "commit">;
  row: GatewayRow;
  externalChatId: string;
  externalThreadId: string;
  chatKind: "dm" | "group";
  title: string | null;
  now: number;
}): ConversationId {
  const {
    store,
    conversations,
    stream,
    row,
    externalChatId,
    externalThreadId,
    chatKind,
    title,
    now,
  } = input;
  const existing = store.getThread(
    row.user_id,
    row.id,
    externalChatId,
    externalThreadId,
  );
  if (existing && conversations.get(row.user_id, existing.conversation_id)) {
    store.touchThread(
      row.user_id,
      row.id,
      externalChatId,
      externalThreadId,
      title,
      now,
    );
    return existing.conversation_id;
  }
  const convId = newId("conversation");
  const convTitle = `${row.label}: ${title ?? externalChatId}`.slice(0, 160);
  return stream.commit((emit) => {
    const conv = conversations.create(row.user_id, {
      id: convId,
      botId: row.bot_id,
      title: convTitle,
      createdAt: now,
      updatedAt: now,
    });
    store.insertThread({
      user_id: row.user_id,
      gateway_id: row.id,
      bot_id: row.bot_id,
      external_chat_id: externalChatId,
      external_thread_id: externalThreadId,
      chat_kind: chatKind,
      chat_title: title,
      conversation_id: conv.id,
      created_at: now,
      updated_at: now,
    });
    emit(row.user_id, {
      type: "conversation.created",
      data: { conversation: conv },
    });
    return conv.id;
  });
}
