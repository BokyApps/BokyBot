/**
 * Gateway security controls: fail-closed allowlists, group trigger evaluation,
 * token-bucket rate limiter, inbound prompt fencing, and canonical outbound secret scrubbing.
 */
import type {
  AttachmentId,
  Bot,
  BotGatewayId,
  GatewayBlockedReason,
  GatewayChatMode,
  GatewayGroupRule,
  GatewayGroupTriggerMode,
  GatewayPlatform,
  UserId,
} from "@bokybot/protocol";
import { AUDIO_ATTACHMENT_TYPES } from "../agent/attachments.ts";
import { cleanUntrusted, fenceUntrusted } from "../agent/untrusted.ts";
import {
  type AttachmentStore,
  validateVoiceAudioBytes,
} from "../attachments/store.ts";
import {
  isLikelySilenceHallucination,
  STT_TIMEOUT_MS,
} from "../capabilities/chat-routes.ts";
import type { createCapabilities } from "../capabilities/service.ts";
import { type Logger, scrubCredentials } from "../log.ts";
import { detectSecrets, replaceHits } from "../quarantine/detect.ts";
import { scrubValues } from "../secrets/redact.ts";
import { backoffDelayMs, sleepAbortable } from "./adapters/http.ts";
import {
  renderQrSvg as defaultRenderQrSvg,
  MAX_QR_DATA_URL_CHARS,
  svgToQrDataUrl,
} from "./qr.ts";
import {
  type GatewayInboundAttachment,
  type GatewayInboundContextMessage,
  type GatewayInboundMessage,
  type GatewayOutboundAttachment,
  type GatewaySessionHandle,
  MAX_GATEWAY_ATTACHMENT_BYTES,
  MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE,
  MAX_GATEWAY_TEXT_CHARS,
} from "./types.ts";

export { sleepAbortable };

const PLATFORM_TOKEN_PATTERNS: readonly RegExp[] = [
  // Telegram bot API token (with or without leading "bot" prefix from URLs).
  /\b(?:bot)?\d{6,15}:[A-Za-z0-9_-]{20,64}\b/g,
  // Discord bot token (3 dot-separated base64url segments).
  /\b[MN][A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}\b/g,
  // Slack bot/user/app tokens.
  /\bxox[abopr]-[A-Za-z0-9-]{10,}\b/g,
  /\bxapp-\d-[A-Za-z0-9-]{10,}\b/g,
  // Matrix Synapse access tokens.
  /\bsyt_[A-Za-z0-9_.-]{16,}\b/g,
];

/**
 * Canonical outbound scrubber for every gateway reply, approval prompt, card update, and error.
 * Chains `scrubValues` (exact + base64/hex/reversed), `scrubCredentials` (27 rules + PEM),
 * platform token patterns, and `quarantine/detect.ts` heuristic detection.
 */
export function scrubGatewayOutbound(
  logger: Logger,
  text: string,
  bindingSecrets: readonly string[] = [],
): string {
  const nonEmptySecrets = bindingSecrets.filter((s) => s.length > 0);
  let out = scrubValues(logger, text, ...nonEmptySecrets);
  out = scrubCredentials(out);
  for (const pattern of PLATFORM_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[redacted]");
  }
  const hits = detectSecrets(out);
  if (hits.length > 0) {
    out = replaceHits(out, hits, () => "[redacted]");
  }
  return out;
}

/** Collapses control/bidi characters and whitespace into a safe single-line label. */
export function cleanOneLine(
  raw: string | null | undefined,
  maxLen: number,
): string | null {
  if (raw == null) return null;
  const cleaned = cleanUntrusted(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, maxLen);
}

export interface AccessPolicy {
  platform?: GatewayPlatform;
  chatMode: GatewayChatMode;
  groupTriggerMode: GatewayGroupTriggerMode;
  allowedSenders: readonly string[];
  approverSenders: readonly string[];
  allowedGroups: readonly GatewayGroupRule[];
}

