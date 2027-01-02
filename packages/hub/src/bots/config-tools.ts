/**
 * OB-52/OB-68: owner primary-bot config tools (`read_settings`, `change_setting`, `change_power`).
 * Dispatches reviewed actions through `ClientToHub` handlers; never exposes secrets/keys/emails.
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

export const BOSS_CONFIG_TOOLS: ReadonlySet<string> = new Set([
  READ_SETTINGS_TOOL,
  CHANGE_SETTING_TOOL,
  CHANGE_POWER_TOOL,
]);

export const READ_SETTINGS_MAX = 96_000;
const MODELS_PER_PROVIDER = 40;
const MODELS_PER_OFFER = 20;
const ROUTINES_MAX = 64;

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

/**
 * Sections readable by a non-owner member's private primary bot.
 * Hub-wide admin sections (`runtimes`, `capabilities`) remain owner-only and fail closed.
 */
export const MEMBER_SETTINGS_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  "settings",
  "brains",
  "providers",
  "presets",
  "bots",
  "devices",
  "routines",
  "pending",
  "usage",
]);

/**
 * Actions permitted for a non-owner member's private primary bot.
 * Every action not listed here is a Hub-wide admin control and fails closed for members.
 * Underlying RPC handlers also enforce strict `userId` ownership and member sandbox caps.
 */
export const MEMBER_CONFIG_ACTIONS: ReadonlySet<string> = new Set([
  "modelPreset.add",
  "modelPreset.update",
  "modelPreset.remove",
  "bot.update",
  "routine.create",
  "routine.update",
  "routine.delete",
  "provider.update",
  "provider.remove",
  "device.setPolicy",
  "device.share",
  "user.setApprovalMode",
  "approval.setBotDeviceMode",
  "mcp.approve",
  "mcp.setServer",
  "memory.reject",
]);

const isPrivatePrimary = (userId: UserId, bot?: Bot): boolean =>
  bot !== undefined &&
  bot.primary === true &&
  bot.userId === userId &&
  bot.visibility === "personal" &&
  (bot.sharedWith?.length ?? 0) === 0;

type ClientMethod = keyof typeof ClientToHub;
const SESSION_ONLY: ReadonlySet<string> = new Set<string>(SESSION_ONLY_METHODS);
const HANDLER_STEP_UP: ReadonlySet<string> = new Set(["hub.settings.set"]);

export function methodRequiresStepUp(method: string): boolean {
  return (
    (STEP_UP_METHODS as readonly string[]).includes(method) ||
    HANDLER_STEP_UP.has(method)
  );
}

export interface ConfigState {
  bot(userId: UserId, id: BotId): Bot | null;
  bots?(userId: UserId): readonly Bot[];
  device(userId: UserId, id: DeviceId): Device | null;
  provider(userId: UserId, id: ProviderId): Provider | null;
  preset(userId: UserId, id: ModelPresetId): ModelPreset | null;
  routine(userId: UserId, id: RoutineId): Routine | null;
  selections(userId: UserId): CapabilitySelections;
  folderRoots(): readonly string[];
  person(id: UserId): User | null;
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
  dispatch(
    userId: UserId,
    method: ClientMethod,
    params: Record<string, unknown>,
    session?: string,
  ): Promise<unknown>;
  stepUpSession?(callId: ToolCallId | undefined): string | undefined;
  state: ConfigState;
  user(userId: UserId): User | null;
  people(userId: UserId): User[];
  devices(userId: UserId): Device[];
  runtimeEnabled(id: string): boolean;
  audit(change: ConfigChangeAudit): void;
}

type Verdict = "setting" | "power" | "step_up";
type DescribeFn = (
  p: Record<string, unknown>,
  s: ConfigState,
  u: UserId,
) => string;

interface ActionSpec {
  method: ClientMethod;
  level: "setting" | "power" | "mixed";
  stepUp?: true;
  only?: readonly string[];
  judge?: (p: Record<string, unknown>, s: ConfigState, u: UserId) => Verdict;
  describe: DescribeFn;
}

const RUNTIME_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};
const runtimeName = (v: unknown) =>
  typeof v === "string" ? (RUNTIME_NAMES[v] ?? nameOf(v)) : "a harness";

const MODE_WORDS: Record<ApprovalMode, string> = {
  paranoid: "Paranoid (ask me before running actions)",
  auto: "Auto (Boss approves automatically and asks me only when it thinks I should deny)",
  yolo: "Yolo (no approvals at all)",
};
const modeWords = (raw: unknown) => {
  const m = typeof raw === "string" ? normalizeApprovalMode(raw) : undefined;
  return m === undefined ? undefined : MODE_WORDS[m];
};
const POLICY_MODE_WORDS: Record<PolicyMode, string> = {
  auto: "run without asking",
  ask: "ask",
  deny: "deny",
};
const POLICY_RISKS = ["read", "write", "exec", "destructive"] as const;
const MCP_MODE_WORDS: Record<string, string> = {
  on: "run its tools without asking",
  ask: "ask before each of its tool calls",
  off: "turn it off",
};
const HUB_SETTING_WORDS: Record<string, string> = {
  sharing: "sharing between users",
  routines: "routines",
  projects: "projects",
  devices: "devices",
  runtimeSandbox: "the OS sandbox for Codex and Claude Code",
};
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g;
const noEmail = (t: string) => t.replace(EMAIL, "[account]");
const objectOf = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const arrOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const subset = (next: readonly string[], cur: readonly string[]) =>
  next.every((n) => cur.includes(n));

