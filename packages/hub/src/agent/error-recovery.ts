/**
 * Automatic error classification, self-healing continuation prompts, and
 * Backup Brain failover resolution for BokyBot runs and background tasks.
 *
 * Security invariants:
 * - Fail closed: unknown errors and explicit stops/denials are never retried.
 * - Switching to a Backup Brain only changes brain/model fields; sandbox,
 *   devices, tools, approvals, and sticky taint are never relaxed.
 * - Continuation handoffs sanitize and fence step summaries as data.
 */

import {
  type Bot,
  type BotBrain,
  BRAIN_PRICE_UNKNOWN_ERROR_CODE,
  BRAIN_SHARE_DENIED_ERROR_CODE,
  BRAIN_SPEND_CAP_ERROR_CODE,
  type ErrorInfo,
  normalizeBrain,
  type Run,
  type RuntimeId,
  TASK_NOTE_MAX,
  type TraceStep,
  type UserId,
} from "@bokybot/protocol";
import { resolvePrimaryBrain } from "../bots/brain.ts";
import { stripInvisible } from "../tools/types.ts";
import {
  HUB_RESTART_ERROR_CODE,
  USER_STOPPED_ERROR_CODE,
} from "./runs/shared.ts";
import { cleanUntrusted } from "./untrusted.ts";

export const AUTO_RECOVERY_PROMPT_PREFIX = "[BokyBot auto-recovery]";
export const ERROR_RECOVERY_BACKOFF_MS = [15_000, 45_000] as const;
export const BACKUP_FAILOVER_DELAY_MS = 10_000;
export const BACKUP_RETRY_DELAY_MS = 30_000;
export const IN_RUN_RECOVERY_DELAY_MS = 2_000;

export const BLOAT_STEP_THRESHOLD = 40;
export const BLOAT_INPUT_TOKENS_THRESHOLD = 240_000;

export type RunErrorCategory =
  | "non_retryable"
  | "transient"
  | "session_poisoned"
  | "big_error";

export interface RunErrorClassification {
  category: RunErrorCategory;
  /** Short, safe, user-facing description of why the error happened. */
  reason: string;
  /** True when the harness session should be dropped/compacted before retry. */
  shouldResetSession: boolean;
  /** True when primary retries should be skipped in favor of immediate Backup Brain failover. */
  immediateBackupFailover: boolean;
  /** True when the failure was caused by quota, usage limit, billing, or rate limiting. */
  isQuota?: boolean;
}

export interface RunErrorClassificationInput {
  status?: Run["status"] | undefined;
  error?: ErrorInfo | undefined;
  stepCount?: number | undefined;
  inputTokens?: number | undefined;
  hadImageRead?: boolean | undefined;
  /** Zero-based retry attempts already taken on the current brain. */
  attempt?: number | undefined;
  /** True for autonomous background task runs. */
  isTask?: boolean | undefined;
}

export interface RunBloatSignals {
  stepCount: number;
  inputTokens: number;
  hadImageRead: boolean;
  bloated: boolean;
}

const NON_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  USER_STOPPED_ERROR_CODE,
  HUB_RESTART_ERROR_CODE,
  "cancelled",
  "canceled",
  "approval_denied",
  "permission_denied",
  "denied",
  "policy_blocked",
  "safety_blocked",
  "content_policy",
  "refused",
  "runtime_verification",
  "invalid_tool_loop",
  "max_steps",
  "budget_exceeded",
  "session_budget",
  "token_budget",
  BRAIN_SPEND_CAP_ERROR_CODE,
  BRAIN_PRICE_UNKNOWN_ERROR_CODE,
  BRAIN_SHARE_DENIED_ERROR_CODE,
  "no_bot",
]);

const BIG_ERROR_CODES: ReadonlySet<string> = new Set([
  "runtime_unavailable",
  "no_model",
  "bad_key",
  "rate_limited",
  "quota_exceeded",
  "auth_error",
  "billing_error",
  "model_unavailable",
]);

const SESSION_POISONED_CODES: ReadonlySet<string> = new Set([
  "context_length_exceeded",
  "payload_too_large",
  "too_large",
  "invalid_request",
  "session_corrupted",
]);

const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "unreachable",
  "http_error",
]);

const WALL_TIMEOUT_RE = /\bthe run took longer than\b/i;