export type AccessDecision =
  | { allow: true }
  | { allow: false; reason: GatewayBlockedReason; silentDrop?: false }
  | { allow: false; silentDrop: true };

const BARE_WA_PHONE_RE = /^\+?[1-9]\d{5,19}$/;

/**
 * Normalizes a sender/target identifier for platform-aware allowlist matching.
 * On WhatsApp, bare digits (`15551234567` or `+15551234567`) normalize to
 * `15551234567@s.whatsapp.net` and multi-device suffixes (`:12`) are stripped.
 */
export function normalizeGatewaySenderId(
  id: string,
  platform?: GatewayPlatform,
): string {
  const trimmed = id.trim();
  if (platform !== "whatsapp" || trimmed === "" || trimmed === "*") {
    return trimmed;
  }
  if (BARE_WA_PHONE_RE.test(trimmed)) {
    return `${trimmed.replace(/^\+/, "")}@s.whatsapp.net`;
  }
  const at = trimmed.indexOf("@");
  if (at === -1) return trimmed;
  const userPart = trimmed.slice(0, at);
  const server = trimmed.slice(at + 1).toLowerCase();
  const colon = userPart.indexOf(":");
  const bareUser = colon === -1 ? userPart : userPart.slice(0, colon);
  return `${bareUser}@${server}`;
}

function matchesSenderEntry(
  entry: string,
  senderId: string,
  platform?: GatewayPlatform,
): boolean {
  if (entry === "" || entry === "*" || senderId === "" || senderId === "*") {
    return false;
  }
  if (entry === senderId) return true;
  if (platform === "whatsapp") {
    return (
      normalizeGatewaySenderId(entry, platform) ===
      normalizeGatewaySenderId(senderId, platform)
    );
  }
  return false;
}

/** Fail-closed sender allowlist check: empty list denies everyone; wildcard '*' is always rejected. */
export function isApprovedSender(
  allowedSenders: readonly string[],
  senderId: string,
  platform?: GatewayPlatform,
): boolean {
  if (senderId === "" || senderId === "*") return false;
  return allowedSenders.some((id) =>
    matchesSenderEntry(id, senderId, platform),
  );
}

/** Fail-closed approver check: empty list denies everyone; wildcard '*' is always rejected. */
export function isAuthorizedApprover(
  approverSenders: readonly string[],
  senderId: string,
  platform?: GatewayPlatform,
): boolean {
  if (senderId === "" || senderId === "*") return false;
  return approverSenders.some((id) =>
    matchesSenderEntry(id, senderId, platform),
  );
}

export interface InboundTrustDecision {
  /**
   * True when the inbound message carries direct-Hub trust (not auto-tainted and not restricted
   * by external read scopes). Granted on Telegram when the sender is an explicitly allowed
   * Telegram user ID and any included group context comes solely from allowed Telegram user IDs
   * or the bot itself.
   */
  trustedDirectHub: boolean;
  /** True when included group/reply context contains any non-approved or unknown participant. */
  hasUntrustedContext: boolean;
}

/**
 * Evaluates whether an inbound gateway turn carries direct-Hub trust or must run as
 * external/tainted. Unauthenticated platforms (such as ntfy) and non-Telegram platforms remain
 * external/tainted; Telegram messages from explicitly allowed user IDs carry direct-Hub trust
 * unless third-party context from non-approved participants is included.
 */
export function evaluateInboundTrust(
  policy: Pick<AccessPolicy, "platform" | "allowedSenders">,
  event: Pick<
    GatewayInboundMessage,
    "chatKind" | "senderId" | "contextMessages"
  >,
): InboundTrustDecision {
  const senderApproved = isApprovedSender(
    policy.allowedSenders,
    event.senderId,
    policy.platform,
  );
  const contextMessages = event.contextMessages ?? [];
  const hasUntrustedContext = contextMessages.some((ctx) => {
    if (ctx.isBot === true) return false;
    if (!ctx.senderId) return true;
    return !isApprovedSender(
      policy.allowedSenders,
      ctx.senderId,
      policy.platform,
    );
  });

  if (
    policy.platform !== "telegram" ||
    !senderApproved ||
    hasUntrustedContext
  ) {
    return { trustedDirectHub: false, hasUntrustedContext };
  }
  return { trustedDirectHub: true, hasUntrustedContext: false };
}

