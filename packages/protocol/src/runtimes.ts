import { z } from "zod";
import { BrainSharedBy } from "./brain-shares.ts";
import { LIMITS, Timestamp } from "./common.ts";
import { BrainAccountId, BrainRef } from "./domain.ts";
import { BotId, ProviderId } from "./ids.ts";
import { ModelPricing } from "./pricing.ts";

/**
 * DF-33: the harnesses with Hub accounts and a sign-in. Claude Code and Codex the Hub can also
 * install; Grok (OB-11) it finds on the machine and lets update itself.
 */
export const ManagedRuntimeId = z.enum([
  "claude-code",
  "codex",
  "grok",
  // OB-12: OpenCode over ACP; its free models need no sign-in.
  "opencode",
  // OB-29: Command Code, one headless run per turn; its plan works only in its own CLI.
  "commandcode",
  // OB-99: Google's Antigravity CLI (agy ≥ 1.5.12) over ACP, owner-only and guarded.
  "antigravity",
]);
export type ManagedRuntimeId = z.infer<typeof ManagedRuntimeId>;
export const RuntimeVersion = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/)
  .max(64);
export const RuntimeView = z.object({
  id: ManagedRuntimeId,
  status: z.enum(["managed", "system", "missing"]),
  path: z.string().max(4096).optional(),
  version: RuntimeVersion.optional(),
  latest: RuntimeVersion.optional(),
  progress: z
    .enum(["waiting", "downloading", "installing", "verifying"])
    .optional(),
  error: z.string().max(240).optional(),
  bots: z.array(z.object({ id: BotId, name: z.string().max(128) })).max(256),
  /** DF-49: the owner turned this brain on (`runtime.enable`). Absent for Codex. */
  enabled: z.boolean().optional(),
  /**
   * DF-38: the runtime's own usage windows (5-hour/session, weekly), as it last reported
   * them. Absent: this runtime exposes none.
   */
  usage: z
    .object({
      windows: z
        .array(
          z.object({
            name: z.string().max(64),
            usedPercent: z.number().min(0).max(100),
            resetsAt: Timestamp.optional(),
          }),
        )
        .max(8),
      checkedAt: Timestamp,
    })
    .optional(),
});
export type RuntimeView = z.infer<typeof RuntimeView>;

/**
 * OB-28: the subscriptions whose usage the sidebar shows, each read through its own brain's
 * login.
 */
