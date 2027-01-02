import { z } from "zod";
import { ConversationExternalApp } from "./bridge.ts";
import { CapabilitySelections } from "./capabilities.ts";
import {
  ErrorInfo,
  hasControlChars,
  LIMITS,
  Name,
  Platform,
  PolicyMode,
  Risk,
  Timestamp,
  Trust,
  TrustSource,
  UntrustedLabel,
  Usage,
  untrustedText,
} from "./common.ts";
import { MessageDesktops } from "./desktop.ts";
import { DeviceShareAccess } from "./device-shares.ts";
import {
  BotRepoAccess,
  BotRepoPermission,
  GitProviderKind,
  GitRepoSegment,
} from "./git.ts";
import {
  ApprovalId,
  AttachmentId,
  BotId,
  ConversationId,
  DeviceId,
  GitAccountId,
  MemoryWriteId,
  MessageId,
  ModelPresetId,
  ProviderId,
  RoutineId,
  RunId,
  SkillCuratorProposalId,
  SkillProposalId,
  TaskId,
  ToolCallId,
  TraceStepId,
  UserId,
  WikiWriteId,
} from "./ids.ts";
import { ModelFilter } from "./model-filter.ts";
import {
  NodeBinaryName,
  NodeUpdateErrorCode,
  NodeUpdateId,
  Sha256Hex,
} from "./node-update.ts";
import { CertSerial } from "./pairing.ts";
import { BotProactive } from "./proactive.ts";
import { ReasoningEffort } from "./reasoning.ts";
import { Ed25519PublicKey } from "./signing.ts";
import { ArgsHash, ToolName } from "./tools.ts";

/*
 * Domain types (P-02). These are the shapes the Hub stores and sends to clients.
 *
 * Rule: every user-owned entity carries `userId`, the user who owns it. The Hub scopes
 * every query and every event by it (PLAN §10). `User` is the only exception.
 */

// ── Users ───────────────────────────────────────────────────────────────────────

export const Role = z.enum(["owner", "member"]);
export type Role = z.infer<typeof Role>;

/**
 * The three approval modes (decisions.md, 2026-10-08; renamed 2026-12-16), as presets of a
 * `DevicePolicy`:
 * - *Paranoid*: every write, exec and destructive call asks a person directly (as do
 *   tainted runs, secret places, root commands and always-ask tools).
 * - *Auto* (the default): reads run; everything else that would ask goes to Boss (the
 *   Approval brain, else the user's Boss bot), which approves it unless approving would
 *   plainly be a bad idea, and then asks the person with a plain-English reason why.
 * - *Yolo*: no approvals at all.
 * Read runs in every mode.
 */