/** Fail-closed inbound message access check (group allowlist -> sender allowlist -> trigger). */
export function evaluateInboundAccess(
  policy: AccessPolicy,
  event: Pick<
    GatewayInboundMessage,
    "chatKind" | "externalChatId" | "senderId" | "mentionedBot" | "repliedToBot"
  >,
  isApprovalCmd = false,
): AccessDecision {
  let groupRule: GatewayGroupRule | undefined;
  if (event.chatKind === "group") {
    if (policy.chatMode === "dm_only") {
      return { allow: false, reason: "groups_disabled" };
    }
    groupRule = policy.allowedGroups.find(
      (g) => g.chatId !== "*" && g.chatId === event.externalChatId,
    );
    if (!groupRule) {
      return { allow: false, reason: "group_not_allowed" };
    }
  }

  const senderAllowed = isApprovedSender(
    policy.allowedSenders,
    event.senderId,
    policy.platform,
  );
  if (!senderAllowed) {
    return { allow: false, reason: "sender_not_allowed" };
  }

  if (event.chatKind === "group") {
    const triggerMode = groupRule?.triggerMode ?? policy.groupTriggerMode;
    if (
      triggerMode === "mention_or_reply" &&
      !event.mentionedBot &&
      !event.repliedToBot &&
      !isApprovalCmd
    ) {
      return { allow: false, silentDrop: true };
    }
  }

  return { allow: true };
}

function sanitizeHeaderValue(
  raw: string | null | undefined,
  maxLen: number,
): string {
  const oneLine = cleanOneLine(raw, maxLen);
  if (!oneLine) return "unknown";
  const stripped = oneLine.replace(/[[\]=\r\n]/g, "").trim();
  return stripped.length > 0 ? stripped : "unknown";
}

/**
 * Formats an inbound gateway message for the agent loop.
 * External/tainted turns carry explicit provenance and an untrusted fence; direct-Hub trusted
 * turns (approved Telegram user IDs without untrusted third-party context) are formatted cleanly
 * without an external untrusted fence.
 */
export function formatInboundGatewayText(input: {
  platform: GatewayPlatform;
  chatKind: "dm" | "group";
  externalChatId: string;
  chatTitle?: string;
  senderId: string;
  senderLabel?: string;
  text: string;
  voiceTranscript?: string;
  contextMessages?: readonly GatewayInboundContextMessage[];
  trustedDirectHub?: boolean;
}): string {
  const rawBody = cleanUntrusted(input.text).trim();
  const transcript = input.voiceTranscript
    ? cleanUntrusted(input.voiceTranscript).trim()
    : "";
  let combined = rawBody;
  if (transcript) {
    combined = combined
      ? `${combined}\n\n[Voice note transcript]: ${transcript}`
      : `[Voice note transcript]: ${transcript}`;
  }
  if (!combined) {
    combined = "[Attachment received]";
  }

  const contextLines = (input.contextMessages ?? [])
    .map((ctx) => {
      const body = cleanUntrusted(ctx.text).trim();
      if (!body) return null;
      const who = ctx.isBot
        ? "Bot"
        : (cleanOneLine(ctx.senderLabel ?? ctx.senderId, 80) ?? "unknown");
      return input.trustedDirectHub
        ? `[Replying to ${who}]: ${body}`
        : `[Context from ${who}]: ${body}`;
    })
    .filter((line): line is string => line !== null);

  if (input.trustedDirectHub) {
    const trustedPayload =
      contextLines.length > 0
        ? `${contextLines.join("\n")}\n\n${combined}`
        : combined;
    return trustedPayload.slice(0, MAX_GATEWAY_TEXT_CHARS);
  }

  const safeSender = cleanOneLine(input.senderLabel, 80);
  const safeTitle = cleanOneLine(input.chatTitle, 80);
  const headerParts = [
    `gateway=${input.platform}`,
    `chat_kind=${input.chatKind}`,
    `chat_id=${sanitizeHeaderValue(input.externalChatId, 128)}`,
    `sender_id=${sanitizeHeaderValue(input.senderId, 128)}`,
  ];
  const metaLines: string[] = [];
  if (safeTitle) metaLines.push(`chat_title: ${safeTitle}`);
  if (safeSender) metaLines.push(`sender_name: ${safeSender}`);
  const sections: string[] = [];
  if (metaLines.length > 0) sections.push(metaLines.join("\n"));
  if (contextLines.length > 0) sections.push(contextLines.join("\n"));
  sections.push(combined);
  const clipped = sections.join("\n\n").slice(0, MAX_GATEWAY_TEXT_CHARS);
  return `[External ${headerParts.join(" ")}]\n${fenceUntrusted("model", clipped)}`;
}

