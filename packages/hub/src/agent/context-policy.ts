import {
  type Bot,
  type CompactionStrategy,
  normalizeBrain,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";

export const DEFAULT_IDLE_MINUTES = 50;
export const DEFAULT_IDLE_MIN_TOKENS = 200_000;
export const MIN_IDLE_FLOOR_TOKENS = 100_000;
export const DEFAULT_FALLBACK_WINDOW_TOKENS = 200_000;

export interface ContextPolicyOverrides {
  autoCompactEnabled?: boolean | undefined;
  idleEnabled?: boolean | undefined;
  idleMinutes?: number | undefined;
  idleMinTokens?: number | undefined;
  thresholdTokens?: number | undefined;
  windowTokens?: number | undefined;
}

export interface ContextPolicyInput {
  runtimeId?: string | undefined;
  providerKind?: string | undefined;
  providerName?: string | undefined;
  model?: string | undefined;
  configuredContextTokens?: number | undefined;
  overrides?: ContextPolicyOverrides | undefined;
}

export interface ContextPolicy {
  windowTokens: number;
  thresholdTokens: number;
  strategy: CompactionStrategy;
  autoCompactEnabled: boolean;
  idleEnabled: boolean;
  idleMinutes: number;
  idleMinTokens: number;
}

const GEMINI_NON_NEON_PRO_FLASH =
  /gemini[-_. ]?(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)[-_. ]?(?:pro|flash)/i;
const CLAUDE_1M_MODEL =
  /\b1m\b|\[1m\]|-1m\b|opus[-_. ]?4(?![-_. ]?[0-5]\b)(?:[-_. ]?[6-9])?\b|opus[-_. ]?5|sonnet[-_. ]?5|\bfable\b|\bmythos\b/i;
const GROK_500K_MODEL = /500k|grok[-_. ]?4\.?2|grok[-_. ]?code[-_. ]?500/i;

function positiveInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

export function isAntigravityRuntime(runtimeId: string | undefined): boolean {
  return (runtimeId ?? "").trim().toLowerCase() === "antigravity";
}

export function isAntigravityBot(bot: Bot | null | undefined): boolean {
  if (!bot?.brain) return false;
  const brain = normalizeBrain(bot.brain);
  return brain.kind === "harness" && isAntigravityRuntime(brain.runtimeId);
}

/**
 * A harness runtime (`antigravity`, `claude-code`, `codex`, `grok`, `commandcode`,
 * `opencode`, `acp:*`, ...) owns its native session and its own context compaction.
 * Only harness brains carry a `runtimeId`; an API brain never does.
 */
export function isHarnessRuntime(runtimeId: string | undefined): boolean {
  return (runtimeId ?? "").trim() !== "";
}

/**
 * Every harness brain runs natively: Hub never tracks its context usage, never runs
 * threshold/idle autocompaction on it, and never rotates its session via a handoff.
 */
export function isHarnessBot(bot: Bot | null | undefined): boolean {
  if (!bot?.brain) return false;
  return normalizeBrain(bot.brain).kind === "harness";
}

/**
 * Resolves effective context window, autocompact trigger threshold, idle compaction defaults,
 * and compaction strategy for a bot's active runtime harness or API provider + model.
 */
export function resolveContextPolicy(input: ContextPolicyInput): ContextPolicy {
  const rt = (input.runtimeId ?? "").trim().toLowerCase();
  const pk = (input.providerKind ?? "").trim().toLowerCase();
  const pn = (input.providerName ?? "").trim().toLowerCase();
  const m = (input.model ?? "").trim();
  const configured = positiveInt(input.configuredContextTokens);
  const overrideWindow = positiveInt(input.overrides?.windowTokens);
  const overrideThreshold = positiveInt(input.overrides?.thresholdTokens);

  // Antigravity (`agy`) manages its own session and context compaction natively;
  // Hub does not run threshold/idle autocompact or handoff session rotation on it.
  // (Every other harness runtime gets the same treatment below.)
  if (isAntigravityRuntime(rt)) {
    const windowTokens = Math.max(1, overrideWindow ?? 512_000);
    const thresholdTokens = Math.max(
      1,
      Math.min(
        windowTokens,
        overrideThreshold ?? Math.round(0.8 * windowTokens),
      ),
    );
    return {
      windowTokens,
      thresholdTokens,
      strategy: "native_compact",
      autoCompactEnabled: false,
      idleEnabled: false,
      idleMinutes: DEFAULT_IDLE_MINUTES,
      idleMinTokens: DEFAULT_IDLE_MIN_TOKENS,
    };
  }

  let baseWindow = configured ?? DEFAULT_FALLBACK_WINDOW_TOKENS;
  let defaultThreshold = Math.round(0.8 * baseWindow);
  const strategy: CompactionStrategy = "handoff_rotate";

  const isGeminiApi =
    rt === "acp:gemini" ||
    pk === "gemini" ||
    /\b(?:gemini|neon|orchestrator)\b/i.test(m) ||
    /\bgemini\b/i.test(pn);

  const isClaude =
    rt === "claude-code" ||
    pk === "anthropic" ||
    /(?:claude|opus|sonnet|haiku|fable|mythos)/i.test(m);

  const isCodexOrGpt5 =
    rt === "codex" || /(?:gpt[-_. ]?5(?:\.\d+)?|codex)/i.test(m);

  const isGrok = rt === "grok" || /\bgrok\b/i.test(m);

  if (isGeminiApi) {
    baseWindow = overrideWindow ?? 1_000_000;
    const isNeonOrOrchestrator = /neon|orchestrator/i.test(m);
    if (!isNeonOrOrchestrator && GEMINI_NON_NEON_PRO_FLASH.test(m)) {
      defaultThreshold = Math.min(300_000, Math.round(0.3 * baseWindow));
    } else {
      defaultThreshold = Math.min(500_000, Math.round(0.8 * baseWindow));
    }
  } else if (isClaude) {
    if (CLAUDE_1M_MODEL.test(m)) {
      baseWindow = overrideWindow ?? 1_000_000;
      defaultThreshold = Math.min(Math.round(0.4 * baseWindow), 400_000);
    } else {
      baseWindow = overrideWindow ?? 200_000;
      defaultThreshold = Math.round(0.85 * baseWindow);
    }
  } else if (isCodexOrGpt5) {
    // 272k pricing cliff cap for GPT-5.4 / Codex sessions.
    const rawWindow = overrideWindow ?? configured ?? 272_000;
    baseWindow = Math.min(rawWindow, 272_000);
    defaultThreshold = Math.round(0.9 * Math.min(baseWindow, 272_000));
  } else if (isGrok) {
    baseWindow =
      overrideWindow ?? (GROK_500K_MODEL.test(m) ? 500_000 : 256_000);
    defaultThreshold = Math.round(0.85 * baseWindow);
  } else {
    baseWindow = overrideWindow ?? configured ?? DEFAULT_FALLBACK_WINDOW_TOKENS;
    defaultThreshold = Math.round(0.8 * baseWindow);
  }

  const windowTokens = Math.max(1, baseWindow);
  const rawThreshold = overrideThreshold ?? defaultThreshold;
  const thresholdTokens = Math.max(1, Math.min(windowTokens, rawThreshold));

  // Every harness runtime (Claude Code, Codex, Grok, Command Code, ...) manages its own
  // session and context compaction natively, like Antigravity above: Hub never runs
  // threshold/idle autocompact or handoff session rotation on it.
  if (isHarnessRuntime(rt)) {
    return {
      windowTokens,
      thresholdTokens,
      strategy: "native_compact",
      autoCompactEnabled: false,
      idleEnabled: false,
      idleMinutes: DEFAULT_IDLE_MINUTES,
      idleMinTokens: DEFAULT_IDLE_MIN_TOKENS,
    };
  }

  const autoCompactEnabled = input.overrides?.autoCompactEnabled ?? true;
  const idleEnabled = input.overrides?.idleEnabled ?? true;
  const rawIdleMinutes = input.overrides?.idleMinutes;
  const idleMinutes =
    typeof rawIdleMinutes === "number" &&
    Number.isFinite(rawIdleMinutes) &&
    rawIdleMinutes > 0
      ? Math.max(1, Math.round(rawIdleMinutes))
      : DEFAULT_IDLE_MINUTES;

  const rawIdleMinTokens =
    input.overrides?.idleMinTokens ?? DEFAULT_IDLE_MIN_TOKENS;
  const normalizedIdleMin = Number.isFinite(rawIdleMinTokens)
    ? Math.max(0, Math.round(rawIdleMinTokens))
    : DEFAULT_IDLE_MIN_TOKENS;
  const idleMinTokens = idleEnabled
    ? Math.max(MIN_IDLE_FLOOR_TOKENS, normalizedIdleMin)
    : normalizedIdleMin;

  return {
    windowTokens,
    thresholdTokens,
    strategy,
    autoCompactEnabled,
    idleEnabled,
    idleMinutes,
    idleMinTokens,
  };
}

/**
 * Resolves the active brain (`runtimeId` + `model` or API `provider` + `model`) for a bot
 * and returns its effective {@link ContextPolicy}.
 */
export function resolveContextPolicyForBot(
  storage: Partial<Pick<Storage, "providers" | "modelPresets">>,
  userId: UserId,
  bot: Bot,
  configuredContextTokens?: number,
  overrides?: ContextPolicyOverrides,
): ContextPolicy {
  const brain = bot.brain ? normalizeBrain(bot.brain) : undefined;
  if (brain && brain.kind === "harness") {
    return resolveContextPolicy({
      runtimeId: brain.runtimeId,
      model: brain.model,
      configuredContextTokens,
      overrides,
    });
  }

  let providerId = brain?.kind === "api" ? brain.providerId : undefined;
  let model = brain?.kind === "api" ? brain.model : undefined;

  if (bot.modelPresetId) {
    const preset = storage.modelPresets?.getUsable(userId, bot.modelPresetId);
    if (preset) {
      providerId ??= preset.providerId;
      model ??= preset.model;
    }
  }
  if (bot.model) {
    providerId ??= bot.model.providerId;
    model ??= bot.model.model;
  }

  const provider =
    providerId && storage.providers
      ? (storage.providers.get(bot.userId, providerId) ??
        storage.providers.get(userId, providerId))
      : null;

  return resolveContextPolicy({
    providerKind: provider?.kind,
    providerName: provider?.name,
    model,
    configuredContextTokens,
    overrides,
  });
}
