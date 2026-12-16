/**
 * OB-52 (Sarel 2026-11-11): "Boss, even in sandboxed mode, should be able to make ALL
 * configurations to BokyBot on behalf of the user." This is INV-08's second exception,
 * and it is deliberately narrow:
 *
 * - `read_settings` is a snapshot of the owner's own configuration, built from the same
 *   client-facing views Settings uses. It never carries a key, a vault ref, an account
 *   email or a bot's instructions. Its names (a device's, a bot's, provider model ids) are
 *   other-authored text, so reading it taints the run and the loop fences the output
 *   (INV-10).
 * - `change_setting` and `change_power` take one explicit action from a reviewed table,
 *   validate it with the protocol's own `ClientToHub` schema, and dispatch it through the
 *   Hub's registered client handler, so every check the Settings screen gets runs here
 *   too (field validation, ownership, step-up where it exists, the handler's own audit).
 *   The model gets back a Hub-built acknowledgement (the card's summary plus at most ids),
 *   never the handler's raw result, which can echo what it stored.
 * - The Hub decides whether a change narrows or widens from the actual params and current
 *   state, never from which tool the model picked: a widening sent to `change_setting` is
 *   refused with "use change_power", never applied silently.
 * - `change_power` always asks a person, in every approval mode and on every run (the
 *   approvals service's `alwaysAskTool`) except Yolo, which has no approvals at all (a
 *   step-up method still needs the owner's recent sign-in), and is never judged by Boss.
 * - Only the Hub owner's primary bot is offered any of them, and only on a chat run: not a
 *   member, another bot, a card run, a routine (unattended) run or a delegated child.
 * - Secrets and keys, sign-ins, pairing, passkeys, accounts and roles and the audit log are
 *   not in the table at all.
 * - A method whose own handler asks "confirm it's you" (T1.02) is reachable only through
 *   `change_power`, never `change_setting`, even when the change narrows something: a bot has
 *   no session to prove, so the step-up moves onto the person's approval click, and the
 *   approved call is dispatched with that person's recent session (OB-52, 2026-11-11).
 *
 * Every applied change is audited with the bot and run that made it, beside the handler's
 * own audit (INV-20).
 */