interface Bucket {
  tokens: number;
  lastRefillAt: number;
}

export interface RateLimiterOptions {
  now?: () => number;
  /** Sustained sender rate (default 6 messages / 30s). */
  senderRateCount?: number;
  senderWindowMs?: number;
  /** Max sender burst tokens (default 3). */
  senderBurst?: number;
  /** Sustained gateway rate (default 20 messages / 60s). */
  gatewayRateCount?: number;
  gatewayWindowMs?: number;
  /** Max gateway burst tokens (default 20). */
  gatewayBurst?: number;
}

/**
 * Dual token-bucket rate limiter: per `(gatewayId, senderId)` and per `gatewayId`.
 * Bounds map size so untrusted senders cannot exhaust memory.
 */
export function createGatewayRateLimiter(options: RateLimiterOptions = {}) {
  const now = options.now ?? Date.now;
  const senderBurst = options.senderBurst ?? 3;
  const senderRatePerMs =
    (options.senderRateCount ?? 6) / (options.senderWindowMs ?? 30_000);
  const gatewayBurst = options.gatewayBurst ?? 20;
  const gatewayRatePerMs =
    (options.gatewayRateCount ?? 20) / (options.gatewayWindowMs ?? 60_000);

  const senderBuckets = new Map<string, Bucket>();
  const gatewayBuckets = new Map<BotGatewayId, Bucket>();

  const take = <K>(
    map: Map<K, Bucket>,
    key: K,
    capacity: number,
    ratePerMs: number,
    at: number,
    maxEntries: number,
  ): boolean => {
    let bucket = map.get(key);
    if (!bucket) {
      if (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      bucket = { tokens: capacity, lastRefillAt: at };
      map.set(key, bucket);
    } else {
      const elapsed = Math.max(0, at - bucket.lastRefillAt);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * ratePerMs);
      bucket.lastRefillAt = at;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  return {
    consume(gatewayId: BotGatewayId, senderId: string): boolean {
      const at = now();
      const senderKey = `${gatewayId}:${senderId}`;
      // Peek gateway bucket before consuming sender so one check doesn't unfairly drain the other.
      const gwExisting = gatewayBuckets.get(gatewayId);
      if (gwExisting) {
        const elapsed = Math.max(0, at - gwExisting.lastRefillAt);
        const projected = Math.min(
          gatewayBurst,
          gwExisting.tokens + elapsed * gatewayRatePerMs,
        );
        if (projected < 1) return false;
      }
      if (
        !take(senderBuckets, senderKey, senderBurst, senderRatePerMs, at, 2048)
      ) {
        return false;
      }
      return take(
        gatewayBuckets,
        gatewayId,
        gatewayBurst,
        gatewayRatePerMs,
        at,
        256,
      );
    },
    clearGateway(gatewayId: BotGatewayId): void {
      gatewayBuckets.delete(gatewayId);
      const prefix = `${gatewayId}:`;
      for (const k of senderBuckets.keys()) {
        if (k.startsWith(prefix)) senderBuckets.delete(k);
      }
    },
  };
}

export type GatewayRateLimiter = ReturnType<typeof createGatewayRateLimiter>;

/** Bounded in-memory event dedupe + blocked-attempt write throttle (30s per key). */
export function createGatewayEventGuard(options: {
  now: () => number;
  maxDedupe?: number;
  maxThrottle?: number;
  blockedThrottleMs?: number;
}) {
  const { now } = options;
  const maxDedupe = options.maxDedupe ?? 4_096;
  const maxThrottle = options.maxThrottle ?? 1_024;
  const blockedThrottleMs = options.blockedThrottleMs ?? 30_000;
  const dedupeCache = new Map<string, number>();
  const blockedThrottle = new Map<string, number>();

  const boundedSet = (map: Map<string, number>, key: string, max: number) => {
    if (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, now());
  };

  return {
    claimDedupe(
      gatewayId: BotGatewayId,
      externalEventId: string,
      persistClaim: () => boolean,
    ): boolean {
      const key = `${gatewayId}:${externalEventId}`;
      if (dedupeCache.has(key)) return false;
      const claimed = persistClaim();
      boundedSet(dedupeCache, key, maxDedupe);
      return claimed;
    },
    allowBlockedWrite(
      gatewayId: BotGatewayId,
      senderId: string,
      externalChatId: string,
      reason: GatewayBlockedReason,
    ): boolean {
      const at = now();
      const key = `${gatewayId}:${senderId}:${externalChatId}:${reason}`;
      const prev = blockedThrottle.get(key);
      if (prev !== undefined && at - prev < blockedThrottleMs) return false;
      boundedSet(blockedThrottle, key, maxThrottle);
      return true;
    },
    clearBlockedThrottle(gatewayId: BotGatewayId): void {
      const prefix = `${gatewayId}:`;
      for (const k of blockedThrottle.keys()) {
        if (k.startsWith(prefix)) blockedThrottle.delete(k);
      }
    },
    clearGateway(gatewayId: BotGatewayId): void {
      const prefix = `${gatewayId}:`;
      for (const k of dedupeCache.keys()) {
        if (k.startsWith(prefix)) dedupeCache.delete(k);
      }
      for (const k of blockedThrottle.keys()) {
        if (k.startsWith(prefix)) blockedThrottle.delete(k);
      }
    },
  };
}

export interface CachedGatewayQr {
  svg: string | null;
  dataUrl: string | null;
  updatedAt: number;
  expiresAt: number;
}

/** Expiring in-memory QR cache for WhatsApp pairing (never persisted to disk). */
export function createGatewayQrCache(options: {
  now: () => number;
  renderQrSvg?: (rawQrText: string) => string;
  defaultTtlMs?: number;
}) {
  const { now, renderQrSvg } = options;
  const defaultTtlMs = options.defaultTtlMs ?? 20_000;
  const entries = new Map<BotGatewayId, CachedGatewayQr>();

  return {
    get(id: BotGatewayId): CachedGatewayQr | null {
      const cached = entries.get(id);
      if (!cached) return null;
      if (now() >= cached.expiresAt) {
        entries.delete(id);
        return null;
      }
      return cached;
    },
    set(id: BotGatewayId, qrRawText: string | null, ttlMs?: number): void {
      if (qrRawText === null) {
        entries.delete(id);
        return;
      }
      const at = now();
      let svg: string | null = null;
      let dataUrl: string | null = null;
      try {
        if (renderQrSvg) {
          svg = renderQrSvg(qrRawText);
        } else if (qrRawText.trimStart().startsWith("<svg")) {
          svg = qrRawText;
        } else {
          svg = defaultRenderQrSvg(qrRawText);
        }
        if (svg !== null) {
          const encoded = svgToQrDataUrl(svg);
          if (encoded.length <= MAX_QR_DATA_URL_CHARS) {
            dataUrl = encoded;
          } else {
            svg = null;
          }
        }
      } catch {
        svg = null;
        dataUrl = null;
      }
      entries.set(id, {
        svg,
        dataUrl,
        updatedAt: at,
        expiresAt: at + (ttlMs ?? defaultTtlMs),
      });
    },
    delete(id: BotGatewayId): void {
      entries.delete(id);
    },
    clear(): void {
      entries.clear();
    },
  };
}

/** Downloads bounded inbound attachments, saves uploads, and transcribes voice notes via STT only when native audio is not supported. */
export async function ingestGatewayAttachments(input: {
  gatewayId: BotGatewayId;
  userId: UserId;
  bot: Bot;
  items: readonly GatewayInboundAttachment[] | undefined;
  attachments?: Pick<AttachmentStore, "saveUpload">;
  capabilities?: Pick<ReturnType<typeof createCapabilities>, "resolve" | "run">;
  /** Returns true when the bot's brain can consume this audio clip natively (skipping Whisper). */
  supportsNativeAudio?: (
    mediaType: string,
    sizeBytes: number,
  ) => boolean | Promise<boolean>;
  /** Optional callback to cache a Whisper fallback transcript by attachment ID. */
  onTranscript?: (attachmentId: AttachmentId, text: string) => void;
  logger: Logger;
  scrubError: (msg: string) => string;
  downloadTimeoutMs?: number;
  /** Defaults to true (fail-closed); false for direct-Hub trusted turns (e.g. approved Telegram user ID). */
  tainted?: boolean;
}): Promise<{ ids: AttachmentId[]; transcripts: string[] }> {
  const ids: AttachmentId[] = [];
  const transcripts: string[] = [];
  const downloadTimeoutMs = input.downloadTimeoutMs ?? 30_000;
  for (const att of (input.items ?? []).slice(
    0,
    MAX_GATEWAY_ATTACHMENTS_PER_MESSAGE,
  )) {
    if (
      att.sizeHint !== undefined &&
      att.sizeHint > MAX_GATEWAY_ATTACHMENT_BYTES
    ) {
      continue;
    }
    try {
      const bytes = await att.download(AbortSignal.timeout(downloadTimeoutMs));
      if (
        bytes.byteLength === 0 ||
        bytes.byteLength > MAX_GATEWAY_ATTACHMENT_BYTES
      ) {
        continue;
      }
      let saved:
        | { id: AttachmentId; mediaType: string; size: number }
        | undefined;
      if (input.attachments) {
        saved = await input.attachments.saveUpload(input.userId, {
          bytes,
          name: att.name,
          maxBytes: MAX_GATEWAY_ATTACHMENT_BYTES,
        });
        ids.push(saved.id);
      }
      const isAudio =
        att.isVoiceNote === true ||
        att.declaredMimeType?.toLowerCase().startsWith("audio/") === true ||
        saved?.mediaType.startsWith("audio/") === true;
      if (isAudio) {
        const audioMime = validateVoiceAudioBytes(
          saved?.mediaType.startsWith("audio/")
            ? saved.mediaType
            : att.declaredMimeType,
          bytes,
        );
        const nativeHandled =
          audioMime !== undefined &&
          saved !== undefined &&
          AUDIO_ATTACHMENT_TYPES.has(saved.mediaType) &&
          (await input.supportsNativeAudio?.(saved.mediaType, saved.size)) ===
            true;
        if (
          !nativeHandled &&
          audioMime &&
          input.capabilities &&
          !("error" in input.capabilities.resolve("stt", input.bot))
        ) {
          const res = await input.capabilities.run(
            "stt",
            { text: "Transcribe the recording." },
            {
              bot: input.bot,
              userId: input.userId,
              tainted: input.tainted ?? true,
              signal: AbortSignal.timeout(STT_TIMEOUT_MS),
              attachment: new Blob([new Uint8Array(bytes)], {
                type: audioMime,
              }),
            },
          );
          if (res.status === "ok") {
            const cleaned = scrubCredentials(
              input.logger.scrub(cleanUntrusted(res.output)),
            ).trim();
            if (
              cleaned &&
              !isLikelySilenceHallucination(cleaned, bytes.byteLength)
            ) {
              transcripts.push(cleaned);
              if (saved) input.onTranscript?.(saved.id, cleaned);
            }
          }
        }
      }
    } catch (err) {
      input.logger.warn("gateway: failed processing inbound attachment", {
        gatewayId: input.gatewayId,
        error: input.scrubError(
          err instanceof Error ? err.message : String(err),
        ),
      });
    }
  }
  return { ids, transcripts };
}

/** Loads outbound attachments from AttachmentStore for delivery over a gateway adapter. */
export async function loadGatewayOutboundAttachments(
  attachments: Pick<AttachmentStore, "read"> | undefined,
  userId: UserId,
  items: readonly { id: AttachmentId }[] | undefined,
): Promise<GatewayOutboundAttachment[]> {
  if (!attachments || !items?.length) return [];
  const out: GatewayOutboundAttachment[] = [];
  for (const att of items) {
    const loaded = await attachments.read(userId, att.id);
    if (loaded) {
      out.push({
        name: loaded.row.name ?? `${att.id}`,
        mediaType: loaded.row.mediaType,
        bytes: loaded.bytes,
      });
    }
  }
  return out;
}

/** Scrubs and delivers an outbound gateway message with bounded timeout and error scrubbing. */
export async function deliverSafeGatewayMessage(input: {
  gatewayId: BotGatewayId;
  platform: GatewayPlatform;
  handle: GatewaySessionHandle | null | undefined;
  signal: AbortSignal;
  externalChatId: string;
  externalThreadId: string;
  replyToExternalMessageId?: string;
  text: string;
  attachments?: readonly GatewayOutboundAttachment[];
  scrub: (text: string) => string;
  logger: Logger;
  timeoutMs?: number;
  rethrow?: boolean;
}): Promise<void> {
  if (!input.handle) return;
  const scrubbed = input.scrub(input.text);
  if (!scrubbed && (!input.attachments || input.attachments.length === 0)) {
    return;
  }
  try {
    await input.handle.sendMessage(
      {
        externalChatId: input.externalChatId,
        externalThreadId: input.externalThreadId,
        ...(input.replyToExternalMessageId
          ? { replyToExternalMessageId: input.replyToExternalMessageId }
          : {}),
        text: scrubbed,
        ...(input.attachments && input.attachments.length > 0
          ? { attachments: input.attachments }
          : {}),
      },
      AbortSignal.any([
        input.signal,
        AbortSignal.timeout(input.timeoutMs ?? 30_000),
      ]),
    );
  } catch (err) {
    const safeMsg = input.scrub(
      err instanceof Error ? err.message : String(err),
    );
    input.logger.warn("gateway: failed to send outbound message", {
      gatewayId: input.gatewayId,
      platform: input.platform,
      error: safeMsg,
    });
    if (input.rethrow) {
      throw new Error(safeMsg);
    }
  }
}

/** Checks whether a proactive bot send target is explicitly allowlisted on the binding. */
export function isProactiveTargetAllowed(input: {
  platform?: GatewayPlatform;
  chatMode: GatewayChatMode;
  allowedSenders: readonly string[];
  allowedGroups: readonly GatewayGroupRule[];
  chatId: string;
}): boolean {
  if (input.chatId === "" || input.chatId === "*") return false;
  if (
    input.allowedSenders.some((s) =>
      matchesSenderEntry(s, input.chatId, input.platform),
    )
  ) {
    return true;
  }
  return (
    input.chatMode === "allowed_groups" &&
    input.allowedGroups.some(
      (g) => g.chatId !== "*" && g.chatId === input.chatId,
    )
  );
}

/** Computes bounded jittered exponential backoff delay in ms. */
export function computeReconnectDelayMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
): number {
  return Math.max(10, backoffDelayMs(attempt, baseMs, maxMs));
}
