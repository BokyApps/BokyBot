import { z } from "zod";
import { LIMITS, Timestamp } from "./common.ts";
import { BrainAccountId, BrainRef } from "./domain.ts";
import { BotId } from "./ids.ts";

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
 * OB-28: the subscriptions whose usage the sidebar shows. Claude Code and Codex are read
 * through the Hub's account pool; the rest join as their brains report usage.
 */
export const SubscriptionId = z.enum([
  "claude-code",
  "codex",
  "grok",
  "antigravity",
  "opencode-go",
  "commandcode",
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
  /**
   * OB-69d: the account's login is in the Hub's subscription pool, so its CLI home holds
   * no credential. A pooled Grok account can still be moved (it already is) or signed out.
   */
  pooled: z.boolean().optional(),
  /** Whether background tasks on this brain may spawn a swarm of workers. */
  allowSwarm: z.boolean().optional(),
});
export type RuntimeAccountView = z.infer<typeof RuntimeAccountView>;

/**
 * OB-69d: one account in the subscription pool, as Settings and the capability Account
 * select name it. The proxy's credential file name is internal; `accountId` is the Hub's
 * slot, and this row never carries a token, a key or an endpoint.
 */
export const PooledAccountView = z.object({
  runtimeId: ManagedRuntimeId,
  accountId: BrainAccountId,
  /** The account's email as the proxy reports it; null when it did not name one. */
  email: z.email().max(320).nullable(),
  /** The proxy's own status word (`active`, `error`, …), or null. */
  status: z.string().max(64).nullable(),
  disabled: z.boolean(),
  /** A short, sanitised reason the account can't serve right now (never far-end text). */
  lastError: z.string().max(200).optional(),
});
export type PooledAccountView = z.infer<typeof PooledAccountView>;

/** OB-69d: the owner clicked "Move to the pool". A failure says why, in plain words. */
export const PoolMoveResult = z.object({
  ok: z.boolean(),
  /** Why the move did not happen; the direct login is untouched when it did not. */
  reason: z.string().max(240).optional(),
});
export type PoolMoveResult = z.infer<typeof PoolMoveResult>;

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
  /** OB-69d: this account's login is in the subscription pool (see `RuntimeAccountView`). */
  pooled: z.boolean().optional(),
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
});
export type RuntimeLogin = z.infer<typeof RuntimeLogin>;

/** DF-57: one of a brain's models, with the reasoning levels it takes, lowest first. */
export const BrainModel = z.object({
  id: z.string().min(1).max(LIMITS.name),
  label: z.string().max(LIMITS.name).optional(),
  /** Empty: the model has no reasoning knob, so the picker hides it. */
  reasoning: z.array(z.string().max(32)).max(16),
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
  /** OB-69d: this brain's login is in the subscription pool (or it is the pool itself). */
  pooled: z.boolean().optional(),
  /** The brain's own list; a harness that couldn't list its models has none. */
  models: z.array(BrainModel).max(1024),
  /** Whether background tasks on this brain may spawn a swarm of workers. */
  allowSwarm: z.boolean().optional(),
});
export type BrainView = z.infer<typeof BrainView>;