export const ApprovalMode = z.enum(["paranoid", "auto", "yolo"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/**
 * Older names for the three modes, still accepted on input so an older client keeps
 * working: `manual` / `cautious` / `ask` were Paranoid, `smart` was Auto, `off` / `bypass`
 * were Yolo.
 */
const LEGACY_APPROVAL_MODES: Readonly<Record<string, ApprovalMode>> = {
  paranoid: "paranoid",
  manual: "paranoid",
  cautious: "paranoid",
  ask: "paranoid",
  auto: "auto",
  smart: "auto",
  yolo: "yolo",
  off: "yolo",
  bypass: "yolo",
};

/** The canonical mode for a current or legacy name (case and spaces ignored), else undefined. */
export function normalizeApprovalMode(raw: string): ApprovalMode | undefined {
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(LEGACY_APPROVAL_MODES, key)
    ? LEGACY_APPROVAL_MODES[key]
    : undefined;
}

/**
 * An approval mode on input (RPC params, stored rows): a legacy name is read as its
 * canonical mode before validation; anything else fails like the plain enum.
 */
export const ApprovalModeInput = z.preprocess(
  (raw) =>
    typeof raw === "string" ? (normalizeApprovalMode(raw) ?? raw) : raw,
  ApprovalMode,
);

/** V1 avatars are local presets, including the pixel builder; never URLs. */
export const Avatar = z.string().regex(/^preset:[a-z0-9-]{1,32}$/);

export const User = z.object({
  id: UserId,
  displayName: Name,
  avatar: Avatar.optional(),
  role: Role,
  createdAt: Timestamp,
  disabled: z.boolean().default(false),
  /** The user's approval mode (H-13): new devices and the Hub's own tools follow it. Absent: Auto. */
  approvalMode: ApprovalModeInput.optional(),
});
export type User = z.infer<typeof User>;

// ── Devices ─────────────────────────────────────────────────────────────────────

/** Drives the device chip in the trace: 🖥 desktop · ☁ server · 📱 mobile. */
export const DeviceKind = z.enum(["desktop", "server", "mobile"]);
export type DeviceKind = z.infer<typeof DeviceKind>;

const UntrustedPath = untrustedText(1024);
const DEVICE_LIST = 64;

export const DetectedTool = z.object({
  name: UntrustedLabel.min(1),
  version: UntrustedLabel.optional(),
  path: UntrustedPath.optional(),
});
export type DetectedTool = z.infer<typeof DetectedTool>;

/**
 * What a node reports about its host on `node.hello` (N-04). All of it is self-reported
 * and **untrusted** (source `node_info`): a compromised node can put anything here, so
 * the Hub fences it before it goes into a prompt (SEC-21).
 */
export const DeviceInfo = z.object({
  os: Platform,
  osVersion: UntrustedLabel.optional(),
  arch: UntrustedLabel.min(1),
  hostname: UntrustedLabel,
  username: UntrustedLabel,
  homeDir: UntrustedPath,
  shells: z.array(UntrustedLabel).max(DEVICE_LIST).default([]),
  tools: z.array(DetectedTool).max(DEVICE_LIST).default([]),
  nodeVersion: UntrustedLabel,
  /**
   * The desktop a signed-in user has running (RA-20), or `none` when nobody is logged in to
   * one. `name` is the desktop's name (`XDG_CURRENT_DESKTOP`'s first item, e.g. "GNOME").
   * Optional so a node from before RA-20 still reports.
   */
  desktop: z
    .object({
      session: z.enum([
        "wayland",
        "x11",
        "windows",
        "macos",
        "android",
        "none",
      ]),
      name: UntrustedLabel.optional(),
    })
    .optional(),
  /** NU-01: the commit the node binary was built from, when its build said one. */
  nodeCommit: UntrustedLabel.optional(),
  /**
   * NU-01: the SHA-256 of the running node binary (a compiled `bokybot-node` only). The Hub
   * compares it with the binary it serves to tell an up-to-date node from an outdated one.
   */
  nodeBinarySha256: Sha256Hex.optional(),
  /** NU-01: whether this node can replace its own binary when the Hub asks. */
  selfUpdate: z
    .object({
      supported: z.boolean(),
      writable: z.boolean(),
      reason: z
        .enum(["ok", "not_compiled", "not_writable", "unsupported_os"])
        .optional(),
    })
    .optional(),
  /** Detected container runtime on this node (`podman`, `docker`, or `null` if unavailable). */
  containerRuntime: z.enum(["podman", "docker"]).nullable().optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

// ── Remote node updates (NU-01) ─────────────────────────────────────────────────

/**
 * Where one device's remote update is. `idle`: nothing running (the view's
 * `updateAvailable` says whether one is due); `queued`: waiting for an offline device to
 * come back; `pushing`: the Hub asked the node and waits for its first progress; then the
 * node's own stages; `updated` and `failed` are the outcome of the last attempt.
 */
export const DeviceUpdateStage = z.enum([
  "idle",
  "queued",
  "pushing",
  "downloading",
  "verifying",
  "installing",
  "restarting",
  "updated",
  "failed",
]);
export type DeviceUpdateStage = z.infer<typeof DeviceUpdateStage>;

/** Why the Hub can't push an update to a device. A fixed list the UI words itself. */
export const DeviceUpdateUnsupportedReason = z.enum([
  /** The Hub's own device: it updates with the Hub's container. */
  "hub_managed",
  /** A phone or tablet: it updates through its app. */
  "mobile_app",
  /** A token-only device with no pinned Hub key: it can't check a signed update. */
  "not_joined",
  /** The Hub has no binary for this OS and CPU. */
  "no_binary",
  /** The node predates remote updates: it needs one update by the install command. */
  "node_too_old",
  /** The node runs from source (`bun run`), not as the compiled binary. */
  "not_compiled",
  /** The node's install folder isn't writable by the user it runs as. */
  "not_writable",
  /** The node runs on an OS or CPU remote updates don't cover. */
  "unsupported_os",
  /** The device never reported what it runs. */
  "offline_unknown",
]);
export type DeviceUpdateUnsupportedReason = z.infer<
  typeof DeviceUpdateUnsupportedReason
>;

/** Why the last update failed: the node's own codes plus the Hub's. */
export const DeviceUpdateErrorCode = z.enum([
  ...NodeUpdateErrorCode.options,
  /** The node refused the request (a check failed on its side). */
  "rejected",
  /** Another update was already running on the node. */
  "busy",
  /** The node never got as far as restarting in time. */
  "timeout",
  /** The node didn't come back after restarting. */
  "restart_timeout",
  /** The node came back still running the old binary. */
  "still_old",
  /** The device can't take a remote update any more (it reported so on reconnect). */
  "unsupported",
]);
export type DeviceUpdateErrorCode = z.infer<typeof DeviceUpdateErrorCode>;

/** One owned device's update status, as `device.update.*` and the `device.update` event carry it. */
export const DeviceUpdateView = z.object({
  deviceId: DeviceId,
  online: z.boolean(),
  /** What the node last reported; untrusted (source `node_info`). */
  nodeVersion: UntrustedLabel.nullable(),
  nodeCommit: UntrustedLabel.nullable(),
  /** The binary this device would get, when the Hub builds one for it. */
  targetName: NodeBinaryName.nullable(),
  updateAvailable: z.boolean(),
  pushSupported: z.boolean(),
  unsupportedReason: DeviceUpdateUnsupportedReason.optional(),
  stage: DeviceUpdateStage,
  progressPct: z.number().int().min(0).max(100).optional(),
  errorCode: DeviceUpdateErrorCode.optional(),
  updateId: NodeUpdateId.optional(),
  queuedAt: Timestamp.optional(),
  /** Target release version recorded when queued (for status display), or null for rolling/unknown. */
  targetVersion: UntrustedLabel.nullable().optional(),
  /** Number of automatic reconnect update attempts made for the pending update. */
  attemptCount: z.number().int().min(0).max(100).optional(),
  /** True once automatic reconnect retries hit the safety cap and paused until pushed again. */
  autoRetryExhausted: z.boolean().optional(),
  /** When `stage` last changed. */
  changedAt: Timestamp.optional(),
});
export type DeviceUpdateView = z.infer<typeof DeviceUpdateView>;

/** One binary the Hub serves or resolves from GitHub Releases, with its digest when available. */
export const NodeUpdateTarget = z.object({
  name: NodeBinaryName,
  os: z.enum(["linux", "darwin", "windows"]),
  arch: z.enum(["x64", "arm64"]),
  available: z.boolean(),
  sha256: Sha256Hex.optional(),
  gzipSha256: Sha256Hex.optional(),
  asset: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,128}$/)
    .optional(),
  downloadUrl: z
    .string()
    .max(512)
    .regex(
      /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/,
    )
    .optional(),
  size: z.number().int().nonnegative().optional(),
});
export type NodeUpdateTarget = z.infer<typeof NodeUpdateTarget>;

/** What the Hub has to hand out: its own version, node release metadata, and the binaries available. */
export const NodeUpdateCatalog = z.object({
  hubVersion: UntrustedLabel.nullable(),
  hubCommit: untrustedText(64).nullable(),
  nodeReleaseVersion: UntrustedLabel.nullable().optional(),
  nodeReleaseCommit: untrustedText(64).nullable().optional(),
  nodeReleaseTag: untrustedText(64).nullable().optional(),
  source: z.enum(["local", "github"]).optional(),
  targets: z.array(NodeUpdateTarget).max(16),
});
export type NodeUpdateCatalog = z.infer<typeof NodeUpdateCatalog>;

/**
 * Per-device policy (H-13): what happens to a call at each risk level. `autoWhenTainted`
 * lists the risk levels that stay `auto` even after the run has read untrusted content
 * (SEC-21). Empty by default, so taint always forces `ask` for anything above `read`.
 */
export const DevicePolicy = z.object({
  read: PolicyMode,
  write: PolicyMode,
  exec: PolicyMode,
  destructive: PolicyMode,
  autoWhenTainted: z.array(Risk).max(4).default([]),
  /**
   * *Auto* (H-13): a call that would ask goes to Boss (the approval model) first, which
   * runs it or asks the human with a reason. Absent means false: a person is asked directly.
   */
  judge: z.boolean().optional(),
});
export type DevicePolicy = z.infer<typeof DevicePolicy>;

/** A user who never chose a mode has Auto, the default Sarel approved (2026-10-08, 2026-12-16). */
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "auto";

export function approvalPolicy(mode: ApprovalMode): DevicePolicy {
  switch (mode) {
    case "paranoid":
      return defaultDevicePolicy();
    case "auto":
      return {
        read: "auto",
        write: "auto",
        exec: "auto",
        destructive: "ask",
        autoWhenTainted: [],
        judge: true,
      };
    case "yolo":
      return {
        read: "auto",
        write: "auto",
        exec: "auto",
        destructive: "auto",
        autoWhenTainted: ["write", "exec", "destructive"],
      };
  }
}

/** The mode a policy matches, or "custom" once it was changed risk by risk. */
export function policyMode(policy: DevicePolicy): ApprovalMode | "custom" {
  const same = (a: DevicePolicy, b: DevicePolicy) =>
    a.read === b.read &&
    a.write === b.write &&
    a.exec === b.exec &&
    a.destructive === b.destructive &&
    (a.judge ?? false) === (b.judge ?? false) &&
    [...a.autoWhenTainted].sort().join() ===
      [...b.autoWhenTainted].sort().join();
  return (
    ApprovalMode.options.find((m) => same(policy, approvalPolicy(m))) ??
    "custom"
  );
}

/** Secure default: only reads run unattended. Loosening it needs docs/security/decisions.md. */
export function defaultDevicePolicy(): DevicePolicy {
  return {
    read: "auto",
    write: "ask",
    exec: "ask",
    destructive: "ask",
    autoWhenTainted: [],
  };
}

/**
 * A named tool-safety preset a bot may carry (DA-08), offered in the bot editor. It is a
 * named `DevicePolicy` and acts only as a ceiling: `tighten` folds it onto each device
 * policy a run touches, so it can add an ask but never remove one the device's owner set
 * by hand (H-13). The wire names predate the mode names and are kept for compatibility:
 * *cautious* is Paranoid (asks a person before every write, command and destructive call);
 * *balanced* is Auto (Boss approves what would ask, and asks a person only with a reason);
 * *full access* is Yolo (adds no limit at all, leaving each device's own settings to decide).
 */
export const SafetyPreset = z.enum(["cautious", "balanced", "full_access"]);
export type SafetyPreset = z.infer<typeof SafetyPreset>;

const PRESET_MODE: Record<SafetyPreset, ApprovalMode> = {
  cautious: "paranoid",
  balanced: "auto",
  full_access: "yolo",
};

/** The approval mode a bot's tool-safety preset stands for (DA-08). */
export function safetyPresetMode(preset: SafetyPreset): ApprovalMode {
  return PRESET_MODE[preset];
}

/** The tool-safety preset that carries an approval mode (DA-08). */
export function modeSafetyPreset(mode: ApprovalMode): SafetyPreset {
  return mode === "paranoid"
    ? "cautious"
    : mode === "auto"
      ? "balanced"
      : "full_access";
}

export function safetyPresetPolicy(preset: SafetyPreset): DevicePolicy {
  return approvalPolicy(PRESET_MODE[preset]);
}

export const DeviceStatus = z.enum(["online", "offline"]);
export type DeviceStatus = z.infer<typeof DeviceStatus>;

export const Device = z.object({
  id: DeviceId,
  /** The device's owner. Only the owner and `sharedWith` users can target it. */
  userId: UserId,
  name: Name,
  /**
   * Original default name captured before the owner gave the device a custom name.
   * Preserved so the device's prompt handle stays stable and the user can reset to default.
   */
  defaultName: Name.optional(),
  kind: DeviceKind,
  /** Last report from the node. Absent for a paired device that never connected. */
  info: DeviceInfo.optional(),
  status: DeviceStatus,
  lastSeenAt: Timestamp.optional(),
  sharedWith: z.array(UserId).max(LIMITS.list).default([]),
  /** Populated only when viewed by an authorized share recipient (never leaks other sharees). */
  sharedAccess: DeviceShareAccess.optional(),
  policy: DevicePolicy.default(defaultDevicePolicy),
  /**
   * The device is for bots only (SB-05, T4.25): the owner works on it through bots, so a
   * command that asks for root on the host (`sudo`, `doas`, `pkexec`, `su`) runs there
   * without asking. Absent (the default): such a command asks a person, every time, in
   * every approval mode. Only the device's owner may set it, and only with a recent
   * sign-in.
   */
  botOnly: z.boolean().optional(),
  createdAt: Timestamp,
  revokedAt: Timestamp.optional(),
  /** The device key registered at pairing (PR-36). Absent for an M1 token-only device. */
  publicKey: Ed25519PublicKey.optional(),
  /** Serial of the certificate issued at pairing, so a re-pair is visible. */
  certSerial: CertSerial.optional(),
});
export type Device = z.infer<typeof Device>;

// ── Providers ───────────────────────────────────────────────────────────────────

export const ProviderKind = z.enum([
  "openai-compatible",
  "anthropic",
  "gemini",
  "mock",
]);
export type ProviderKind = z.infer<typeof ProviderKind>;

/**
 * A subscription a user can sign in with instead of an API key (H-17). Only providers that
 * openly allow third-party sign-in are listed (S-02): Grok (`xai`) and ChatGPT (`openai`).
 */
export const SubscriptionName = z.enum(["xai", "openai"]);
export type SubscriptionName = z.infer<typeof SubscriptionName>;

/**
 * A model provider. Secrets never appear here: `secretRef` is a vault reference that only
 * the Hub can resolve, and it is never sent to nodes, clients or the LLM.
 */
export const Provider = z.object({
  modelFilter: ModelFilter.optional(),
  id: ProviderId,
  /** The user who added it. Providers are private (D-06). */
  userId: UserId,
  /** Retired wire field: the Hub always returns "user" (D-06). */
  scope: z.enum(["hub", "user"]),
  kind: ProviderKind,
  name: Name,
  baseUrl: z.url({ protocol: /^https?$/ }).optional(),
  auth: z.enum(["api_key", "oauth", "none"]),
  secretRef: z.string().max(128).optional(),
  models: z.array(z.string().max(LIMITS.name)).max(1024).default([]),
  enabled: z.boolean(),
  createdAt: Timestamp,
  /**
   * The owner confirmed the base URL may be on their own network (H-16). Without it, a
   * name that later resolves to a private address is refused at test and run time.
   */
  privateHost: z.boolean().optional(),
  /**
   * Set for `auth: "oauth"`: the subscription it signed in with (H-17). Its tokens are
   * behind `secretRef`; requests go to that subscription's fixed endpoint, not `baseUrl`.
   */
  subscription: SubscriptionName.optional(),
  /**
   * Set on Vercel AI Gateway providers (`ai-gateway.vercel.sh`) to run in Token Pass
   * subscription mode (`true`: Token Pass featured models only & tracked under Subscriptions;
   * `false`: explicitly pay-as-you-go API mode; omitted: auto-detect on `provider.test`).
   */
  tokenPass: z.boolean().optional(),
});
export type Provider = z.infer<typeof Provider>;

export const ModelRef = z.object({
  providerId: ProviderId,
  model: z.string().min(1).max(LIMITS.name),
});
export type ModelRef = z.infer<typeof ModelRef>;

/**
 * DF-32: a CLI agent runtime the Hub can run a bot's brain on (`claude-code`, `codex`,
 * `acp:<agent>`). Which ids exist is the Hub's runtime registry's call, not the schema's.
 */
export const RuntimeId = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}(:[a-z0-9][a-z0-9._-]{0,63})?$/, "runtime id");
export type RuntimeId = z.infer<typeof RuntimeId>;

