/**
 * RF-12: the Hub's agent wiring: routines (H-30), agent-friendly projects & tasks,
 * the owner's settings tools (OB-52) and the tool catalogue every bot's checklist reads
 * (H-20), the agent loop itself (I-01), the LLM proxy that serves bots as models (DA-05),
 * and the bot manager (H-20).
 */

import { DEVICE_TOOLS } from "@bokybot/node/tools";
import {
  type Bot,
  type BrainAccountId,
  type DeviceId,
  ErrorCode,
  LIMITS,
  ManagedRuntimeId,
  RpcError,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { type Accounts, assertRecentAuth } from "../accounts/index.ts";
import {
  createAgentLoop,
  DEFAULT_SPECIALISTS,
  DELEGATE_TOOL,
  delegateDef,
  HANDOFF_TOOL,
  handoffDef,
  ORDER_TOOL,
  orderDef,
  type ResolvedModel,
  SUBAGENT_TOOL,
  subagentDef,
} from "../agent/index.ts";
import type { Approvals } from "../approvals/service.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import {
  BOSS_CONFIG_TOOLS,
  type ConfigState,
  type ConfigToolsOptions,
  changePowerNeedsStepUp,
  configTools,
} from "../bots/config-tools.ts";
import { createBotManager } from "../bots/index.ts";
import { botTools } from "../bots/tools.ts";
import { bridgeTools } from "../bridge/index.ts";
import { BOSS_RECIPE_TOOLS } from "../capabilities/recipes/boss.ts";
import { featureTool } from "../features.ts";
import { sendFileTool } from "../files/send.ts";
import { deviceFactsHubTool } from "../memory/index.ts";
import { wikiTools } from "../memory/wiki/tools.ts";
import { mcpToolsFor, type NodeService } from "../nodes/index.ts";
import {
  createProactiveService,
  type ProactiveService,
} from "../proactive/index.ts";
import {
  createProjectService,
  createProjectTools,
  type ProjectService,
} from "../projects/index.ts";
import type { ProviderService } from "../providers/index.ts";
import { servedBotRunner } from "../proxy/served.ts";
import { createLlmProxy } from "../proxy/service.ts";
import { usageRepo } from "../proxy/usage.ts";
import { createRoutines } from "../routines/index.ts";
import { runtimeSandbox } from "../runtimes/approval.ts";
import {
  botWorkspace,
  hubRuntimeFolders,
  hubSendFolders,
} from "../runtimes/folders.ts";
import { runtimeLimits } from "../runtimes/limits.ts";
import { skillReadTool } from "../skills/index.ts";
import type { EventInput } from "../stream/index.ts";
import { thinkTool, todoTool, webFetchTool } from "../tools/index.ts";
import type { WireCapabilities } from "./capabilities.ts";
import {
  type ConfigStepUpCall,
  type ModelFor,
  type WireContext,
  wired,
} from "./common.ts";
import type { WireConnectors } from "./connectors.ts";
import type { WireNodes } from "./nodes.ts";
import type { WireRuntimes } from "./runtimes.ts";
import type { WireApprovals, WireSecrets } from "./security.ts";
import type { WireStorage } from "./storage.ts";

export interface WireAgentDeps extends WireContext {
  boot: WireStorage;
  options: {
    /** Every bot runs on this instead of its stored provider: the scripted model in tests. */
    model?: ResolvedModel;
  };
  accounts: Accounts;
  modelFor: ModelFor;
  approvals: Approvals;
  /** OB-102: the Approval Brain's progress check on long chat runs; null for none. */
  progressJudge: WireApprovals["progressJudge"];
  nodes: NodeService;
  hubNode: WireNodes["hubNode"];
  hubKey: WireNodes["hubKey"];
  browserHelp: WireNodes["browserHelp"];
  /** RD-05: the desktop hand-off broker, registered like the browser's above. */
  desktopHelp: WireNodes["desktopHelp"];
  /** OB-92: the loop records the terminal sessions runs open. */
  terminalSessions: WireNodes["terminalSessions"];
  capabilities: WireCapabilities;
  providers: ProviderService;
  quarantine: WireApprovals["quarantine"];
  secrets: WireSecrets;
  connectors: WireConnectors;
  runtimes: WireRuntimes;
  /** OB-52: the config tools' step-up rule, registered with the approvals service. */
  registerConfigStepUpCall: (call: ConfigStepUpCall) => void;
}