import {
  type ApprovalMode,
  approvalPolicy,
  type Bot,
  type BotBrain,
  type BotId,
  type BrainView,
  brainId,
  type CapabilitySelection,
  type CapabilitySelections,
  ClientToHub,
  capabilitySelectionSource,
  DEFAULT_APPROVAL_MODE,
  DEVICE_TOOL_NAMES,
  type Device,
  type DeviceId,
  defineTool,
  ErrorCode,
  type HubSettings,
  type ModelPreset,
  type ModelPresetId,
  normalizeApprovalMode,
  type PolicyMode,
  type Provider,
  type ProviderId,
  type Routine,
  type RoutineId,
  RpcError,
  type ToolCallId,
  type User,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { SESSION_ONLY_METHODS, STEP_UP_METHODS } from "../accounts/index.ts";
import { autoDeviceTools } from "../agent/safety.ts";
import { parseBrainId } from "../capabilities/sources.ts";
import type { HubTool, HubToolContext, HubToolResult } from "../tools/types.ts";
import { stripInvisible, toolError } from "../tools/types.ts";
import { widensSandbox } from "./manage.ts";
import { brainLabel } from "./tools.ts";

export const READ_SETTINGS_TOOL = "read_settings";
export const CHANGE_SETTING_TOOL = "change_setting";
export const CHANGE_POWER_TOOL = "change_power";

/** The three, which the primary bot always gets and a new bot never inherits. */
export const BOSS_CONFIG_TOOLS: ReadonlySet<string> = new Set([
  READ_SETTINGS_TOOL,
  CHANGE_SETTING_TOOL,
  CHANGE_POWER_TOOL,
]);

/** The largest snapshot `read_settings` writes; ask for one `section` when it cuts. */
export const READ_SETTINGS_MAX = 96_000;
/** Per-array caps keep one huge provider or capability catalog from crowding the rest. */
const MODELS_PER_PROVIDER = 40;
const MODELS_PER_OFFER = 20;
const ROUTINES_MAX = 64;

/** The parts `read_settings` can fetch alone. */
export const SETTINGS_SECTIONS = [
  "settings",
  "runtimes",
  "brains",
  "providers",
  "capabilities",
  "presets",
  "bots",
  "devices",
  "routines",
  "pending",
  "usage",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

type ClientMethod = keyof typeof ClientToHub;

/**
 * Methods that need a live session at the RPC layer. No table row names one, and a test
 * asserts it: approving a device is the person's own act in Settings, never a bot's.
 */
const SESSION_ONLY: ReadonlySet<string> = new Set<string>(SESSION_ONLY_METHODS);

/**
 * OB-52: methods whose handler calls `assertRecentAuth` itself, without being listed in
 * `STEP_UP_METHODS` (`hub.settings.set` in features.ts is the one). A table row for one is
 * `change_power`'s alone, and its approval click must prove the same recent sign-in.
 */
const HANDLER_STEP_UP: ReadonlySet<string> = new Set<string>([
  "hub.settings.set",
]);

/** Whether this method's own handler needs a recent sign-in ("confirm it's you", T1.02). */
export function methodRequiresStepUp(method: string): boolean {
  return (
    (STEP_UP_METHODS as readonly string[]).includes(method) ||
    HANDLER_STEP_UP.has(method)
  );
}

/** What the Hub can read synchronously to judge a change against the current state. */
export interface ConfigState {
  bot(userId: UserId, id: BotId): Bot | null;
  device(userId: UserId, id: DeviceId): Device | null;
  provider(userId: UserId, id: ProviderId): Provider | null;
  preset(userId: UserId, id: ModelPresetId): ModelPreset | null;
  routine(userId: UserId, id: RoutineId): Routine | null;
  /** The owner's capability slots; the same view `capability.list` builds them from. */
  selections(userId: UserId): CapabilitySelections;
  /** OB-52: the folders bots may use, so `folder.roots.set` can name the delta. */
  folderRoots(): readonly string[];
  /** OB-52: one user by id, so a card can name who a device is shared with. */
  person(id: UserId): User | null;
  /** OB-52: a harness account's label, so a brain card can say "Claude Code (Work)". */
  accountLabel(runtimeId: string, accountId: string): string | undefined;
}

export interface ConfigChangeAudit {
  userId: UserId;
  botId: BotId;
  runId?: string | undefined;
  tool: string;
  action: string;
  summary: string;
}

export interface ConfigToolsOptions {
  isOwner(userId: UserId): boolean;
  /**
   * Runs one registered client method with the run's authenticated identity (INV-03). The
   * Hub builds the connection; it is never a wire peer, so nothing here takes a user id
   * from the model. `session` is the decider's recent session for a step-up action that a
   * person just approved (OB-52): the handler's own check then sees a recent sign-in.
   */
  dispatch(
    userId: UserId,
    method: ClientMethod,
    params: Record<string, unknown>,
    session?: string,
  ): Promise<unknown>;
  /**
   * OB-52: the decider's recently signed-in session, when the approval for this call proved
   * one. Consumed once; absent means a step-up action fails closed.
   */
  stepUpSession?(callId: ToolCallId | undefined): string | undefined;
  state: ConfigState;
  user(userId: UserId): User | null;
  /** The users the owner may read budgets for (`usage.get`), the owner's own included. */
  people(userId: UserId): User[];
  /** The owner's own devices, as the Devices screen reads them. */
  devices(userId: UserId): Device[];
  /** Whether the owner turned a harness runtime on (`runtime.enable`'s switch). */
  runtimeEnabled(id: string): boolean;
  audit(change: ConfigChangeAudit): void;
}

type Verdict = "setting" | "power" | "step_up";

interface ActionSpec {
  method: ClientMethod;
  /** `setting`: narrows or changes nothing; `power`: widens; `mixed`: params decide. */
  level: "setting" | "power" | "mixed";
  /**
   * OB-52: the method's handler asks "confirm it's you" (T1.02). Only `change_power` may
   * run it, and only after an approval click proved a recent sign-in; `change_setting`
   * refuses it even when the change narrows.
   */
  stepUp?: true;
  /**
   * The raw params this row may carry, checked before the schema strips unknown keys. It
   * keeps `bot.update` to the power fields this card names (a bot's profile is OB-01's
   * `update_bot`) and `provider.update` to non-secret ones: a key, a secret ref, auth,
   * headers or a base URL is refused by name, never silently dropped.
   */
  only?: readonly string[];
  /** Decides a mixed action from the parsed params and the current state. */
  judge?: (
    params: Record<string, unknown>,
    state: ConfigState,
    userId: UserId,
  ) => Verdict;
  /** Plain words for the approval card and the audit row. Never a secret. */
  describe: (
    params: Record<string, unknown>,
    state: ConfigState,
    userId: UserId,
  ) => string;
}

/** Plain words for a harness, as the Runtimes screen names it. */
const RUNTIME_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

function runtimeName(value: unknown): string {
  return typeof value === "string"
    ? (RUNTIME_NAMES[value] ?? nameOf(value))
    : "a harness";
}

/** Plain words for an approval mode, as the Devices screen explains it. */
const MODE_WORDS: Record<ApprovalMode, string> = {
  paranoid: "Paranoid (ask me before running actions)",
  auto: "Auto (Boss approves automatically and asks me only when it thinks I should deny)",
  yolo: "Yolo (no approvals at all)",
};

/** Plain words for a current or legacy mode name sent by the model, if it names one. */
function modeWords(raw: unknown): string | undefined {
  const mode = typeof raw === "string" ? normalizeApprovalMode(raw) : undefined;
  return mode === undefined ? undefined : MODE_WORDS[mode];
}

/** Plain words for one risk's device-policy mode. */
const POLICY_MODE_WORDS: Record<PolicyMode, string> = {
  auto: "run without asking",
  ask: "ask",
  deny: "deny",
};

const POLICY_RISKS = ["read", "write", "exec", "destructive"] as const;

/**
 * Each risk that moves and its old → new mode, so a `device.setPolicy` card says what
 * changes rather than "risk by risk" (OB-52 fix round). An absent current policy (device
 * not found) names the new modes only; the handler will refuse the change anyway.
 */
function describePolicyChange(
  current: Device["policy"] | undefined,
  next: Device["policy"],
): string {
  const parts: string[] = [];
  for (const risk of POLICY_RISKS) {
    const before = current?.[risk];
    const after = next[risk];
    parts.push(
      before === undefined || before === after
        ? `${risk} ${POLICY_MODE_WORDS[after]}`
        : `${risk} ${POLICY_MODE_WORDS[before]} → ${POLICY_MODE_WORDS[after]}`,
    );
  }
  if (current !== undefined) {
    const beforeTaint = [...(current.autoWhenTainted ?? [])].sort().join(", ");
    const afterTaint = [...(next.autoWhenTainted ?? [])].sort().join(", ");
    if (beforeTaint !== afterTaint) {
      parts.push(
        afterTaint === ""
          ? "nothing runs unasked when tainted"
          : `when tainted: ${afterTaint}`,
      );
    }
  }
  return parts.join(", ");
}

/** Plain words for an MCP server's mode (SEC-41). */
const MCP_MODE_WORDS: Record<string, string> = {
  on: "run its tools without asking",
  ask: "ask before each of its tool calls",
  off: "turn it off",
};

/** Plain words for one of the Hub's switches (DF-65). */
const HUB_SETTING_WORDS: Record<string, string> = {
  sharing: "sharing between users",
  routines: "routines",
  projects: "projects",
  devices: "devices",
  runtimeSandbox: "the OS sandbox for Codex and Claude Code",
};

function deviceNameOf(
  state: ConfigState,
  userId: UserId,
  raw: unknown,
): string {
  const device = state.device(userId, String(raw ?? "") as DeviceId);
  return nameOf(device?.name ?? (typeof raw === "string" ? raw : "a device"));
}

/** A brain as a card names it: a runtime and its account, or a provider and its model. */
function describeBrain(
  raw: unknown,
  state: ConfigState,
  userId: UserId,
): string {
  const brain = objectOf(raw);
  if (brain.kind === "api") {
    const provider = state.provider(
      userId,
      String(brain.providerId ?? "") as ProviderId,
    );
    return `${nameOf(provider?.name ?? String(brain.providerId ?? ""))} · ${String(brain.model ?? "")}`;
  }
  const runtime = runtimeName(brain.runtimeId);
  const accountId = typeof brain.accountId === "string" ? brain.accountId : "";
  const label = accountId
    ? state.accountLabel(String(brain.runtimeId ?? ""), accountId)
    : undefined;
  if (label) return `${runtime} (${nameOf(label)})`;
  if (accountId !== "" && accountId !== "default") {
    return `${runtime} (${nameOf(accountId)})`;
  }
  return runtime;
}

/** The reviewed allowlist. Each row names a client method whose handler already exists. */
export const CONFIG_ACTIONS = {
  "reasoning.default.set": {
    method: "reasoning.default.set",
    level: "setting",
    describe: (p) =>
      p.effort === null || p.effort === undefined
        ? "Use the provider's default reasoning effort"
        : `Set the default reasoning effort to "${String(p.effort)}"`,
  },
  "modelPreset.add": {
    method: "modelPreset.add",
    level: "mixed",
    judge: (p) => (p.shared === true ? "power" : "setting"),
    describe: (p, state, userId) => {
      const provider = state.provider(
        userId,
        String(p.providerId ?? "") as ProviderId,
      );
      return `Add the named model "${String(p.name ?? "")}" (${nameOf(provider?.name ?? String(p.providerId ?? ""))} · ${String(p.model ?? "")})${p.shared === true ? " shared with every user" : ""}`;
    },
  },
  "modelPreset.update": {
    method: "modelPreset.update",
    level: "mixed",
    judge: (p, state, userId) => {
      if (p.shared === true) return "power";
      const current = state.preset(
        userId,
        String(p.modelPresetId ?? "") as ModelPresetId,
      );
      // A preset everyone can pick is the Hub's shared list: pointing it at another
      // provider or model changes what every user runs, so it is power even without
      // `shared` in this call (OB-52 fix round).
      if (current?.scope === "hub") {
        if (
          typeof p.providerId === "string" &&
          p.providerId !== current.providerId
        ) {
          return "power";
        }
        if (typeof p.model === "string" && p.model !== current.model) {
          return "power";
        }
      }
      return "setting";
    },
    describe: (p, state, userId) => {
      const current = state.preset(
        userId,
        String(p.modelPresetId ?? "") as ModelPresetId,
      );
      return `Change the named model "${nameOf(String(p.name ?? current?.name ?? p.modelPresetId ?? ""))}"${p.shared === true ? ", sharing it with every user" : p.shared === false ? ", making it private again" : ""}`;
    },
  },
  "modelPreset.remove": {
    method: "modelPreset.remove",
    level: "setting",
    describe: (p, state, userId) => {
      const current = state.preset(
        userId,
        String(p.modelPresetId ?? "") as ModelPresetId,
      );
      return `Remove the named model "${nameOf(current?.name ?? String(p.modelPresetId ?? ""))}"`;
    },
  },
  "capability.set": {
    method: "capability.set",
    level: "mixed",
    judge: (p, state, userId) => {
      if (p.selection === null || p.selection === undefined) return "setting";
      const slot = String(p.slot ?? "");
      const current = objectOf(state.selections(userId))[slot];
      return current !== undefined && sameJson(current, p.selection)
        ? "setting"
        : "power";
    },
    describe: (p, state, userId) => {
      if (p.selection === null || p.selection === undefined) {
        return `Turn the ${String(p.slot ?? "")} capability off`;
      }
      const selection = objectOf(p.selection);
      const source = capabilitySelectionSource(
        selection as unknown as Pick<
          CapabilitySelection,
          "source" | "providerId"
        >,
      );
      const provider =
        source?.kind === "provider"
          ? state.provider(userId, source.providerId)
          : undefined;
      const label =
        source?.kind === "provider"
          ? nameOf(provider?.name ?? "a provider")
          : source?.kind === "brain"
            ? nameOf(
                runtimeName(parseBrainId(source.brainId)?.runtimeId ?? "") +
                  " brain",
              )
            : source?.kind === "vault"
              ? "a vault key"
              : "a source";
      return `Turn the ${String(p.slot ?? "")} capability on with ${label} · ${String(selection.model ?? "")}`;
    },
  },
  "bot.update": {
    method: "bot.update",
    level: "mixed",
    only: [
      "botId",
      "tools",
      "skills",
      "allowedDevices",
      "visibility",
      "sharedWith",
      "sandbox",
      "safetyPreset",
      "ownerCanRead",
      "sharedMemory",
    ],
    judge: (p, state, userId) => {
      const current = state.bot(userId, String(p.botId ?? "") as BotId);
      return current ? botUpdateVerdict(current, p) : "setting";
    },
    describe: (p, state, userId) => {
      const current = state.bot(userId, String(p.botId ?? "") as BotId);
      return `Change the bot "${nameOf(current?.name ?? String(p.botId ?? ""))}": ${describeBotUpdate(current, p, state, userId)}`;
    },
  },
  "routine.create": {
    method: "routine.create",
    level: "power",
    describe: (p, state, userId) => {
      const bot = state.bot(userId, String(p.botId ?? "") as BotId);
      const prompt =
        typeof p.prompt === "string" && p.prompt.trim() !== ""
          ? `, running "${nameOf(p.prompt)}"`
          : "";
      return `Create the routine "${nameOf(String(p.title ?? ""))}" for the bot "${nameOf(bot?.name ?? String(p.botId ?? ""))}" (${String(p.cron ?? "")} ${String(p.timezone ?? "")})${prompt}`;
    },
  },
  "routine.update": {
    method: "routine.update",
    level: "mixed",
    judge: (p) => {
      // Pausing (or a title-only edit) narrows; anything else changes what will run
      // unattended, which is power however harmless it looks.
      const keys = Object.keys(p).filter((k) => k !== "routineId");
      return keys.every(
        (k) => k === "title" || (k === "enabled" && p.enabled === false),
      )
        ? "setting"
        : "power";
    },
    describe: (p, state, userId) => {
      const routine = state.routine(
        userId,
        String(p.routineId ?? "") as RoutineId,
      );
      const title = nameOf(routine?.title ?? String(p.routineId ?? ""));
      const fields = Object.keys(p)
        .filter((k) => k !== "routineId")
        .join(", ");
      return `Change the routine "${title}": ${fields || "nothing"}`;
    },
  },
  "routine.delete": {
    method: "routine.delete",
    level: "setting",
    describe: (p, state, userId) => {
      const routine = state.routine(
        userId,
        String(p.routineId ?? "") as RoutineId,
      );
      return `Delete the routine "${nameOf(routine?.title ?? String(p.routineId ?? ""))}"`;
    },
  },
  // OB-52 (Sarel 2026-11-11): the step-up methods, reachable through `change_power` only.
  // The bot cannot answer "confirm it's you"; the person's approval click does, and the
  // approval service hands the dispatch that person's recent session (T1.02 kept).
  "runtime.enable": {
    method: "runtime.enable",
    level: "power",
    stepUp: true,
    describe: (p) =>
      `${p.enabled === true ? "Turn on" : "Turn off"} the ${runtimeName(p.runtimeId)} brain`,
  },
  "brain.approval.set": {
    method: "brain.approval.set",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      if (p.brain === null || p.brain === undefined) {
        return "Reset the Approval brain to Automatic";
      }
      return `Use ${describeBrain(p.brain, state, userId)} as the Approval brain`;
    },
  },
  "runtime.install": {
    method: "runtime.install",
    level: "power",
    stepUp: true,
    describe: (p) =>
      `Install the ${runtimeName(p.runtimeId)} brain's command-line tool on the Hub's host`,
  },
  "runtime.check": {
    method: "runtime.check",
    level: "power",
    stepUp: true,
    describe: (p) =>
      `Check the ${runtimeName(p.runtimeId)} brain's command-line tool`,
  },
  "runtime.account.rename": {
    method: "runtime.account.rename",
    level: "power",
    stepUp: true,
    describe: (p, state) => {
      const runtime = runtimeName(p.runtimeId);
      const current =
        typeof p.accountId === "string"
          ? state.accountLabel(String(p.runtimeId ?? ""), p.accountId)
          : undefined;
      const before = nameOf(current ?? String(p.accountId ?? "an account"));
      return `Rename the ${runtime} account "${before}" to "${nameOf(String(p.label ?? ""))}"`;
    },
  },
  "runtime.account.remove": {
    method: "runtime.account.remove",
    level: "power",
    stepUp: true,
    describe: (p, state) => {
      const runtime = runtimeName(p.runtimeId);
      const label =
        typeof p.accountId === "string"
          ? state.accountLabel(String(p.runtimeId ?? ""), p.accountId)
          : undefined;
      const who = nameOf(label ?? String(p.accountId ?? "an account"));
      return `Remove the ${runtime} account "${who}" from the Hub`;
    },
  },
  "provider.update": {
    method: "provider.update",
    level: "power",
    stepUp: true,
    // Read the protocol schema and name every non-secret field it may carry. A key, a
    // secret ref, a base URL, auth or headers is refused by name, never stripped silently.
    only: ["providerId", "modelFilter", "name", "enabled"],
    describe: (p, state, userId) => {
      const current = state.provider(
        userId,
        String(p.providerId ?? "") as ProviderId,
      );
      const parts: string[] = [];
      if (typeof p.name === "string" && p.name !== current?.name) {
        parts.push(`rename it to "${nameOf(p.name)}"`);
      }
      if (p.enabled === false) parts.push("turn it off");
      if (p.enabled === true) parts.push("turn it on");
      if (p.modelFilter !== undefined) {
        parts.push("change which of its models are offered");
      }
      return `Change the provider "${nameOf(current?.name ?? String(p.providerId ?? ""))}"${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`;
    },
  },
  "provider.remove": {
    method: "provider.remove",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      const current = state.provider(
        userId,
        String(p.providerId ?? "") as ProviderId,
      );
      return `Remove the provider "${nameOf(current?.name ?? String(p.providerId ?? ""))}" and its key from the Hub`;
    },
  },
  "device.update.push": {
    method: "device.update.push",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) =>
      `Update and restart the node on "${deviceNameOf(state, userId, p.deviceId)}"${p.queueIfOffline === true ? " when it connects if offline" : " if online"}`,
  },
  "device.update.pushAll": {
    method: "device.update.pushAll",
    level: "power",
    stepUp: true,
    describe: (p) =>
      p.queueIfOffline === true
        ? "Update and restart all eligible nodes you own, including offline nodes when they reconnect"
        : "Update and restart all eligible online nodes you own",
  },
  "device.setPolicy": {
    method: "device.setPolicy",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      const device = state.device(userId, String(p.deviceId ?? "") as DeviceId);
      const name = nameOf(
        device?.name ??
          (typeof p.deviceId === "string" ? p.deviceId : "a device"),
      );
      const mode =
        typeof p.mode === "string" ? normalizeApprovalMode(p.mode) : undefined;
      if (typeof p.mode === "string" && mode === undefined)
        return `Set the device "${name}" to ${nameOf(p.mode)}`;
      const next =
        mode !== undefined
          ? approvalPolicy(mode)
          : (objectOf(p.policy) as Device["policy"]);
      const detail = describePolicyChange(device?.policy, next);
      return mode !== undefined
        ? `Set the device "${name}" to ${MODE_WORDS[mode]}: ${detail}`
        : `Change the device "${name}" policy: ${detail}`;
    },
  },
  "device.setBotOnly": {
    method: "device.setBotOnly",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      const name = deviceNameOf(state, userId, p.deviceId);
      return p.botOnly === true
        ? `Mark the device "${name}" as for bots only, so a command that asks for root runs there without asking`
        : `Stop marking the device "${name}" as for bots only`;
    },
  },
  "device.share": {
    method: "device.share",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      const name = deviceNameOf(state, userId, p.deviceId);
      const target = state.person(String(p.targetUserId ?? "") as UserId);
      const who = nameOf(target?.displayName ?? "another user");
      return `${p.shared === true ? "Share" : "Stop sharing"} the device "${name}" with ${who}`;
    },
  },
  "user.setApprovalMode": {
    method: "user.setApprovalMode",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      const words = modeWords(p.mode) ?? "another mode";
      const who = state.person(userId)?.displayName;
      return who
        ? `Set ${nameOf(who)}'s approval mode to ${words}`
        : `Set your approval mode to ${words}`;
    },
  },
  "usage.setBudget": {
    method: "usage.setBudget",
    level: "power",
    stepUp: true,
    describe: (p, state) => {
      const target = state.person(String(p.targetUserId ?? "") as UserId);
      const who = nameOf(target?.displayName ?? "a user");
      return p.dailyTokens === null || p.dailyTokens === undefined
        ? `Remove ${who}'s daily token budget`
        : `Set ${who}'s daily token budget to ${String(p.dailyTokens)} tokens`;
    },
  },
  "mcp.approve": {
    method: "mcp.approve",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) =>
      `Approve the MCP tool "${nameOf(String(p.tool ?? "a tool"))}" on the device "${deviceNameOf(state, userId, p.deviceId)}"`,
  },
  "mcp.setServer": {
    method: "mcp.setServer",
    level: "power",
    stepUp: true,
    describe: (p, state, userId) => {
      const name = deviceNameOf(state, userId, p.deviceId);
      const mode = MCP_MODE_WORDS[String(p.mode ?? "")] ?? "a new mode";
      return `Set the MCP server "${nameOf(String(p.server ?? ""))}" on the device "${name}" to ${mode}`;
    },
  },
  "registry.install": {
    method: "registry.install",
    level: "power",
    stepUp: true,
    describe: (p) =>
      `Install the registry skill "${nameOf(String(p.name ?? ""))}"`,
  },
  "skill.setSkillPinned": {
    method: "skill.setSkillPinned",
    level: "power",
    stepUp: true,
    describe: (p) =>
      p.pinned === true
        ? `Pin the skill "${nameOf(String(p.name ?? ""))}", so the curator never disables or merges it`
        : `Unpin the skill "${nameOf(String(p.name ?? ""))}"`,
  },
  "skill.setCuratorConfig": {
    method: "skill.setCuratorConfig",
    level: "power",
    stepUp: true,
    describe: () =>
      "Change the skill curator's settings: what it reviews and which skills it may touch",
  },
  "folder.roots.set": {
    method: "folder.roots.set",
    level: "power",
    stepUp: true,
    describe: (p, state) => {
      const next = Array.isArray(p.roots) ? p.roots.map(String) : [];
      const before = state.folderRoots();
      const added = next.filter((root) => !before.includes(root));
      const removed = before.filter((root) => !next.includes(root));
      const parts: string[] = [];
      if (added.length > 0) {
        parts.push(`add ${added.map((root) => nameOf(root)).join(", ")}`);
      }
      if (removed.length > 0) {
        parts.push(`remove ${removed.map((root) => nameOf(root)).join(", ")}`);
      }
      return parts.length > 0
        ? `Change the folders bots may use: ${parts.join("; ")}`
        : "Keep the same folders bots may use";
    },
  },
  "hub.settings.set": {
    method: "hub.settings.set",
    level: "power",
    stepUp: true,
    describe: (p) => {
      const what =
        HUB_SETTING_WORDS[String(p.key ?? "")] ??
        nameOf(String(p.key ?? "a switch"));
      return `${p.value === true ? "Turn on" : "Turn off"} ${what}`;
    },
  },
  "memory.reject": {
    method: "memory.reject",
    level: "setting",
    describe: (p) => `Reject a staged memory change (${String(p.id ?? "")})`,
  },
  "skill.rejectProposal": {
    method: "skill.rejectProposal",
    level: "setting",
    describe: (p) => `Reject the skill proposal ${String(p.proposalId ?? "")}`,
  },
  "skill.rejectCuratorProposal": {
    method: "skill.rejectCuratorProposal",
    level: "setting",
    describe: (p) => `Reject the skill cleanup ${String(p.proposalId ?? "")}`,
  },
  "skill.restoreSkill": {
    method: "skill.restoreSkill",
    // The handler puts the skill back on every bot the curator took it off, so the change
    // reaches bots beyond the one asking: power, and a person sees it (OB-52 fix round).
    level: "power",
    describe: (p) => `Restore the skill "${nameOf(String(p.name ?? ""))}"`,
  },
} as const satisfies Record<string, ActionSpec>;