function cleanLine(text: string, max: number): string {
  const clean = stripInvisible(text)
    .replaceAll("<<<", "‹‹‹")
    .replaceAll(">>>", "›››")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}
const nameOf = (t: string) => cleanLine(t, 80);
const summaryOf = (t: string) => cleanLine(t, 240);

function deviceNameOf(s: ConfigState, u: UserId, raw: unknown): string {
  const d = s.device(u, String(raw ?? "") as DeviceId);
  return nameOf(d?.name ?? (typeof raw === "string" ? raw : "a device"));
}

function providerNameOf(s: ConfigState, u: UserId, raw: unknown): string {
  const p = s.provider(u, String(raw ?? "") as ProviderId);
  return nameOf(p?.name ?? String(raw ?? ""));
}

function acctLabelOf(s: ConfigState, runtimeId: unknown, accountId: unknown) {
  const aid = typeof accountId === "string" ? accountId : "";
  const label = aid ? s.accountLabel(String(runtimeId ?? ""), aid) : undefined;
  return { aid, label };
}

function describePolicyChange(
  cur: Device["policy"] | undefined,
  next: Device["policy"],
): string {
  const parts = POLICY_RISKS.map((r) => {
    const a = cur?.[r];
    const b = next[r];
    return a === undefined || a === b
      ? `${r} ${POLICY_MODE_WORDS[b]}`
      : `${r} ${POLICY_MODE_WORDS[a]} → ${POLICY_MODE_WORDS[b]}`;
  });
  if (cur !== undefined) {
    const bt = [...(cur.autoWhenTainted ?? [])].sort().join(", ");
    const at = [...(next.autoWhenTainted ?? [])].sort().join(", ");
    if (bt !== at) {
      parts.push(
        at === "" ? "nothing runs unasked when tainted" : `when tainted: ${at}`,
      );
    }
  }
  return parts.join(", ");
}

function describeBrain(raw: unknown, s: ConfigState, u: UserId): string {
  const b = objectOf(raw);
  const model =
    typeof b.model === "string" && b.model.trim() !== ""
      ? nameOf(b.model)
      : undefined;
  if (b.kind === "api") {
    const provider = providerNameOf(s, u, b.providerId);
    return model ? `${provider} · ${model}` : `${provider} (Auto)`;
  }
  const rt = runtimeName(b.runtimeId);
  const { aid, label } = acctLabelOf(s, b.runtimeId, b.accountId);
  const base = label
    ? `${rt} (${nameOf(label)})`
    : aid !== "" && aid !== "default"
      ? `${rt} (${nameOf(aid)})`
      : rt;
  return model ? `${base} · ${model}` : base;
}

const PRESET_RANK = { cautious: 0, balanced: 1, full_access: 2 } as const;

function botUpdateVerdict(cur: Bot, p: Record<string, unknown>): Verdict {
  if (
    p.sandbox &&
    typeof p.sandbox === "object" &&
    widensSandbox(cur.sandbox, p.sandbox as Bot["sandbox"])
  ) {
    return "step_up";
  }
  if (
    (p.allowSubtaskModels === true && cur.allowSubtaskModels !== true) ||
    (p.allowOtherBrains === true && cur.allowOtherBrains !== true)
  ) {
    return "step_up";
  }
  if (Array.isArray(p.tools) && !subset(p.tools.map(String), cur.tools)) {
    return "power";
  }
  if (Array.isArray(p.skills) && !subset(p.skills.map(String), cur.skills)) {
    return "power";
  }
  if (p.allowedDevices === "all" && cur.allowedDevices !== "all") {
    return "power";
  }
  if (
    Array.isArray(p.allowedDevices) &&
    cur.allowedDevices !== "all" &&
    !subset(p.allowedDevices.map(String), cur.allowedDevices)
  ) {
    return "power";
  }
  if (
    Array.isArray(p.sharedWith) &&
    !subset(p.sharedWith.map(String), cur.sharedWith ?? [])
  ) {
    return "power";
  }
  if (p.visibility === "shared" && cur.visibility !== "shared") return "power";
  if (p.ownerCanRead === true || p.sharedMemory === true) return "power";
  const preset = p.safetyPreset;
  if (preset === null && cur.safetyPreset !== undefined) return "power";
  if (typeof preset === "string" && preset in PRESET_RANK) {
    const wanted = preset as keyof typeof PRESET_RANK;
    const before = new Set(autoDeviceTools(cur, DEVICE_TOOL_NAMES));
    const after = autoDeviceTools(
      { ...cur, safetyPreset: wanted },
      DEVICE_TOOL_NAMES,
    );
    if (after.some((t) => !before.has(t))) return "power";
    const from =
      cur.safetyPreset === undefined
        ? PRESET_RANK.full_access
        : PRESET_RANK[cur.safetyPreset];
    if (PRESET_RANK[wanted] > from) return "power";
  }
  return "setting";
}

function listDiff(label: string, before: readonly string[], next: unknown[]) {
  const nSet = new Set(next.map(String));
  const bSet = new Set(before);
  const added = [...nSet].filter((x) => !bSet.has(x));
  const removed = [...bSet].filter((x) => !nSet.has(x));
  const out: string[] = [];
  if (added.length) out.push(`add ${label} ${added.join(", ")}`);
  if (removed.length) out.push(`remove ${label} ${removed.join(", ")}`);
  return out;
}

