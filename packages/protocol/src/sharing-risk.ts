/**
 * Canonical multi-user bot sharing ToS account-ban risk classifier.
 *
 * Shared across the Hub (RPC guardrails, Boss tools, gateways) and UI (warning
 * modal, persistent banners) so every surface makes the exact same call.
 *
 * Classification is strictly driven by runtime/account kind and provider auth /
 * subscription plan type — never hardcoded model lists.
 */
import { z } from "zod";
import {
  type BotBrain,
  brainId,
  type ModelPreset,
  type ModelRef,
  normalizeBrain,
  type Provider,
} from "./domain.ts";
import { ProviderId, type UserId } from "./ids.ts";
import { isVercelTokenPassProvider } from "./vercel-token-pass.ts";

/** Structured error marker carried in `RpcError.data` when explicit ToS risk confirmation is required. */
export const TOS_BAN_RISK_ERROR_CODE =
  "tos_ban_risk_confirmation_required" as const;

export const TosRiskyBrainSourceKind = z.enum([
  "harness",
  "oauth_subscription",
  "subscription_api",
]);
export type TosRiskyBrainSourceKind = z.infer<typeof TosRiskyBrainSourceKind>;

export const TosRiskyBrainSlot = z.enum(["primary", "backup", "preset"]);
export type TosRiskyBrainSlot = z.infer<typeof TosRiskyBrainSlot>;

export const TosRiskyBrainEntry = z.object({
  slot: TosRiskyBrainSlot,
  brainId: z.string().min(1).max(160),
  label: z.string().min(1).max(200),
  sourceKind: TosRiskyBrainSourceKind,
  runtimeId: z.string().max(64).optional(),
  providerId: ProviderId.optional(),
  presetName: z.string().max(200).optional(),
});
export type TosRiskyBrainEntry = z.infer<typeof TosRiskyBrainEntry>;

export const TosBanRiskTrigger = z.enum([
  "share_bot",
  "change_brain",
  "update_preset",
  "gateway_group",
  "share_brain",
]);
export type TosBanRiskTrigger = z.infer<typeof TosBanRiskTrigger>;

export const TosBanRiskErrorData = z.object({
  code: z.literal(TOS_BAN_RISK_ERROR_CODE),
  trigger: TosBanRiskTrigger,
  botName: z.string().max(200).optional(),
  sharedUserCount: z.number().int().nonnegative(),
  riskyBrains: z.array(TosRiskyBrainEntry).min(1).max(8),
});
export type TosBanRiskErrorData = z.infer<typeof TosBanRiskErrorData>;

/** Friendly display names for direct CLI/subscription harnesses. */
export const HARNESS_TOS_LABELS: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  commandcode: "Command Code",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  pi: "Pi",
};

/** Friendly display names for OAuth subscription provider plans. */
export const SUBSCRIPTION_TOS_LABELS: Readonly<Record<string, string>> = {
  openai: "ChatGPT (Plus / Pro)",
  xai: "Grok (SuperGrok / X Premium)",
};

export type ProviderRiskShape = Pick<
  Provider,
  "id" | "name" | "auth" | "subscription" | "baseUrl" | "tokenPass"
>;

export type ModelPresetRiskShape = Pick<
  ModelPreset,
  "id" | "name" | "providerId" | "model"
>;

export interface TosSharingRiskContext {
  providers?: readonly ProviderRiskShape[] | undefined;
  modelPresets?: readonly ModelPresetRiskShape[] | undefined;
  /** Optional auth-mode lookup per harness runtimeId (`"api-key"` is metered and safe). */
  runtimeAuthMode?:
    | ((runtimeId: string) => "subscription" | "api-key" | undefined)
    | undefined;
}

export interface BotRiskShape {
  brain?: BotBrain | null | undefined;
  backupBrain?: BotBrain | null | undefined;
  model?: ModelRef | null | undefined;
  modelPresetId?: string | null | undefined;
  visibility?: "personal" | "shared" | undefined;
  sharedWith?: readonly UserId[] | undefined;
}

/**
 * True when an OpenAI-compatible provider base URL points at a known consumer
 * subscription plan endpoint (such as OpenCode Go `/zen/go`), rather than a
 * standard metered pay-per-token API.
 */
export function isSubscriptionApiBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const parsed = URL.parse(baseUrl);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (
    host === "opencode.ai" &&
    (path === "/zen/go" || path.startsWith("/zen/go/"))
  ) {
    return true;
  }
  return false;
}

function vercelTokenPassRiskLabel(name: string | undefined): string {
  const trimmed = name?.trim();
  if (!trimmed || /^vercel(\s+ai\s+gateway)?$/i.test(trimmed)) {
    return "Vercel Token Pass";
  }
  if (/token\s+pass/i.test(trimmed)) {
    return trimmed;
  }
  return `${trimmed} (Vercel Token Pass)`;
}