export type ConfigActionName = keyof typeof CONFIG_ACTIONS;

const ACTION_NAMES = Object.keys(CONFIG_ACTIONS) as [
  ConfigActionName,
  ...ConfigActionName[],
];

const ActionParams = z
  .object({
    action: z
      .enum(ACTION_NAMES)
      .describe(
        "One action from the tool description; its params are that client method's own fields",
      ),
    params: z
      .record(z.string(), z.unknown())
      .default({})
      .describe(
        "The action's fields, exactly as the Settings screen sends them",
      ),
  })
  .strict();

const readSettingsDef = defineTool({
  name: READ_SETTINGS_TOOL,
  description:
    "Check this first for any question about how BokyBot is set up (bots, brains, devices, providers, routines, switches). It reads BokyBot's configuration for the user: the Approval brain and default reasoning, harness runtimes (on or off) and their accounts by label, API providers without keys, capability slots, named models, the user's bots with their tools, devices, sandbox and sharing, devices with their policies and bot-only flag, routines, Hub switches, the approval mode and usage budgets. Never a secret, key, vault ref, account email or bot instructions. Pass `section` to read one part.",
  params: z.object({
    section: z.enum(SETTINGS_SECTIONS).optional(),
  }),
  targetable: false,
  risk: "read",
});