/**
 * DF-57: one login of a CLI harness. `default` is the harness's first account, the one in
 * `runtimes/<id>/home`; DF-58 adds the others.
 */
const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const BrainAccountId = z.string().regex(ACCOUNT_ID, "account id");
export type BrainAccountId = z.infer<typeof BrainAccountId>;

const RuntimeReasoning = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "reasoning level");

/**
 * DF-32: what thinks for a bot. `api` is the Hub's own loop over a provider (`model` and
 * `reasoningEffort` are its values, mirrored here); `harness` (DF-57, `docs/design/brains.md`)
 * hands each turn to a CLI agent runtime, with the runtime's own model and reasoning level
 * names. `runtime` is DF-32's name for `harness`: the Hub reads it as that harness brain and
 * never returns it. DF-60: it names its account like `harness` does; one without `accountId`
 * is refused, as no stored row lacks one since DF-57's and DF-60's migrations.
 */
export const BotBrain = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("api"),
    providerId: ProviderId.optional(),
    model: z.string().min(1).max(LIMITS.name).optional(),
    reasoning: ReasoningEffort.optional(),
  }),
  z.object({
    kind: z.literal("harness"),
    runtimeId: RuntimeId,
    accountId: BrainAccountId,
    model: z.string().min(1).max(LIMITS.name).optional(),
    reasoning: RuntimeReasoning.optional(),
  }),
  z.object({
    kind: z.literal("runtime"),
    runtimeId: RuntimeId,
    accountId: z
      .string({ error: "accountId: a runtime brain names its harness account" })
      .regex(ACCOUNT_ID, "account id"),
    model: z.string().min(1).max(LIMITS.name).optional(),
    reasoning: RuntimeReasoning.optional(),
  }),
]);
export type BotBrain = z.infer<typeof BotBrain>;
export type HarnessBrain = Extract<BotBrain, { kind: "harness" }>;

/** DF-57: a brain without the bot's model and reasoning choice: what `brain.list` names. */
export const BrainRef = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("harness"),
    runtimeId: RuntimeId,
    accountId: BrainAccountId,
  }),
  z.object({ kind: z.literal("api"), providerId: ProviderId }),
]);
export type BrainRef = z.infer<typeof BrainRef>;

/** DF-57: a DF-32 `runtime` brain read as the `harness` brain it names. */
export function normalizeBrain(brain: BotBrain): BotBrain {
  if (brain.kind !== "runtime") return brain;
  const { kind: _kind, ...rest } = brain;
  return { kind: "harness", ...rest };
}

/** DF-57: the brain's own id, as `BrainView.id`: `harness:<runtime>:<account>` or `api:<provider>`. */
export function brainId(brain: BotBrain | BrainRef): string | undefined {
  const b = brain.kind === "runtime" ? normalizeBrain(brain) : brain;
  if (b.kind === "harness") return `harness:${b.runtimeId}:${b.accountId}`;
  if (b.kind === "api" && b.providerId) return `api:${b.providerId}`;
  return undefined;
}

/**
 * A named model (DA-02): a reusable reference to one of a provider's models, plus the
 * sampling defaults many bots share. The provider row holds the base URL and the vault key
 * ref; a preset holds neither, so exporting or listing one can never carry a secret. A user
 * owns theirs; only the Hub owner may share one with the whole Hub (`scope: "hub"`).
 */
export const ModelPreset = z.object({
  id: ModelPresetId,
  userId: UserId,
  scope: z.enum(["hub", "user"]),
  name: Name,
  providerId: ProviderId,
  model: z.string().min(1).max(LIMITS.name),
  /** Sampling temperature, 0–2. Absent: the provider's own default. */
  temperature: z.number().min(0).max(2).optional(),
  /** Reasoning-token budget, where the provider supports one. Absent: none. */
  thinkingBudget: z.number().int().positive().max(100_000).optional(),
  createdAt: Timestamp,
});
export type ModelPreset = z.infer<typeof ModelPreset>;

// ── Bots ────────────────────────────────────────────────────────────────────────

/**
 * One host folder a `scoped` bot may reach (SB-02). `path` is an absolute path on `device`;
 * `ro` true mounts it read-only. The Hub refuses a path that is a system root or holds
 * credentials (SB-02) and the node re-checks after `realpath` (SB-04).
 */
export const SandboxPath = z.object({
  device: DeviceId,
  path: z.string().min(1).max(LIMITS.sandboxPath),
  ro: z.boolean(),
});
export type SandboxPath = z.infer<typeof SandboxPath>;

/**
 * The per-bot sandbox mode (SB-02, INV-26): `sandboxed` runs in the N-11 container with a
 * per-bot scratch dir, `scoped` adds chosen host folders (each `ro` or `rw`), and `host`
 * runs as the node's own user. The default is `sandboxed`, so a bot never runs on the host
 * unless the owner picked it. This is only the bot's own setting: a run's *effective* mode
 * is the most restrictive of it, the node's ceiling, and sharing (INV-26).
 */
export const BotSandbox = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("sandboxed") }),
  z.object({
    mode: z.literal("scoped"),
    paths: z.array(SandboxPath).max(LIMITS.list).default([]),
  }),
  z.object({ mode: z.literal("host") }),
]);
export type BotSandbox = z.infer<typeof BotSandbox>;

/**
 * The three sandbox modes, as the node's own ceiling names them (SB-04, SB-03b):
 * `sandboxed` (the container alone), `scoped` (the container plus the folders the bot
 * may use) and `host` (the node's own user). A node reports its ceiling in `node.hello`
 * with this vocabulary, so the Hub can cap a run before it is dispatched.
 */
export const SandboxMode = z.enum(["sandboxed", "scoped", "host"]);
export type SandboxMode = z.infer<typeof SandboxMode>;

/**
 * Where a `scoped` run's mounted folders land in the container (SB-04, SB-09): one per
 * folder, in the order the Hub sent them — `/mnt/1`, `/mnt/2`, … The node mounts them
 * there and the run prompt names them, so both sides share this one rule.
 */
export const SANDBOX_MOUNT_ROOT = "/mnt";

export function sandboxMountTarget(index: number): string {
  return `${SANDBOX_MOUNT_ROOT}/${index + 1}`;
}

/**
 * Why a `scoped` folder is refused, or `null` if it may be mounted (SB-02). Refused: a
 * relative path or one with `.`/`..` segments, `/`, a home folder or a parent of one, and
 * anything that is, contains or sits inside `~/.ssh`, `/etc`, the Docker socket (`/run`,
 * `/var/run`, `~/.docker`), Docker's or Podman's own data (where the Hub's volume lives), the
 * kernel's views (`/proc`, whose `<pid>/root` re-roots any path, `/sys`, `/dev`), the node's
 * config and state dir (it holds the Hub token) or the Hub's data dir. macOS keeps `/etc`
 * and `/var` under `/private`, and `realpath` returns that spelling, so those count too.
 * `home` is the device's own report (untrusted, so it only ever refuses more);
 * `/home/<user>`, `/Users/<user>`, `/root` and macOS's `/var/root` count as homes whatever
 * it says. Compared case-insensitively, since macOS's file system is. Lexical only: the
 * node re-checks after `realpath` (SB-04).
 * The reason names the rule, never the path.
 */