/** True when any risky brain entry represents a Vercel Token Pass subscription. */
export function hasVercelTokenPassRisk(
  entries: readonly TosRiskyBrainEntry[],
): boolean {
  return entries.some(
    (entry) =>
      entry.sourceKind === "subscription_api" &&
      /vercel|token\s+pass/i.test(entry.label),
  );
}

/** Metered pay-per-token API brain alternatives for ToS ban-risk guidance. */
export function formatMeteredApiAlternatives(
  entries: readonly TosRiskyBrainEntry[],
): string {
  if (hasVercelTokenPassRisk(entries)) {
    return "OpenRouter, Anthropic API, OpenAI API, Gemini API, or NanoGPT";
  }
  return "Vercel AI Gateway (pay-as-you-go), OpenRouter, Anthropic API, OpenAI API, Gemini API, or NanoGPT";
}

/**
 * Classifies one provider for multi-user ToS account-ban risk.
 * Metered API keys (`auth: "api_key"`) and local/self-hosted keyless endpoints
 * (`auth: "none"`) return `null` (safe), except consumer subscription API plans.
 */
export function classifyProviderTosRisk(
  provider: ProviderRiskShape | undefined,
  slot: TosRiskyBrainSlot = "primary",
  presetName?: string,
): TosRiskyBrainEntry | null {
  if (!provider) return null;
  if (provider.auth === "oauth" || provider.subscription !== undefined) {
    const label =
      (provider.subscription
        ? SUBSCRIPTION_TOS_LABELS[provider.subscription]
        : undefined) ?? provider.name;
    return {
      slot,
      brainId: `api:${provider.id}`,
      label,
      sourceKind: "oauth_subscription",
      providerId: provider.id,
      ...(presetName ? { presetName } : {}),
    };
  }
  if (isSubscriptionApiBaseUrl(provider.baseUrl)) {
    return {
      slot,
      brainId: `api:${provider.id}`,
      label: provider.name || "OpenCode Go",
      sourceKind: "subscription_api",
      providerId: provider.id,
      ...(presetName ? { presetName } : {}),
    };
  }
  if (isVercelTokenPassProvider(provider)) {
    return {
      slot,
      brainId: `api:${provider.id}`,
      label: vercelTokenPassRiskLabel(provider.name),
      sourceKind: "subscription_api",
      providerId: provider.id,
      ...(presetName ? { presetName } : {}),
    };
  }
  return null;
}

/**
 * Classifies one concrete `BotBrain` for multi-user ToS account-ban risk.
 * Direct subscription harnesses are risky unless explicitly configured to run
 * in metered `"api-key"` mode.
 */
export function classifyBrainTosRisk(
  brain: BotBrain | null | undefined,
  ctx: TosSharingRiskContext = {},
  slot: TosRiskyBrainSlot = "primary",
): TosRiskyBrainEntry | null {
  if (!brain) return null;
  const normalized = normalizeBrain(brain);
  if (normalized.kind === "harness") {
    if (ctx.runtimeAuthMode?.(normalized.runtimeId) === "api-key") {
      return null;
    }
    const id =
      brainId(normalized) ??
      `harness:${normalized.runtimeId}:${normalized.accountId}`;
    return {
      slot,
      brainId: id,
      label: HARNESS_TOS_LABELS[normalized.runtimeId] ?? normalized.runtimeId,
      sourceKind: "harness",
      runtimeId: normalized.runtimeId,
    };
  }
  if (normalized.kind !== "api" || !normalized.providerId) return null;
  const provider = ctx.providers?.find((p) => p.id === normalized.providerId);
  return classifyProviderTosRisk(provider, slot);
}

/**
 * Returns every ToS-risky brain configured on a bot (primary brain, resolved
 * model preset, and backup brain). Empty array means safe for sharing.
 */