export const SubscriptionId = z.enum([
  "claude-code",
  "codex",
  "grok",
  "antigravity",
  "opencode-go",
  "commandcode",
  "vercel-token-pass",
]);
export type SubscriptionId = z.infer<typeof SubscriptionId>;
/** One limit window: "5-hour", "Weekly", "Monthly" and the like. */
export const UsageWindow = z.object({
  name: z.string().max(64),
  usedPercent: z.number().min(0).max(100),
  resetsAt: Timestamp.optional(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;
export const SubscriptionUsage = z.object({
  id: SubscriptionId,
  /** One entry per signed-in account; the label is its email, or a name. */
  accounts: z
    .array(
      z.object({
        label: z.string().max(320),
        windows: z.array(UsageWindow).max(8),
        /** The account is in use, but its usage couldn't be read just now. */
        unavailable: z.boolean().optional(),
      }),
    )
    .max(16),
  checkedAt: Timestamp,
});
export type SubscriptionUsage = z.infer<typeof SubscriptionUsage>;

/** Rolling metered usage totals for one timeframe of an API brain. */
export const ApiBrainUsageWindow = z.object({
  runCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  /** Sum of recorded USD cost across priced runs, or null when no priced runs exist. */
  costUsd: z.number().nonnegative().nullable(),
  /** True when at least one run with tokens in this window had no recorded USD cost. */
  hasUnpriced: z.boolean(),
  /** Weighted average cache hit percentage (0–100), or null when inputTokens is 0. */
  cacheHitPct: z.number().min(0).max(100).nullable(),
});
export type ApiBrainUsageWindow = z.infer<typeof ApiBrainUsageWindow>;

/** Rolling Day / Week / Month / Year usage totals for one configured or shared API brain. */
export const ApiBrainUsage = z.object({
  providerId: ProviderId,
  label: z.string().max(320),
  /** Own provider base URL for brand mark resolution; omitted on shared brains. */
  baseUrl: z.string().max(2048).optional(),
  /** Owner display name when this API brain is shared with the viewer. */
  sharedBy: z.string().max(128).optional(),
  day: ApiBrainUsageWindow,
  week: ApiBrainUsageWindow,
  month: ApiBrainUsageWindow,
  year: ApiBrainUsageWindow,
});
export type ApiBrainUsage = z.infer<typeof ApiBrainUsage>;

/** DF-47: the agent CLIs ("harnesses") the Hub looks for, managed or not. */
export const HarnessId = z.enum([
  "claude-code",
  "codex",
  // OB-11: xAI's Grok CLI, driven over ACP (`grok agent stdio`).
  "grok",
  "opencode",
  "gemini",
  "pi",
  "commandcode",
  "antigravity",
]);
export type HarnessId = z.infer<typeof HarnessId>;
/** DF-58: status is reported by the CLI, never by reading its credential files. */
export const RuntimeAccountView = z.object({
  id: BrainAccountId,
  label: z.string().max(320),
  email: z.email().max(320).nullable(),
  createdAt: Timestamp,
  signIn: z.enum(["signed-in", "signed-out", "unknown", "refused"]),
  refused: z.boolean(),
  ready: z.boolean(),
  reason: z.string().max(240).optional(),
  /** Whether background tasks on this brain may spawn a swarm of workers. */
  allowSwarm: z.boolean().optional(),
});
export type RuntimeAccountView = z.infer<typeof RuntimeAccountView>;

export const HarnessView = z.object({
  id: HarnessId,
  accounts: z.array(RuntimeAccountView).max(5).optional(),
  /** `managed` is the DF-33 copy; `system` is only reported, never updated. */
  found: z.enum(["managed", "system", "none"]),
  path: z.string().max(4096).optional(),
  version: RuntimeVersion.optional(),
  /** Below the version the adapter needs, so it would be refused. */
  tooOld: z.boolean(),
  /** Checked only for a `ready` adapter; `refused` is an account on the deny list. */
  signIn: z.enum(["signed-in", "signed-out", "unknown", "refused"]),
  account: z.email().max(320).optional(),
  mode: z.enum(["subscription", "api-key"]).optional(),
  adapter: z.enum(["ready", "coming-soon", "unsupported"]),
});
export type HarnessView = z.infer<typeof HarnessView>;

/**
 * DF-48: a guided sign-in relaying the CLI's own login. Only what the browser needs leaves
 * the Hub: the sign-in URL, a device code, and whether the CLI waits for a pasted code.
 */
export const RuntimeLogin = z.object({
  runtimeId: ManagedRuntimeId,
  accountId: BrainAccountId.optional(),
  state: z.enum([
    "starting",
    "waiting",
    "signed-in",
    "refused",
    "failed",
    "cancelled",
    "timed-out",
  ]),
  url: z
    .url({ protocol: /^https$/ })
    .max(4096)
    .optional(),
  deviceCode: z
    .string()
    .regex(/^[A-Z0-9]{4,12}(-[A-Z0-9]{4,12})?$/)
    .optional(),
  /** The CLI asks for the code shown after sign-in (`runtime.login.submit`). */
  paste: z.boolean().optional(),
  /** Hub-authored error shown while waiting (e.g., rejected pasted API key). Never raw CLI output (INV-07). */
  error: z.string().max(200).optional(),
  account: z.email().max(320).optional(),
  /** Shared by the start response, scan and events for one attempt. Older Hubs omit it. */
  attemptId: z.string().min(1).max(64).optional(),
});
export type RuntimeLogin = z.infer<typeof RuntimeLogin>;

/** DF-57: one of a brain's models, with the reasoning levels it takes, lowest first. */
export const BrainModel = z.object({
  id: z.string().min(1).max(LIMITS.name),
  label: z.string().max(LIMITS.name).optional(),
  /** Empty: the model has no reasoning knob, so the picker hides it. */
  reasoning: z.array(z.string().max(32)).max(16),
  /** Optional API per-model token pricing (USD per 1M tokens); omitted for subscription harnesses. */
  pricing: ModelPricing.optional(),
});
export type BrainModel = z.infer<typeof BrainModel>;

/**
 * DF-57 (`docs/design/brains.md`): one connected thing a bot can think with, a harness
 * account or an API provider. Everything shown is text from the Hub: the label is the
 * harness's or provider's name, never a credential.
 */
export const BrainView = z.object({
  /** `brainId(ref)`: `harness:<runtime>:<account>` or `api:<provider>`. */
  id: z.string().max(160),
  ref: BrainRef,
  label: z.string().max(LIMITS.name),
  /** The signed-in account's email, for a harness: shown so a wrong account is visible. */
  account: z.email().max(320).optional(),
  /** Usable now. When not, `reason` says why, and the brain can't be picked. */
  ready: z.boolean(),
  reason: z.string().max(240).optional(),
  /** The brain's own list; a harness that couldn't list its models has none. */
  models: z.array(BrainModel).max(1024),
  /** For harnesses that support API-key mode (Claude Code, Codex): reports subscription vs api-key. */
  authMode: z.enum(["subscription", "api-key"]).optional(),
  /** Whether background tasks on this brain may spawn a swarm of workers. */
  allowSwarm: z.boolean().optional(),
  /** Set when another user shares this brain with the viewer, who can use it but not manage it. */
  sharedBy: BrainSharedBy.optional(),
});
export type BrainView = z.infer<typeof BrainView>;