export function sandboxPathRefusal(
  path: string,
  ctx: {
    home?: string | undefined;
    nodeHome?: string | undefined;
    hubDataDir?: string | undefined;
  } = {},
): string | null {
  if (!path.startsWith("/") || hasControlChars(path)) {
    return "a folder must be an absolute path";
  }
  const parts = (p: string) => p.toLowerCase().split("/").filter(Boolean);
  const p = parts(path);
  if (p.some((s) => s === "." || s === "..")) {
    return "a folder may not have . or .. in it";
  }
  if (p.length === 0) return "not the root folder";
  if (p.includes(".ssh")) return "not inside a .ssh folder";
  const within = (a: string[], b: string[]) =>
    a.length <= b.length && a.every((s, i) => s === b[i]);
  const { homes, denied } = protectedFolders(p, ctx, parts);
  if (homes.some((h) => within(p, h))) {
    return "not a home folder or a folder above one";
  }
  return denied.find(([d]) => within(p, d) || within(d, p))?.[1] ?? null;
}

type ProtectedContext = {
  home?: string | undefined;
  nodeHome?: string | undefined;
  hubDataDir?: string | undefined;
};

/** SB-02's one list of protected folders; `p` is the path under test, whose own `/home/<user>` counts as a home. */
function protectedFolders(
  p: string[],
  ctx: ProtectedContext,
  parts: (path: string) => string[],
): { homes: string[][]; denied: [string[], string][] } {
  const lower = p.map((s) => s.toLowerCase());
  const homes = [
    ...(ctx.home?.startsWith("/") ? [parts(ctx.home)] : []),
    ...(lower[0] === "home" || lower[0] === "users" ? [p.slice(0, 2)] : []),
    ["root"],
    ["var", "root"],
    ["private", "var", "root"],
  ].filter((h) => h.length > 0);
  const denied: [string[], string][] = [
    [["etc"], "not the system config folder"],
    [["private", "etc"], "not the system config folder"],
    [["proc"], "not a kernel folder"],
    [["sys"], "not a kernel folder"],
    [["dev"], "not a kernel folder"],
    [["run"], "not near the Docker socket"],
    [["var", "run"], "not near the Docker socket"],
    [["private", "var", "run"], "not near the Docker socket"],
    [["var", "lib", "docker"], "not Docker's data"],
    [["var", "snap", "docker"], "not Docker's data"],
    [["var", "lib", "containers"], "not the container engine's data"],
    ...homes.flatMap((h): [string[], string][] => [
      [[...h, ".ssh"], "not inside a .ssh folder"],
      [[...h, ".docker"], "not near the Docker socket"],
      [[...h, ".local", "share", "docker"], "not Docker's data"],
      [
        [...h, ".local", "share", "containers"],
        "not the container engine's data",
      ],
      [[...h, ".config", "bokybot-node"], "not the node's config folder"],
    ]),
  ];
  if (ctx.nodeHome?.startsWith("/")) {
    denied.push([parts(ctx.nodeHome), "not the node's config folder"]);
  }
  if (ctx.hubDataDir?.startsWith("/")) {
    denied.push([parts(ctx.hubDataDir), "not the Hub's data folder"]);
  }
  return { homes, denied };
}

/**
 * DF-34: why an absolute path lies inside a folder SB-02 protects (any `.ssh`, `/etc`, Docker's
 * data, the Hub's data dir, …), or `null`. Unlike `sandboxPathRefusal`, a folder merely above
 * one (`/var/lib`, a home) is not refused. Lexical: callers pass the realpath too.
 */
export function sandboxProtectedRefusal(
  path: string,
  ctx: ProtectedContext = {},
): string | null {
  if (!path.startsWith("/") || hasControlChars(path)) {
    return "a folder must be an absolute path";
  }
  const parts = (p: string) => p.toLowerCase().split("/").filter(Boolean);
  const p = parts(path);
  if (p.includes(".ssh")) return "not inside a .ssh folder";
  const { denied } = protectedFolders(p, ctx, parts);
  return (
    denied.find(
      ([d]) => d.length <= p.length && d.every((s, i) => s === p[i]),
    )?.[1] ?? null
  );
}

/** DF-34: SB-02's protected folders as absolute paths, for a runtime sandbox's deny-read list. */
export function sandboxProtectedFolders(ctx: ProtectedContext = {}): string[] {
  const parts = (p: string) => p.split("/").filter(Boolean);
  return [
    ...new Set(
      protectedFolders([], ctx, parts).denied.map(([d]) => `/${d.join("/")}`),
    ),
  ];
}

export const Bot = z.object({
  id: BotId,
  /** Creator. Personal bots are only visible to them. */
  userId: UserId,
  name: Name,
  /** A preset avatar key, as `BotFields.avatar` accepted it, including the pixel builder's `preset:px1-<base36>`. V1 has no uploads; never a URL. */
  avatar: z.string().max(LIMITS.name),
  instructions: z.string().max(LIMITS.instructions),
  /** OB-41: the bot's voice and tone, appended after its instructions. */
  personality: z.string().max(LIMITS.personality).optional(),
  model: ModelRef.optional(),
  /** A named model (DA-02) to run on instead of `model`; resolved for the bot owner. */
  modelPresetId: ModelPresetId.optional(),
  /** D-09: absent inherits the Hub default; `none` turns reasoning off where the model allows. */
  reasoningEffort: ReasoningEffort.optional(),
  /** DF-32: absent reads as `api` with `model` and `reasoningEffort`. */
  brain: BotBrain.optional(),
  /** OB-41: the brain a run moves to when the main brain is unavailable (failover lands in OB-43). */
  backupBrain: BotBrain.optional(),
  /** Whether background tasks spawned by/for this bot may pick bigger or unknown models on its brain without asking approval. */
  allowSubtaskModels: z.boolean().optional(),
  /** Whether background tasks spawned by/for this bot may route to other accessible brains without asking approval. */
  allowOtherBrains: z.boolean().optional(),
  capabilities: CapabilitySelections.optional(),
  /** Enabled tool names. The bot can call nothing else. */
  tools: z.array(ToolName).max(LIMITS.list).default([]),
  /** Enabled skill names. */
  skills: z.array(z.string().max(64)).max(LIMITS.list).default([]),
  /**
   * Devices the bot may target, intersected with what the chatting user can access.
   * `"all"` means "every device the user can access", never more.
   */
  allowedDevices: z.union([
    z.literal("all"),
    z.array(DeviceId).max(LIMITS.list),
  ]),
  /** GitHub / Forgejo repositories accessible to this bot. */
  repos: z.array(BotRepoAccess).max(LIMITS.list).optional(),
  visibility: z.enum(["personal", "shared"]).default("personal"),
  /** D-06: explicit grants; redacted for members. Visibility alone grants nothing. */
  sharedWith: z.array(UserId).max(LIMITS.list).optional(),
  /**
   * Which of the owner's own devices the people a shared bot is shared with inherit through
   * it, always inside the bot's sandbox (never `host`). Absent or `null`: every owner-owned
   * device in `allowedDevices`; `[]`: none. Inherited devices are reachable only inside this
   * bot's runs, never listed or attachable elsewhere. On a recipient's view it holds the
   * resolved device ids the bot can reach for them.
   */
  sharedDevices: z.array(DeviceId).max(LIMITS.list).nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  archivedAt: Timestamp.optional(),
  /**
   * On a shared bot: since when its owner may read the conversations other users hold with
   * it (H-20, decisions.md 2026-10-09). Absent: they can't. Everyone who chats with the bot
   * sees it, and nothing from before this moment is ever readable.
   */
  ownerReadSince: Timestamp.optional(),
  /**
   * On a shared bot: one memory for everyone who uses it (H-20, decisions.md 2026-10-10).
   * Its notes and recalled conversations are everyone's, each marked with who said it.
   * Absent: each user's memory of the bot stays their own.
   */
  sharedMemory: z.literal(true).optional(),
  /**
   * The tool-safety preset in force for this bot (DA-08): a named ceiling on what its runs
   * may do unasked, applied on top of each device's own policy by tightening only (`tighten`,
   * H-13). Absent: the device's policy alone, no ceiling. Shown in the bot editor.
   */
  safetyPreset: SafetyPreset.optional(),
  /**
   * The bot's sandbox mode (SB-02, INV-26). Defaults to `sandboxed`: a bot never reaches the
   * host unless the owner chose it. Widening it is validated on `bot.update` (SB-02).
   */
  sandbox: BotSandbox.default(() => ({ mode: "sandboxed" as const })),
  /**
   * The bot existed before sandbox modes and was moved to `sandboxed` by the migration
   * (SB-02), not by its owner. The bot editor flags it once so the owner picks a mode
   * (SB-08); any `sandbox` the owner saves clears it.
   */
  sandboxMigrated: z.literal(true).optional(),
  /**
   * Deprecated (OB-96, 2026-11-27): model trust is gone and the Hub never sets this. Kept so
   * an older client still parses a bot.
   */
  untrustedModelAck: z.string().max(LIMITS.name).optional(),
  /**
   * The owner's primary bot, Boss (D-03): set by the Hub (starter bots, or the migration that
   * replaced matching the name "Boss"), never by a client. Each user has at most one; it can be
   * renamed and re-avatared but not deleted. Its name is display only: code looks for this flag.
   */
  primary: z.literal(true).optional(),
  /** Optional per-bot proactive follow-up and autonomous check-in configuration. */
  proactive: BotProactive.optional(),
});
export type Bot = z.infer<typeof Bot>;