export function classifyBotTosSharingRisk(
  bot: BotRiskShape,
  ctx: TosSharingRiskContext = {},
): TosRiskyBrainEntry[] {
  const found: TosRiskyBrainEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: TosRiskyBrainEntry | null) => {
    if (!entry) return;
    const key = `${entry.slot}:${entry.brainId}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(entry);
  };

  const normalizedPrimary = bot.brain ? normalizeBrain(bot.brain) : undefined;
  if (normalizedPrimary?.kind === "harness") {
    push(classifyBrainTosRisk(normalizedPrimary, ctx, "primary"));
  } else if (bot.modelPresetId) {
    const preset = ctx.modelPresets?.find((p) => p.id === bot.modelPresetId);
    if (preset) {
      const provider = ctx.providers?.find((p) => p.id === preset.providerId);
      push(classifyProviderTosRisk(provider, "preset", preset.name));
    }
  } else if (
    normalizedPrimary?.kind === "api" &&
    normalizedPrimary.providerId
  ) {
    push(classifyBrainTosRisk(normalizedPrimary, ctx, "primary"));
  } else if (bot.model?.providerId) {
    push(
      classifyBrainTosRisk(
        {
          kind: "api",
          providerId: bot.model.providerId,
          model: bot.model.model,
        },
        ctx,
        "primary",
      ),
    );
  }

  if (bot.backupBrain) {
    push(classifyBrainTosRisk(bot.backupBrain, ctx, "backup"));
  }

  return found;
}

/** Canonical short name for `classifyBotTosSharingRisk` (an empty array means metered API only). */
export const classifyBotTosRisk = classifyBotTosSharingRisk;

/** True when a bot is shared with other users. */
export function isBotShared(
  bot: Pick<BotRiskShape, "visibility" | "sharedWith">,
): boolean {
  return bot.visibility === "shared" || (bot.sharedWith?.length ?? 0) > 0;
}

export interface BotTosTransitionResult {
  trigger: "share_bot" | "change_brain";
  riskyBrains: TosRiskyBrainEntry[];
  sharedUserCount: number;
}

/**
 * Determines whether a bot create/update transition enters or expands a shared
 * + ToS-risky state and therefore requires explicit confirmation.
 *
 * - Unshared bots never require confirmation.
 * - Safe API brains never require confirmation.
 * - Editing non-brain, non-sharing fields (or removing recipients) on an
 *   already-shared risky bot does not re-prompt.
 */
export function evaluateBotTosSharingTransition(
  before: BotRiskShape | null,
  after: BotRiskShape,
  ctx: TosSharingRiskContext = {},
): BotTosTransitionResult | null {
  if (!isBotShared(after)) return null;
  const afterRisky = classifyBotTosSharingRisk(after, ctx);
  if (afterRisky.length === 0) return null;

  const sharedUserCount = Math.max(
    after.sharedWith?.length ?? 0,
    after.visibility === "shared" ? 1 : 0,
  );
  const beforeShared = before !== null && isBotShared(before);
  const beforeRecipients = new Set<string>(before?.sharedWith ?? []);
  const addedRecipient = (after.sharedWith ?? []).some(
    (id) => !beforeRecipients.has(id),
  );

  if (!beforeShared || addedRecipient) {
    return {
      trigger: "share_bot",
      riskyBrains: afterRisky,
      sharedUserCount,
    };
  }

  const beforeRiskyKeys = new Set(
    (before ? classifyBotTosSharingRisk(before, ctx) : []).map(
      (entry) => `${entry.slot}:${entry.brainId}`,
    ),
  );
  const newlyRisky = afterRisky.filter(
    (entry) => !beforeRiskyKeys.has(`${entry.slot}:${entry.brainId}`),
  );
  if (newlyRisky.length > 0) {
    return {
      trigger: "change_brain",
      riskyBrains: newlyRisky,
      sharedUserCount,
    };
  }

  return null;
}

/** Extracts a typed `TosBanRiskErrorData` payload from a thrown RPC or client error. */
export function parseTosBanRiskError(err: unknown): TosBanRiskErrorData | null {
  if (!err || typeof err !== "object") return null;
  const record = err as { data?: unknown; error?: { data?: unknown } };
  const candidate = record.data ?? record.error?.data;
  const parsed = TosBanRiskErrorData.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Formats unique human-readable brain names from a risky-brain list. */
export function formatRiskyBrainNames(
  entries: readonly TosRiskyBrainEntry[],
): string {
  const names = [...new Set(entries.map((entry) => entry.label))];
  if (names.length <= 1) return names[0] ?? "a personal subscription brain";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

/** Plain-English error message for Hub RPC rejections lacking explicit confirmation. */
export function formatTosBanRiskMessage(data: TosBanRiskErrorData): string {
  const brains = formatRiskyBrainNames(data.riskyBrains);
  const meteredList = formatMeteredApiAlternatives(data.riskyBrains);
  const vercelHint = hasVercelTokenPassRisk(data.riskyBrains)
    ? " — or turn off Token Pass on Vercel AI Gateway for pay-as-you-go —"
    : "";
  if (data.trigger === "share_brain") {
    return `Sharing your personal ${brains} brain with other people risks a permanent account ban for violating provider Terms of Service. Share a metered API brain (${meteredList})${vercelHint} instead, or retry with confirmTosRisk: true.`;
  }
  const target = data.botName ? `"${data.botName}"` : "this bot";
  const subject =
    data.trigger === "update_preset"
      ? `Using ${brains} in a shared named model`
      : data.trigger === "gateway_group"
        ? `Adding ${target} (${brains}) to a multi-user group`
        : data.trigger === "change_brain"
          ? `Switching shared bot ${target} to ${brains}`
          : `Sharing ${target} on ${brains}`;
  return `${subject} risks a permanent account ban for violating provider Terms of Service. Switch to a metered API brain (${meteredList})${vercelHint} or retry with acknowledgeTosBanRisk: true.`;
}