const changeSettingDef = defineTool({
  name: CHANGE_SETTING_TOOL,
  description:
    "Make a BokyBot setting narrower or keep it the same (turn something off, rename, remove, pause, reject). Use it on the user's behalf only for such a change (turn a capability off, rename a named model, remove a bot's tool, pause a routine, reject a staged memory or skill). The user's approval mode applies. It never widens power and never takes a change that needs \"confirm it's you\": the Hub checks the actual change and refuses with \"use change_power\" if it would. Secrets, keys, sign-ins, pairing, passkeys and accounts are never available; send the user to Settings for those.",
  params: ActionParams,
  targetable: false,
  risk: "write",
});

const changePowerDef = defineTool({
  name: CHANGE_POWER_TOOL,
  description:
    "Widen what a bot or device can do, or turn something on, in BokyBot's settings; the user approves it on a card first. It covers a change that widens power or needs the person to confirm it's you: a bot's tools, devices, sandbox or sharing, the Approval brain, harness runtimes and their accounts, providers (never their keys), device policies and sharing, approval modes and budgets, MCP servers, skills and the curator, folder roots, Hub switches, or a new routine. The user is always asked on an approval card first, in every mode, and a protected change asks them to confirm it's you; never work around that. For secrets, keys, sign-ins, pairing, passkeys and the audit log, ask the user to use Settings.",
  params: ActionParams,
  targetable: false,
  risk: "write",
});

