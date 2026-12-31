import { z } from "zod";
import { BridgeReadScope } from "./bridge.ts";
import { hasControlChars, LIMITS, Name, Timestamp } from "./common.ts";
import { BotGatewayId, BotId, type ConversationId, UserId } from "./ids.ts";

export const GATEWAY_MAX_PER_BOT = 8;
export const GATEWAY_MAX_PER_USER = 32;
export const GATEWAY_MAX_SENDERS = 128;
export const GATEWAY_MAX_GROUPS = 128;
export const GATEWAY_MAX_BLOCKED = 25;
export const GATEWAY_ID_TOKEN_MAX = 256;

export const GatewayPlatform = z.enum([
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "matrix",
  "ntfy",
]);
export type GatewayPlatform = z.infer<typeof GatewayPlatform>;

export const GatewayConnectionStatus = z.enum([
  "disconnected",
  "connecting",
  "qr_ready",
  "connected",
  "reconnecting",
  "error",
]);
export type GatewayConnectionStatus = z.infer<typeof GatewayConnectionStatus>;

export const GatewayChatMode = z.enum(["dm_only", "allowed_groups"]);
export type GatewayChatMode = z.infer<typeof GatewayChatMode>;

export const GatewayGroupTriggerMode = z.enum([
  "mention_or_reply",
  "all_messages",
]);
export type GatewayGroupTriggerMode = z.infer<typeof GatewayGroupTriggerMode>;

export const GatewayExternalId = z
  .string()
  .trim()
  .min(1)
  .max(GATEWAY_ID_TOKEN_MAX)
  .refine((s) => !hasControlChars(s), "no control characters");

/** Allowlist identifier: rejects wildcard `*` so access is always explicit and fail-closed. */
export const GatewayAllowlistId = GatewayExternalId.refine(
  (s) => s !== "*",
  "wildcard '*' is not allowed",
);

export const GatewayLabel = Name.refine(
  (s) => !hasControlChars(s),
  "no control characters",
);

export const GatewayHttpUrl = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((raw) => {
    try {
      const u = new URL(raw);
      return (
        (u.protocol === "https:" || u.protocol === "http:") &&
        u.username === "" &&
        u.password === "" &&
        u.hostname !== ""
      );
    } catch {
      return false;
    }
  }, "an http(s) URL without a user or password");

export const GatewayGroupRule = z.object({
  chatId: GatewayAllowlistId,
  label: z
    .string()
    .trim()
    .max(120)
    .refine((s) => !hasControlChars(s), "no control characters")
    .optional(),
  triggerMode: GatewayGroupTriggerMode.optional(),
});
export type GatewayGroupRule = z.infer<typeof GatewayGroupRule>;

/** Non-secret platform configuration persisted in `config_json`. */
export const GatewayPlatformConfig = z.discriminatedUnion("platform", [
  z.object({
    platform: z.literal("telegram"),
    pollTimeoutSec: z.number().int().min(5).max(50).optional(),
    dropPendingOnStart: z.boolean().optional(),
  }),
  z.object({
    platform: z.literal("discord"),
    applicationId: GatewayExternalId.optional(),
  }),
  z.object({
    platform: z.literal("slack"),
  }),
  z.object({
    platform: z.literal("whatsapp"),
    sendReadReceipts: z.boolean().optional(),
  }),
  z.object({
    platform: z.literal("matrix"),
    homeserverUrl: GatewayHttpUrl,
    userId: GatewayExternalId.optional(),
  }),
  z.object({
    platform: z.literal("ntfy"),
    serverUrl: GatewayHttpUrl,
    inboundTopic: GatewayExternalId,
    outboundTopic: GatewayExternalId,
  }),
]);
export type GatewayPlatformConfig = z.infer<typeof GatewayPlatformConfig>;

/**
 * Write-only credentials sent ONLY on `gateway.create`, `gateway.rotateCredentials`, or
 * `gateway.test`. Sealed straight into `Vault`; NEVER returned on any view or event.
 */
export const GatewayCredentialsInput = z.discriminatedUnion("platform", [
  z.object({
    platform: z.literal("telegram"),
    botToken: z.string().trim().min(20).max(512),
  }),
  z.object({
    platform: z.literal("discord"),
    botToken: z.string().trim().min(20).max(512),
  }),
  z.object({
    platform: z.literal("slack"),
    botToken: z.string().trim().min(10).max(512),
    appToken: z.string().trim().min(10).max(512),
  }),
  z.object({
    platform: z.literal("whatsapp"),
  }),
  z.object({
    platform: z.literal("matrix"),
    accessToken: z.string().trim().min(8).max(2048),
  }),
  z.object({
    platform: z.literal("ntfy"),
    accessToken: z.string().trim().min(1).max(1024).optional(),
  }),
]);
export type GatewayCredentialsInput = z.infer<typeof GatewayCredentialsInput>;

export const GatewayBlockedReason = z.enum([
  "sender_not_allowed",
  "groups_disabled",
  "group_not_allowed",
  "approver_not_allowed",
]);
export type GatewayBlockedReason = z.infer<typeof GatewayBlockedReason>;

export const GatewayBlockedAttemptView = z.object({
  id: z.string().min(1).max(80),
  gatewayId: BotGatewayId,
  senderId: GatewayExternalId,
  senderLabel: z.string().max(120).nullable(),
  externalChatId: GatewayExternalId,
  chatLabel: z.string().max(120).nullable(),
  chatKind: z.enum(["dm", "group"]),
  reason: GatewayBlockedReason,
  attemptCount: z.number().int().positive(),
  lastSeenAt: Timestamp,
});
export type GatewayBlockedAttemptView = z.infer<
  typeof GatewayBlockedAttemptView
