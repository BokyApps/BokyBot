/**
 * User-facing in-chat quota exhaustion & Backup Brain failover notices.
 *
 * Security & privacy invariants:
 * - Never emits internal IDs (`prv_…`, `a-…`, `tsk_…`, `bot_…`), raw stderr, or JSON dumps.
 * - Never leaks another user's private runtime account labels or private provider names on
 *   shared bots (`bot.userId !== userId`).
 * - Stored as a `role: "system"` `MessageBoundary` row (`kind: "brain"`, `tone: "warn"`) so
 *   every model-history builder, FTS index, and taint path skips it automatically while the
 *   UI persists it across reloads and renders it live via `message.created`.
 */

import {
  type Bot,
  type BotBrain,
  type ConversationId,
  type ManagedRuntimeId,
  ManagedRuntimeId as ManagedRuntimeIdSchema,
  type Message,
  newId,
  normalizeBrain,
  type ProviderId,
  type RuntimeId,
  type UserId,
} from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import type { Storage } from "../storage/index.ts";
import type { EventStream } from "../stream/index.ts";
import { stripInvisible } from "../tools/types.ts";
import { cleanUntrusted } from "./untrusted.ts";

export type QuotaNoticeKind = "failover" | "queued" | "failed";

const MAX_BOUNDARY_LABEL = 200;
const MAX_DEDUPE_ENTRIES = 2_048;
const COOLDOWN_MATCH_TOLERANCE_MS = 60_000;
const UNKNOWN_FAILOVER_DEDUPE_MS = 5 * 60_000;
const UNKNOWN_FAILED_DEDUPE_MS = 60_000;
const MAX_RESET_HORIZON_MS = 30 * 24 * 3_600_000;

const HARNESS_DISPLAY: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const RESET_PHRASE_RE =
  /\bresets\s+(?:at\s+)?(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(?(UTC|GMT|[A-Z]{2,4})\)?)?/i;