export { changePowerDef, changeSettingDef, readSettingsDef };

const ok = (value: unknown): HubToolResult => ({
  status: "ok",
  output: JSON.stringify(value),
  truncated: false,
});

const fail = (message: string): HubToolResult =>
  toolError("invalid_args", message);

/** C0/C1 controls and invisible/bidi characters gone; a label the card can show. */
function nameOf(text: string): string {
  const clean = stripInvisible(text)
    .replaceAll("<<<", "‹‹‹")
    .replaceAll(">>>", "›››")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length <= 80 ? clean : `${clean.slice(0, 79)}…`;
}

/** A card or audit line: one clean line, capped at the audit schema's 240 chars. */
function summaryOf(text: string): string {
  const clean = stripInvisible(text)
    .replaceAll("<<<", "‹‹‹")
    .replaceAll(">>>", "›››")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length <= 240 ? clean : `${clean.slice(0, 239)}…`;
}

/**
 * OB-52: what the model gets back from an applied change is the Hub's own words and, at
 * most, ids. A handler's result can echo what it stored — a provider's base URL with
 * userinfo and a query key is the one that was found — so the raw value never leaves the
 * Hub, not even in the trace (INV-07, INV-10).
 */
function acknowledgement(
  summary: string,
  result: unknown,
): Record<string, unknown> {
  const entry = objectOf(result);
  const ids: string[] = [];
  if (typeof entry.id === "string") ids.push(entry.id);
  for (const value of Object.values(entry)) {
    const nested = objectOf(value);
    if (typeof nested.id === "string") ids.push(nested.id);
  }
  const unique = [...new Set(ids)];
  return {
    ok: true,
    summary,
    ...(unique.length === 0
      ? {}
      : unique.length === 1
        ? { id: unique[0] }
        : { ids: unique }),
  };
}

function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * A provider's base URL as the read tool may show it: scheme, host and path only. The
 * Settings view carries the whole URL, but userinfo and a query are the two places a
 * pasted credential hides, and this tool must not hand one back (INV-07).
 */
function safeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return undefined;
  }
}

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g;
const noEmail = (text: string) => text.replace(EMAIL, "[account]");

/**
 * Strips identity-shaped fields before the protocol schema runs: a user id in params is
 * ignored, exactly as the wire ignores it, and the change applies to the run's user
 * (INV-03). A secret-shaped field is refused outright rather than silently dropped.
 */
function stripIdentity(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      key === "userId" ||
      key === "user" ||
      key === "ownerId" ||
      key === "approverUserId"
    ) {
      continue;
    }
    if (/^(apiKey|secretRef|password|passkey|privateKey|token)$/i.test(key)) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        "params: that field is not allowed",
      );
    }
    out[key] = value;
  }
  return out;
}

/** The protocol's own schema for a client method; the same one the wire validates with. */
function schemaOf(method: ClientMethod): z.ZodType {
  return ClientToHub[method].params as z.ZodType;
}

function parseParams(
  spec: ActionSpec,
  raw: Record<string, unknown>,
):
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; error: string } {
  let stripped: Record<string, unknown>;
  try {
    stripped = stripIdentity(raw);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof RpcError ? e.message : "params: not allowed",
    };
  }
  // Checked before the schema runs: `z.object` strips unknown keys, so a field the row does
  // not allow (a key, a secret ref, a base URL, auth or headers) must be refused by name
  // here rather than silently dropped on the way to the handler.
  if (spec.only) {
    const extra = Object.keys(stripped).find((k) => !spec.only?.includes(k));
    if (extra) {
      return {
        ok: false,
        error: `${spec.method}: ${extra} can't change here; it is not part of this action, and no key, secret, sign-in or base URL ever is`,
      };
    }
  }
  const parsed = schemaOf(spec.method).safeParse(stripped);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") ?? "params";
    return {
      ok: false,
      error: `${spec.method}: invalid arguments at: ${where}`,
    };
  }
  return { ok: true, params: parsed.data as Record<string, unknown> };
}

const PRESET_RANK = { cautious: 0, balanced: 1, full_access: 2 } as const;

const subset = (next: readonly string[], current: readonly string[]): boolean =>
  next.every((n) => current.includes(n));

/** The `bot.update` verdict this card's fields need; profile fields are rejected earlier. */
function botUpdateVerdict(current: Bot, p: Record<string, unknown>): Verdict {
  if (Array.isArray(p.tools) && !subset(p.tools.map(String), current.tools)) {
    return "power";
  }
  if (
    Array.isArray(p.skills) &&
    !subset(p.skills.map(String), current.skills)
  ) {
    return "power";
  }
  const devices = p.allowedDevices;
  if (devices === "all") {
    if (current.allowedDevices !== "all") return "power";
  } else if (Array.isArray(devices)) {
    if (
      current.allowedDevices !== "all" &&
      !subset(devices.map(String), current.allowedDevices)
    ) {
      return "power";
    }
  }
  if (Array.isArray(p.sharedWith)) {
    const before = current.sharedWith ?? [];
    if (!subset(p.sharedWith.map(String), before)) return "power";
  }
  if (p.visibility === "shared" && current.visibility !== "shared") {
    return "power";
  }
  if (p.ownerCanRead === true) return "power";
  if (p.sharedMemory === true) return "power";
  const preset = p.safetyPreset;
  if (preset === null) {
    // Clearing a ceiling is looser than any preset; no ceiling already is neutral.
    if (current.safetyPreset !== undefined) return "power";
  } else if (typeof preset === "string" && preset in PRESET_RANK) {
    // RA-24: the preset expands to device tools at run time (`autoDeviceTools`, the same
    // function the run uses), so compare the effective grant, not the name. Absent is not
    // `full_access`: it grants none, and moving to any preset that adds one is power.
    const wanted = preset as keyof typeof PRESET_RANK;
    const after: Bot = { ...current, safetyPreset: wanted };
    const beforeTools = new Set(autoDeviceTools(current, DEVICE_TOOL_NAMES));
    const afterTools = autoDeviceTools(after, DEVICE_TOOL_NAMES);
    if (afterTools.some((tool) => !beforeTools.has(tool))) return "power";
    const from =
      current.safetyPreset === undefined
        ? PRESET_RANK.full_access
        : PRESET_RANK[current.safetyPreset];
    const to = PRESET_RANK[wanted];
    if (to > from) return "power";
  }
  const sandbox = p.sandbox;
  if (
    sandbox !== undefined &&
    typeof sandbox === "object" &&
    sandbox !== null
  ) {
    if (widensSandbox(current.sandbox, sandbox as Bot["sandbox"])) {
      // `bot.update` itself needs a recent sign-in for this (SB-02), and a bot cannot
      // answer "confirm it's you": fail closed with the Settings route.
      return "step_up";
    }
  }
  return "setting";
}

