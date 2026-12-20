import { z } from "zod";
import { hasControlChars, LIMITS, Name, Timestamp } from "./common.ts";
import { BotId, ExternalAppId, UserId } from "./ids.ts";

/*
 * External Bot Bridge: an owner links an external program (GrokBot, Hermes, OpenClaw, a
 * script) to some of their bots. The program authenticates with a bearer token
 * (`boky_ext_…`) the Hub shows once, and talks to the allow-listed bots over
 * `/api/bridge/v1/*` (HTTP, SSE, MCP). Bots answer in a dedicated thread per (app, bot) and
 * can message the app themselves; replies and outbound messages queue in an outbox the app
 * reads, streams, or receives by signed webhook.
 *
 * Secrets cross the wire exactly once: the raw token on `bridge.create`/`bridge.rotateToken`
 * and the raw webhook secret on `bridge.create`/`bridge.rotateWebhookSecret`. The Hub keeps
 * only the token's SHA-256 and the webhook secret sealed in its vault.
 */

/** The bearer token's fixed prefix. The rest is 32 random bytes, base64url. */
export const BRIDGE_TOKEN_PREFIX = "boky_ext_";

/** A raw bridge token: the prefix and 43 base64url characters (32 bytes). */
export const BRIDGE_TOKEN_PATTERN = /^boky_ext_[A-Za-z0-9_-]{43}$/;

/** Most bots one external app may be linked to. */
export const BRIDGE_MAX_BOTS = 32;

/** Most external apps one user may have. */
export const BRIDGE_MAX_APPS = 32;

/** A webhook URL's longest form. */
export const BRIDGE_WEBHOOK_URL_MAX = 2048;

/**
 * An app's URL-safe handle: lowercase letters, digits and single dashes, 1-63 characters,
 * starting and ending with a letter or digit. Unique per user.
 */
export const BridgeSlug = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "a slug is lowercase letters, digits and dashes",
  );
export type BridgeSlug = z.infer<typeof BridgeSlug>;

/** An app's display name: a short label without control characters. */
export const BridgeAppName = Name.refine(
  (s) => !hasControlChars(s),
  "no control characters",
);

/**
 * A webhook URL as typed: `http(s)://` only, no user or password. Whether its address may be
 * reached is decided by the Hub when it sends (SSRF rules), not here.
 */
export const BridgeWebhookUrl = z
  .string()
  .trim()
  .min(1)
  .max(BRIDGE_WEBHOOK_URL_MAX)
  .refine((raw) => {
    try {
      const url = new URL(raw);
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.username === "" &&
        url.password === "" &&
        url.hostname !== ""
      );
    } catch {
      return false;
    }
  }, "an http(s) URL without a user or password");

/** The external app a conversation is the dedicated thread of (on `Conversation`). */
export const ConversationExternalApp = z.object({
  id: ExternalAppId,
  name: z.string().min(1).max(LIMITS.name),
  slug: BridgeSlug,
});
export type ConversationExternalApp = z.infer<typeof ConversationExternalApp>;

/** Explicit private read grants. Omitting the list grants no private reads. */
export const BridgeReadScope = z.enum([
  "email",
  "calendar",
  "memory",
  "wiki",
  "vault",
  "files",
  "mcp",
  "composio",
  "repo",
  "device",
  "chat",
]);
export type BridgeReadScope = z.infer<typeof BridgeReadScope>;
const appPermissions = {
  readScopes: z
    .array(BridgeReadScope)
    .max(BridgeReadScope.options.length)
    .optional(),
  forwardOwnerReplies: z.boolean().optional(),
};

/** One external app as its owner's Settings sees it. Never a token or a secret. */
export const ExternalAppSummary = z.object({
  id: ExternalAppId,
  userId: UserId,
  name: z.string().min(1).max(LIMITS.name),
  slug: BridgeSlug,
  enabled: z.boolean(),
  botIds: z.array(BotId).max(BRIDGE_MAX_BOTS),
  /** The token's first characters, so the owner can tell tokens apart. Not a credential. */
  tokenPrefix: z.string().min(1).max(32),
  webhookUrl: z.string().max(BRIDGE_WEBHOOK_URL_MAX).nullable(),
  hasWebhookSecret: z.boolean(),
  /** Owner's opt-in: the webhook may resolve to a private (LAN, Tailscale, loopback) host. */
  ...appPermissions,
  allowPrivateWebhook: z.boolean(),
  /** Outbox items the app has not acknowledged yet. */
  pendingOutboxCount: z.number().int().nonnegative(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  lastSeenAt: Timestamp.nullable(),
});
export type ExternalAppSummary = z.infer<typeof ExternalAppSummary>;

const BridgeBotIds = z
  .array(BotId)
  .max(BRIDGE_MAX_BOTS)
  .refine((ids) => new Set(ids).size === ids.length, "duplicate bot ids");

export const BridgeCreateParams = z.object({
  name: BridgeAppName,
  slug: BridgeSlug.optional(),
  botIds: BridgeBotIds,
  webhookUrl: BridgeWebhookUrl.nullable().optional(),
  generateWebhookSecret: z.boolean().optional(),
  ...appPermissions,
  allowPrivateWebhook: z.boolean().optional(),
});
export type BridgeCreateParams = z.infer<typeof BridgeCreateParams>;

export const BridgeUpdateParams = z.object({
  id: ExternalAppId,
  name: BridgeAppName.optional(),
  botIds: BridgeBotIds.optional(),
  webhookUrl: BridgeWebhookUrl.nullable().optional(),
  ...appPermissions,
  allowPrivateWebhook: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type BridgeUpdateParams = z.infer<typeof BridgeUpdateParams>;

/** A raw bridge token, as `bridge.create` and `bridge.rotateToken` return it once. */
export const BridgeToken = z.string().regex(BRIDGE_TOKEN_PATTERN);

/** A raw webhook signing secret, returned once. */
export const BridgeWebhookSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const BridgeTestWebhookResult = z.object({
  ok: z.boolean(),
  status: z.number().int().min(100).max(599).optional(),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().max(500).optional(),
});
export type BridgeTestWebhookResult = z.infer<typeof BridgeTestWebhookResult>;