function cleanSingleLine(raw: string, maxLen: number): string {
  const cleaned = stripInvisible(cleanUntrusted(raw))
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatQuotaBrainLabel(
  brain: BotBrain | undefined,
  options?: {
    accountLabel?: string | undefined;
    providerName?: string | undefined;
    includeModel?: boolean | undefined;
  },
): string {
  if (!brain) return "This brain";
  const norm = normalizeBrain(brain);
  if (norm.kind === "harness" || norm.kind === "runtime") {
    const base =
      HARNESS_DISPLAY[norm.runtimeId] ??
      (cleanSingleLine(norm.runtimeId, 40) || "Brain");
    const account = options?.accountLabel
      ? cleanSingleLine(options.accountLabel, 60)
      : "";
    const model = norm.model ? cleanSingleLine(norm.model, 60) : "";
    if (account) {
      if (options?.includeModel && model) {
        return `${base} – ${account} (${model})`;
      }
      return `${base} – ${account}`;
    }
    return model ? `${base} (${model})` : base;
  }
  const model = norm.model ? cleanSingleLine(norm.model, 80) : "";
  const provider = options?.providerName
    ? cleanSingleLine(options.providerName, 40)
    : "";
  if (model && provider) return `${model} · ${provider}`;
  if (model) return model;
  if (provider) return provider;
  return "API brain";
}

export function formatQuotaResetPhrase(
  resetsAt: number | undefined,
  nowMs: number,
  errorMessage?: string | undefined,
): string | undefined {
  if (
    resetsAt !== undefined &&
    Number.isFinite(resetsAt) &&
    resetsAt > nowMs &&
    resetsAt - nowMs <= MAX_RESET_HORIZON_MS
  ) {
    const date = new Date(resetsAt);
    const hour24 = date.getUTCHours();
    const minutes = date.getUTCMinutes();
    const ampm = hour24 >= 12 ? "pm" : "am";
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
    const timePart =
      minutes === 0
        ? `${hour12}${ampm}`
        : `${hour12}:${String(minutes).padStart(2, "0")}${ampm}`;
    if (resetsAt - nowMs >= 24 * 3_600_000) {
      const month = SHORT_MONTHS[date.getUTCMonth()] ?? "Jan";
      return `resets ${month} ${date.getUTCDate()}, ${timePart} UTC`;
    }
    return `resets ${timePart} UTC`;
  }
  if (!errorMessage) return undefined;
  const match = RESET_PHRASE_RE.exec(errorMessage);
  if (!match) return undefined;
  const rawMonth = match[1];
  const rawDay = match[2];
  const rawHour = Number(match[3]);
  const rawMinutes = match[4];
  const ampm = match[5]?.toLowerCase();
  const tz = match[6]?.toUpperCase();
  if (!ampm || !Number.isInteger(rawHour) || rawHour < 1 || rawHour > 12) {
    return undefined;
  }
  if (rawMinutes !== undefined) {
    const mins = Number(rawMinutes);
    if (!Number.isInteger(mins) || mins < 0 || mins > 59) return undefined;
  }
  const timePart =
    rawMinutes && rawMinutes !== "00"
      ? `${rawHour}:${rawMinutes}${ampm}`
      : `${rawHour}${ampm}`;
  const datePart =
    rawMonth && rawDay
      ? `${rawMonth[0]?.toUpperCase() ?? ""}${rawMonth.slice(1).toLowerCase()} ${Number(rawDay)}, `
      : "";
  const tzPart = tz ? ` ${tz}` : "";
  return `resets ${datePart}${timePart}${tzPart}`;
}

export interface FormatQuotaNoticeInput {
  kind: QuotaNoticeKind;
  primaryLabel: string;
  backupLabel?: string | undefined;
  resetPhrase?: string | undefined;
  taskTitle?: string | undefined;
  subject?: "request" | "task" | undefined;
}

export function formatQuotaNoticeText(input: FormatQuotaNoticeInput): string {
  const primary = cleanSingleLine(input.primaryLabel, 56) || "This brain";
  const reset = input.resetPhrase
    ? ` (${cleanSingleLine(input.resetPhrase, 36)})`
    : "";
  const cleanTask = input.taskTitle ? cleanSingleLine(input.taskTitle, 44) : "";
  const prefix = cleanTask ? `${cleanTask}: ` : "";
  let sentence: string;
  if (input.kind === "failover") {
    const backup =
      (input.backupLabel ? cleanSingleLine(input.backupLabel, 56) : "") ||
      "backup brain";
    sentence = `${prefix}${primary} hit its usage limit${reset}. Switched to backup brain: ${backup}.`;
  } else if (input.kind === "queued") {
    sentence = reset
      ? `${prefix}${primary} hit its usage limit${reset}. No backup brain is available — queued to retry at reset.`
      : `${prefix}${primary} hit its usage limit. No backup brain is available — waiting for the limit to reset.`;
  } else {
    const subject = input.subject ?? "request";
    sentence = `${prefix}${primary} hit its usage limit${reset}. No backup brain is available, so this ${subject} could not continue.`;
  }
  return cleanSingleLine(sentence, MAX_BOUNDARY_LABEL);
}

function brainDedupeKey(brain: BotBrain | undefined): string {
  if (!brain) return "unknown";
  const norm = normalizeBrain(brain);
  if (norm.kind === "harness" || norm.kind === "runtime") {
    return `harness:${norm.runtimeId}:${norm.accountId ?? "default"}:${norm.model ?? ""}`;
  }
  return `api:${norm.providerId ?? ""}:${norm.model ?? ""}`;
}

function sameHarnessAccountDifferentModel(
  a: BotBrain | undefined,
  b: BotBrain | undefined,
): boolean {
  if (!a || !b) return false;
  const na = normalizeBrain(a);
  const nb = normalizeBrain(b);
  if (na.kind !== "harness" || nb.kind !== "harness") return false;
  return (
    na.runtimeId === nb.runtimeId &&
    (na.accountId ?? "default") === (nb.accountId ?? "default") &&
    (na.model ?? "") !== (nb.model ?? "")
  );
}

export interface QuotaNoticeLabelResolvers {
  /** Privacy-safe lookup: caller must only return labels owned by `userId`. */
  resolveAccountLabel?:
    | ((
        userId: UserId,
        runtimeId: ManagedRuntimeId,
        accountId: string,
      ) => string | undefined)
    | undefined;
  /** Privacy-safe lookup: caller must only return provider names visible to `userId`. */
  resolveProviderName?:
    | ((userId: UserId, providerId: ProviderId) => string | undefined)
    | undefined;
}

export interface PostQuotaNoticeInput {
  userId: UserId;
  conversationId: ConversationId;
  bot?: Bot | undefined;
  kind: QuotaNoticeKind;
  primaryBrain?: BotBrain | undefined;
  backupBrain?: BotBrain | undefined;
  resetsAt?: number | undefined;
  errorMessage?: string | undefined;
  taskTitle?: string | undefined;
  subject?: "request" | "task" | undefined;
  /** Optional dedupe key override (defaults to `conversationId`). */
  scopeKey?: string | undefined;
}

interface DedupeEntry {
  kind: QuotaNoticeKind;
  primaryKey: string;
  backupKey: string;
  cooldownUntil: number | undefined;
  postedAt: number;
}

export interface QuotaNoticePoster {
  formatNotice(
    input: Omit<PostQuotaNoticeInput, "conversationId" | "scopeKey">,
  ): string;
  post(input: PostQuotaNoticeInput): Message | null;
}

export function createQuotaNoticePoster(deps: {
  storage: {
    messages: Pick<Storage["messages"], "create">;
    providers?: Pick<Storage["providers"], "get"> | undefined;
    users?: Pick<Storage["users"], "get"> | undefined;
    runtimeAccounts?:
      | Partial<Pick<Storage["runtimeAccounts"], "getForUser">>
      | undefined;
  };
  stream: Pick<EventStream, "commit">;
  resolvers?: QuotaNoticeLabelResolvers | undefined;
  logger?: Pick<Logger, "warn"> | undefined;
  now?: (() => number) | undefined;
}): QuotaNoticePoster {
  const now = deps.now ?? Date.now;
  const seen = new Map<string, DedupeEntry>();

  const defaultAccountLabel = (
    userId: UserId,
    runtimeId: ManagedRuntimeId,
    accountId: string,
  ): string | undefined => {
    if (!deps.storage.runtimeAccounts?.getForUser) return undefined;
    const isHubOwner = deps.storage.users?.get(userId)?.role === "owner";
    const row = deps.storage.runtimeAccounts.getForUser(
      runtimeId,
      accountId,
      userId,
      isHubOwner,
    );
    const label = row?.label?.trim();
    return label ? label : undefined;
  };

  const defaultProviderName = (
    userId: UserId,
    providerId: ProviderId,
  ): string | undefined => {
    const prov = deps.storage.providers?.get(userId, providerId);
    const name = prov?.name?.trim();
    return name ? name : undefined;
  };

  const labelFor = (
    userId: UserId,
    bot: Bot | undefined,
    brain: BotBrain | undefined,
    includeModel: boolean,
  ): string => {
    if (!brain) return "This brain";
    const norm = normalizeBrain(brain);
    if (norm.kind === "harness" || norm.kind === "runtime") {
      // Never leak another user's private harness account label on a shared bot.
      const mayReadAccountLabel = !bot || bot.userId === userId;
      const managed = ManagedRuntimeIdSchema.safeParse(norm.runtimeId);
      const accountLabel =
        mayReadAccountLabel && managed.success
          ? (deps.resolvers?.resolveAccountLabel?.(
              userId,
              managed.data,
              norm.accountId ?? "default",
            ) ??
            defaultAccountLabel(
              userId,
              managed.data,
              norm.accountId ?? "default",
            ))
          : undefined;
      return formatQuotaBrainLabel(norm, { accountLabel, includeModel });
    }
    const providerName = norm.providerId
      ? (deps.resolvers?.resolveProviderName?.(userId, norm.providerId) ??
        defaultProviderName(userId, norm.providerId))
      : undefined;
    return formatQuotaBrainLabel(norm, { providerName });
  };

  const formatNotice: QuotaNoticePoster["formatNotice"] = (input) => {
    const includeModel = sameHarnessAccountDifferentModel(
      input.primaryBrain,
      input.backupBrain,
    );
    const primaryLabel = labelFor(
      input.userId,
      input.bot,
      input.primaryBrain,
      includeModel,
    );
    const backupLabel = input.backupBrain
      ? labelFor(input.userId, input.bot, input.backupBrain, includeModel)
      : undefined;
    const resetPhrase = formatQuotaResetPhrase(
      input.resetsAt,
      now(),
      input.errorMessage,
    );
    return formatQuotaNoticeText({
      kind: input.kind,
      primaryLabel,
      backupLabel,
      resetPhrase,
      taskTitle: input.taskTitle,
      subject: input.subject,
    });
  };

  const shouldSuppress = (
    scopeKey: string,
    candidate: Omit<DedupeEntry, "postedAt">,
    at: number,
  ): boolean => {
    const prev = seen.get(scopeKey);
    if (!prev) return false;
    if (
      prev.kind !== candidate.kind ||
      prev.primaryKey !== candidate.primaryKey ||
      prev.backupKey !== candidate.backupKey
    ) {
      return false;
    }
    if (
      candidate.cooldownUntil !== undefined &&
      prev.cooldownUntil !== undefined
    ) {
      if (
        at < prev.cooldownUntil &&
        Math.abs(candidate.cooldownUntil - prev.cooldownUntil) <=
          COOLDOWN_MATCH_TOLERANCE_MS
      ) {
        return true;
      }
      return false;
    }
    if (prev.cooldownUntil !== undefined && at < prev.cooldownUntil) {
      return true;
    }
    const fallbackWindow =
      candidate.kind === "failed"
        ? UNKNOWN_FAILED_DEDUPE_MS
        : UNKNOWN_FAILOVER_DEDUPE_MS;
    return at - prev.postedAt < fallbackWindow;
  };

  const remember = (scopeKey: string, entry: DedupeEntry) => {
    if (seen.has(scopeKey)) seen.delete(scopeKey);
    else if (seen.size >= MAX_DEDUPE_ENTRIES) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.set(scopeKey, entry);
  };

  const post: QuotaNoticePoster["post"] = (input) => {
    const at = now();
    const cooldownUntil =
      input.resetsAt !== undefined &&
      Number.isFinite(input.resetsAt) &&
      input.resetsAt > at
        ? input.resetsAt
        : undefined;
    const scopeKey = input.scopeKey ?? input.conversationId;
    const candidate = {
      kind: input.kind,
      primaryKey: brainDedupeKey(input.primaryBrain),
      backupKey: brainDedupeKey(input.backupBrain),
      cooldownUntil,
    };
    if (shouldSuppress(scopeKey, candidate, at)) return null;

    const label = formatNotice(input);
    try {
      const message = deps.stream.commit((emit) => {
        const created = deps.storage.messages.create(input.userId, {
          id: newId("message"),
          conversationId: input.conversationId,
          role: "system",
          text: "",
          final: true,
          boundary: { kind: "brain", label, tone: "warn" },
          createdAt: at,
        });
        emit(input.userId, {
          type: "message.created",
          data: { message: created },
        });
        return created;
      });
      remember(scopeKey, { ...candidate, postedAt: at });
      return message;
    } catch (err) {
      deps.logger?.warn("quota notice could not be posted", {
        conversationId: input.conversationId,
        error: err instanceof Error ? err.name : "unknown",
      });
      return null;
    }
  };

  return { formatNotice, post };
}

export type RuntimeLimitUntilFn = (
  runtimeId: RuntimeId,
  accountId?: string,
) => number | undefined;