function describeBotUpdate(
  cur: Bot | null,
  p: Record<string, unknown>,
  s: ConfigState,
  u: UserId,
): string {
  const parts: string[] = [];
  if (Array.isArray(p.tools))
    parts.push(...listDiff("tools", cur?.tools ?? [], p.tools));
  if (Array.isArray(p.skills))
    parts.push(...listDiff("skills", cur?.skills ?? [], p.skills));
  if (p.allowedDevices === "all") parts.push("reach every device");
  else if (Array.isArray(p.allowedDevices)) {
    const names = p.allowedDevices.map((id) => deviceNameOf(s, u, id));
    parts.push(names.length ? `reach ${names.join(", ")}` : "reach no device");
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
  if (p.sandbox && typeof p.sandbox === "object") {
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
  if (typeof p.allowSubtaskModels === "boolean") {
    parts.push(
      p.allowSubtaskModels
        ? "allow other models on its brain for subtasks without asking"
        : "require approval for bigger/unknown models on its brain for subtasks",
    );
  }
  if (typeof p.allowOtherBrains === "boolean") {
    parts.push(
      p.allowOtherBrains
        ? "allow routing subtasks to other accessible brains without asking"
        : "require approval before routing subtasks to other brains",
    );
  }
  return parts.join(", ") || "no change";
}

const pwr = <M extends ClientMethod>(
  method: M,
  describe: DescribeFn,
  only?: readonly string[],
): ActionSpec => ({
  method,
  level: "power",
  stepUp: true,
  ...(only ? { only } : {}),
  describe,
});

export const CONFIG_ACTIONS = {
  "reasoning.default.set": {
    method: "reasoning.default.set",
    level: "setting",
    describe: (p) =>
      p.effort == null
        ? "Use the provider's default reasoning effort"
        : `Set the default reasoning effort to "${String(p.effort)}"`,
  },
  "modelPreset.add": {
    method: "modelPreset.add",
    level: "mixed",
    only: [
      "name",
      "providerId",
      "model",
      "temperature",
      "thinkingBudget",
      "shared",
    ],
    judge: (p) => (p.shared === true ? "power" : "setting"),
    describe: (p, s, u) =>
      `Add the named model "${String(p.name ?? "")}" (${providerNameOf(s, u, p.providerId)} · ${String(p.model ?? "")})${p.shared === true ? " shared with every user" : ""}`,
  },
  "modelPreset.update": {
    method: "modelPreset.update",
    level: "mixed",
    only: [
      "modelPresetId",
      "name",
      "providerId",
      "model",
      "temperature",
      "thinkingBudget",
      "shared",
    ],
    judge: (p, s, u) => {
      if (p.shared === true) return "power";
      const cur = s.preset(u, String(p.modelPresetId ?? "") as ModelPresetId);
      const providerOrModelChanged =
        (typeof p.providerId === "string" &&
          p.providerId !== cur?.providerId) ||
        (typeof p.model === "string" && p.model !== cur?.model);
      if (cur?.scope === "hub" && providerOrModelChanged) {
        return "power";
      }
      if (
        cur &&
        providerOrModelChanged &&
        (s.bots?.(u) ?? []).some(
          (b) =>
            b.modelPresetId === cur.id &&
            (b.visibility === "shared" || (b.sharedWith?.length ?? 0) > 0),
        )
      ) {
        return "power";
      }
      return "setting";
    },
    describe: (p, s, u) => {
      const cur = s.preset(u, String(p.modelPresetId ?? "") as ModelPresetId);
      const suffix =
        p.shared === true
          ? ", sharing it with every user"
          : p.shared === false
            ? ", making it private again"
            : "";
      return `Change the named model "${nameOf(String(p.name ?? cur?.name ?? p.modelPresetId ?? ""))}"${suffix}`;
    },
  },
  "modelPreset.remove": {
    method: "modelPreset.remove",
    level: "setting",
    describe: (p, s, u) =>
      `Remove the named model "${nameOf(s.preset(u, String(p.modelPresetId ?? "") as ModelPresetId)?.name ?? String(p.modelPresetId ?? ""))}"`,
  },
  "capability.set": {
    method: "capability.set",
    level: "mixed",
    judge: (p, s, u) => {
      if (p.selection == null) return "setting";
      const cur = objectOf(s.selections(u))[String(p.slot ?? "")];
      return cur !== undefined && sameJson(cur, p.selection)
        ? "setting"
        : "power";
    },
    describe: (p, s, u) => {
      if (p.selection == null) {
        return `Turn the ${String(p.slot ?? "")} capability off`;
      }
      const sel = objectOf(p.selection);
      const src = capabilitySelectionSource(
        sel as unknown as Pick<CapabilitySelection, "source" | "providerId">,
      );
      const label =
        src?.kind === "provider"
          ? providerNameOf(s, u, src.providerId)
          : src?.kind === "brain"
            ? nameOf(
                `${runtimeName(parseBrainId(src.brainId)?.runtimeId ?? "")} brain`,
              )
            : src?.kind === "vault"
              ? "a vault key"
              : src?.kind === "builtin"
                ? "built-in free web search"
                : "a source";
      return `Turn the ${String(p.slot ?? "")} capability on with ${label} · ${String(sel.model ?? "")}`;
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
      "allowSubtaskModels",
      "allowOtherBrains",
    ],
    judge: (p, s, u) => {
      const cur = s.bot(u, String(p.botId ?? "") as BotId);
      return cur ? botUpdateVerdict(cur, p) : "setting";
    },
    describe: (p, s, u) => {
      const cur = s.bot(u, String(p.botId ?? "") as BotId);
      return `Change the bot "${nameOf(cur?.name ?? String(p.botId ?? ""))}": ${describeBotUpdate(cur, p, s, u)}`;
    },
  },
  "routine.create": {
    method: "routine.create",
    level: "power",
    describe: (p, s, u) => {
      const bot = s.bot(u, String(p.botId ?? "") as BotId);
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
    judge: (p) =>
      Object.keys(p)
        .filter((k) => k !== "routineId")
        .every((k) => k === "title" || (k === "enabled" && p.enabled === false))
        ? "setting"
        : "power",
    describe: (p, s, u) => {
      const r = s.routine(u, String(p.routineId ?? "") as RoutineId);
      const fields = Object.keys(p)
        .filter((k) => k !== "routineId")
        .join(", ");
      return `Change the routine "${nameOf(r?.title ?? String(p.routineId ?? ""))}": ${fields || "nothing"}`;
    },
  },
  "routine.delete": {
    method: "routine.delete",
    level: "setting",
    describe: (p, s, u) =>
      `Delete the routine "${nameOf(s.routine(u, String(p.routineId ?? "") as RoutineId)?.title ?? String(p.routineId ?? ""))}"`,
  },
  "runtime.enable": pwr(
    "runtime.enable",
    (p) =>
      `${p.enabled === true ? "Turn on" : "Turn off"} the ${runtimeName(p.runtimeId)} brain`,
  ),
  "brain.approval.set": pwr("brain.approval.set", (p, s, u) =>
    p.brain == null
      ? "Reset the Approval brain to Automatic"
      : `Use ${describeBrain(p.brain, s, u)} as the Approval brain`,
  ),
  "brain.computerUse.set": pwr("brain.computerUse.set", (p, s, u) =>
    p.brain == null
      ? "Reset the Computer Use brain to Automatic"
      : `Use ${describeBrain(p.brain, s, u)} as the Computer Use brain`,
  ),
  "brain.backup.set": pwr("brain.backup.set", (p, s, u) =>
    p.brain == null
      ? "Clear the Hub default Backup brain"
      : `Use ${describeBrain(p.brain, s, u)} as the Hub default Backup brain`,
  ),
  "runtime.install": pwr(
    "runtime.install",
    (p) =>
      `Install the ${runtimeName(p.runtimeId)} brain's command-line tool on the Hub's host`,
  ),
  "runtime.check": pwr(
    "runtime.check",
    (p) => `Check the ${runtimeName(p.runtimeId)} brain's command-line tool`,
  ),
  "runtime.account.rename": pwr("runtime.account.rename", (p, s) => {
    const { aid, label } = acctLabelOf(s, p.runtimeId, p.accountId);
    return `Rename the ${runtimeName(p.runtimeId)} account "${nameOf(label ?? (aid || "an account"))}" to "${nameOf(String(p.label ?? ""))}"`;
  }),
  "runtime.account.remove": pwr("runtime.account.remove", (p, s) => {
    const { aid, label } = acctLabelOf(s, p.runtimeId, p.accountId);
    return `Remove the ${runtimeName(p.runtimeId)} account "${nameOf(label ?? (aid || "an account"))}" from the Hub`;
  }),
  "provider.update": pwr(
    "provider.update",
    (p, s, u) => {
      const cur = s.provider(u, String(p.providerId ?? "") as ProviderId);
      const parts: string[] = [];
      if (typeof p.name === "string" && p.name !== cur?.name) {
        parts.push(`rename it to "${nameOf(p.name)}"`);
      }
      if (p.enabled === false) parts.push("turn it off");
      if (p.enabled === true) parts.push("turn it on");
      if (p.modelFilter !== undefined) {
        parts.push("change which of its models are offered");
      }
      return `Change the provider "${nameOf(cur?.name ?? String(p.providerId ?? ""))}"${parts.length ? `: ${parts.join(", ")}` : ""}`;
    },
    ["providerId", "modelFilter", "name", "enabled"],
  ),
  "provider.remove": pwr(
    "provider.remove",
    (p, s, u) =>
      `Remove the provider "${providerNameOf(s, u, p.providerId)}" and its key from the Hub`,
  ),
  "device.update.push": pwr(
    "device.update.push",
    (p, s, u) =>
      `Update and restart the node on "${deviceNameOf(s, u, p.deviceId)}"${p.queueIfOffline === true ? " when it connects if offline" : " if online"}`,
  ),
  "device.update.pushAll": pwr("device.update.pushAll", (p) =>
    p.queueIfOffline === true
      ? "Update and restart all eligible nodes you own, including offline nodes when they reconnect"
      : "Update and restart all eligible online nodes you own",
  ),
  "device.setPolicy": pwr("device.setPolicy", (p, s, u) => {
    const dev = s.device(u, String(p.deviceId ?? "") as DeviceId);
    const name = nameOf(
      dev?.name ?? (typeof p.deviceId === "string" ? p.deviceId : "a device"),
    );
    const mode =
      typeof p.mode === "string" ? normalizeApprovalMode(p.mode) : undefined;
    if (typeof p.mode === "string" && mode === undefined) {
      return `Set the device "${name}" to ${nameOf(p.mode)}`;
    }
    const next =
      mode !== undefined
        ? approvalPolicy(mode)
        : (objectOf(p.policy) as Device["policy"]);
    const detail = describePolicyChange(dev?.policy, next);
    return mode !== undefined
      ? `Set the device "${name}" to ${MODE_WORDS[mode]}: ${detail}`
      : `Change the device "${name}" policy: ${detail}`;
  }),
  "device.setBotOnly": pwr("device.setBotOnly", (p, s, u) => {
    const name = deviceNameOf(s, u, p.deviceId);
    return p.botOnly === true
      ? `Mark the device "${name}" as for bots only, so a command that asks for root runs there without asking`
      : `Stop marking the device "${name}" as for bots only`;
  }),
  "device.share": pwr("device.share", (p, s, u) => {
    const target = s.person(String(p.targetUserId ?? "") as UserId);
    return `${p.shared === true ? "Share" : "Stop sharing"} the device "${deviceNameOf(s, u, p.deviceId)}" with ${nameOf(target?.displayName ?? "another user")}`;
  }),
  "user.setApprovalMode": pwr("user.setApprovalMode", (p, s, u) => {
    const words = modeWords(p.mode) ?? "another mode";
    const who = s.person(u)?.displayName;
    return who
      ? `Set ${nameOf(who)}'s approval mode to ${words}`
      : `Set your approval mode to ${words}`;
  }),
  "approval.setBotDeviceMode": pwr("approval.setBotDeviceMode", (p, s, u) => {
    const bot = s.bot(u, String(p.botId ?? "") as BotId);
    const botName = nameOf(bot?.name ?? String(p.botId ?? "a bot"));
    const devName = deviceNameOf(s, u, p.deviceId);
    if (p.mode == null) {
      return `Reset ${botName}'s approval mode on "${devName}" to your default`;
    }
    const words = modeWords(p.mode) ?? "another mode";
    return `Set ${botName}'s approval mode on "${devName}" to ${words}`;
  }),
  "usage.setBudget": pwr("usage.setBudget", (p, s) => {
    const who = nameOf(
      s.person(String(p.targetUserId ?? "") as UserId)?.displayName ?? "a user",
    );
    return p.dailyTokens == null
      ? `Remove ${who}'s daily token budget`
      : `Set ${who}'s daily token budget to ${String(p.dailyTokens)} tokens`;
  }),
  "mcp.approve": pwr(
    "mcp.approve",
    (p, s, u) =>
      `Approve the MCP tool "${nameOf(String(p.tool ?? "a tool"))}" on the device "${deviceNameOf(s, u, p.deviceId)}"`,
  ),
  "mcp.setServer": pwr(
    "mcp.setServer",
    (p, s, u) =>
      `Set the MCP server "${nameOf(String(p.server ?? ""))}" on the device "${deviceNameOf(s, u, p.deviceId)}" to ${MCP_MODE_WORDS[String(p.mode ?? "")] ?? "a new mode"}`,
  ),
  "registry.install": pwr(
    "registry.install",
    (p) => `Install the registry skill "${nameOf(String(p.name ?? ""))}"`,
  ),
  "skill.setSkillPinned": pwr("skill.setSkillPinned", (p) =>
    p.pinned === true
      ? `Pin the skill "${nameOf(String(p.name ?? ""))}", so the curator never disables or merges it`
      : `Unpin the skill "${nameOf(String(p.name ?? ""))}"`,
  ),
  "skill.setCuratorConfig": pwr(
    "skill.setCuratorConfig",
    () =>
      "Change the skill curator's settings: what it reviews and which skills it may touch",
  ),
  "folder.roots.set": pwr("folder.roots.set", (p, s) => {
    const next = arrOf(p.roots).map(String);
    const before = s.folderRoots();
    const added = next.filter((r) => !before.includes(r)).map(nameOf);
    const removed = before.filter((r) => !next.includes(r)).map(nameOf);
    const parts = [
      ...(added.length ? [`add ${added.join(", ")}`] : []),
      ...(removed.length ? [`remove ${removed.join(", ")}`] : []),
    ];
    return parts.length
      ? `Change the folders bots may use: ${parts.join("; ")}`
      : "Keep the same folders bots may use";
  }),
  "hub.settings.set": pwr(
    "hub.settings.set",
    (p) =>
      `${p.value === true ? "Turn on" : "Turn off"} ${HUB_SETTING_WORDS[String(p.key ?? "")] ?? nameOf(String(p.key ?? "a switch"))}`,
  ),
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

export const readSettingsDef = defineTool({
  name: READ_SETTINGS_TOOL,
  description:
    "Check this first for any question about how BokyBot is set up (bots, brains, devices, providers, routines, switches). Never returns secrets, keys, vault refs, account emails or bot instructions. Pass `section` to read one part.",
  params: z.object({ section: z.enum(SETTINGS_SECTIONS).optional() }),
  targetable: false,
  risk: "read",
});

export const changeSettingDef = defineTool({
  name: CHANGE_SETTING_TOOL,
  description:
    'Make a BokyBot setting narrower or keep it the same (turn off, rename, remove, pause, reject). Refuses with "use change_power" if a change widens power or needs step-up. Never handles secrets, keys, sign-ins, pairing, passkeys or accounts.',
  params: ActionParams,
  targetable: false,
  risk: "write",
});

export const changePowerDef = defineTool({
  name: CHANGE_POWER_TOOL,
  description:
    "Widen what a bot or device can do, turn something on, or run a step-up setting change; always asks the user on an approval card first. Never handles secrets, keys, sign-ins, pairing, passkeys or the audit log.",
  params: ActionParams,
  targetable: false,
  risk: "write",
});

const ok = (value: unknown): HubToolResult => ({
  status: "ok",
  output: JSON.stringify(value),
  truncated: false,
});
const fail = (message: string): HubToolResult =>
  toolError("invalid_args", message);

function acknowledgement(
  summary: string,
  result: unknown,
): Record<string, unknown> {
  const entry = objectOf(result);
  const ids: string[] = [];
  if (typeof entry.id === "string") ids.push(entry.id);
  for (const v of Object.values(entry)) {
    const nested = objectOf(v);
    if (typeof nested.id === "string") ids.push(nested.id);
  }
  const unique = [...new Set(ids)];
  return {
    ok: true,
    summary,
    ...(unique.length === 1
      ? { id: unique[0] }
      : unique.length > 1
        ? { ids: unique }
        : {}),
  };
}

function safeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return undefined;
  }
}

const IDENTITY_KEYS = new Set(["userId", "user", "ownerId", "approverUserId"]);
const SECRET_PARAM_RE =
  /^(apiKey|secretRef|password|passkey|privateKey|token)$/i;

function parseParams(
  spec: ActionSpec,
  raw: Record<string, unknown>,
):
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; error: string } {
  const stripped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (IDENTITY_KEYS.has(k)) continue;
    if (SECRET_PARAM_RE.test(k)) {
      return { ok: false, error: "params: that field is not allowed" };
    }
    stripped[k] = v;
  }
  if (spec.only) {
    const extra = Object.keys(stripped).find((k) => !spec.only?.includes(k));
    if (extra) {
      return {
        ok: false,
        error: `${spec.method}: ${extra} can't change here; it is not part of this action, and no key, secret, sign-in or base URL ever is`,
      };
    }
  }
  const parsed = (ClientToHub[spec.method].params as z.ZodType).safeParse(
    stripped,
  );
  if (!parsed.success) {
    return {
      ok: false,
      error: `${spec.method}: invalid arguments at: ${parsed.error.issues[0]?.path.join(".") ?? "params"}`,
    };
  }
  return { ok: true, params: parsed.data as Record<string, unknown> };
}

