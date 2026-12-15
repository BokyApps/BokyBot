/**
 * RF-11: Static tool catalogue and per-run tool offering assembly.
 *
 * Centralizes bot roster construction, device reachability checks, preset auto-tools
 * (RA-24), primary-bot config/authoring/recipe tools (OB-01, OB-52, OB-78c), always-offered
 * vault tools (SV-04..SV-07), MCP tools (H-45), dynamic Hub tools (CN-09), and group
 * handoff peers (H-51).
 */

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
import { runtimeHistoryTools } from "../../runtimes/history.ts";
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

  /**
   * RA-24: the built-in device tools this Hub can offer, read from the catalogue itself
   * (`ToolSpec.targetable`, the same marker RA-16 uses), so a node tool added in a later
   * release arrives without a second list or a stored-bot migration.
   */
  const deviceToolNames = options.tools
    .filter((t) => t.spec.targetable)
    .map((t) => t.spec.name);

  /** RA-24: one expansion, shared with the config tools' verdict (see `safety.ts`). */
  const presetTools = (b: Bot): readonly string[] =>
    autoDeviceTools(b, deviceToolNames);

  // `roster` and `catalogue` refer to `actsOn` and `hubTools` via closures initialized below.
  let catalogue = new Map<string, ToolSpec>();

  /**
   * RA-16: the bot can act on this device: a built-in tool that runs on a device, or an
   * enabled MCP tool this very device serves (Sol's review of #415) that also survives the
   * bot's own full offering: a name two of its devices serve with different specs is
   * dropped there (`mcpToolsFor`), so its run couldn't use it either. Its device set is
   * checked by the caller.
   */
  const actsOn = (
    userId: UserId,
    directory: DeviceDirectory,
    b: Bot,
    h: DeviceHandle,
  ): boolean => {
    if (
      b.tools.some((name) => catalogue.get(name)?.targetable === true) ||
      // RA-24: a full-access bot acts on a device even when its stored tools name none.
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

  /** DF-64: the bots a run of `userId`'s can reach, as `delegate` and `order` resolve them. */
  const roster = (userId: UserId, self: Bot): RosterEntry[] => {
    // RA-16: with the devices each bot can act on, by this user's handles, so a bot can
    // pick the one that reaches the device a request is about.
    const directory = options.devices(userId);
    return botRoster(storage.bots.listVisible(userId), {
      userId,
      self: self.id,
      brainOf: (b) => harnessOf(b)?.runtimeId ?? "api",
      devicesOf: (b): string[] =>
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

  return {
    hubTools,
    catalogue,
    deviceToolNames,
    presetTools,
    actsOn,
    roster,
  };
}

export interface PreparedRunTools {
  directory: DeviceDirectory;
  handles: string[];
  ownOnline: DeviceHandle[];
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

/**
 * External Bot Bridge (B2): the tools a run an external app started is never offered. They
 * reach another bot (`delegate`, `order`, `handoff`, `list_bots`, the task tools that start
 * or move a background run), or manage the owner's bots and settings. `subagent` stays: it
 * is this same bot, and the run's external provenance goes with it.
 */
export function externalDenied(name: string): boolean {
  return (
    name === DELEGATE_TOOL ||
    name === ORDER_TOOL ||
    name === HANDOFF_TOOL ||
    name === LIST_BOTS_TOOL ||
    name.startsWith("task_") ||
    BOT_AUTHORING_TOOLS.has(name) ||
    BOSS_CONFIG_TOOLS.has(name) ||
    BOSS_RECIPE_TOOLS.has(name)
  );
}

export function prepareRunTools(params: {
  options: AgentLoopOptions;
  tools: ToolCatalogue;
  userId: UserId;
  bot: Bot;
  conversationId: ConversationId;
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  fromRoutine: boolean;
  delegation: Delegation | undefined;
  fromHandoff: HandoffContext | undefined;
  handoffDepth: number;
  maxHandoffs: number;
  runtimeBrain: HarnessBrain | undefined;
  taskContext?: TaskExecutionContext | undefined;
  /**
   * External Bot Bridge (B2): the run answers (or descends from) an external app's message.
   * It reaches no other bot and changes no configuration, so the app's allowlist can't be
   * stepped around through another bot or a background task.
   */
  external?: boolean;
  externalReadScopes?: readonly BridgeReadScope[] | undefined;
}): PreparedRunTools {
  const {
    options,
    tools,
    userId,
    bot,
    conversationId,
    allowedDevices,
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
  } = params;
  const { storage } = options;
  const { hubTools, catalogue, presetTools, actsOn } = tools;

  const directory = options.devices(userId);
  // CN-09: a run's own dynamic Hub tools (Composio's linked apps).
  const dynamicHubTools = options.hubToolsFor?.(userId, bot) ?? [];
  const runHubTools = new Map(hubTools);
  for (const tool of dynamicHubTools) {
    runHubTools.set(tool.def.spec.name, tool);
  }

  // A delegated bot keeps its own tools (Sarel, 2026-10-12: decisions.md), but hands
  // nothing on: one level deep (INV-16). A handoff run may hand the conversation on again
  // (bounded by `maxHandoffs`), but starts no subagents and delegates nothing.
  const permitted = (name: string): boolean => {
    if (external && externalDenied(name)) return false;
    if (external) {
      const spec = catalogue.get(name) ?? runHubTools.get(name)?.def.spec;
      if (
        spec?.risk === "read" &&
        isExternalPrivateReadDenied(name, externalReadScopes, spec)
      ) {
        return false;
      }
    }
    // OB-52: the settings tools belong to the owner's primary bot on an attended chat
    // run and nowhere else. A stored copy on another bot, a routine's run (unattended or
    // descended from one) and a delegated child get nothing, even if the list says so.
    if (BOSS_CONFIG_TOOLS.has(name)) {
      return (
        !delegation &&
        !unattended &&
        !fromRoutine &&
        bot.primary === true &&
        bot.userId === userId
      );
    }
    // OB-78c: Boss's recipe tools are the owner's primary bot's own, on the same run
    // types as the settings tools: an attended run of the owner's. A routine's frozen
    // tool list is a ceiling (SEC-33) and stays one; `recipe_save` still stages for any
    // unattended caller, so a future attended-but-unwatched path cannot publish silently.
    if (BOSS_RECIPE_TOOLS.has(name)) {
      return (
        !delegation &&
        !unattended &&
        !fromRoutine &&
        bot.primary === true &&
        bot.userId === userId
      );
    }
    // Runtime harnesses own their helper agents, so `subagent` stays the API loop's, and
    // so does DA-03's specialist handoff: a harness gets only the group `handoff` below
    // (DF-64b). `delegate` is a Hub run of another bot and goes through the bridge,
    // capped like the loop's (DF-64).
    if (runtimeBrain && [SUBAGENT_TOOL, HANDOFF_TOOL].includes(name))
      return false;
    if (delegation) {
      return (
        name !== SUBAGENT_TOOL &&
        name !== DELEGATE_TOOL &&
        name !== HANDOFF_TOOL &&
        name !== ORDER_TOOL
      );
    }
    if (fromHandoff) {
      if (name === SUBAGENT_TOOL || name === DELEGATE_TOOL) return false;
    }
    return true;
  };

  const enabled = [
    ...new Set([
      ...bot.tools,
      // RA-24: a full-access bot is offered every device tool. A routine's tools
      // are frozen at creation (SEC-33), and a preset must not widen them behind
      // the owner's back, so such a run keeps exactly what it froze — and so does
      // every run it starts (review).
      ...(fromRoutine ? [] : presetTools(bot)),
      ...(options.capabilityTools?.(userId, bot) ?? []).filter(
        (name) => !unattended || bot.tools.includes(name),
      ),
    ]),
  ]
    .map((name) => catalogue.get(name))
    .filter(
      (s): s is ToolSpec =>
        s !== undefined &&
        permitted(s.name) &&
        (runHubTools.get(s.name)?.offeredTo?.(userId, bot) ?? true),
    );

  // SV-04: the vault tools are the user's, so every bot of theirs is offered them in a
  // conversation. Not in a routine or anything it started (SEC-33): those offer at most
  // the tools frozen at the routine's creation, and `vault_list` runs unattended, so
  // adding it here would hand a job a capability its snapshot never had (Sol, #463).
  // External Bot Bridge: nor in a run an external app started. The vault is the owner's,
  // and another program's request gets only the tools the owner enabled on this bot.
  if (
    !unattended &&
    !fromRoutine &&
    (!external || (externalReadScopes ?? []).includes("vault"))
  ) {
    for (const name of ALWAYS_OFFERED_TOOLS) {
      if (enabled.some((s) => s.name === name)) continue;
      const spec = catalogue.get(name);
      if (
        spec &&
        permitted(name) &&
        (runHubTools.get(name)?.offeredTo?.(userId, bot) ?? true)
      ) {
        enabled.push(spec);
      }
    }
  }

  // DF-15: Boss can always order another bot. Other bots get it by enabling `order`,
  // and an existing Boss (created before this tool existed) gets it without a migration.
  if (
    // OB-01 review: the primary flag, never the name, so a bot renamed (or created as)
    // "Boss" gains nothing; a name is profile, not power (INV-08).
    bot.primary === true &&
    permitted(ORDER_TOOL) &&
    !enabled.some((s) => s.name === ORDER_TOOL)
  ) {
    enabled.push(orderDef.spec);
  }

  // OB-01 (Sarel 2026-10-31): the primary bot can always set up and change the user's
  // bots, on any brain; another bot gets these by enabling them. A routine (whose tools
  // are frozen, SEC-33) and a delegated child get none of them this way.
  if (!unattended && !delegation && bot.primary === true) {
    for (const name of BOT_AUTHORING_TOOLS) {
      const spec = catalogue.get(name);
      if (
        spec &&
        permitted(name) &&
        (runHubTools.get(name)?.offeredTo?.(userId, bot) ?? true) &&
        !enabled.some((s) => s.name === name)
      ) {
        enabled.push(spec);
      }
    }
  }

  // OB-52 (Sarel 2026-11-11): the owner's primary bot can read and change BokyBot's
  // settings. There is no enable-on-another-bot path: `permitted` and `offeredTo` both
  // require the primary flag, and the same two run types are excluded here.
  if (!unattended && !delegation && bot.primary === true) {
    for (const name of BOSS_CONFIG_TOOLS) {
      const spec = catalogue.get(name);
      if (
        spec &&
        permitted(name) &&
        (runHubTools.get(name)?.offeredTo?.(userId, bot) ?? true) &&
        !enabled.some((s) => s.name === name)
      ) {
        enabled.push(spec);
      }
    }
  }

  // OB-78c: Boss builds capability recipes. The owner's primary bot gets the five on an
  // attended run of theirs, like the settings tools; a routine and a delegated child are
  // excluded by `permitted`. `recipe_save` still stages for an unattended caller, which
  // is the rule if such a caller ever reaches it (OB-64).
  if (!unattended && !delegation && bot.primary === true) {
    for (const name of BOSS_RECIPE_TOOLS) {
      const spec = catalogue.get(name);
      if (
        spec &&
        permitted(name) &&
        (hubTools.get(name)?.offeredTo?.(userId, bot) ?? true) &&
        !enabled.some((s) => s.name === name)
      ) {
        enabled.push(spec);
      }
    }
  }

  // DF-64: a bot that can hand work to another bot can list the ones it may reach.
  if (
    enabled.some((s) => s.name === DELEGATE_TOOL || s.name === ORDER_TOOL) &&
    !enabled.some((s) => s.name === LIST_BOTS_TOOL)
  ) {
    enabled.push(listBotsDef.spec);
  }

  // Background tasks always equip API-brain bots with `subagent` (subject to Swarm/Single limits).
  if (
    taskContext !== undefined &&
    !runtimeBrain &&
    permitted(SUBAGENT_TOOL) &&
    !enabled.some((s) => s.name === SUBAGENT_TOOL)
  ) {
    const spec = catalogue.get(SUBAGENT_TOOL);
    if (spec) enabled.push(spec);
  }

  let mcpOffered = false;
  for (const spec of options.mcpTools?.(userId, directory, bot) ?? []) {
    if (mcpEnabled(bot.tools, spec.name) && !catalogue.has(spec.name)) {
      enabled.push(spec);
      mcpOffered = true;
    }
  }

  // CN-09: dynamic Hub tools are enabled by their exact name only, so a bot's stored
  // list is the whole opt-in. `offeredTo` still decides whether this run may see one.
  for (const tool of dynamicHubTools) {
    const spec = tool.def.spec;
    if (
      !enabled.some((s) => s.name === spec.name) &&
      bot.tools.includes(spec.name) &&
      permitted(spec.name) &&
      (tool.offeredTo?.(userId, bot) ?? true)
    ) {
      enabled.push(spec);
    }
  }

  const handles = directory.handles.map((h) => h.handle);
  // RA-16: the prompt lists as usable only the devices this run may act on; the rest go
  // in the reach section with the bots that can, so a device request reaches one of them
  // (by `order`) instead of being tried here and refused by the router (INV-12).
  const ownOnline = directory.online.filter((h) =>
    reaches(allowedDevices, h.device.id),
  );
  const reach = reachSection({
    handles: directory.handles,
    online: (id) => directory.online.some((h) => h.device.id === id),
    allowed: allowedDevices,
    self: bot.id,
    // B2: an external app's run names no other bot to forward to.
    others: external
      ? []
      : storage.bots.listVisible(userId).filter((b) => b.userId === userId),
    canAct: (b, h) => actsOn(userId, directory, b as Bot, h),
    canOrder: enabled.some((s) => s.name === ORDER_TOOL),
  });
  // RA-21: the guidance names only the device tools this run is really offered (`enabled`
  // is what the API loop sends and the harness bridge exposes), and offers forwarding
  // with `order` only when the reach section names bots to forward to.
  const devicePrompt = renderDevicePrompt(ownOnline, {
    tools: new Set(enabled.map((s) => s.name)),
    reach: reach.trim() !== "",
  });

  // H-51: in a group conversation, the bot taking this turn may hand it to another
  // participant. The lead and the others live in the participants list; the current bot
  // is never its own target. Only offered when the bot already enables `handoff`.
  const peers =
    options.handoffs && !delegation && !external
      ? storage.conversations
          .participants(userId, conversationId)
          .map((id) => storage.bots.getVisible(userId, id))
          .filter((b): b is Bot => b !== null && b.id !== bot.id)
      : [];
  const handoffAt = enabled.findIndex((s) => s.name === HANDOFF_TOOL);
  // A handoff run only gets `handoff` while the chain has room; at the cap it answers.
  // DF-64b: a harness keeps it at the cap, so a call past it is refused with an audit row
  // by `executeGroupHandoff` rather than vanishing as an unknown tool; the harness answers itself.
  const groupHandoff =
    (runtimeBrain !== undefined || handoffDepth < maxHandoffs) &&
    peers.length > 0 &&
    bot.tools.includes(HANDOFF_TOOL);
  if (groupHandoff) {
    const spec = groupHandoffDef(peers).spec;
    if (handoffAt >= 0) enabled[handoffAt] = spec;
    else enabled.push(spec);
  } else if (fromHandoff && handoffAt >= 0) {
    // A handoff run hands on only to a participant. At the cap, or once the group has
    // shrunk mid-chain, it answers itself: DA-03's specialist handoff, which shares the
    // name, is never a fallback, so a chain adds no level beyond the cap (review 90 #5,
    // #11; secd #7).
    enabled.splice(handoffAt, 1);
  }

  // D-03: `delegate` takes a bot id, so its description lists the ids it can reach.
  const delegateAt = enabled.findIndex((s) => s.name === DELEGATE_TOOL);
  if (delegateAt >= 0) {
    enabled[delegateAt] = delegateDefFor(
      storage.bots.listVisible(userId).filter((b) => b.id !== bot.id),
    ).spec;
  }

  const llmTools: LlmToolDef[] = enabled.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: llmParamsSchema(spec, handles),
  }));

  const runTools = new Map(runHubTools);

  // A delegated run shares its parent's conversation id but sees only its task (H-41).
  if (runtimeBrain && !delegation) {
    for (const tool of runtimeHistoryTools(storage)) {
      runTools.set(tool.def.spec.name, tool);
      enabled.push(tool.def.spec);
    }
  }

  const allSkills = options.skills?.() ?? [];
  const activeSkills = enabledSkills(allSkills, bot.skills);
  const skillsSection = skillsPrompt(allSkills, bot.skills);
  const skillsUntrusted = activeSkills.some((s) => s.bundledVerified !== true);

  return {
    directory,
    handles,
    ownOnline,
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