// ── Security and Approvals ─────────────────────────────────────────────────────

/**
 * Security and Approvals (decisions.md 2026-12-16): the approval mode one user chose for one
 * of their bots on one device. It applies only while the bot has full system access
 * (`sandbox.mode === "host"`); scoped-folder and sandboxed bots always run in Yolo. Without
 * an override the bot follows the user's default mode.
 */
export const BotDeviceApprovalOverride = z.object({
  botId: BotId,
  deviceId: DeviceId,
  mode: ApprovalMode,
  updatedAt: Timestamp,
});
export type BotDeviceApprovalOverride = z.infer<
  typeof BotDeviceApprovalOverride
>;

/** A bot as Security and Approvals lists it: enough to draw a row, nothing more. */
export const ApprovalSettingsBot = z.object({
  id: BotId,
  name: Name,
  avatar: Avatar,
  sandboxMode: SandboxMode,
  allowedDevices: z.union([
    z.literal("all"),
    z.array(DeviceId).max(LIMITS.list),
  ]),
  primary: z.literal(true).optional(),
});
export type ApprovalSettingsBot = z.infer<typeof ApprovalSettingsBot>;

/** A device as Security and Approvals lists it. */
export const ApprovalSettingsDevice = z.object({
  id: DeviceId,
  name: Name,
  status: DeviceStatus,
  /** Present when this device is shared with the viewer by another Hub user. */
  sharedAccess: DeviceShareAccess.optional(),
});
export type ApprovalSettingsDevice = z.infer<typeof ApprovalSettingsDevice>;

/**
 * The effective approval mode of one call (decisions.md 2026-12-16), as the Hub resolves it
 * for the run's own user: a bot that isn't on full system access (`sandboxed`, `scoped`)
 * is always Yolo; a full-access bot uses its (bot, device) override, else the user's
 * default, else Auto.
 */
export function effectiveApprovalMode(input: {
  sandboxMode: SandboxMode | undefined;
  override?: ApprovalMode | null | undefined;
  defaultMode?: ApprovalMode | null | undefined;
}): ApprovalMode {
  if ((input.sandboxMode ?? "sandboxed") !== "host") return "yolo";
  return input.override ?? input.defaultMode ?? DEFAULT_APPROVAL_MODE;
}

// ── Attachments ────────────────────────────────────────────────────────────────

/**
 * A media type the Hub accepts as an attachment (U-23). Raster only: an SVG can carry
 * script, so it is not on the list however it arrives.
 *
 * OB-31: a file a bot sends is any type. Its bytes pick the label: a known image, sound or
 * video keeps its own, a PDF or zip is named, and everything else (HTML, SVG and text
 * included) is `application/octet-stream`. Only the media types are ever shown inline; a
 * file is always a download.
 *
 * OB-47: a file a person uploads is labelled by its bytes too. Valid UTF-8 text and a JSON
 * object or array are `application/octet-stream` on the wire: the Hub keeps the finer kind
 * internally and still feeds them to the model as fenced text, so an uploaded SVG stays text
 * rather than becoming an image, and an old client never meets an enum value it cannot parse.
 */
export const AttachmentMediaType = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "audio/aac",
  "video/mp4",
  "video/webm",
  "application/pdf",
  "application/zip",
  "application/octet-stream",
]);
export type AttachmentMediaType = z.infer<typeof AttachmentMediaType>;

/** Most attachments one message, tool result or upload may carry. */
export const MAX_ATTACHMENTS = 8;

/**
 * An image a tool produced, carried as a typed reference (U-23): the Hub holds the bytes and
 * the client fetches them by id, so a screenshot is never base64 inside tool text. The name
 * is the node's own file name and therefore untrusted.
 */
export const Attachment = z.object({
  id: AttachmentId,
  mediaType: AttachmentMediaType,
  /**
   * The bytes the Hub holds for it: at most `LIMITS.attachmentBytes` for an image a tool
   * made, `LIMITS.fileBytes` for a file a bot sent (OB-31).
   */
  size: z.number().int().positive().max(LIMITS.fileBytes),
  name: UntrustedLabel.optional(),
});
export type Attachment = z.infer<typeof Attachment>;

/** The attachments on a message, a tool result or a tool call. */
export const Attachments = z.array(Attachment).max(MAX_ATTACHMENTS);

// ── Conversations and messages ──────────────────────────────────────────────────

/** The most bots one group conversation may hold (H-51). */
export const MAX_GROUP_BOTS = 8;

/** OB-61: days a new topical chat lives with no activity before it is archived. */
export const DEFAULT_TOPIC_EXPIRY_DAYS = 7;

export const Conversation = z.object({
  id: ConversationId,
  userId: UserId,
  /** The lead bot: the one that answers unless the turn is handed off (H-51). */
  botId: BotId,
  title: z.string().max(LIMITS.name),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  archivedAt: Timestamp.optional(),
  /**
   * H-51: every bot that may take a turn in this conversation, the lead (`botId`) first. A
   * one-bot conversation may omit it; a group always lists the lead first. Only bots the
   * conversation's user can see may be named.
   */
  participantBotIds: z.array(BotId).min(1).max(MAX_GROUP_BOTS).optional(),
  /**
   * OB-61: `main` is the user's one continuous chat with a bot (created on first use, never
   * expiring); `topic` is a one-off chat that expires when idle. Absent reads as `topic`,
   * so every conversation written before OB-61 is a topical chat. A group is always topical.
   */
  kind: z.enum(["main", "topic"]).optional(),
  /**
   * OB-61: a topic's idle days before the Hub deletes it. `null` never expires. Absent reads
   * as the default (`DEFAULT_TOPIC_EXPIRY_DAYS`); a main chat has none.
   */
  expiryDays: z.number().int().positive().max(3650).nullable().optional(),
  /**
   * External Bot Bridge: this conversation is the dedicated thread between one external app
   * and `botId`. Read from the Hub's own link, never from a client. Absent for every other
   * conversation, so clients that don't know the bridge see an ordinary topical chat.
   */
  externalApp: ConversationExternalApp.optional(),
});
export type Conversation = z.infer<typeof Conversation>;

export const MessageRole = z.enum(["user", "assistant", "system"]);
export type MessageRole = z.infer<typeof MessageRole>;

/**
 * DF-15: the bot that asked another bot to produce a reply in this chat. Present on the
 * target's answer, so the user sees where the request came from.
 */
export const MessageRequester = z.object({
  botId: BotId,
  name: z.string().min(1).max(LIMITS.name),
});
export type MessageRequester = z.infer<typeof MessageRequester>;

/**
 * OB-62: a line in the transcript where something about the bot's context changed. A
 * `restart` line is where the bot starts fresh: the Hub stores it as a message-shaped row so
 * the transcript keeps it across reloads, but it is never model input, never counts toward
 * the history limit and is not matched by the history tools. A `brain` line is informational
 * (the hand-over still carries the conversation across a brain switch). `label` is the Hub's
 * own display text ("Boss restarted", "Boss now uses gpt-6-luna:high"), never a value from
 * another user; clients render it as text.
 */
export const MessageBoundary = z.object({
  kind: z.enum(["restart", "brain"]),
  label: z.string().min(1).max(200).optional(),
  /** Optional emphasis for inline status notices (for example quota exhaustion or backup failover). */
  tone: z.enum(["info", "warn"]).optional(),
});
export type MessageBoundary = z.infer<typeof MessageBoundary>;

/**
 * A chat message. Only user input and the **final** assistant answer are messages;
 * reasoning, tool calls and progress are `TraceStep`s (PLAN §3).
 */
/**
 * BE-01: one email message's authentication as AgentMail computed it when the mail was
 * received (SPF, DKIM and DMARC verdicts in the `Authentication-Results` vocabulary).
 * `verified` is the Hub's own decision, not the service's: the sender's address was one of
 * the owner's verified addresses and DMARC passed with an aligned SPF or DKIM pass.
 */
export const EmailAuthVerdict = z.enum([
  "pass",
  "fail",
  "none",
  "neutral",
  "softfail",
  "temperror",
  "permerror",
]);
export type EmailAuthVerdict = z.infer<typeof EmailAuthVerdict>;

export const MessageEmail = z.object({
  /** The sender as the message showed it, cleaned; never used for the decision. */
  from: z.string().min(1).max(320),
  subject: z.string().max(300).optional(),
  /** True only for an owner's verified address that passed DMARC with an aligned pass. */
  verified: z.boolean(),
  spf: EmailAuthVerdict.optional(),
  dkim: EmailAuthVerdict.optional(),
  dmarc: EmailAuthVerdict.optional(),
});
export type MessageEmail = z.infer<typeof MessageEmail>;

/** Compact, non-recursive excerpt built by the Hub from a visible message. */
export const MAX_REPLY_TEXT = 240;
export const MessageReply = z.object({
  messageId: MessageId,
  role: MessageRole,
  text: z.string().max(MAX_REPLY_TEXT),
  hasAttachments: z.boolean().optional(),
});
export type MessageReply = z.infer<typeof MessageReply>;