function actionOf(raw: Record<string, unknown>) {
  const a = raw.action;
  if (typeof a !== "string" || !Object.hasOwn(CONFIG_ACTIONS, a)) return null;
  const name = a as ConfigActionName;
  return { name, spec: CONFIG_ACTIONS[name] };
}

const verdictOf = (
  spec: ActionSpec,
  p: Record<string, unknown>,
  s: ConfigState,
  u: UserId,
): Verdict =>
  spec.level === "mixed" ? (spec.judge?.(p, s, u) ?? "setting") : spec.level;

const describe = (
  spec: ActionSpec,
  p: Record<string, unknown>,
  s: ConfigState,
  u: UserId,
): string => {
  try {
    return summaryOf(spec.describe(p, s, u));
  } catch {
    return "Change a BokyBot setting";
  }
};

async function snapshot(
  options: ConfigToolsOptions,
  userId: UserId,
  section: SettingsSection | undefined,
): Promise<Record<string, unknown>> {
  const owner = options.isOwner(userId);
  const out: Record<string, unknown> = {};
  const want = (s: SettingsSection) =>
    (section === undefined || section === s) &&
    (owner || MEMBER_SETTINGS_SECTIONS.has(s));
  const call = (m: ClientMethod, p: Record<string, unknown> = {}) =>
    options.dispatch(userId, m, p);
  const pickList = async (
    method: ClientMethod,
    key: string,
    cap: number,
    map: (e: Record<string, unknown>) => unknown,
  ) =>
    arrOf(objectOf(await call(method))[key])
      .slice(0, cap)
      .map((item) => map(objectOf(item)));

  if (want("settings")) {
    if (owner) {
      const [hub, approval, backup, reasoning] = await Promise.all([
        call("hub.settings.get"),
        call("brain.approval.get"),
        call("brain.backup.get").catch(() => ({ brain: null })),
        call("reasoning.default.get"),
      ]);
      const ab = objectOf(approval).brain;
      const approvalBrain = ab == null ? null : (ab as BotBrain);
      const bb = objectOf(backup).brain;
      const backupBrain = bb == null ? null : (bb as BotBrain);
      out.settings = {
        approvalMode:
          options.user(userId)?.approvalMode ?? DEFAULT_APPROVAL_MODE,
        approvalBrain: approvalBrain == null ? null : brainId(approvalBrain),
        approvalModel: approvalBrain?.model ?? null,
        backupBrain: backupBrain == null ? null : brainId(backupBrain),
        backupModel: backupBrain?.model ?? null,
        defaultReasoning: objectOf(reasoning).effort ?? null,
        hub: hub as HubSettings,
      };
    } else {
      out.settings = {
        approvalMode:
          options.user(userId)?.approvalMode ?? DEFAULT_APPROVAL_MODE,
      };
    }
  }

  const brains: BrainView[] =
    want("brains") || want("runtimes")
      ? (arrOf(objectOf(await call("brain.list")).brains) as BrainView[])
      : [];

  if (want("runtimes")) {
    out.runtimes = (
      ["claude-code", "codex", "grok", "opencode", "commandcode"] as const
    ).map((id) => ({
      id,
      enabled: options.runtimeEnabled(id),
      brains: brains
        .filter((b) => b.ref.kind === "harness" && b.ref.runtimeId === id)
        .map((b) => ({
          id: b.id,
          label: noEmail(brainLabel(b)),
          ready: b.ready,
        })),
    }));
  }
  if (want("brains")) {
    out.brains = brains.slice(0, 64).map((b) => ({
      id: b.id,
      kind: b.ref.kind,
      label: noEmail(brainLabel(b)),
      ready: b.ready,
      ...(b.reason !== undefined ? { reason: noEmail(b.reason) } : {}),
      allowSwarm: b.allowSwarm === true,
      models: b.models.length,
    }));
  }
  if (want("providers")) {
    out.providers = await pickList("provider.list", "providers", 64, (e) => {
      const models = arrOf(e.models);
      const base = safeBaseUrl(e.baseUrl);
      return {
        id: String(e.id ?? ""),
        name: nameOf(String(e.name ?? "")),
        kind: e.kind,
        enabled: e.enabled === true,
        hasKey: e.hasKey === true,
        ...(base !== undefined ? { baseUrl: base } : {}),
        models: models.slice(0, MODELS_PER_PROVIDER).map(String),
        modelCount: models.length,
      };
    });
  }
  if (want("capabilities")) {
    const a = objectOf(await call("capability.list"));
    out.capabilities = {
      selections: a.selections ?? {},
      offers: arrOf(a.offers)
        .slice(0, 64)
        .map((o) => {
          const e = objectOf(o);
          const models = arrOf(e.models);
          return {
            slot: e.slot,
            providerId: e.providerId,
            providerName: nameOf(String(e.providerName ?? "")),
            models: models.slice(0, MODELS_PER_OFFER).map(String),
            modelCount: models.length,
          };
        }),
    };
  }
  if (want("presets")) {
    out.modelPresets = await pickList(
      "modelPreset.list",
      "modelPresets",
      128,
      (e) => ({
        id: String(e.id ?? ""),
        name: nameOf(String(e.name ?? "")),
        providerId: e.providerId,
        model: e.model,
        shared: e.scope === "hub",
        mine: e.mine === true,
      }),
    );
  }
  if (want("bots")) {
    const gatewaysByBot = new Map<
      string,
      { count: number; enabledCount: number; platforms: Set<string> }
    >();
    try {
      const gwList = arrOf(objectOf(await call("gateway.list")).gateways);
      for (const rawGw of gwList) {
        const g = objectOf(rawGw);
        const bid = String(g.botId ?? "");
        if (!bid) continue;
        const entry = gatewaysByBot.get(bid) ?? {
          count: 0,
          enabledCount: 0,
          platforms: new Set<string>(),
        };
        entry.count += 1;
        if (g.enabled === true) entry.enabledCount += 1;
        if (typeof g.platform === "string" && g.platform) {
          entry.platforms.add(g.platform);
        }
        gatewaysByBot.set(bid, entry);
      }
    } catch {
      // Gateway handler may be unavailable in isolated unit tests.
    }
    out.bots = arrOf(objectOf(await call("bot.list")).bots)
      .filter((b) => objectOf(b).userId === userId)
      .slice(0, 256)
      .map((b) => {
        const e = objectOf(b);
        const botId = String(e.id ?? "");
        const gw = gatewaysByBot.get(botId);
        return {
          id: botId,
          name: nameOf(String(e.name ?? "")),
          primary: e.primary === true,
          model: e.model,
          modelPresetId: e.modelPresetId,
          reasoningEffort: e.reasoningEffort,
          brain: e.brain,
          tools: arrOf(e.tools).map(String),
          skills: arrOf(e.skills).map(String),
          allowedDevices: e.allowedDevices,
          visibility: e.visibility,
          sharedWith: arrOf(e.sharedWith).map(String),
          sandbox: e.sandbox,
          safetyPreset: e.safetyPreset,
          ownerReadSince: e.ownerReadSince,
          sharedMemory: e.sharedMemory === true,
          allowSubtaskModels: e.allowSubtaskModels === true,
          allowOtherBrains: e.allowOtherBrains === true,
          gateways: {
            count: gw?.count ?? 0,
            enabledCount: gw?.enabledCount ?? 0,
            platforms: gw ? [...gw.platforms] : [],
          },
        };
      });
  }
  if (want("devices")) {
    const updates = new Map<DeviceId, unknown>();
    try {
      const st = ClientToHub["device.update.status"].result.parse(
        await call("device.update.status"),
      );
      for (const d of st.devices) {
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
      // Devices feature may be off.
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
      out.routines = await pickList(
        "routine.list",
        "routines",
        ROUTINES_MAX,
        (e) => ({
          id: String(e.id ?? ""),
          botId: e.botId,
          title: nameOf(String(e.title ?? "")),
          cron: e.cron,
          timezone: e.timezone,
          enabled: e.enabled === true,
          nextRunAt: e.nextRunAt,
          lastStatus: e.lastStatus,
        }),
      );
    } catch (e) {
      out.routines = {
        unavailable: e instanceof RpcError ? e.message : "routines are off",
      };
    }
  }
  if (want("pending")) {
    const memory = await pickList("memory.pending", "writes", 64, (e) => ({
      id: String(e.id ?? ""),
      botId: e.botId,
      target: e.target,
      action: e.action,
      reason: e.reason,
      taintSources: arrOf(e.taintSources).map(String),
      createdAt: e.createdAt,
    }));
    if (owner) {
      const [skills, curatorSkills] = await Promise.all([
        pickList("skill.proposals", "proposals", 64, (e) => ({
          id: String(e.id ?? ""),
          botId: e.botId,
          kind: e.kind,
          name: e.name,
          tainted: e.tainted === true,
          createdAt: e.createdAt,
        })),
        pickList("skill.curatorProposals", "proposals", 64, (e) => ({
          id: String(e.id ?? ""),
          kind: e.kind,
          name: e.name,
          sources: arrOf(e.sources).map(String),
          createdAt: e.createdAt,
        })),
      ]);
      out.pending = { memory, skills, curatorSkills };
    } else {
      out.pending = { memory };
    }
  }
  if (want("usage")) {
    const budgets: Record<string, unknown>[] = [];
    const targetPeople = owner
      ? options.people(userId).slice(0, 64)
      : (() => {
          const self = options.user(userId);
          return self ? [self] : [];
        })();
    for (const person of targetPeople) {
      const usage = objectOf(
        await call("usage.get", { targetUserId: person.id, days: 1 }),
      );
      budgets.push({
        id: person.id,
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

export function configTools(options: ConfigToolsOptions): HubTool[] {
  const offeredTo = (userId: UserId, bot?: Bot) =>
    isPrivatePrimary(userId, bot);
  const base = { source: "hub", taints: false, offeredTo } as const;

  const runChange = async (
    tool: string,
    raw: Record<string, unknown>,
    ctx: HubToolContext,
    power: boolean,
  ): Promise<HubToolResult> => {
    if (!isPrivatePrimary(ctx.userId, ctx.bot)) return fail("not allowed");
    if (ctx.unattended) {
      return fail("a routine's run can't change the Hub's settings");
    }
    const found = actionOf(raw);
    if (!found) return fail(`${tool}: not an action this tool may take`);
    if (SESSION_ONLY.has(found.spec.method)) {
      return fail(
        `${found.name}: that needs a signed-in person; do it in Settings`,
      );
    }
    const owner = options.isOwner(ctx.userId);
    if (!owner && !MEMBER_CONFIG_ACTIONS.has(found.name)) {
      return fail("not allowed");
    }
    const parsed = parseParams(found.spec, objectOf(raw.params));
    if (!parsed.ok) return fail(parsed.error);
    if (
      !owner &&
      (found.name === "modelPreset.add" ||
        found.name === "modelPreset.update") &&
      parsed.params.shared === true
    ) {
      return fail("not allowed");
    }
    const verdict = verdictOf(
      found.spec,
      parsed.params,
      options.state,
      ctx.userId,
    );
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
      // Audit failure must not turn an applied change into a retryable error.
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

  const changesOwnBot = (
    args: Record<string, unknown>,
    userId: UserId,
  ): boolean => {
    const found = actionOf(args);
    if (found?.spec.method !== "bot.update") return false;
    const parsed = parseParams(found.spec, objectOf(args.params));
    if (!parsed.ok) return false;
    for (const k of [
      "visibility",
      "sharedWith",
      "ownerCanRead",
      "sharedMemory",
    ]) {
      if (k in parsed.params) return false;
    }
    const cur = options.state.bot(
      userId,
      String(parsed.params.botId ?? "") as BotId,
    );
    return (
      cur?.userId === userId &&
      verdictOf(found.spec, parsed.params, options.state, userId) === "setting"
    );
  };

  return [
    {
      ...base,
      source: "node_info",
      taints: true,
      config: { read: true },
      def: readSettingsDef,
      run: async (args, ctx) => {
        if (!isPrivatePrimary(ctx.userId, ctx.bot)) return fail("not allowed");
        if (ctx.unattended) {
          return fail("a routine's run can't read the Hub's settings");
        }
        const section =
          typeof args.section === "string"
            ? (args.section as SettingsSection)
            : undefined;
        if (
          !options.isOwner(ctx.userId) &&
          section !== undefined &&
          !MEMBER_SETTINGS_SECTIONS.has(section)
        ) {
          return fail("not allowed");
        }
        try {
          const text = JSON.stringify(
            await snapshot(options, ctx.userId, section),
          );
          const truncated = text.length > READ_SETTINGS_MAX;
          const output = truncated
            ? JSON.stringify({
                truncated: true,
                note: "These settings are too large to show at once; ask for one section with `section`.",
              })
            : stripInvisible(text);
          const taintOther =
            options.isOwner(ctx.userId) &&
            section === "usage" &&
            options.people(ctx.userId).some((p) => p.id !== ctx.userId);
          return {
            status: "ok",
            output,
            truncated,
            ...(taintOther ? { taintSources: ["other_user" as const] } : {}),
          };
        } catch (e) {
          return fail(
            e instanceof RpcError
              ? e.message
              : "the Hub's settings couldn't be read",
          );
        }
      },
    },
    {
      ...base,
      config: {
        change: (args, ctx) =>
          isPrivatePrimary(ctx.userId, ctx.bot) &&
          changesOwnBot(args, ctx.userId),
      },
      def: changeSettingDef,
      summarize,
      run: (args, ctx) => runChange(CHANGE_SETTING_TOOL, args, ctx, false),
    },
    {
      ...base,
      def: changePowerDef,
      summarize,
      run: (args, ctx) => runChange(CHANGE_POWER_TOOL, args, ctx, true),
    },
  ];
}

export function configActionMethods(): readonly string[] {
  return Object.values(CONFIG_ACTIONS).map((a) => a.method);
}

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
