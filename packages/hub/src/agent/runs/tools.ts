/** Static tool catalogue and per-run tool offering assembly (RA-24, OB-01, OB-52, OB-78c, SV-04..07, H-45, H-51). */

import {
  type Bot,
  type BridgeReadScope,
  type ConversationId,
  type HarnessBrain,
  llmParamsSchema,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { isExternalPrivateReadDenied } from "../../approvals/external-scopes.ts";
import { BOSS_CONFIG_TOOLS } from "../../bots/config-tools.ts";
import { BOT_AUTHORING_TOOLS } from "../../bots/tools.ts";
import { BOSS_RECIPE_TOOLS } from "../../capabilities/recipes/boss.ts";
import type { DeviceDirectory } from "../../nodes/index.ts";
import { mcpEnabled } from "../../nodes/mcp.ts";
import { type DeviceHandle, renderDevicePrompt } from "../../nodes/prompt.ts";
import type { LlmToolDef } from "../../providers/index.ts";
import { runtimeUsageTools } from "../../runtimes/bot-usage.ts";
import { runtimeHistoryTools } from "../../runtimes/history.ts";
import { runtimeTelemetryTools } from "../../runtimes/telemetry.ts";
import { enabledSkills, skillsPrompt } from "../../skills/index.ts";
import type { HubTool } from "../../tools/types.ts";
import { DELEGATE_TOOL, delegateDef, delegateDefFor } from "../delegate.ts";
import { groupHandoffDef } from "../handoff.ts";
import { harnessOf } from "../harness/helpers.ts";
import {
  botRoster,
  LIST_BOTS_TOOL,
  listBotsDef,
  listBotsTool,
  type RosterEntry,
} from "../list-bots.ts";
import { ORDER_TOOL, orderDef } from "../order.ts";
import { reaches, reachSection } from "../reach.ts";
import { autoDeviceTools } from "../safety.ts";
import { HANDOFF_TOOL, handoffDef, type Specialist } from "../specialists.ts";
import { SUBAGENT_TOOL, subagentDef } from "../subagent.ts";
import { ALWAYS_OFFERED_TOOLS } from "./shared.ts";
import type {
  AgentLoopOptions,
  Delegation,
  HandoffContext,
  TaskExecutionContext,
} from "./types.ts";

export interface ToolCatalogue {
  hubTools: ReadonlyMap<string, HubTool>;
  catalogue: ReadonlyMap<string, ToolSpec>;
  deviceToolNames: readonly string[];
  presetTools: (bot: Bot) => readonly string[];
  actsOn: (
    userId: UserId,
    directory: DeviceDirectory,
    bot: Bot,
    handle: DeviceHandle,
  ) => boolean;
  roster: (userId: UserId, self: Bot) => RosterEntry[];
}

export function createToolCatalogue(
  options: AgentLoopOptions,
  specialists: readonly Specialist[],
): ToolCatalogue {
  const { storage } = options;
  const deviceToolNames = options.tools
    .filter((t) => t.spec.targetable)
    .map((t) => t.spec.name);
  const presetTools = (b: Bot): readonly string[] =>
    autoDeviceTools(b, deviceToolNames);
  let catalogue = new Map<string, ToolSpec>();

  const actsOn: ToolCatalogue["actsOn"] = (userId, directory, b, h) => {
    if (
      b.tools.some((name) => catalogue.get(name)?.targetable === true) ||
      presetTools(b).length > 0
    )
      return true;
    if (!options.mcpTools) return false;
    const offered = new Set(
      options
        .mcpTools(userId, directory, b)
        .filter((spec) => mcpEnabled(b.tools, spec.name))
        .map((spec) => spec.name),
    );
    if (offered.size === 0) return false;
    return options
      .mcpTools(
        userId,
        {
          ...directory,
          online: directory.online.filter((o) => o.device.id === h.device.id),
        },
        b,
      )
      .some((spec) => offered.has(spec.name));
  };

  const roster: ToolCatalogue["roster"] = (userId, self) => {
    const directory = options.devices(userId);
    return botRoster(storage.bots.listVisible(userId), {
      userId,
      self: self.id,
      brainOf: (b) => harnessOf(b)?.runtimeId ?? "api",
      devicesOf: (b) =>
        directory.handles
          .filter(
            (h) =>
              reaches(b.allowedDevices, h.device.id) &&
              actsOn(userId, directory, b, h),
          )
          .map((h) => h.handle),
    });
  };

  const hubTools = new Map(
    [listBotsTool(roster), ...(options.hubTools ?? [])].map((t) => [
      t.def.spec.name,
      t,
    ]),
  );

  catalogue = new Map(
    [
      ...options.tools,
      ...[...hubTools.values()].map((t) => t.def),
      ...(options.subagents ? [subagentDef(specialists), delegateDef] : []),
      orderDef,
      ...(specialists.length > 0 ? [handoffDef(specialists)] : []),
    ].map((t) => [t.spec.name, t.spec]),
  );

  return { hubTools, catalogue, deviceToolNames, presetTools, actsOn, roster };
}

export interface PreparedRunTools {
  directory: DeviceDirectory;
  handles: string[];
  ownOnline: DeviceHandle[];
  defaultDeviceId?: DeviceHandle["device"]["id"] | undefined;
  sandboxAvailable: boolean;
  reach: string;
  devicePrompt: string;
  enabled: ToolSpec[];
  llmTools: LlmToolDef[];
  runTools: Map<string, HubTool>;
  peers: Bot[];
  groupHandoff: boolean;
  mcpOffered: boolean;
  skillsSection: string;
  skillsUntrusted: boolean;
}

const NESTING_TOOLS = new Set([
  SUBAGENT_TOOL,
  DELEGATE_TOOL,
  HANDOFF_TOOL,
  ORDER_TOOL,
]);

/** B2: tools denied on runs started by an external app. */
export const externalDenied = (name: string): boolean =>
  name === DELEGATE_TOOL ||
  name === ORDER_TOOL ||
  name === HANDOFF_TOOL ||
  name === LIST_BOTS_TOOL ||
  name === "routines" ||
  name.startsWith("task_") ||
  BOT_AUTHORING_TOOLS.has(name) ||
  BOSS_CONFIG_TOOLS.has(name) ||
  BOSS_RECIPE_TOOLS.has(name);

export function prepareRunTools(params: {
  options: AgentLoopOptions;
  tools: ToolCatalogue;
  userId: UserId;
  bot: Bot;
  conversationId: ConversationId;
  allowedDevices: Bot["allowedDevices"];
  originDeviceId?: DeviceHandle["device"]["id"] | undefined;
  unattended: boolean;
  fromRoutine: boolean;
  delegation: Delegation | undefined;
  fromHandoff: HandoffContext | undefined;
  handoffDepth: number;
  maxHandoffs: number;
  runtimeBrain: HarnessBrain | undefined;
  taskContext?: TaskExecutionContext | undefined;
  external?: boolean;
  externalReadScopes?: readonly BridgeReadScope[] | undefined;
  jitEligible?: boolean;
  permissionTool?: HubTool | undefined;
}): PreparedRunTools {
  const {
    options,
    tools,
    userId,
    bot,
    conversationId,
    allowedDevices,
    originDeviceId,
    unattended,
    fromRoutine,
    delegation,
    fromHandoff,
    handoffDepth,
    maxHandoffs,
    runtimeBrain,
    taskContext,
    external = false,
    externalReadScopes,
    jitEligible = false,
    permissionTool,
  } = params;
  const { storage } = options;
  const { hubTools, catalogue, presetTools, actsOn } = tools;

  const directory = options.devices(userId, bot);
  const dynamicHubTools = options.hubToolsFor?.(userId, bot) ?? [];
  const runHubTools = new Map(hubTools);
  for (const tool of dynamicHubTools) {
    runHubTools.set(tool.def.spec.name, tool);
  }
  if (jitEligible && permissionTool) {
    runHubTools.set(permissionTool.def.spec.name, permissionTool);
  }

  const isPrivatePrimary =
    bot.primary === true &&
    bot.userId === userId &&
    bot.visibility === "personal" &&
    (bot.sharedWith?.length ?? 0) === 0;
  const isPrivatePrimaryChat =
    !delegation && !unattended && !fromRoutine && !external && isPrivatePrimary;
  const isPrimaryOwnerChat =
    isPrivatePrimaryChat && storage.users.get(userId)?.role === "owner";

  const permitted = (name: string): boolean => {
    if (external) {
      if (externalDenied(name)) return false;
      const spec = catalogue.get(name) ?? runHubTools.get(name)?.def.spec;
      if (
        spec?.risk === "read" &&
        isExternalPrivateReadDenied(name, externalReadScopes, spec)
      ) {
        return false;
      }
    }
    // Recipes stay Hub-owner primary only; personal settings and bot authoring are available
    // to any enabled user's own private primary bot (with member-scoped fail-closed guards).
    if (BOSS_RECIPE_TOOLS.has(name)) {
      return isPrimaryOwnerChat;
    }
    if (BOSS_CONFIG_TOOLS.has(name) || BOT_AUTHORING_TOOLS.has(name)) {
      return isPrivatePrimaryChat;
    }
    if (runtimeBrain && (name === SUBAGENT_TOOL || name === HANDOFF_TOOL)) {
      return false;
    }
    if (delegation) return !NESTING_TOOLS.has(name);
    if (fromHandoff && (name === SUBAGENT_TOOL || name === DELEGATE_TOOL)) {
      return false;
    }
    return true;
  };

  const enabled: ToolSpec[] = [];
  const enabledNames = new Set<string>();
  const offeredBy = (name: string, map: ReadonlyMap<string, HubTool>) =>
    map.get(name)?.offeredTo?.(userId, bot) ?? true;
  const addSpec = (
    spec: ToolSpec | undefined,
    map: ReadonlyMap<string, HubTool> = runHubTools,
  ) => {
    if (!spec || enabledNames.has(spec.name)) return;
    if (!permitted(spec.name) || !offeredBy(spec.name, map)) return;
    enabledNames.add(spec.name);
    enabled.push(spec);
  };

  const baseNames = new Set([
    ...bot.tools,
    ...(fromRoutine ? [] : presetTools(bot)),
    ...(options.capabilityTools?.(userId, bot) ?? []).filter(
      (name) => !unattended || bot.tools.includes(name),
    ),
  ]);
  for (const name of baseNames) addSpec(catalogue.get(name));

  // SV-04..07: always-offered vault tools on attended non-routine runs.
  if (
    !unattended &&
    !fromRoutine &&
    (!external || (externalReadScopes ?? []).includes("vault"))
  ) {
    for (const name of ALWAYS_OFFERED_TOOLS) addSpec(catalogue.get(name));
  }

  // Self-scoped routines: any owned bot may manage its own routines on attended,
  // non-routine, non-delegated, non-external runs (respecting the Hub's routines switch).
  if (
    !unattended &&
    !fromRoutine &&
    !delegation &&
    !external &&
    bot.userId === userId
  ) {
    addSpec(catalogue.get("routines"));
  }

  // OB-01/DF-15/OB-52/OB-78c: private primary flag grants order, authoring, config, and owner recipe tools.
  if (isPrivatePrimary) {
    if (permitted(ORDER_TOOL) && !enabledNames.has(ORDER_TOOL)) {
      enabledNames.add(ORDER_TOOL);
      enabled.push(orderDef.spec);
    }
    if (!unattended && !delegation && !external) {
      for (const name of BOT_AUTHORING_TOOLS) addSpec(catalogue.get(name));
      for (const name of BOSS_CONFIG_TOOLS) addSpec(catalogue.get(name));
      for (const name of BOSS_RECIPE_TOOLS)
        addSpec(catalogue.get(name), hubTools);
    }
  }

  if (
    (enabledNames.has(DELEGATE_TOOL) || enabledNames.has(ORDER_TOOL)) &&
    !enabledNames.has(LIST_BOTS_TOOL)
  ) {
    enabledNames.add(LIST_BOTS_TOOL);
    enabled.push(listBotsDef.spec);
  }
  if (!fromRoutine) {
    const hasTaskReadOrControl =
      enabledNames.has("task_list") ||
      enabledNames.has("task_spawn") ||
      enabledNames.has("task_settle") ||
      enabledNames.has("task_cancel");
    if (hasTaskReadOrControl && !enabledNames.has("task_inspect")) {
      addSpec(catalogue.get("task_inspect"));
    }
    const hasTaskControl =
      enabledNames.has("task_spawn") ||
      enabledNames.has("task_settle") ||
      enabledNames.has("task_cancel");
    if (!unattended && hasTaskControl && !enabledNames.has("task_steer")) {
      addSpec(catalogue.get("task_steer"));
    }
    if (enabledNames.has("task_spawn") && !enabledNames.has("task_brains")) {
      addSpec(catalogue.get("task_brains"));
    }
  }
  if (
    !fromRoutine &&
    (enabledNames.has("send_file") ||
      enabledNames.has("sandbox") ||
      enabledNames.has("files_read"))
  ) {
    addSpec(catalogue.get("sandbox_copy"));
  }
  if (taskContext !== undefined && !runtimeBrain) {
    addSpec(catalogue.get(SUBAGENT_TOOL));
  }
  if (jitEligible && permissionTool) {
    addSpec(permissionTool.def.spec, runHubTools);
  }

  let mcpOffered = false;
  for (const spec of options.mcpTools?.(userId, directory, bot) ?? []) {
    if (mcpEnabled(bot.tools, spec.name) && !catalogue.has(spec.name)) {
      enabledNames.add(spec.name);
      enabled.push(spec);
      mcpOffered = true;
    }
  }
  for (const tool of dynamicHubTools) {
    const spec = tool.def.spec;
    if (
      !enabledNames.has(spec.name) &&
      bot.tools.includes(spec.name) &&
      permitted(spec.name) &&
      (tool.offeredTo?.(userId, bot) ?? true)
    ) {
      enabledNames.add(spec.name);
      enabled.push(spec);
    }
  }

  const handles = directory.handles.map((h) => h.handle);
  const ownOnline = directory.online.filter((h) =>
    reaches(allowedDevices, h.device.id),
  );
  const defaultDeviceId =
    originDeviceId ??
    (ownOnline.length === 1 ? ownOnline[0]?.device.id : undefined);
  const ownedIds = jitEligible
    ? new Set(
        directory.handles
          .filter(
            (h) =>
              !h.shared &&
              h.device.userId === userId &&
              h.device.revokedAt === undefined,
          )
          .map((h) => h.device.id),
      )
    : undefined;
  const reach = reachSection({
    handles: directory.handles,
    online: (id) => directory.online.some((h) => h.device.id === id),
    allowed: allowedDevices,
    self: bot.id,
    others: external
      ? []
      : storage.bots.listVisible(userId).filter((b) => b.userId === userId),
    canAct: (b, h) => actsOn(userId, directory, b as Bot, h),
    canOrder: enabledNames.has(ORDER_TOOL),
    ...(jitEligible ? { canRequest: true } : {}),
    ...(ownedIds ? { ownedIds } : {}),
  });
  const botIsSandboxed =
    bot.sandbox.mode === "sandboxed" ||
    (bot.sandbox.mode === "host" &&
      (bot.visibility === "shared" || bot.userId !== userId));
  const sandboxHostReady =
    botIsSandboxed && options.resolveSandboxHost?.(userId).ok === true;
  const sandboxHostAvailable =
    !botIsSandboxed &&
    enabledNames.has("sandbox") &&
    options.resolveSandboxHost?.(userId).ok === true;
  const devicePrompt = renderDevicePrompt(ownOnline, {
    ...(defaultDeviceId ? { defaultDeviceId } : {}),
    tools: enabledNames,
    reach: reach.trim() !== "",
    ...(sandboxHostReady
      ? { sandboxAvailable: true }
      : sandboxHostAvailable
        ? { sandboxHostAvailable: true }
        : {}),
  });

  const peers =
    options.handoffs && !delegation && !external
      ? storage.conversations
          .participants(userId, conversationId)
          .map((id) => storage.bots.getVisible(userId, id))
          .filter((b): b is Bot => b !== null && b.id !== bot.id)
      : [];
  const handoffAt = enabled.findIndex((s) => s.name === HANDOFF_TOOL);
  const groupHandoff =
    (runtimeBrain !== undefined || handoffDepth < maxHandoffs) &&
    peers.length > 0 &&
    bot.tools.includes(HANDOFF_TOOL);
  if (groupHandoff) {
    const spec = groupHandoffDef(peers).spec;
    if (handoffAt >= 0) enabled[handoffAt] = spec;
    else enabled.push(spec);
  } else if (fromHandoff && handoffAt >= 0) {
    // Prevent falling back to DA-03 specialist handoff past the group chain cap.
    enabled.splice(handoffAt, 1);
  }

  const delegateAt = enabled.findIndex((s) => s.name === DELEGATE_TOOL);
  if (delegateAt >= 0) {
    enabled[delegateAt] = delegateDefFor(
      storage.bots.listVisible(userId).filter((b) => b.id !== bot.id),
    ).spec;
  }

  const runTools = new Map(runHubTools);
  if (!delegation && !fromRoutine && (!unattended || Boolean(taskContext))) {
    const historyTools = runtimeHistoryTools(storage, {
      scrub: options.logger.scrub,
      ...(options.now ? { now: options.now } : {}),
      ...(external ? { restrictToConversation: true } : {}),
    });
    for (const tool of historyTools) {
      const spec = tool.def.spec;
      if (
        external &&
        isExternalPrivateReadDenied(spec.name, externalReadScopes, spec)
      ) {
        continue;
      }
      if (!enabledNames.has(spec.name)) {
        runTools.set(spec.name, tool);
        enabledNames.add(spec.name);
        enabled.push(spec);
      }
    }
    if (!external && storage.telemetry) {
      const telemetryTools = runtimeTelemetryTools(
        { telemetry: storage.telemetry, bots: storage.bots },
        {
          scrub: options.logger.scrub,
          ...(options.now ? { now: options.now } : {}),
        },
      );
      for (const tool of telemetryTools) {
        const spec = tool.def.spec;
        if (!enabledNames.has(spec.name)) {
          runTools.set(spec.name, tool);
          enabledNames.add(spec.name);
          enabled.push(spec);
        }
      }
    }
    if (!external && storage.db) {
      const usageTools = runtimeUsageTools(storage, {
        scrub: options.logger.scrub,
        ...(options.now ? { now: options.now } : {}),
        ...(options.prices ? { prices: options.prices } : {}),
        ...(options.pricingOf ? { pricingOf: options.pricingOf } : {}),
      });
      for (const tool of usageTools) {
        const spec = tool.def.spec;
        if (!enabledNames.has(spec.name)) {
          runTools.set(spec.name, tool);
          enabledNames.add(spec.name);
          enabled.push(spec);
        }
      }
    }
  }

  const llmTools: LlmToolDef[] = enabled.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: llmParamsSchema(spec, handles, {
      ...(sandboxHostReady ? { sandboxDefault: true } : {}),
    }),
  }));

  const allSkills = options.skills?.() ?? [];
  const activeSkills = enabledSkills(allSkills, bot.skills);
  const skillsSection = skillsPrompt(allSkills, bot.skills);
  const skillsUntrusted = activeSkills.some((s) => s.bundledVerified !== true);

  return {
    directory,
    handles,
    ownOnline,
    ...(defaultDeviceId ? { defaultDeviceId } : {}),
    sandboxAvailable: sandboxHostReady,
    reach,
    devicePrompt,
    enabled,
    llmTools,
    runTools,
    peers,
    groupHandoff,
    mcpOffered,
    skillsSection,
    skillsUntrusted,
  };
}