export const Message = z.object({
  replyToMessageId: MessageId.optional(),
  replyTo: MessageReply.optional(),
  id: MessageId,
  /** Echoed on live user-message events to reconcile optimistic sends before the RPC ack. */
  clientMessageId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .optional(),
  userId: UserId,
  conversationId: ConversationId,
  role: MessageRole,
  /** Markdown. Rendered sanitized; never as raw HTML (SEC-11). */
  text: z.string().max(LIMITS.messageText),
  /** False while an assistant answer is still streaming; true once it's complete. */
  final: z.boolean(),
  /** For assistant messages: the run that produced it (opens the trace). */
  runId: RunId.optional(),
  /** For user messages: the device the user sent it from (the default tool target). */
  deviceId: DeviceId.optional(),
  /**
   * Images the answer refers to (U-23): the ids of attachments a tool in its run produced.
   * The bytes stay on the Hub; a client fetches them by id.
   */
  attachments: Attachments.optional(),
  /**
   * Direct one-tap Open Desktop links for desktop boxes started or opened during the run
   * (also carried onto delivered background task completion reports).
   */
  desktops: MessageDesktops.optional(),
  /** DF-15: another bot asked for this answer, in this chat. */
  requestedBy: MessageRequester.optional(),
  /**
   * BE-01: the mail this message came from, when a bot's inbox woke the bot. It carries
   * the sender, the Hub's verified/unverified decision and the service's verdicts, so the
   * topic shows a small "verified sender ✓" or "unverified sender" chip. A stranger's mail
   * is a `system` message (fenced for the model and tainting the run), and this field is
   * what makes it visible in the transcript.
   */
  email: MessageEmail.optional(),
  /**
   * OB-62: a divider, not something anyone said. A row with this field has an empty `text`,
   * `final: true` and role `system`, and every path that builds model input skips it.
   */
  boundary: MessageBoundary.optional(),
  /**
   * OB-63: a user's message the Hub accepted while a run was going in the conversation and
   * no run has taken yet. It is stored like any other message; the flag is event-only (the
   * waiting list is in memory), so a `message.updated` without it says the run took it.
   */
  waiting: z.literal(true).optional(),
  createdAt: Timestamp,
});
export type Message = z.infer<typeof Message>;

// ── Runs and traces ─────────────────────────────────────────────────────────────

export const RunStatus = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatus>;
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
];

export const Run = z.object({
  id: RunId,
  userId: UserId,
  conversationId: ConversationId,
  botId: BotId,
  /**
   * The message that started it: the user's, or for a routine run the routine's prompt,
   * posted to the conversation as the user's words (H-30).
   */
  triggerMessageId: MessageId.optional(),
  status: RunStatus,
  model: ModelRef.optional(),
  /**
   * The brain that actually answered this run (both API and harness runs, including Backup
   * Brain failover). Mirrors `model` for API runs and records `runtimeId`, `accountId`,
   * requested `model`, and effective `reasoning` for harness runs.
   */
  brain: BotBrain.optional(),
  /**
   * Concrete upstream model ID reported by the provider or harness runtime that actually
   * answered this run (for example, the routed model behind `openrouter/auto`, a dated
   * snapshot, or the executed model in Antigravity's transcript).
   */
  resolvedModel: z.string().min(1).max(LIMITS.name).optional(),
  /**
   * True when `resolvedModel` indicates a genuine unexpected upstream substitution compared
   * to the requested model (not a benign alias, provider prefix, dated snapshot, or effort
   * suffix).
   */
  modelMismatch: z.boolean().optional(),
  /**
   * What started it. A routine run never gets an `ask` approved (SEC-33); a delegated run
   * asks wherever the run that delegated it would (H-41). BE-01: an `email` run is started
   * by mail to a bot's own address; it is unattended (writes ask in its topic, never run
   * unasked) and can't change the owner's bots or settings.
   */
  trigger: z
    .enum([
      "user",
      "routine",
      "delegation",
      "order",
      "email",
      "task",
      "proactive",
    ])
    .default("user"),
  /** For delegated, subagent and ordered runs: the run that started this one. */
  parentRunId: RunId.optional(),
  /** For routine runs: the routine that started it (H-30). */
  routineId: RoutineId.optional(),
  /** The device the user was chatting from, taken from their connection. */
  originDeviceId: DeviceId.optional(),
  /** True once the run has read untrusted content (SEC-21). Never goes back to false. */
  tainted: z.boolean().default(false),
  /** What tainted it. Shown on approval cards. */
  taintSources: z.array(TrustSource).max(16).default([]),
  usage: Usage.optional(),
  /**
   * DF-12: the effort the answering model ran at, as the provider reported it, else as the
   * Hub sent it. Absent: none was sent, so the provider's own default applied.
   */
  reasoningEffort: ReasoningEffort.optional(),
  error: ErrorInfo.optional(),
  /**
   * DF-38: a queued run waits for its runtime's usage limit to reset at `until`, instead of
   * failing. Cleared once it runs.
   */
  waiting: z.object({ runtimeId: RuntimeId, until: Timestamp }).optional(),
  startedAt: Timestamp,
  finishedAt: Timestamp.optional(),
});
export type Run = z.infer<typeof Run>;

export const ToolResultStatus = z.enum([
  "ok",
  "error",
  "cancelled",
  "timeout",
  "denied",
]);
export type ToolResultStatus = z.infer<typeof ToolResultStatus>;

const traceStepBase = {
  id: TraceStepId,
  userId: UserId,
  runId: RunId,
  conversationId: ConversationId,
  /** Position within the run, from 0. */
  index: z.number().int().nonnegative(),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
  usage: Usage.optional(),
};

export const ReasoningStep = z.object({
  ...traceStepBase,
  kind: z.literal("reasoning"),
  text: z.string().max(LIMITS.traceText),
});

export const ToolCallStep = z.object({
  ...traceStepBase,
  kind: z.literal("tool_call"),
  callId: ToolCallId,
  tool: ToolName,
  args: z.record(z.string(), z.unknown()),
  /** The device the call was routed to. Absent for Hub-side tools (web_fetch...). */
  deviceId: DeviceId.optional(),
  risk: Risk,
  /** DF-32: the runtime that ran the call itself (Bash, Edit...), not the Hub. */
  runtime: RuntimeId.optional(),
});

export const ToolResultStep = z.object({
  ...traceStepBase,
  kind: z.literal("tool_result"),
  callId: ToolCallId,
  deviceId: DeviceId.optional(),
  status: ToolResultStatus,
  output: z.string().max(LIMITS.toolOutput),
  /** True if `output` was cut to fit. The full output stays on the Hub. */
  truncated: z.boolean().default(false),
  exitCode: z.number().int().optional(),
  error: ErrorInfo.optional(),
  /** Defaults to untrusted: content is untrusted unless something says otherwise. */
  trust: Trust.default("untrusted"),
  source: TrustSource.optional(),
  /**
   * Images this result carries (U-23), as references: the Hub holds the bytes and a client
   * fetches them by id. The output text stays text either way — no base64 is lifted out of it.
   */
  attachments: Attachments.optional(),
});

export const NoteStep = z.object({
  ...traceStepBase,
  kind: z.literal("note"),
  level: z.enum(["info", "warn", "error"]),
  text: z.string().max(LIMITS.traceText),
});

export const TraceStep = z.discriminatedUnion("kind", [
  ReasoningStep,
  ToolCallStep,
  ToolResultStep,
  NoteStep,
]);
export type TraceStep = z.infer<typeof TraceStep>;
export type TraceStepKind = TraceStep["kind"];

// ── Approvals ───────────────────────────────────────────────────────────────────

/**
 * RD-06: `"self_entry"` is the vault card's third answer (RD-06) — the person will type
 * the card themselves, so nothing is filled and nothing is approved. It settles the
 * approval like any other decision, widens no policy, and is only accepted by
 * `approval.respond` for a `vault_fill_card` approval.
 */