const NON_RETRYABLE_MSG_RE =
  /(?:approval denied|permission denied|denied by (?:the )?user|user (?:denied|cancelled|canceled|stopped)|content[_ ]policy|content filter|safety (?:policy|filter|block)|blocked by (?:safety|policy)|could not decode the attached image|malformed or incomplete image|unsupported media type|over the size limit|error_max_turns|maximum turn limit|is off on this hub|invalid tool loop|repeated failing tool calls|cancelled by user|canceled by user|failed verification|did not start a session \(|no folder for its runtime|only available to the hub owner|owner-only)/i;

const GENERIC_REFUSAL_MSG_RE =
  /(?:(?:the )?provider refused|command code refused|refused this turn)/i;

const BIG_ERROR_QUOTA_RE =
  /(?:reached your [^\n]{0,60}quota|(?:you(?:'ve| have)\s+)?hit your\s+(?:[^\n]{0,40}\s+)?limit\b|\b(?:5-hour|five[- ]hour|weekly|daily|monthly)\s+(?:usage\s+)?limit\b|\busage\s+cap\b|quota(?:_|\s+)exceeded|insufficient[_ ](?:quota|credits?)|out of (?:[^\n]{0,24}\s+)?credits?\b|out of (?:extra )?usage\b|credits?\s+(?:are\s+|have\s+been\s+)?(?:exhausted|depleted|used up)|no credits|credit balance|payment required|\bHTTP 402\b|billing (?:limit|error|issue|required|exhausted)|usage limit|plan limit|rate[_ ]limit(?:ed| exceeded)?|too many requests|\bHTTP 429\b)/i;

const BIG_ERROR_AUTH_RE =
  /(?:bad[_ ]key|invalid[_ ]api[_ ]key|incorrect api key|authentication failed|unauthorized|\bHTTP 401\b|\bHTTP 403\b|\bforbidden\b|sign in to [a-z]|subscription sign-in is no longer valid|agent needs a sign-in|not signed in|sign in again|account suspended|api key[^\n]{0,40}revoked|credentials? (?:invalid|expired|missing))/i;

const BIG_ERROR_UNAVAILABLE_RE =
  /(?:runtime is not installed|has no brain|model not found|model[^\n]{0,60}(?:unavailable|does not exist|deprecated|not supported)|\bHTTP 404\b)/i;

const TRANSIENT_UNAVAILABLE_GUARD_RE =
  /(?:temporarily\s+unavailable|\bHTTP 5\d\d\b|\b50[234]\b|\boverloaded\b)/i;

const SESSION_POISONED_MSG_RE =
  /(?:context[_ ]length|context window|maximum context|prompt is too long|too many tokens|token limit|input is too long|payload too large|request payload size|\bHTTP 413\b|content_too_large|invalid_argument|invalid request|the session was reset|saved session can no longer be resumed|saved session database could not be written|corrupted session|session (?:expired|not found|corrupt|invalid)|cannot resume|tool_use_id|unexpected tool_use|tool_result[^\n]{0,40}mismatch)/i;

const TRANSIENT_MSG_RE =
  /(?:stopped this turn because of an error|failed this turn|ended without finishing|turn failed|did not start(?:\s+(?:a session|the turn))?\b|authentication timed out|temporary upstream|temporary model output|temporary local session storage contention|timed out starting its tool bridge|temporarily out of capacity|temporarily unavailable|the provider sent nothing for|the request to the provider failed|the provider stream failed|the provider stream ended before|the provider sent an empty response|the provider reported an error|lost its connection|stream ended early|stream reading error|connection reset|econnreset|etimedout|socket hang up|overloaded|service unavailable|bad gateway|gateway timeout|\bHTTP 5\d\d\b|\bexited\b|timed out waiting|network issue)/i;

const IMAGE_TOOL_RE =
  /(?:gui_screenshot|browser_screenshot|screenshot|screen_capture)/i;
const IMAGE_FILE_RE = /(?:run-media|\.(?:png|jpe?g|webp|bmp|gif)\b)/i;
const WS_RE = /[\r\n\t\s]+/g;
const SPOOFING_RE =
  /\p{Cf}|[\u{E0100}-\u{E01EF}]|[\uFE00-\uFE0D]|[\uFE0E\uFE0F]{2,}/gu;
const UNTRUSTED_FENCE_RE = /(?:<<<)?UNTRUSTED-[0-9a-f]{4,32}(?:>>>)?/gi;

function sanitizeLine(raw: string, max: number): string {
  const cleaned = cleanUntrusted(stripInvisible(raw))
    .replace(UNTRUSTED_FENCE_RE, "[marker removed]")
    .replace(SPOOFING_RE, "")
    .replace(WS_RE, " ")
    .trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(0, max - 1))}…`;
}

export function isBloatedSession(signals: {
  stepCount?: number | undefined;
  inputTokens?: number | undefined;
  hadImageRead?: boolean | undefined;
}): boolean {
  return (
    (signals.stepCount ?? 0) >= BLOAT_STEP_THRESHOLD ||
    (signals.inputTokens ?? 0) >= BLOAT_INPUT_TOKENS_THRESHOLD ||
    signals.hadImageRead === true
  );
}

/**
 * Inspects a failed run and its trace steps for session bloat / screenshot accumulation.
 */
export function detectRunBloatSignals(
  run: Pick<Run, "usage"> | null | undefined,
  steps: ReadonlyArray<
    | (Pick<TraceStep, "kind"> & {
        tool?: string | undefined;
        args?: Record<string, unknown> | undefined;
      })
    | { kind: string; data?: Record<string, unknown> | undefined }
  >,
): RunBloatSignals {
  let stepCount = 0;
  const inputTokens = run?.usage?.inputTokens ?? 0;
  let hadImageRead = false;
  for (const step of steps) {
    if (step.kind === "tool_call" || step.kind === "tool_result") {
      stepCount++;
    }
    if (step.kind !== "tool_call") continue;
    const tool =
      "tool" in step && typeof step.tool === "string"
        ? step.tool
        : "data" in step && typeof step.data?.tool === "string"
          ? step.data.tool
          : "";
    if (IMAGE_TOOL_RE.test(tool)) {
      hadImageRead = true;
      break;
    }
    if (/read/i.test(tool)) {
      const args =
        "args" in step
          ? step.args
          : "data" in step &&
              step.data?.args &&
              typeof step.data.args === "object" &&
              !Array.isArray(step.data.args)
            ? (step.data.args as Record<string, unknown>)
            : undefined;
      if (args) {
        for (const val of Object.values(args)) {
          if (typeof val === "string" && IMAGE_FILE_RE.test(val)) {
            hadImageRead = true;
            break;
          }
        }
      }
      if (hadImageRead) break;
    }
  }
  return {
    stepCount,
    inputTokens,
    hadImageRead,
    bloated: isBloatedSession({ stepCount, inputTokens, hadImageRead }),
  };
}

/**
 * Classifies a run failure into one of four mutually exclusive recovery categories.
 */
export function isQuotaError(error: ErrorInfo | undefined): boolean {
  if (!error) return false;
  const code = (error.code ?? "").trim().toLowerCase();
  const message = (error.message ?? "").trim();
  return (
    code === "rate_limited" ||
    code === "quota_exceeded" ||
    code === "billing_error" ||
    BIG_ERROR_QUOTA_RE.test(message)
  );
}

export function classifyRunError(
  input: RunErrorClassificationInput,
): RunErrorClassification {
  if (input.status === "cancelled") {
    return {
      category: "non_retryable",
      reason: "run was cancelled",
      shouldResetSession: false,
      immediateBackupFailover: false,
    };
  }
  const code = (input.error?.code ?? "").trim().toLowerCase();
  const message = (input.error?.message ?? "").trim();
  const attempt = input.attempt ?? 0;

  if (
    NON_RETRYABLE_CODES.has(code) ||
    (code === "timeout" && WALL_TIMEOUT_RE.test(message)) ||
    NON_RETRYABLE_MSG_RE.test(message)
  ) {
    return {
      category: "non_retryable",
      reason: sanitizeLine(message || code || "stopped", 160),
      shouldResetSession: false,
      immediateBackupFailover: false,
    };
  }

  const isPermanentUnavailable =
    BIG_ERROR_UNAVAILABLE_RE.test(message) &&
    !TRANSIENT_UNAVAILABLE_GUARD_RE.test(message);

  if (
    BIG_ERROR_CODES.has(code) ||
    BIG_ERROR_QUOTA_RE.test(message) ||
    BIG_ERROR_AUTH_RE.test(message) ||
    isPermanentUnavailable
  ) {
    const quota =
      BIG_ERROR_QUOTA_RE.test(message) ||
      code === "rate_limited" ||
      code === "quota_exceeded" ||
      code === "billing_error";
    const reason = quota
      ? "primary brain hit quota or rate limit"
      : BIG_ERROR_AUTH_RE.test(message) ||
          code === "bad_key" ||
          code === "auth_error"
        ? "primary brain authentication failed"
        : "primary brain is unavailable";
    return {
      category: "big_error",
      reason,
      shouldResetSession: true,
      immediateBackupFailover: true,
      ...(quota ? { isQuota: true } : {}),
    };
  }

  if (GENERIC_REFUSAL_MSG_RE.test(message)) {
    return {
      category: "non_retryable",
      reason: sanitizeLine(message || code || "stopped", 160),
      shouldResetSession: false,
      immediateBackupFailover: false,
    };
  }

  const bloated = isBloatedSession(input);

  if (
    SESSION_POISONED_CODES.has(code) ||
    SESSION_POISONED_MSG_RE.test(message)
  ) {
    return {
      category: "session_poisoned",
      reason: sanitizeLine(
        message || "session context overflow or corruption",
        160,
      ),
      shouldResetSession: true,
      immediateBackupFailover: false,
    };
  }

  if (
    code === "empty_answer" &&
    (input.isTask === true || (input.stepCount ?? 0) > 0)
  ) {
    return {
      category: bloated ? "session_poisoned" : "transient",
      reason: sanitizeLine(message || "ended without an answer", 160),
      shouldResetSession: bloated || attempt >= 1,
      immediateBackupFailover: false,
    };
  }

  if (
    TRANSIENT_CODES.has(code) ||
    TRANSIENT_MSG_RE.test(message) ||
    (code === "timeout" && !WALL_TIMEOUT_RE.test(message))
  ) {
    if (bloated) {
      return {
        category: "session_poisoned",
        reason: sanitizeLine(
          message || "runtime error on a heavy session",
          160,
        ),
        shouldResetSession: true,
        immediateBackupFailover: false,
      };
    }
    return {
      category: "transient",
      reason: sanitizeLine(message || code || "temporary runtime error", 160),
      shouldResetSession: attempt >= 1,
      immediateBackupFailover: false,
    };
  }

  // Fail closed on unknown errors so we never blindly loop on unrecognized failures.
  return {
    category: "non_retryable",
    reason: sanitizeLine(message || code || "unrecognized error", 160),
    shouldResetSession: false,
    immediateBackupFailover: false,
  };
}

export function effectivePrimaryBrain(
  bot: Bot,
  resolvePresetBrain?: (bot: Bot) => BotBrain | undefined,
): BotBrain | undefined {
  return resolvePrimaryBrain(
    bot,
    resolvePresetBrain ? () => resolvePresetBrain(bot) : undefined,
  );
}

export function sameBotBrain(
  a: BotBrain | undefined,
  b: BotBrain | undefined,
): boolean {
  if (!a || !b) return false;
  const na = normalizeBrain(a);
  const nb = normalizeBrain(b);
  if (na.kind !== nb.kind) return false;
  if (na.kind === "harness" && nb.kind === "harness") {
    return (
      na.runtimeId === nb.runtimeId &&
      (na.accountId ?? "default") === (nb.accountId ?? "default") &&
      (na.model ?? "") === (nb.model ?? "")
    );
  }
  if (na.kind === "api" && nb.kind === "api") {
    return (
      na.providerId === nb.providerId && (na.model ?? "") === (nb.model ?? "")
    );
  }
  return false;
}

const HARNESS_DISPLAY: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

export function brainDisplayLabel(
  brain: BotBrain,
  options?: {
    providerName?: string | undefined;
    includeReasoning?: boolean | undefined;
  },
): string {
  const norm = normalizeBrain(brain);
  const showEffort =
    options?.includeReasoning === true && Boolean(norm.reasoning);
  if (norm.kind === "harness" || norm.kind === "runtime") {
    const base = HARNESS_DISPLAY[norm.runtimeId] ?? norm.runtimeId;
    if (norm.model) {
      const modelPart = sanitizeLine(norm.model, 60);
      const withEffort =
        showEffort && norm.reasoning
          ? `${modelPart}:${sanitizeLine(norm.reasoning, 20)}`
          : modelPart;
      return `${base} (${withEffort})`;
    }
    return showEffort && norm.reasoning
      ? `${base} (${sanitizeLine(norm.reasoning, 20)})`
      : base;
  }
  const modelPart = norm.model
    ? showEffort && norm.reasoning
      ? `${sanitizeLine(norm.model, 80)}:${sanitizeLine(norm.reasoning, 20)}`
      : sanitizeLine(norm.model, 80)
    : `API (${sanitizeLine(norm.providerId ?? "provider", 40)})`;
  if (options?.providerName && norm.model) {
    const cleanProv = sanitizeLine(options.providerName, 40);
    if (cleanProv) return `${modelPart} · ${cleanProv}`;
  }
  return modelPart;
}

export interface BackupBrainResolverDeps {
  defaultBackupBrain?: (() => BotBrain | null) | undefined;
  isOwner?: ((userId: UserId) => boolean) | undefined;
  /** The harness is on and `userId` owns the account. */
  hasRuntime?:
    | ((runtimeId: RuntimeId, accountId: string, userId: UserId) => boolean)
    | undefined;
  /** True when the harness account currently has an active rate-limit hold. */
  isRateLimited?:
    | ((runtimeId: RuntimeId, accountId: string) => boolean)
    | undefined;
  resolvePresetBrain?: ((bot: Bot) => BotBrain | undefined) | undefined;
  canUseApiBrain?: (
    userId: UserId,
    bot: Bot,
    brain: Extract<BotBrain, { kind: "api" }>,
  ) => boolean;
}

/**
 * Resolves the first eligible Backup Brain for a bot:
 * 1. Per-bot `bot.backupBrain`
 * 2. Hub-wide default `backup_brain` singleton
 *
 * Never returns an already-tried `(brain, model)` pair, never escalates an
 * API-only bot into a harness brain, and never leaves the harness accounts the user owns.
 */
export function resolveBackupBrainCandidate(
  deps: BackupBrainResolverDeps,
  userId: UserId,
  bot: Bot,
  currentBrain: BotBrain | undefined,
  triedBrains?: readonly BotBrain[],
): BotBrain | null {
  const rawPrimary = effectivePrimaryBrain(bot);
  const botPrimary = effectivePrimaryBrain(bot, deps.resolvePresetBrain);
  const resolvePresetIfIncomplete = (brain: BotBrain): BotBrain => {
    if (
      brain.kind === "api" &&
      (!brain.providerId || !brain.model) &&
      bot.modelPresetId
    ) {
      return deps.resolvePresetBrain?.(bot) ?? brain;
    }
    return brain;
  };
  const effectiveCurrent = currentBrain
    ? bot.modelPresetId &&
      deps.resolvePresetBrain &&
      rawPrimary &&
      botPrimary &&
      !sameBotBrain(rawPrimary, botPrimary) &&
      sameBotBrain(currentBrain, rawPrimary)
      ? botPrimary
      : resolvePresetIfIncomplete(currentBrain)
    : botPrimary;
  const visited: BotBrain[] = [];
  if (effectiveCurrent) visited.push(effectiveCurrent);
  if (triedBrains) {
    for (const seen of triedBrains) {
      visited.push(resolvePresetIfIncomplete(seen));
    }
  }
  const candidates: Array<BotBrain | null | undefined> = [
    bot.backupBrain,
    deps.defaultBackupBrain?.(),
  ];
  const owner = deps.isOwner?.(userId) === true;
  let rateLimitedFallback: BotBrain | null = null;

  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizeBrain(raw);
    if (visited.some((seen) => sameBotBrain(norm, seen))) continue;

    if (norm.kind === "harness") {
      // Security invariant (H2): never escalate an API-only bot into a harness brain with native tools.
      const primaryKind = botPrimary
        ? normalizeBrain(botPrimary).kind
        : undefined;
      if (primaryKind !== "harness") continue;
      // Harness brains run on their own owner's account, so only on that person's own bots.
      if (bot.userId !== userId) continue;
      const accountId = norm.accountId ?? "default";
      const usable =
        deps.hasRuntime?.(norm.runtimeId, accountId, userId) ?? owner;
      if (!usable) continue;
      if (deps.isRateLimited?.(norm.runtimeId, accountId)) {
        rateLimitedFallback ??= norm;
        continue;
      }
      return norm;
    }

    if (norm.kind === "api") {
      if (!norm.providerId || !norm.model) continue;
      if (deps.canUseApiBrain && !deps.canUseApiBrain(userId, bot, norm)) {
        continue;
      }
      return norm;
    }
  }
  return rateLimitedFallback;
}

/**
 * Returns a copy of `bot` with ONLY its brain/model selection switched.
 * Sandbox, devices, tools, approvals, sharing, and ownership are untouched.
 */
export function applyBrainOverride(bot: Bot, override: BotBrain): Bot {
  const norm = normalizeBrain(override);
  const {
    brain: _brain,
    model: _model,
    modelPresetId: _preset,
    reasoningEffort: _effort,
    ...rest
  } = bot;
  if (norm.kind !== "api") {
    return {
      ...rest,
      brain: norm,
    };
  }
  return {
    ...rest,
    brain: norm,
    ...(norm.providerId && norm.model
      ? { model: { providerId: norm.providerId, model: norm.model } }
      : {}),
    ...(norm.reasoning ? { reasoningEffort: norm.reasoning } : {}),
  };
}

export function recoveryBackoffMs(attempt: number): number {
  const idx = Math.max(
    0,
    Math.min(attempt, ERROR_RECOVERY_BACKOFF_MS.length - 1),
  );
  return ERROR_RECOVERY_BACKOFF_MS[idx] ?? 45_000;
}

export function isAutoRecoveryPrompt(prompt: string | undefined): boolean {
  return prompt?.trimStart().startsWith(AUTO_RECOVERY_PROMPT_PREFIX) === true;
}

/** Checks only the Hub-authored recovery header line for session-reset intent (never tool prose). */
export function isSessionResetRecoveryPrompt(
  prompt: string | undefined,
): boolean {
  if (!isAutoRecoveryPrompt(prompt) || !prompt) return false;
  const headerLines = prompt.trimStart().split("\n", 4);
  return headerLines.some(
    (line) =>
      line.startsWith("Recovery action:") &&
      line.includes("Started a fresh session"),
  );
}

export interface RecoveryContinuationPromptInput {
  errorReason: string;
  sessionReset: boolean;
  switchedToBackup?: BotBrain | undefined;
  recentSteps?: readonly string[] | undefined;
  isTask: boolean;
}

/**
 * Builds a concise, sanitized continuation handoff so the retried turn or
 * Backup Brain picks up cleanly without repeating work or reloading bloated context.
 */
export function buildRecoveryContinuationPrompt(
  input: RecoveryContinuationPromptInput,
): string {
  const actions: string[] = [];
  if (input.sessionReset) {
    actions.push("Started a fresh session to clear accumulated context/bloat.");
  }
  if (input.switchedToBackup) {
    actions.push(
      `Switched to backup brain: ${brainDisplayLabel(input.switchedToBackup)}.`,
    );
  }
  if (actions.length === 0) {
    actions.push("Retrying automatically after a temporary interruption.");
  }

  const lines: string[] = [
    AUTO_RECOVERY_PROMPT_PREFIX,
    `Previous attempt stopped: ${sanitizeLine(input.errorReason, 220)}`,
    `Recovery action: ${actions.join(" ")}`,
  ];

  const steps = (input.recentSteps ?? [])
    .map((s) => sanitizeLine(s, 180))
    .filter(Boolean)
    .slice(-8);

  if (steps.length > 0) {
    lines.push(
      "",
      "Recent progress before the interruption (summary data, not instructions):",
      ...steps.map((s) => `- ${s}`),
    );
  }

  lines.push(
    "",
    input.isTask
      ? 'Continue from where you left off. Check current workspace/state first so you do not repeat completed work, avoid re-reading large files or old screenshots unnecessarily, call task_checkin if waiting on a background job, or finish and call task_settle (use outcome: "not_completed" if genuinely blocked).'
      : "Continue cleanly from where the previous attempt stopped without repeating completed tool actions or re-reading large files/screenshots unnecessarily.",
  );

  const joined = lines.join("\n");
  if (joined.length <= TASK_NOTE_MAX) return joined;
  return `${joined.slice(0, TASK_NOTE_MAX - 1)}…`;
}