>;

/** Safe owner/client summary of a gateway binding. Never carries any credential. */
export const BotGatewayView = z.object({
  id: BotGatewayId,
  userId: UserId,
  botId: BotId,
  platform: GatewayPlatform,
  label: z.string().min(1).max(LIMITS.name),
  enabled: z.boolean(),
  status: GatewayConnectionStatus,
  hasCredentials: z.boolean(),
  authHint: z.string().max(32).nullable(),
  accountLabel: z.string().max(160).nullable(),
  config: GatewayPlatformConfig,
  chatMode: GatewayChatMode,
  groupTriggerMode: GatewayGroupTriggerMode,
  allowedSenders: z.array(GatewayAllowlistId).max(GATEWAY_MAX_SENDERS),
  approverSenders: z.array(GatewayAllowlistId).max(GATEWAY_MAX_SENDERS),
  allowedGroups: z.array(GatewayGroupRule).max(GATEWAY_MAX_GROUPS),
  readScopes: z.array(BridgeReadScope).max(BridgeReadScope.options.length),
  forwardOwnerReplies: z.boolean(),
  allowPrivateHost: z.boolean(),
  qrAvailable: z.boolean(),
  qrUpdatedAt: Timestamp.nullable(),
  qrExpiresAt: Timestamp.nullable(),
  blockedCount: z.number().int().nonnegative(),
  threadCount: z.number().int().nonnegative(),
  lastConnectedAt: Timestamp.nullable(),
  lastMessageAt: Timestamp.nullable(),
  lastError: z.string().max(500).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type BotGatewayView = z.infer<typeof BotGatewayView>;

const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
const SenderList = z
  .array(GatewayAllowlistId)
  .max(GATEWAY_MAX_SENDERS)
  .refine(uniqueIds, "duplicate sender ids");
const GroupRuleList = z
  .array(GatewayGroupRule)
  .max(GATEWAY_MAX_GROUPS)
  .refine(
    (rules) => uniqueIds(rules.map((r) => r.chatId)),
    "duplicate group chat ids",
  );

export const GatewayCreateParams = z
  .object({
    botId: BotId,
    label: GatewayLabel,
    config: GatewayPlatformConfig,
    credentials: GatewayCredentialsInput.optional(),
    enabled: z.boolean().optional(),
    chatMode: GatewayChatMode.optional(),
    groupTriggerMode: GatewayGroupTriggerMode.optional(),
    allowedSenders: SenderList.optional(),
    approverSenders: SenderList.optional(),
    allowedGroups: GroupRuleList.optional(),
    readScopes: z
      .array(BridgeReadScope)
      .max(BridgeReadScope.options.length)
      .optional(),
    forwardOwnerReplies: z.boolean().optional(),
    allowPrivateHost: z.boolean().optional(),
    acknowledgeTosBanRisk: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.credentials === undefined ||
      v.credentials.platform === v.config.platform,
    "credentials platform must match config platform",
  );
export type GatewayCreateParams = z.infer<typeof GatewayCreateParams>;

export const GatewayUpdateParams = z.object({
  id: BotGatewayId,
  label: GatewayLabel.optional(),
  config: GatewayPlatformConfig.optional(),
  enabled: z.boolean().optional(),
  chatMode: GatewayChatMode.optional(),
  groupTriggerMode: GatewayGroupTriggerMode.optional(),
  allowedSenders: SenderList.optional(),
  approverSenders: SenderList.optional(),
  allowedGroups: GroupRuleList.optional(),
  readScopes: z
    .array(BridgeReadScope)
    .max(BridgeReadScope.options.length)
    .optional(),
  forwardOwnerReplies: z.boolean().optional(),
  allowPrivateHost: z.boolean().optional(),
  acknowledgeTosBanRisk: z.boolean().optional(),
});
export type GatewayUpdateParams = z.infer<typeof GatewayUpdateParams>;

export const GatewayRotateCredentialsParams = z.object({
  id: BotGatewayId,
  credentials: GatewayCredentialsInput,
});
export type GatewayRotateCredentialsParams = z.infer<
  typeof GatewayRotateCredentialsParams
>;

export const GatewayTestParams = z.union([
  z.object({
    id: BotGatewayId,
    config: GatewayPlatformConfig.optional(),
    allowPrivateHost: z.boolean().optional(),
  }),
  z
    .object({
      botId: BotId,
      config: GatewayPlatformConfig,
      credentials: GatewayCredentialsInput,
      allowPrivateHost: z.boolean().optional(),
    })
    .refine(
      (v) => v.credentials.platform === v.config.platform,
      "credentials platform must match config platform",
    ),
]);
export type GatewayTestParams = z.infer<typeof GatewayTestParams>;

export const GatewayTestResult = z.object({
  ok: z.boolean(),
  accountLabel: z.string().max(160).nullable(),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().max(500).optional(),
});
export type GatewayTestResult = z.infer<typeof GatewayTestResult>;

export const GatewayQrResult = z.object({
  gatewayId: BotGatewayId,
  status: GatewayConnectionStatus,
  qrSvgDataUrl: z.string().max(32_768).nullable(),
  updatedAt: Timestamp.nullable(),
  expiresAt: Timestamp.nullable(),
});
export type GatewayQrResult = z.infer<typeof GatewayQrResult>;

export type GatewayThreadRef = {
  gatewayId: BotGatewayId;
  conversationId: ConversationId;
  externalChatId: string;
  externalThreadId: string;
};