/** Plain words for a `bot.update` card; only names and modes, never a value. */
function describeBotUpdate(
  current: Bot | null,
  p: Record<string, unknown>,
  state: ConfigState,
  userId: UserId,
): string {
  const parts: string[] = [];
  if (Array.isArray(p.tools)) {
    const next = new Set(p.tools.map(String));
    const before = new Set(current?.tools ?? []);
    const added = [...next].filter((t) => !before.has(t));
    const removed = [...before].filter((t) => !next.has(t));
    if (added.length) parts.push(`add tools ${added.join(", ")}`);
    if (removed.length) parts.push(`remove tools ${removed.join(", ")}`);
  }
  if (Array.isArray(p.skills)) {
    const next = new Set(p.skills.map(String));
    const before = new Set(current?.skills ?? []);
    const added = [...next].filter((s) => !before.has(s));
    const removed = [...before].filter((s) => !next.has(s));
    if (added.length) parts.push(`add skills ${added.join(", ")}`);
    if (removed.length) parts.push(`remove skills ${removed.join(", ")}`);
  }
  if (p.allowedDevices !== undefined) {
    if (p.allowedDevices === "all") {
      parts.push("reach every device");
    } else if (Array.isArray(p.allowedDevices)) {
      const names = p.allowedDevices.map((id) => {
        const device = state.device(userId, String(id) as DeviceId);
        return nameOf(device?.name ?? String(id));
      });
      parts.push(
        names.length === 0 ? "reach no device" : `reach ${names.join(", ")}`,
      );
    }
  }
  if (p.visibility !== undefined || Array.isArray(p.sharedWith)) {
    const shared = Array.isArray(p.sharedWith)
      ? p.sharedWith.length > 0
      : p.visibility === "shared";
    parts.push(shared ? "share it" : "stop sharing it");
  }
  if (p.safetyPreset !== undefined) {
    parts.push(
      p.safetyPreset === null
        ? "clear its safety preset"
        : `set its safety preset to ${String(p.safetyPreset)}`,
    );
  }
  if (p.sandbox !== undefined && typeof p.sandbox === "object" && p.sandbox) {
    parts.push(
      `widen its sandbox to ${String((p.sandbox as Bot["sandbox"]).mode)}`,
    );
  }
  if (p.ownerCanRead !== undefined) {
    parts.push(
      p.ownerCanRead ? "let its owner read conversations" : "stop owner reads",
    );
  }
  if (p.sharedMemory !== undefined) {
    parts.push(p.sharedMemory ? "share its memory" : "keep memory private");
  }
  return parts.join(", ") || "no change";
}

function actionOf(raw: Record<string, unknown>) {
  const action = raw.action;
  if (typeof action !== "string" || !Object.hasOwn(CONFIG_ACTIONS, action)) {
    return null;
  }
  const name = action as ConfigActionName;
  return { name, spec: CONFIG_ACTIONS[name] };
}

function verdictOf(
  spec: ActionSpec,
  params: Record<string, unknown>,
  state: ConfigState,
  userId: UserId,
): Verdict {
  if (spec.level !== "mixed") return spec.level;
  return spec.judge?.(params, state, userId) ?? "setting";
}

/** The card/audit line; a broken lookup must not block the change itself. */
function describe(
  spec: ActionSpec,
  params: Record<string, unknown>,
  state: ConfigState,
  userId: UserId,
): string {
  try {
    return summaryOf(spec.describe(params, state, userId));
  } catch {
    return "Change a BokyBot setting";
  }
}

async function read(
  options: ConfigToolsOptions,
  userId: UserId,
  method: ClientMethod,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  return options.dispatch(userId, method, params);
}

/**
 * OB-68: the explicit `usage` section names every person whose budget the owner may read.
 * Another person's display name is their text, not the owner's own configuration, so that
 * read adds `other_user` and a bot-profile change after it still asks a person. The whole
 * snapshot masks those names, so it stays the owner's own configuration.
 */
function namesAnotherPerson(
  options: ConfigToolsOptions,
  userId: UserId,
  section: SettingsSection | undefined,
): boolean {
  if (section !== "usage") return false;
  return options.people(userId).some((person) => person.id !== userId);
}