export const ApprovalStatus = z.enum([
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
  "self_entry",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

/**
 * "always_device" means: from now on, auto-approve this risk level on this device (H-13).
 * "screen_session" (RA-25) approves GUI control for 10 minutes for one bot, device and
 * conversation: a screenshot-click-type sequence asks once. Only a GUI-tool approval
 * accepts it, and never for a routine.
 * "permanent" and "task" are for JIT bot permission grants (`Approval.permissionGrant`):
 * "permanent" persists the grant onto the bot's saved config; "task" grants it only for
 * the current background task (or current direct-chat reply/run when outside a task).
 */
export const ApprovalScope = z.enum([
  "once",
  "always_device",
  "screen_session",
  "permanent",
  "task",
]);
export type ApprovalScope = z.infer<typeof ApprovalScope>;

const PermissionGrantBase = {
  botId: BotId,
  botName: Name,
  /** Present when raised inside a background task thread; absent in direct chat. */
  taskId: TaskId.optional(),
  /** Model-supplied rationale, cleaned/scrubbed by Hub; rendered strictly as text (INV-21). */
  justification: z.string().max(300).optional(),
};

/**
 * Just-In-Time (JIT) permission request payload carried on `Approval.permissionGrant`.
 * When present, `Approval.deviceId` is always left unset so older clients never offer
 * `"always_device"`; the verified target lives inside this discriminated union.
 */
export const BotPermissionGrant = z.discriminatedUnion("kind", [
  z.object({
    ...PermissionGrantBase,
    kind: z.literal("device"),
    deviceId: DeviceId,
    deviceName: Name,
    /** Present when raised automatically by a targetable device tool call. */
    forTool: ToolName.optional(),
    deviceOnline: z.boolean().optional(),
  }),
  z.object({
    ...PermissionGrantBase,
    kind: z.literal("tool"),
    tool: ToolName,
    /** Hub-authored 1-line tool description from catalogue (never model text). */
    toolSummary: z.string().max(240).optional(),
  }),
  z.object({
    ...PermissionGrantBase,
    kind: z.literal("repo"),
    accountId: GitAccountId,
    provider: GitProviderKind,
    baseUrl: z.string().min(1).max(2048),
    owner: GitRepoSegment,
    name: GitRepoSegment,
    defaultBranch: z.string().min(1).max(128).optional(),
    permission: BotRepoPermission,
    previousPermission: BotRepoPermission.optional(),
  }),
]);
export type BotPermissionGrant = z.infer<typeof BotPermissionGrant>;

export const Approval = z.object({
  id: ApprovalId,
  /** The user whose run asks. Unless `deciderId` is set, also the one who decides. */
  userId: UserId,
  /**
   * Who decides when it isn't `userId`: for a call on a device shared with the run's user,
   * the device's owner (OQ-01). The approval's events go to this user, and only they can
   * answer it.
   */
  deciderId: UserId.optional(),
  runId: RunId,
  conversationId: ConversationId,
  callId: ToolCallId,
  deviceId: DeviceId.optional(),
  tool: ToolName,
  risk: Risk,
  /** Hub-written, human-readable summary of the action, e.g. "Run `rm -rf build/` on VM". */
  summary: z.string().max(2000),
  /** The arguments as the user will see them. Same values the node receives. */
  args: z.record(z.string(), z.unknown()),
  /**
   * `hashArgs(args)`. `approval.respond` must echo it, so a decision only ever applies to
   * the exact arguments that were shown.
   */
  argsHash: ArgsHash,
  /** Why it needs approval, e.g. "policy" or "tainted". */
  reason: z.enum(["policy", "tainted"]),
  /**
   * True when the call asks for root on the host (SB-05, T4.25): a `sudo`, `doas`, `pkexec`
   * or `su` in a run that reaches the device's own user. Such a call is approved one at a
   * time: it never becomes an "always".
   */
  privileged: z.literal(true).optional(),
  /**
   * *Auto* mode: Boss reviewed this call and thinks it should be denied, or could not review
   * a high-impact call. Plain English, shown prominently above Deny / Allow. Absent when a
   * person is asked directly (Paranoid) or Boss raised no concern.
   */
  bossReason: z.string().max(1000).optional(),
  /**
   * For `reason: "tainted"`, what tainted the run, so the card can say "the bot read a web
   * page" (PR-24). A copy of the run's `taintSources` when the approval was raised.
   */
  taintSources: z.array(TrustSource).max(16).optional(),
  /**
   * Present on JIT bot permission approval cards. When set, `deviceId` is always left unset.
   */
  permissionGrant: BotPermissionGrant.optional(),
  status: ApprovalStatus,
  decidedBy: UserId.optional(),
  decidedAt: Timestamp.optional(),
  scope: ApprovalScope.optional(),
  /** True if the decision was confirmed with a passkey or biometric (SEC-30). */
  userVerified: z.boolean().optional(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type Approval = z.infer<typeof Approval>;

/**
 * One audit-log row, as a client sees it (H-14, INV-20). Deliberately without the
 * arguments, the approver, and the free-form `detail`: the audit log records what happened,
 * and `argsHash` identifies the arguments without revealing them.
 */
/** The short text an audit row carries: its kind, a decision, a status. */
export const AuditText = z.string().min(1).max(64);
export const AuditEntry = z.object({
  id: z.number().int().positive(),
  ts: Timestamp,
  kind: AuditText,
  botId: BotId.optional(),
  runId: RunId.optional(),
  callId: ToolCallId.optional(),
  deviceId: DeviceId.optional(),
  tool: ToolName.optional(),
  argsHash: ArgsHash.optional(),
  approvalId: ApprovalId.optional(),
  decision: AuditText.optional(),
  status: AuditText.optional(),
  closedAt: Timestamp.optional(),
  /**
   * One readable line about the row (SB-07): what happened, in words, for the owner who
   * reads the log. The Hub writes it, so it never carries an argument or a secret.
   */
  summary: z.string().min(1).max(240).optional(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

// ── Learned skills ──────────────────────────────────────────────────────────────

/** A skill's name, as the agentskills.io format allows it: lowercase words joined by `-`. */
export const SkillName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/**
 * What the automated injection review of an auto-generated skill found (SEC-42): the names
 * of the rules the text matched, never the text. A finding is what the owner should look at;
 * it never installs or drops a draft on its own (INV-14).
 */
export const SkillReviewFindings = z.array(z.string().min(1).max(120)).max(16);

/**
 * A SKILL.md the learning loop wrote after a successful run (H-42): a new skill, or a
 * refinement of a learned one the run used. Nothing is installed until its user approves it
 * (INV-14). The content is model output about a run that may have read untrusted text:
 * render it as text, never as markup.
 */
export const SkillProposal = z.object({
  id: SkillProposalId,
  userId: UserId,
  botId: BotId,
  runId: RunId,
  kind: z.enum(["new", "refine"]),
  name: SkillName,
  description: z.string().max(1024),
  /** The whole proposed SKILL.md. */
  content: z.string().max(32 * 1024),
  /** sha256 (hex) of `content`; `skill.approveProposal` must echo it. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  /** For a refinement: a line diff from the installed SKILL.md. */
  diff: z
    .string()
    .max(64 * 1024)
    .optional(),
  /** The run had read untrusted content: the proposal may carry injected instructions. */
  tainted: z.boolean(),
  taintSources: z.array(TrustSource).max(16).default([]),
  /** The injection review's findings (SEC-42); absent when the draft reads clean. */
  reviewFindings: SkillReviewFindings.optional(),
  createdAt: Timestamp,
});
export type SkillProposal = z.infer<typeof SkillProposal>;

/**
 * A memory write waiting for its user's decision (SEC-25, INV-14): a `memory_update` from a
 * run that had read untrusted content, a run nobody was watching (a routine's), or any run
 * while the Hub's write approval is on. Nothing is saved until the user approves it, and
 * nothing is dropped unless they reject it. A replace or remove names the note it targets as
 * it was when staged; approving it is refused if that note has changed or gone since.
 */
export const PendingMemoryWrite = z.object({
  id: MemoryWriteId,
  /** The bot whose run asked for the write. */
  botId: BotId,
  /** The run, when there was one. */
  runId: RunId.optional(),
  /** `user` is USER.md (every bot), `bot` the bot's MEMORY.md. */
  target: z.enum(["user", "bot"]),
  action: z.enum(["add", "replace", "remove"]),
  /** The note to save (add, replace). Model output: render it as text. */
  text: z.string().max(512).optional(),
  /** The note a replace or remove targets, as it was when staged. */
  current: z.string().max(512).optional(),
  /** Why it waits: the run was tainted, unattended, or write approval is on. */
  reason: z.enum(["tainted", "unattended", "approval"]),
  /** What had tainted the run, if anything. */
  taintSources: z.array(TrustSource).max(16).default([]),
  createdAt: Timestamp,
});
export type PendingMemoryWrite = z.infer<typeof PendingMemoryWrite>;

/**
 * A skill the curator (K-03) proposes to merge away or remove. Same approval contract as
 * `SkillProposal` — pending until the owner approves the exact text, hash-bound and step-up
 * (INV-14) — but there is no run behind it: a review reads the installed skills' bodies, which
 * are themselves untrusted text, so what it drafts is flagged as such.
 */
export const SkillCuratorProposal = z.object({
  id: SkillCuratorProposalId,
  userId: UserId,
  kind: z.enum(["merge", "remove"]),
  /** For a merge: the skill that replaces the sources. For a removal: the one that goes. */
  name: SkillName,
  /** The skills a merge folds into `name`, or the skill a removal takes out. */
  sources: z.array(SkillName).min(1).max(LIMITS.list),
  /** One sentence on why, for the owner's review. */
  description: z.string().max(1024),
  /** For a merge: the whole proposed SKILL.md. Empty for a removal. */
  content: z.string().max(32 * 1024),
  /**
   * sha256 (hex) of the canonical JSON `{kind, name, sources, content}`, keys in that order:
   * the whole change, so one removal's hash can't approve another.
   * `skill.approveCuratorProposal` must echo it.
   */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  /** For a merge: a line diff from each source's SKILL.md, in `sources` order. */
  diff: z
    .string()
    .max(64 * 1024)
    .optional(),
  /**
   * The review read skill bodies, which are untrusted text: what it drafted may carry
   * injected instructions, so it is flagged the way a tainted run's draft would be.
   */
  tainted: z.boolean(),
  taintSources: z.array(TrustSource).max(16).default([]),
  /** The injection review's findings on a merge's text (SEC-42); absent when it reads clean. */
  reviewFindings: SkillReviewFindings.optional(),
  createdAt: Timestamp,
});
export type SkillCuratorProposal = z.infer<typeof SkillCuratorProposal>;

/** Where an installed skill came from, as the curator reports it (K-03). */
export const SkillSourceKind = z.enum([
  "learned",
  "git",
  "directory",
  "bundled",
]);
export type SkillSourceKind = z.infer<typeof SkillSourceKind>;

/** What the curator knows about one installed skill (K-03). */
export const SkillCuratorEntry = z.object({
  name: SkillName,
  /** Short one-line summary from SKILL.md frontmatter, for bot skill pickers. */
  description: z.string().max(1024).optional(),
  source: SkillSourceKind,
  /** Reads of this skill, Hub-wide, since the Hub has existed. */
  useCount: z.number().int().min(0),
  /** Epoch ms of the last read, or null if it was never read. */
  lastUsedAt: z.number().int().min(0).nullable(),
  /** The owner pinned it: the curator never touches it. */
  pinned: z.boolean(),
  /** Automatically disabled as unused; the files are still on disk. */
  disabled: z.boolean(),
  /** Whether a skill unused for `unusedDays` would be disabled by today's settings. */
  wouldDisable: z.boolean(),
  /** Whether the review may propose merging or removing this one. */
  reviewable: z.boolean(),
});
export type SkillCuratorEntry = z.infer<typeof SkillCuratorEntry>;

/** The curator's settings, with their defaults (K-03). */
export const SkillCuratorConfig = z.object({
  enabled: z.boolean(),
  unusedDays: z.number().int().min(1).max(3650),
  reviewEnabled: z.boolean(),
  /** Installed (git, directory) skills count as candidates only when the owner opts in. */
  includeInstalled: z.boolean(),
  /** Bundled skills count as candidates only when the owner opts in. */
  includeBundled: z.boolean(),
});
export type SkillCuratorConfig = z.infer<typeof SkillCuratorConfig>;

// ── Device facts ────────────────────────────────────────────────────────────────

/**
 * Something the Hub knows about one of the user's devices (M-03). `auto` facts come from the
 * device's own report on connect (untrusted, `node_info`); `learned` ones were added by the user
 * or the assistant ("repos live in D:\Code"). Render the text as text.
 */
export const DeviceFact = z.object({
  /** `auto:<name>` or `learned:<sha256 of the text>`. */
  key: z.string().regex(/^(auto:[a-z_]{1,32}|learned:[0-9a-f]{64})$/),
  kind: z.enum(["auto", "learned"]),
  text: z.string().max(512),
  source: TrustSource,
  updatedAt: Timestamp,
});
export type DeviceFact = z.infer<typeof DeviceFact>;

// ── Memory (U-13) ───────────────────────────────────────────────────────────────

/**
 * The revision of one profile memory document: sha256 of the text the reader was shown,
 * written the way `ArgsHash` is. A save carries it back, and a document that is no longer
 * that text is refused (Conflict) rather than overwritten, so a note saved in between is not
 * dropped silently.
 */
export const MemoryRevision = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export type MemoryRevision = z.infer<typeof MemoryRevision>;

/** OB-30: a knowledge-wiki page's name (OB-21's slug rule). */
export const WikiSlug = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/, "wiki page name");
export type WikiSlug = z.infer<typeof WikiSlug>;

/** OB-54: the deepest a wiki folder may nest, and the longest one folder name. */
export const WIKI_FOLDER_DEPTH = 4;
export const WIKI_FOLDER_NAME = 40;
/** OB-54: the Hub's read-only BokyBot pages live in this top-level folder, and only they do. */
export const WIKI_PLATFORM_FOLDER = "BokyBot";
const FOLDER_NAME =
  /^(?!\.{1,2}$)[^\s/\\\p{Cc}\p{Cf}](?:[^/\\\p{Cc}\p{Cf}]*[^\s/\\\p{Cc}\p{Cf}])?$/u;

/**
 * OB-54 (Sarel 2026-11-12, "Think Obsidian Vault"): the folder a wiki page is filed in, as
 * names joined by `/` (`Projects/Home server`), or `""` for the top level. A folder is a label
 * kept in the page's frontmatter, never a path on disk: pages stay one flat set of unique
 * slugs, so `[[slug]]` links survive a move and no folder name can reach the file system.
 * A folder exists while a page is in it.
 */
export const WikiFolder = z
  .string()
  .max(WIKI_FOLDER_DEPTH * (WIKI_FOLDER_NAME + 1))
  .refine((folder) => {
    if (folder === "") return true;
    const names = folder.split("/");
    return (
      names.length <= WIKI_FOLDER_DEPTH &&
      names.every((n) => n.length <= WIKI_FOLDER_NAME && FOLDER_NAME.test(n))
    );
  }, "wiki folder");
export type WikiFolder = z.infer<typeof WikiFolder>;

export const WikiPageMetaView = z.object({
  slug: WikiSlug,
  title: z.string().max(120),
  summary: z.string().max(200),
  /** The day it last changed, `YYYY-MM-DD`. */
  updated: z.string().max(10),
  /**
   * OB-51: present on the Hub's own read-only pages about BokyBot (`bokybot-*`). Their
   * content ships with the Hub and is trusted; the Memory screen shows them without edit.
   */
  platform: z.literal(true).optional(),
  /** OB-54: the page's folder; absent means the top level. Platform pages are in `BokyBot`. */
  folder: WikiFolder.optional(),
  /** OB-54: the distinct `[[slug]]` links in its body, in order, for backlinks. */
  links: z.array(WikiSlug).max(100).optional(),
  /** Pinned user page auto-loaded into bots' compact hot cache. Absent when unpinned. */
  pinned: z.literal(true).optional(),
});
export type WikiPageMetaView = z.infer<typeof WikiPageMetaView>;
export const WikiPageView = WikiPageMetaView.extend({
  body: z.string().max(32_000),
  sources: z.array(z.string().max(128)).max(20),
});
export type WikiPageView = z.infer<typeof WikiPageView>;

/**
 * OB-64: one wiki change a run saved for its user to decide. `wiki_write` and `wiki_ingest`
 * are `write`-risk calls, but a page outlives the run: a run that read untrusted content (a
 * web page, a file, a device, another user's bot) or that nobody watched (a routine, a card
 * run, a delegated child) must not keep a page without a person deciding.
 *
 * A write pins the page and the revision it replaces (`base`, absent when the page did not
 * exist), so approving it after the page changed is refused instead of overwriting a newer
 * edit. `preview` is the start of the proposed text for the list; `wiki.pendingText` has all
 * of it. Everything here is model output: render it as text (INV-21).
 */
export const WikiPendingWrite = z.object({
  id: WikiWriteId,
  /** The bot whose run asked for the change. */
  botId: BotId,
  /** The run, when there was one. */
  runId: RunId.optional(),
  kind: z.enum(["write", "ingest"]),
  /** Why it waits: the run had read outside content, or it ran unattended. */
  reason: z.enum(["tainted", "unattended"]),
  /** What had tainted the run, if anything. */
  taintSources: z.array(TrustSource).max(16).default([]),
  /** A `wiki_write` target: the page it creates or replaces. */
  slug: WikiSlug.optional(),
  /** The page's title, or an ingested source's title. */
  title: z.string().max(120),
  /** A `wiki_write`'s one-line summary, as it will be saved. */
  summary: z.string().max(200).optional(),
  /** A `wiki_write`'s folder; absent keeps an existing page where it is. */
  folder: WikiFolder.optional(),
  /** A `wiki_write`'s `raw/<id>` citations. */
  sources: z.array(z.string().max(128)).max(20).optional(),
  /** A `wiki_write`'s pinned revision; absent when the page does not exist yet. */
  base: MemoryRevision.optional(),
  /** A `wiki_ingest`'s source URL. */
  url: z.string().max(2000).optional(),
  /** The first part of the proposed text; `wiki.pendingText` has all of it. */
  preview: z.string().max(2000),
  /** Characters in the whole proposed text. */
  length: z.number().int().min(0).max(200_000),
  createdAt: Timestamp,
});
export type WikiPendingWrite = z.infer<typeof WikiPendingWrite>;

/**
 * One profile memory document (M-02) as the editor sees it: the notes of `USER.md`, or of a
 * bot's `MEMORY.md`, one note per line. `""` means nothing is saved yet. The text is the
 * user's or the model's, so render it as text, never as markup. `base` is the revision the
 * text was read at.
 */
export const MemoryDoc = z.object({
  content: z.string().max(LIMITS.memoryDoc),
  base: MemoryRevision,
});
export type MemoryDoc = z.infer<typeof MemoryDoc>;

/** A bot's memory document, with enough for the editor to name it and say who shares it. */
export const MemoryBotDoc = MemoryDoc.extend({
  botId: BotId,
  name: Name,
  /** True when the bot keeps one `MEMORY.md` for everyone who uses it (H-20's setting). */
  shared: z.boolean(),
});
export type MemoryBotDoc = z.infer<typeof MemoryBotDoc>;