export interface WireAgent {
  agent: ReturnType<typeof createAgentLoop>;
  routines: ReturnType<typeof createRoutines>;
  proactive: ProactiveService;
  projects: ProjectService;
  proxy: ReturnType<typeof createLlmProxy>;
  bots: ReturnType<typeof createBotManager>;
  /** OB-52: the owner's settings tools, for the loop and the assembled-Hub tests. */
  configTools: ReturnType<typeof configTools>;
  /** Every tool a run can be offered (SEC-21 checks none of them manages the Hub). */
  toolNames: ReadonlySet<string>;
  /** The names a *caller* may enable, and the catalogue the Tools checklist shows. */
  toolNamesFor: (userId: UserId) => ReadonlySet<string>;
  toolCatalog: (userId: UserId) => { name: string; summary: string }[];
  /**
   * OB-52: the config tools dispatch through the registered client handler, composed by
   * `wireHandler` after this; until then a dispatch refuses.
   */
  bindDispatch: (dispatch: ConfigToolsOptions["dispatch"]) => void;
}

export function wireAgent(deps: WireAgentDeps): WireAgent {
  const { config, logger, now, modelFor, approvals, quarantine } = deps;
  const { feature, storage, stream, facts, skills, attachments } = deps.boot;
  const {
    accounts,
    nodes,
    hubNode,
    hubKey,
    browserHelp,
    desktopHelp,
    providers,
  } = deps;
  const { recall, wiki, curator, learner } = deps.capabilities;
  const {
    secrets,
    vaultItems,
    secretUses,
    vaultUses,
    vaultLogins,
    vaultPasskeys,
    vaultCards,
    vaultSsh,
  } = deps.secrets;
  const composio = deps.connectors.composio;
  const remoteMcp = deps.connectors.remoteMcp;
  const agentMail = deps.connectors.agentMail;
  const gitRepos = deps.connectors.gitRepos;
  const bridge = deps.connectors.bridge;
  // External Bot Bridge: offered to a bot only while an enabled app has it on its allowlist.
  const externalAppTools = bridgeTools(bridge);
  const connectorHubTools = deps.connectors.connectorHubTools;
  const bossRecipes = deps.capabilities.bossRecipes;
  const capabilityTools = deps.capabilities.capabilityTools;
  const capabilities = deps.capabilities.capabilities;
  const harnesses = deps.runtimes.harnesses;
  const runtimeManager = deps.runtimes.runtimeManager;

  // RA-24: the node catalogue, from the one list `@bokybot/node/tools` keeps (a
  // full-access bot is offered every tool in it, including ones a later release adds).
  const nodeTools = DEVICE_TOOLS;

  // H-30: routines start runs through the agent loop, which is built below with their tool.
  const routines = createRoutines({
    storage,
    stream,
    send: (userId, params, origin) => agent.send(userId, params, origin),
    // SEC-33 kill switch: pausing or deleting a routine stops its current run.
    cancel: (userId, runId) => agent.cancel(userId, runId),
    // DF-65: with routines off the scheduler idles; nothing fires and nothing changes.
    active: () => feature("routines"),
    logger,
    now,
  });
  const proactive = createProactiveService({
    storage,
    send: (userId, params, origin) => agent.send(userId, params, origin),
    logger,
    now,
  });
  const runtimeRegistry = runtimeManager.registry([
    deps.runtimes.claudeCode,
    deps.runtimes.codex,
    deps.runtimes.grok,
    deps.runtimes.antigravity,
    deps.runtimes.opencode,
    deps.runtimes.commandcode,
  ]);
  let agentLoop: ReturnType<typeof createAgentLoop> | undefined;
  const projects = createProjectService({
    db: storage.db,
    stream,
    bots: storage.bots,
    conversations: storage.conversations,
    messages: storage.messages,
    runs: storage.runs,
    runtimeSessions: storage.runtimeSessions,
    users: storage.users,
    runtimeSettings: storage.runtimeSettings,
    modelPresets: storage.modelPresets,
    runtimeAccounts: storage.runtimeAccounts,
    send: (userId, params, origin) =>
      wired(agentLoop, "the agent loop").send(userId, params, origin),
    cancelApprovalsForConversation: approvals.cancelForConversation,
    stopConversation: (userId, conversationId, opts) =>
      wired(agentLoop, "the agent loop").stopConversation(
        userId,
        conversationId,
        opts,
      ),
    // Task recovery: a conversation with a run going in this process is never orphaned.
    hasActiveRun: (conversationId) =>
      wired(agentLoop, "the agent loop").hasActiveRun(conversationId),
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    isFeatureEnabled: () => feature("projects"),
    logger,
    now,
  });
  let projectsEnabled = feature("projects");
  const observeCommittedEvent = (event: EventInput) => {
    if (
      event.type === "run.started" ||
      event.type === "run.updated" ||
      event.type === "run.finished"
    ) {
      projects.onRunEvent(event);
    } else if (event.type === "trace.step") {
      projects.onTraceStep(event.data.step);
    } else if (event.type === "hub.settings.changed") {
      const next = event.data.settings.features.projects;
      if (next !== projectsEnabled) {
        projectsEnabled = next;
        if (next) projects.start();
        else projects.stop();
      }
    }
  };
  const origCommit = stream.commit;
  stream.commit = ((fn) => {
    const captured: EventInput[] = [];
    const result = origCommit((emit) =>
      fn((userId, event) => {
        captured.push(event);
        emit(userId, event);
      }),
    );
    for (const event of captured) {
      observeCommittedEvent(event);
    }
    return result;
  }) as typeof stream.commit;
  const projectTools = createProjectTools({
    service: projects,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    isFeatureEnabled: () => feature("projects"),
  });

  // DF-35: a bot's folders on the Hub's own device, for its runtime and for `send_file`.
  // A function: the Hub's own device id exists only once its node has started.
  const hubFolderSource = () => ({
    deviceId: hubNode.deviceId(),
    ownerId: BOOTSTRAP_USER_ID,
    getAccessible: (u: UserId, id: DeviceId) =>
      storage.devices.getAccessible(u, id),
    ceiling: (id: DeviceId) => nodes.registry.get(id)?.maxSandboxMode,
    workspace: (botId: Bot["id"]) => botWorkspace(config.dataDir, botId),
  });
  const botFolders = (
    userId: UserId,
    bot: Bot,
    allowedDevices: Bot["allowedDevices"] = bot.allowedDevices,
  ) => hubRuntimeFolders(hubFolderSource(), userId, bot, allowedDevices);
  /**
   * OB-52: the Hub's own settings tools. They dispatch through the registered client
   * handler, which is composed after this function returns; the dispatch is assigned then,
   * and the tools only run after assembly.
   */
  let dispatchClient: ConfigToolsOptions["dispatch"] | undefined;
  /** The state a change is judged against; the approval click reads the same one (OB-52). */
  const configState: ConfigState = {
    bot: (userId, id) => storage.bots.get(userId, id),
    device: (userId, id) => storage.devices.get(userId, id),
    provider: (userId, id) => storage.providers.get(userId, id),
    preset: (userId, id) => storage.modelPresets.get(userId, id),
    routine: (userId, id) => routines.repo.get(userId, id),
    selections: () => capabilities.selections(),
    folderRoots: () => storage.folderRoots.get(),
    person: (id) => storage.users.get(id),
    accountLabel: (runtimeId, accountId) => {
      const id = ManagedRuntimeId.safeParse(runtimeId);
      return id.success
        ? storage.runtimeAccounts.get(id.data, accountId as BrainAccountId)
            ?.label
        : undefined;
    },
  };
  const configToolObjects = configTools({
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    dispatch: (userId, method, params, session) => {
      if (!dispatchClient) {
        throw new RpcError(ErrorCode.Internal, "the Hub isn't ready");
      }
      return dispatchClient(userId, method, params, session);
    },
    stepUpSession: (callId) =>
      callId ? approvals.takeStepUpSession(callId) : undefined,
    state: configState,
    user: (userId) => storage.users.get(userId),
    people: (userId) => storage.users.list(userId),
    devices: (userId) => storage.devices.list(userId),
    runtimeEnabled: (id) => {
      const parsed = ManagedRuntimeId.safeParse(id);
      return parsed.success && storage.runtimeSettings.enabled(parsed.data);
    },
    audit: ({ userId, botId, runId, tool, action, summary }) => {
      const ts = now();
      const id = storage.audit.open({
        userId,
        ts,
        kind: "bot.config_changed",
        botId,
        ...(runId ? { runId: runId as RunId } : {}),
        tool,
        summary,
        detail: { action },
      });
      storage.audit.close(userId, id, { status: "done", closedAt: ts });
    },
  });
  // OB-52: the approvals service now reads the table's own rule for a stored card. Same
  // code the tools run, so a click can never gate on a different answer than the dispatch.
  deps.registerConfigStepUpCall((userId, call) =>
    changePowerNeedsStepUp(call.tool, call.args, configState, userId),
  );
  const hubTools = [
    ...configToolObjects,
    // OB-78c: Boss's recipe tools, beside the settings tools they behave like.
    ...bossRecipes.tools,
    ...capabilityTools,
    // OB-31: files from the bot's Hub folders to the chat, as downloads.
    sendFileTool({
      folders: async (userId, bot, allowedDevices) => {
        // The run's devices, so a handoff or delegation can't widen what it reaches (Sol).
        const found = hubSendFolders(
          hubFolderSource(),
          userId,
          bot,
          allowedDevices,
        );
        if (!found) return null;
        const sandbox = await runtimeSandbox({
          roots: found.roots,
          dataDir: config.dataDir,
          ...(found.workspace ? { workspace: found.workspace } : {}),
        });
        return {
          cwd: found.cwd,
          roots: found.roots,
          deny: sandbox.deny,
          allow: sandbox.allowRead ?? [],
        };
      },
      attachments,
      maxBytes: config.fileMaxBytes,
    }),
    webFetchTool(),
    // CN-04a: read and send mail, and read a calendar feed, from the owner's own
    // connections. Writes ask like any write tool.
    ...connectorHubTools,
    // BE-02: send and reply by email from the bot's own AgentMail address.
    ...agentMail.tools,
    ...gitRepos.tools,
    ...externalAppTools,
    // DA-06: a scratchpad to reason in, and a plan for the conversation. Both are the
    // model's own text, so neither taints the run (see `HubTool.taints`).
    thinkTool,
    todoTool(),
    // K-03: every read the tool returns is counted, so "unused" means what it says.
    skillReadTool({ skills, recordUse: (name) => curator.recordUse(name) }),
    // OB-59: no `memory_update`; what a bot learns is kept in the wiki (`wiki_write`).
    ...(recall ? [recall.tool] : []),
    // SV-02: the vault item metadata a model may use, never a value.
    vaultItems.tool,
    // OB-21: the user's knowledge wiki, kept by their own bots. OB-97: without asking,
    // so nothing is staged any more (the pending queue only drains what already waits).
    ...wikiTools(wiki),
    deviceFactsHubTool(facts),
    featureTool(routines.tool, "routines", feature),
    proactive.tool,
    secrets.tool,
    ...secretUses.tools,
    // SV-05: run a command with a vault key in its environment, after a person approves.
    ...vaultUses.tools,
    // SV-06: fill a saved login, and its MFA code, into the bot's browser.
    ...vaultLogins.tools,
    // SV-08: create and use the bot's own passkey on a site.
    ...vaultPasskeys.tools,
    // SV-07: fill a saved payment card into a checkout page, after a person approves.
    ...vaultCards.tools,
    // SSH: run remote commands using a saved Secret Vault SSH key without revealing the key.
    ...vaultSsh.tools,
    ...(secrets.storeTool ? [secrets.storeTool] : []),
    ...projectTools,
    // OB-01: bots manage bots. Read lazily: the brain list and the bot manager are built
    // below, once the harness scan they need exists.
    ...botTools({
      isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
      brains: (userId) => deps.runtimes.brains.list(userId),
      authoring: () => bots.authoring,
    }),
  ];
  // What a bot may enable (H-20): every tool a run can be offered, by name.
  const toolNames = new Set([
    ...nodeTools.map((t) => t.spec.name),
    ...hubTools.map((t) => t.def.spec.name),
    SUBAGENT_TOOL,
    DELEGATE_TOOL,
    ORDER_TOOL,
    HANDOFF_TOOL,
  ]);
  /**
   * OB-41: the catalogue the Tools checklist shows, with each tool's own description. The
   * three loop-only tools have no `HubTool`; their specs are built with no specialists or
   * peers, so the summary names no account or bot. Composio's names are added per caller
   * below, in the room this leaves inside `LIMITS.list`.
   */
  const baseToolCatalog = () => [
    ...nodeTools.map((t) => ({
      name: t.spec.name,
      summary: t.spec.description,
    })),
    // OB-52: the settings tools are the primary bot's own and are never in the editor's
    // checklist, so there is no "enable it on another bot" path even in the UI. OB-78c's
    // recipe tools are the same: the owner's primary bot gets them, no bot enables them.
    ...hubTools
      .filter(
        (t) =>
          !BOSS_CONFIG_TOOLS.has(t.def.spec.name) &&
          !BOSS_RECIPE_TOOLS.has(t.def.spec.name),
      )
      .map((t) => ({
        name: t.def.spec.name,
        summary: t.def.spec.description,
      })),
    { name: SUBAGENT_TOOL, summary: subagentDef().spec.description },
    { name: DELEGATE_TOOL, summary: delegateDef.spec.description },
    { name: ORDER_TOOL, summary: orderDef.spec.description },
    { name: HANDOFF_TOOL, summary: handoffDef([]).spec.description },
  ];
  /**
   * CN-09/CN-01a: how many per-user connector names fit after the built-ins. `tool.catalog`
   * may carry at most `LIMITS.list`, and `toolNamesFor` uses the same cutoff, so a bot can
   * enable exactly the tools the checklist showed it. Composio comes first, then the
   * owner's remote MCP servers, each capped by its own service.
   */
  const connectorRoom = (): number =>
    Math.max(0, LIMITS.list - baseToolCatalog().length);
  /**
   * CN-09/CN-01a: the names a *caller* may enable, which depend on what that caller has
   * linked or added. Kept per request so one person's tools never show in another's Tools
   * checklist, and cut to the same room `toolCatalog` gives them.
   */
  const connectorCatalog = (userId: UserId) =>
    [...composio.toolCatalog(userId), ...remoteMcp.toolCatalog(userId)].slice(
      0,
      connectorRoom(),
    );
  const toolNamesFor = (userId: UserId): ReadonlySet<string> =>
    new Set([
      ...toolNames,
      ...connectorCatalog(userId).map((entry) => entry.name),
    ]);
  const toolCatalog = (userId: UserId) => [
    ...baseToolCatalog(),
    ...connectorCatalog(userId),
  ];

  const agent = createAgentLoop({
    storage,
    stream,
    router: nodes.router,
    devices: (userId) => nodes.deviceDirectory(userId),
    provider: modelFor,
    sharing: () => feature("sharing"),
    tools: nodeTools,
    hubTools,
    // CN-09/CN-01a: tools whose schema comes from the run user's own linked apps or added
    // MCP servers, built per run.
    hubToolsFor: (userId, bot) => [
      ...composio.toolsFor(userId, bot),
      ...remoteMcp.toolsFor(userId, bot),
    ],
    capabilityTools: (userId, bot) =>
      [...capabilityTools, ...gitRepos.tools, ...externalAppTools]
        .filter((t) => t.offeredTo?.(userId, bot))
        .map((t) => t.def.spec.name),
    capabilityContext: capabilities.context,
    gitRepoContext: (userId, bot) => gitRepos.promptContext(userId, bot),
    externalAppContext: (userId, bot, conversationId, externalTurn) =>
      bridge.promptContext(userId, bot, conversationId, externalTurn),
    prepareRepos: (userId, bot, signal) =>
      gitRepos.prepareBotRepos(userId, bot, signal),
    // SB-03b: the node's own ceiling (SB-04, OQ-09) caps the run before it is dispatched.
    sandboxCeiling: (deviceId) => nodes.registry.get(deviceId)?.maxSandboxMode,
    quarantine,
    attachments,
    skills,
    // OB-51: the name every other bot names when the user asks for a settings change.
    primaryBotName: (userId) =>
      storage.bots.list(userId).find((b) => b.primary)?.name ?? null,
    ...(recall ? { afterRun: recall.afterRun } : {}),
    authorize: approvals.authorize,
    // OB-102: no wall-clock limit on a chat run; the Approval Brain looks in instead.
    ...(deps.progressJudge ? { progressJudge: deps.progressJudge } : {}),
    // H-40, H-41: bots that enable `subagent` or `delegate` may hand tasks to helpers.
    // DA-03: those helpers can be named specialists, and `handoff` switches to one.
    // H-51: in a group, `handoff` passes the turn to another participant bot.
    subagents: {},
    specialists: DEFAULT_SPECIALISTS,
    handoffs: {},
    onRunEnd: (userId, run) => {
      projects.onRunSettled(run);
      deps.secrets.secrets.clearRun(userId, run.id);
      void learner.consider(userId, run);
    },
    taskForConversation: (userId, conversationId) =>
      projects.getByConversation(userId, conversationId),
    onTaskRuntimeTimer: (userId, taskId, timer) => {
      projects.captureRuntimeTimer(userId, taskId, timer);
    },
    hasPendingTaskCheckin: (userId, taskId) =>
      projects.hasPendingCheckin(userId, taskId),
    // RD-01: a `browser` `ask_person` registers its call so the node may ask its owner, and
    // ends it when the result arrives.
    browserHelp,
    // RD-05: the same registration for a `desktop` `ask_person`.
    desktopHelp,
    // OB-92: which terminal sessions a run opened, for the secure card's password.
    terminalSessions: deps.terminalSessions,
    runSudo: deps.secrets.secrets.runSudo,
    // DA-06: tokens one conversation may spend, when the operator caps it (config.ts).
    ...(config.sessionTokenBudget
      ? { sessionTokenBudget: config.sessionTokenBudget }
      : {}),
    // DA-07: what each model costs, when the operator priced it (config.ts).
    ...(config.modelPrices ? { prices: config.modelPrices } : {}),
    // H-45: MCP servers on the user's devices, for bots that enable them.
    mcpTools: (userId, directory, bot) =>
      mcpToolsFor(nodes.registry, directory, bot, userId),
    // DF-35: a runtime brain works in the bot's read-write folders on the Hub's own host.
    runtimes: {
      // OB-14: an image a runtime made (Codex's image generation) joins the answer.
      saveImage: (userId, callId, media) =>
        attachments.save(userId, callId, media),
      registry: runtimeRegistry,
      dataDir: config.dataDir,
      folders: botFolders,
      limits: runtimeLimits({ now }),
    },
    logger,
    now,
  });
  agentLoop = agent;
  const origAgentClose = agent.close.bind(agent);
  // Shutdown order matters for task recovery: no scheduler tick starts a run while runs
  // are being stopped, `projects` still sees every run's `run.finished` (tagged
  // `hub_restart` by the loop), and clean shutdown resets crash-loop backoff before close.
  agent.close = async () => {
    projects.stop();
    await origAgentClose();
    try {
      projects.onCleanShutdown();
    } catch {
      // Never let clean-shutdown streak cleanup prevent `projects.close()`.
    }
    await projects.close();
  };

  // DA-05: the LLM proxy also serves a user's bots as models (`bot/<botId>`), running them
  // through the same loop a chat uses.
  const proxy = createLlmProxy({
    storage,
    usage: usageRepo(storage.db),
    resolve: (userId, ref) => providers.resolveRef(userId, ref),
    hubKeyId: hubKey.keyId,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    bots: {
      list: (userId) =>
        storage.bots
          .listVisible(userId)
          .map((b) => ({ id: b.id, name: b.name })),
      run: servedBotRunner({ storage, agent, logger }),
    },
    logger,
    now,
  });

  const bots = createBotManager({
    storage,
    stream,
    toolNames: toolNamesFor,
    toolCatalog,
    skillNames: () => new Set(skills().map((s) => s.name)),
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    // Harness activation (`runtime.enable`) and sandbox widening (`widensSandbox`) need an
    // active signed-in session (recent-sign-in wall removed 2026-12-16).
    stepUp: (conn) =>
      assertRecentAuth(conn, {
        recent: accounts.recentAuth,
        trusted: accounts.trustedSession,
        claimed: accounts.claimed,
      }),
    accountReady: async (id, accountId) => {
      const h = (await harnesses.scan()).find((h) => h.id === id);
      return !!h?.accounts?.some(
        (a) => a.id === accountId && a.ready && !a.refused,
      );
    },
    // OB-66: deleting a bot stops what it was doing before its chats and rows go.
    beforeBotDelete: (bot, chats) => {
      routines.deleteForBot(bot.id);
      proactive.deleteForBot(bot.id);
      projects.beforeBotDelete(bot.id);
      agent.stopBot(bot.id);
      for (const chat of chats) {
        agent.stopConversation(chat.userId, chat.id);
      }
    },
    hubDataDir: config.dataDir,
    gitAccounts: {
      get: (userId, id) => gitRepos.getAccount(userId, id),
    },
    onBotReposChange: (userId, botId, current, removed) =>
      gitRepos.onBotReposChange(userId, botId, current, removed),
    now,
  });

  return {
    agent,
    routines,
    proactive,
    projects,
    proxy,
    bots,
    configTools: configToolObjects,
    toolNames,
    toolNamesFor,
    toolCatalog,
    bindDispatch: (dispatch) => {
      dispatchClient = dispatch;
    },
  };
}