/** The owner's own view of their Hub, section by section; no key, ref or email. */
async function snapshot(
  options: ConfigToolsOptions,
  userId: UserId,
  section: SettingsSection | undefined,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const want = (s: SettingsSection) => section === undefined || section === s;
  const user = options.user(userId);

  if (want("settings")) {
    const [hub, approval, reasoning] = await Promise.all([
      read(options, userId, "hub.settings.get"),
      read(options, userId, "brain.approval.get"),
      read(options, userId, "reasoning.default.get"),
    ]);
    const approvalBrain = objectOf(approval).brain;
    out.settings = {
      approvalMode: user?.approvalMode ?? DEFAULT_APPROVAL_MODE,
      approvalBrain:
        approvalBrain === null || approvalBrain === undefined
          ? null
          : brainId(approvalBrain as BotBrain),
      defaultReasoning: objectOf(reasoning).effort ?? null,
      hub: hub as HubSettings,
    };
  }

  // One brain read serves both sections; `brain.list` is owner-only and scans harnesses.
  const brainAnswer =
    want("brains") || want("runtimes")
      ? objectOf(await read(options, userId, "brain.list"))
      : {};
  const listedBrains: BrainView[] = Array.isArray(brainAnswer.brains)
    ? (brainAnswer.brains as BrainView[])
    : [];

  if (want("runtimes")) {
    out.runtimes = (
      ["claude-code", "codex", "grok", "opencode", "commandcode"] as const
    ).map((id) => ({
      id,
      enabled: options.runtimeEnabled(id),
      brains: listedBrains
        .filter((b) => b.ref.kind === "harness" && b.ref.runtimeId === id)
        .map((b) => ({
          id: b.id,
          label: noEmail(brainLabel(b)),
          ready: b.ready,
        })),
    }));
  }

  if (want("brains")) {
    out.brains = listedBrains.slice(0, 64).map((b) => ({
      id: b.id,
      kind: b.ref.kind,
      label: noEmail(brainLabel(b)),
      ready: b.ready,
      ...(b.reason !== undefined ? { reason: noEmail(b.reason) } : {}),
      models: b.models.length,
    }));
  }

  if (want("providers")) {
    const answer = objectOf(await read(options, userId, "provider.list"));
    const providers = Array.isArray(answer.providers) ? answer.providers : [];
    out.providers = providers.slice(0, 64).map((p) => {
      const entry = objectOf(p);
      const models = Array.isArray(entry.models) ? entry.models : [];
      return {
        id: String(entry.id ?? ""),
        name: nameOf(String(entry.name ?? "")),
        kind: entry.kind,
        enabled: entry.enabled === true,
        hasKey: entry.hasKey === true,
        ...(safeBaseUrl(entry.baseUrl) !== undefined
          ? { baseUrl: safeBaseUrl(entry.baseUrl) }
          : {}),
        models: models.slice(0, MODELS_PER_PROVIDER).map(String),
        modelCount: models.length,
      };
    });
  }

  if (want("capabilities")) {
    const answer = objectOf(await read(options, userId, "capability.list"));
    const offers = Array.isArray(answer.offers) ? answer.offers : [];
    out.capabilities = {
      selections: answer.selections ?? {},
      offers: offers.slice(0, 64).map((o) => {
        const entry = objectOf(o);
        const models = Array.isArray(entry.models) ? entry.models : [];
        return {
          slot: entry.slot,
          providerId: entry.providerId,
          providerName: nameOf(String(entry.providerName ?? "")),
          models: models.slice(0, MODELS_PER_OFFER).map(String),
          modelCount: models.length,
        };
      }),
    };
  }

  if (want("presets")) {
    const answer = objectOf(await read(options, userId, "modelPreset.list"));
    const presets = Array.isArray(answer.modelPresets)
      ? answer.modelPresets
      : [];
    out.modelPresets = presets.slice(0, 128).map((p) => {
      const entry = objectOf(p);
      return {
        id: String(entry.id ?? ""),
        name: nameOf(String(entry.name ?? "")),
        providerId: entry.providerId,
        model: entry.model,
        shared: entry.scope === "hub",
        mine: entry.mine === true,
      };
    });
  }

  if (want("bots")) {
    const answer = objectOf(await read(options, userId, "bot.list"));
    const bots = Array.isArray(answer.bots) ? answer.bots : [];
    out.bots = bots
      .filter((b) => objectOf(b).userId === userId)
      .slice(0, 256)
      .map((b) => {
        const entry = objectOf(b);
        return {
          id: String(entry.id ?? ""),
          name: nameOf(String(entry.name ?? "")),
          primary: entry.primary === true,
          model: entry.model,
          modelPresetId: entry.modelPresetId,
          reasoningEffort: entry.reasoningEffort,
          brain: entry.brain,
          tools: Array.isArray(entry.tools) ? entry.tools.map(String) : [],
          skills: Array.isArray(entry.skills) ? entry.skills.map(String) : [],
          allowedDevices: entry.allowedDevices,
          visibility: entry.visibility,
          sharedWith: Array.isArray(entry.sharedWith)
            ? entry.sharedWith.map(String)
            : [],
          sandbox: entry.sandbox,
          safetyPreset: entry.safetyPreset,
          ownerReadSince: entry.ownerReadSince,
          sharedMemory: entry.sharedMemory === true,
        };
      });
  }

  if (want("devices")) {
    const updates = new Map<DeviceId, unknown>();
    try {
      const status = ClientToHub["device.update.status"].result.parse(
        await read(options, userId, "device.update.status"),
      );
      for (const d of status.devices) {
        updates.set(d.deviceId, {
          stage: d.stage,
          available: d.updateAvailable,
          pushSupported: d.pushSupported,
          reason: d.unsupportedReason,
          progressPct: d.progressPct,
          errorCode: d.errorCode,
        });
      }
    } catch {
      // The Devices feature may be off. Keep the rest of the snapshot readable.
    }
    out.devices = options
      .devices(userId)
      .slice(0, 64)
      .map((d) => ({
        id: d.id,
        name: nameOf(d.name),
        kind: d.kind,
        status: d.status,
        sharedWith: d.sharedWith,
        policy: d.policy,
        botOnly: d.botOnly === true,
        update: updates.get(d.id),
      }));
  }

  if (want("routines")) {
    try {
      const answer = objectOf(await read(options, userId, "routine.list"));
      const routines = Array.isArray(answer.routines) ? answer.routines : [];
      out.routines = routines.slice(0, ROUTINES_MAX).map((r) => {
        const entry = objectOf(r);
        return {
          id: String(entry.id ?? ""),
          botId: entry.botId,
          title: nameOf(String(entry.title ?? "")),
          cron: entry.cron,
          timezone: entry.timezone,
          enabled: entry.enabled === true,
          nextRunAt: entry.nextRunAt,
          lastStatus: entry.lastStatus,
        };
      });
    } catch (e) {
      // A switched-off area refuses its client methods (DF-65); the rest of the snapshot
      // is still the owner's to read. The message names the rule, never a value.
      out.routines = {
        unavailable: e instanceof RpcError ? e.message : "routines are off",
      };
    }
  }

  if (want("pending")) {
    // Only ids and labels: a staged memory's text and a skill proposal's body are model
    // output (SEC-25, H-42), and the owner reads them in Memory or Skills, not in a tool
    // call the bot could have been steered to make.
    const memory = objectOf(await read(options, userId, "memory.pending"));
    const writes = Array.isArray(memory.writes) ? memory.writes : [];
    const proposals = objectOf(await read(options, userId, "skill.proposals"));
    const skills = Array.isArray(proposals.proposals)
      ? proposals.proposals
      : [];
    const curator = objectOf(
      await read(options, userId, "skill.curatorProposals"),
    );
    const curatorSkills = Array.isArray(curator.proposals)
      ? curator.proposals
      : [];
    out.pending = {
      memory: writes.slice(0, 64).map((w) => {
        const entry = objectOf(w);
        return {
          id: String(entry.id ?? ""),
          botId: entry.botId,
          target: entry.target,
          action: entry.action,
          reason: entry.reason,
          taintSources: Array.isArray(entry.taintSources)
            ? entry.taintSources.map(String)
            : [],
          createdAt: entry.createdAt,
        };
      }),
      skills: skills.slice(0, 64).map((p) => {
        const entry = objectOf(p);
        return {
          id: String(entry.id ?? ""),
          botId: entry.botId,
          kind: entry.kind,
          name: entry.name,
          tainted: entry.tainted === true,
          createdAt: entry.createdAt,
        };
      }),
      curatorSkills: curatorSkills.slice(0, 64).map((p) => {
        const entry = objectOf(p);
        return {
          id: String(entry.id ?? ""),
          kind: entry.kind,
          name: entry.name,
          sources: Array.isArray(entry.sources)
            ? entry.sources.map(String)
            : [],
          createdAt: entry.createdAt,
        };
      }),
    };
  }

  if (want("usage")) {
    const people = options.people(userId).slice(0, 64);
    const budgets: Record<string, unknown>[] = [];
    for (const person of people) {
      const usage = objectOf(
        await read(options, userId, "usage.get", {
          targetUserId: person.id,
          days: 1,
        }),
      );
      budgets.push({
        id: person.id,
        // OB-68: another person's display name is their text, not this owner's own
        // configuration. Only the explicit `usage` section carries it (and taints the
        // run); the whole snapshot names the owner only.
        ...(section === "usage" || person.id === userId
          ? { displayName: nameOf(person.displayName) }
          : {}),
        role: person.role,
        disabled: person.disabled,
        approvalMode: person.approvalMode ?? DEFAULT_APPROVAL_MODE,
        dailyTokens: usage.dailyTokens ?? null,
      });
    }
    out.usage = { budgets };
  }

  return out;
}

function renderSnapshot(snapshotValue: Record<string, unknown>): {
  output: string;
  truncated: boolean;
} {
  const text = JSON.stringify(snapshotValue);
  if (text.length <= READ_SETTINGS_MAX) {
    return { output: stripInvisible(text), truncated: false };
  }
  return {
    output: JSON.stringify({
      truncated: true,
      note: "These settings are too large to show at once; ask for one section with `section`.",
    }),
    truncated: true,
  };
}

/** One of the three tools, with the caller's identity and the reviewed table. */
export function configTools(options: ConfigToolsOptions): HubTool[] {
  // INV-03/INV-04: the run's own user, and the `primary` flag (never the name "Boss").
  const offeredTo = (userId: UserId, bot?: Bot) =>
    options.isOwner(userId) &&
    bot !== undefined &&
    bot.primary === true &&
    bot.userId === userId;

  const base = { source: "hub", taints: false, offeredTo } as const;

  const readSettings: HubTool = {
    ...base,
    // The snapshot carries text the run did not write: a device name its node reported,
    // provider model ids from the provider's catalogue, and bot/routine titles another
    // person may have set. Those are data, never instructions, so reading them taints the
    // run (INV-10) and the loop fences the output. `node_info` is the closest existing
    // source for remotely reported environment text; the enum has no `config` value.
    source: "node_info",
    taints: true,
    // OB-68: the owner's own configuration. Only a name another person wrote (the `usage`
    // section's display names) is added as `other_user` below, so it still blocks the
    // owner's bot-profile change without an approval.
    config: { read: true },
    def: readSettingsDef,
    run: async (args, ctx) => {
      if (!options.isOwner(ctx.userId)) return fail("not allowed");
      if (ctx.unattended) {
        return fail("a routine's run can't read the Hub's settings");
      }
      const section =
        typeof args.section === "string"
          ? (args.section as SettingsSection)
          : undefined;
      try {
        const value = await snapshot(options, ctx.userId, section);
        const rendered = renderSnapshot(value);
        return {
          status: "ok",
          output: rendered.output,
          truncated: rendered.truncated,
          ...(namesAnotherPerson(options, ctx.userId, section)
            ? { taintSources: ["other_user" as const] }
            : {}),
        };
      } catch (e) {
        if (e instanceof RpcError) return fail(e.message);
        return fail("the Hub's settings couldn't be read");
      }
    },
  };

  const runChange = async (
    tool: string,
    raw: Record<string, unknown>,
    ctx: HubToolContext,
    power: boolean,
  ): Promise<HubToolResult> => {
    if (!options.isOwner(ctx.userId)) return fail("not allowed");
    if (ctx.unattended) {
      return fail("a routine's run can't change the Hub's settings");
    }
    const found = actionOf(raw);
    if (!found) return fail(`${tool}: not an action this tool may take`);
    // Approving a device is a signed-in person's own act; no table row names one, and this
    // guard keeps a future row from reaching it without a session.
    if (SESSION_ONLY.has(found.spec.method)) {
      return fail(
        `${found.name}: that needs a signed-in person; do it in Settings`,
      );
    }
    const parsed = parseParams(found.spec, objectOf(raw.params));
    if (!parsed.ok) return fail(parsed.error);
    const verdict = verdictOf(
      found.spec,
      parsed.params,
      options.state,
      ctx.userId,
    );
    // OB-52: a step-up method (or a stored-state step-up such as a sandbox widening) is
    // change_power's alone, even when it narrows something, and it needs the person's click
    // to have proved a recent sign-in. The bot never sees a `reauth_required`: the UI's
    // modal answers the approval first, and only then does this run.
    const needsStepUp =
      methodRequiresStepUp(found.spec.method) || verdict === "step_up";
    if (needsStepUp && !power) {
      return fail(
        `${found.name}: that needs "confirm it's you"; use ${CHANGE_POWER_TOOL}`,
      );
    }
    if (!power && verdict === "power") {
      return fail(`${found.name}: that widens power; use ${CHANGE_POWER_TOOL}`);
    }
    let session: string | undefined;
    if (needsStepUp) {
      session = ctx.callId ? options.stepUpSession?.(ctx.callId) : undefined;
      if (session === undefined) {
        // No click proved it (or the proof was already used): fail closed, the same way the
        // handler would for a connection with no recent session.
        return fail(
          `${found.name}: that needs the person's recent sign-in, which only an approval they confirmed can give`,
        );
      }
    }
    const summary = describe(
      found.spec,
      parsed.params,
      options.state,
      ctx.userId,
    );
    let result: unknown;
    try {
      result = await options.dispatch(
        ctx.userId,
        found.spec.method,
        parsed.params,
        session,
      );
    } catch (e) {
      return fail(
        e instanceof RpcError ? e.message : `${found.name}: the change failed`,
      );
    }
    try {
      options.audit({
        userId: ctx.userId,
        botId: ctx.bot.id,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        tool,
        action: found.name,
        summary,
      });
    } catch {
      // The change is applied; a failed audit-line write must not turn it into an error
      // the model retries. The loop's own tool.call row already records this call.
    }
    return ok(acknowledgement(summary, result));
  };

  const summarize = (args: Record<string, unknown>, userId: UserId): string => {
    const found = actionOf(args);
    if (!found) return "Change a BokyBot setting";
    const parsed = parseParams(found.spec, objectOf(args.params));
    return parsed.ok
      ? describe(found.spec, parsed.params, options.state, userId)
      : "Change a BokyBot setting";
  };

  /**
   * OB-68: a `change_setting` that changes only one of the owner's own bots' profile in a
   * way that narrows or leaves power alone. Anything about sharing (`visibility`,
   * `sharedWith`) or the owner-read/memory flags stays a person's decision even
   * when it narrows, and `change_power`'s actions are never this.
   */
  const changesOwnBot = (
    args: Record<string, unknown>,
    userId: UserId,
  ): boolean => {
    const found = actionOf(args);
    if (found?.spec.method !== "bot.update") return false;
    const parsed = parseParams(found.spec, objectOf(args.params));
    if (!parsed.ok) return false;
    for (const key of [
      "visibility",
      "sharedWith",
      "ownerCanRead",
      "sharedMemory",
    ]) {
      if (key in parsed.params) return false;
    }
    const current = options.state.bot(
      userId,
      String(parsed.params.botId ?? "") as BotId,
    );
    if (!current || current.userId !== userId) return false;
    return (
      verdictOf(found.spec, parsed.params, options.state, userId) === "setting"
    );
  };

  const changeSetting: HubTool = {
    ...base,
    config: {
      change: (args, ctx) =>
        options.isOwner(ctx.userId) &&
        ctx.bot.userId === ctx.userId &&
        changesOwnBot(args, ctx.userId),
    },
    def: changeSettingDef,
    summarize: (args, userId) => summarize(args, userId),
    run: (args, ctx) => runChange(CHANGE_SETTING_TOOL, args, ctx, false),
  };

  const changePower: HubTool = {
    ...base,
    def: changePowerDef,
    summarize: (args, userId) => summarize(args, userId),
    run: (args, ctx) => runChange(CHANGE_POWER_TOOL, args, ctx, true),
  };

  return [readSettings, changeSetting, changePower];
}

/** Exposed for the registry test: every method the table can reach. */
export function configActionMethods(): readonly string[] {
  return Object.values(CONFIG_ACTIONS).map((a) => a.method);
}

/**
 * OB-52: whether a *stored* `change_power` call needs a recent sign-in at its approval
 * click. The approvals service injects this and reads the approval's own tool and args
 * (`assemble.ts`), never `approval.respond`'s params, so a client cannot skip the step-up
 * by answering differently. `false` for any other tool: only `change_power` carries these
 * actions, and only after the policy forced a person to see the card.
 */
export function changePowerNeedsStepUp(
  tool: string,
  args: Record<string, unknown>,
  state: ConfigState,
  userId: UserId,
): boolean {
  if (tool !== CHANGE_POWER_TOOL) return false;
  const found = actionOf(args);
  if (!found) return false;
  if (methodRequiresStepUp(found.spec.method)) return true;
  const parsed = parseParams(found.spec, objectOf(args.params));
  if (!parsed.ok) return false;
  return verdictOf(found.spec, parsed.params, state, userId) === "step_up";
}
