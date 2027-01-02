/** RF-12: routines, projects, settings tools, tool catalog, agent loop, LLM proxy, and bot manager wiring. */
import { DEVICE_TOOLS } from "@bokybot/node/tools";
import {
  type AttachmentId,
  type Bot,
  type BotBrain,
  type BrainAccountId,
  DeviceId,
  ErrorCode,
  isBrainBudgetSpent,
  LIMITS,
  ManagedRuntimeId,
  normalizeBrain,
  RpcError,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { type Accounts, assertRecentAuth } from "../accounts/index.ts";
import {
  type AudioTranscribeOutcome,
  createAudioTranscriptCache,
} from "../agent/attachments.ts";
import {
  effectivePrimaryBrain,
  resolveBackupBrainCandidate,
} from "../agent/error-recovery.ts";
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
import { createQuotaNoticePoster } from "../agent/quota-notice.ts";
import { cleanUntrusted } from "../agent/untrusted.ts";
import { resolveEffectiveApprovalMode } from "../approvals/effective-mode.ts";
import type { Approvals } from "../approvals/service.ts";
import { validateVoiceAudioBytes } from "../attachments/store.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import {
  BOSS_CONFIG_TOOLS,
  type ConfigState,
  type ConfigToolsOptions,
  changePowerNeedsStepUp,
  configTools,
} from "../bots/config-tools.ts";
import { createBotManager } from "../bots/index.ts";
import { inheritedDeviceScope } from "../bots/inherited-devices.ts";
import { MCP_NAME } from "../bots/manage.ts";
import { botTools } from "../bots/tools.ts";
import { bridgeTools } from "../bridge/index.ts";
import {
  isLikelySilenceHallucination,
  MAX_TRANSCRIBE_BYTES,
  STT_TIMEOUT_MS,
} from "../capabilities/chat-routes.ts";
import { BOSS_RECIPE_TOOLS } from "../capabilities/recipes/boss.ts";
import {
  augmentComputerUseToolDefs,
  createComputerUseResolver,
} from "../computer-use/index.ts";
import { resolveLiveHistoryRetentionDays } from "../config/resolve.ts";
import { featureTool } from "../features.ts";
import { sandboxCopyTool } from "../files/copy.ts";
import { ownerScratchDir } from "../files/scratch.ts";
import { sendFileTool } from "../files/send.ts";
import { gatewayTools } from "../gateways/index.ts";
import { scrubCredentials } from "../log.ts";
import { deviceFactsHubTool } from "../memory/index.ts";
import { wikiTools } from "../memory/wiki/tools.ts";
import {
  assignDeviceHandles,
  mcpToolsFor,
  type NodeService,
  resolveDeviceHandle,
} from "../nodes/index.ts";
import {
  createProactiveService,
  type ProactiveService,
} from "../proactive/index.ts";
import {
  checkProviderModelEnabled,
  createProjectService,
  createProjectTools,
  formatTaskBrainsPromptSummary,
  type ProjectService,
  resolveMaxConcurrentTasks,
  validateTaskBrainOverrideSync,
} from "../projects/index.ts";
import {
  type AudioInputCapability,
  NO_AUDIO_INPUT,
} from "../providers/audio.ts";
import { brainAccess } from "../providers/brain-access.ts";
import { brainBudgetOf } from "../providers/brain-spend.ts";
import type { ProviderService } from "../providers/index.ts";
import { servedBotRunner } from "../proxy/served.ts";
import { createLlmProxy } from "../proxy/service.ts";
import { usageRepo } from "../proxy/usage.ts";
import { createRooms } from "../rooms/index.ts";
import { createRoutines } from "../routines/index.ts";
import { ownsAccount } from "../runtimes/account-access.ts";
import { accountDirs } from "../runtimes/account-home.ts";
import { readAntigravityTranscriptUsageSync } from "../runtimes/antigravity-transcript.ts";
import { runtimeSandbox } from "../runtimes/approval.ts";
import {
  botWorkspace,
  hubRuntimeFolders,
  hubSendFolders,
} from "../runtimes/folders.ts";
import { runtimeLimits } from "../runtimes/limits.ts";
import { createSandboxFileBridge } from "../sandbox/file-bridge.ts";
import { skillReadTool } from "../skills/index.ts";
import type { EventInput } from "../stream/index.ts";
import { thinkTool, todoTool, webFetchTool } from "../tools/index.ts";
import type { WireCapabilities } from "./capabilities.ts";
import {
  type ConfigStepUpCall,
  type ModelFor,
  runtimeAuthModeOf,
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
  options: { model?: ResolvedModel };
  accounts: Accounts;
  modelFor: ModelFor;
  approvals: Approvals;
  progressJudge: WireApprovals["progressJudge"];
  harnessJudge?: WireApprovals["harnessJudge"];
  nodes: NodeService;
  hubNode: WireNodes["hubNode"];
  hubKey: WireNodes["hubKey"];
  browserHelp: WireNodes["browserHelp"];
  desktopHelp: WireNodes["desktopHelp"];
  desktop: WireNodes["desktop"];
  resolveSandboxHost: WireNodes["resolveSandboxHost"];
  publicOrigin: WireNodes["publicOrigin"];
  screenPreview?: WireNodes["screenPreview"];
  terminalSessions: WireNodes["terminalSessions"];
  capabilities: WireCapabilities;
  providers: ProviderService;
  quarantine: WireApprovals["quarantine"];
  secrets: WireSecrets;
  connectors: WireConnectors;
  runtimes: WireRuntimes;
  registerConfigStepUpCall: (call: ConfigStepUpCall) => void;
}

export interface WireAgent {
  agent: ReturnType<typeof createAgentLoop>;
  routines: ReturnType<typeof createRoutines>;
  rooms: ReturnType<typeof createRooms>;
  proactive: ProactiveService;
  projects: ProjectService;
  proxy: ReturnType<typeof createLlmProxy>;
  bots: ReturnType<typeof createBotManager>;
  configTools: ReturnType<typeof configTools>;
  toolNames: ReadonlySet<string>;
  toolNamesFor: (userId: UserId) => ReadonlySet<string>;
  toolCatalog: (userId: UserId) => { name: string; summary: string }[];
  audioRouting: {
    resolveCapability: (
      userId: UserId,
      bot: Bot,
      brainOverride?: BotBrain,
    ) => Promise<AudioInputCapability>;
    cacheTranscript: (
      userId: UserId,
      attachmentId: AttachmentId,
      text: string,
    ) => void;
  };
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
    screenPreview,
    providers,
  } = deps;
  const { wiki, curator, learner, bossRecipes, capabilityTools, capabilities } =
    deps.capabilities;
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
  const {
    composio,
    remoteMcp,
    agentMail,
    gitRepos,
    bridge,
    gateways,
    connectorHubTools,
  } = deps.connectors;
  const { harnesses, runtimeManager } = deps.runtimes;
  const isOwner = (userId: UserId) => userId === BOOTSTRAP_USER_ID;
  const externalAppTools = bridgeTools(bridge);
  const gatewayToolObjects = gatewayTools(gateways);
  const nodeTools = augmentComputerUseToolDefs(DEVICE_TOOLS);
  const computerUse = createComputerUseResolver({
    storage,
    ownerUserId: BOOTSTRAP_USER_ID,
    capabilityFetch: (p) => providers.capabilityFetch(p),
    resolveApiModel: (providerOwnerId, ref, requester) =>
      providers.resolveRef(
        providerOwnerId,
        ref,
        undefined,
        undefined,
        requester,
      ),
    resolveHarnessBrain: (brain) => {
      const m = deps.harnessJudge?.forBrain(brain);
      if (!m) return null;
      const norm = normalizeBrain(brain);
      return {
        model: m.model,
        llm: m.llm,
        ...(norm.kind === "harness"
          ? { providerId: `harness:${norm.runtimeId}:${norm.accountId}` }
          : {}),
      };
    },
    fallbackMainModel: (bot, userId) => {
      const m = modelFor(bot, userId);
      if (m) return { model: m.model, llm: m.llm };
      if (bot.brain) {
        const h = deps.harnessJudge?.forBrain(bot.brain);
        if (h) return { model: h.model, llm: h.llm };
      }
      return null;
    },
  });

  const routines = createRoutines({
    storage,
    stream,
    send: (userId, params, origin) => agent.send(userId, params, origin),
    cancel: (userId, runId) => agent.cancel(userId, runId),
    isOwner,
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
  const hasManagedRuntime = (
    runtimeId: import("@bokybot/protocol").RuntimeId,
    accountId: string,
    userId: UserId,
  ): boolean => {
    if (runtimeRegistry.get(runtimeId) === undefined) return false;
    const managed = ManagedRuntimeId.safeParse(runtimeId);
    if (!managed.success) return isOwner(userId);
    if (!storage.runtimeSettings.enabled(managed.data)) return false;
    return ownsAccount(storage, userId, managed.data, accountId);
  };
  const resolvePresetBrain = (b: Bot) => {
    if (!b.modelPresetId) return undefined;
    const preset = storage.modelPresets.getUsable(b.userId, b.modelPresetId);
    if (!preset) return undefined;
    return {
      kind: "api" as const,
      providerId: preset.providerId,
      model: preset.model,
    };
  };
  const validateTaskBrainOverride = (
    userId: UserId,
    bot: Bot,
    brain: import("@bokybot/protocol").BotBrain,
  ) =>
    validateTaskBrainOverrideSync(
      {
        isOwner,
        hasRuntime: hasManagedRuntime,
        resolvePresetBrain,
        isApiModelEnabled: (u, providerId, model) => {
          const access = brainAccess(storage, u, providerId);
          if (
            access?.share &&
            storage.brainShares &&
            isBrainBudgetSpent(
              brainBudgetOf(
                { brainShares: storage.brainShares },
                u,
                access.share,
                now(),
              ),
            )
          ) {
            return {
              ok: false,
              error: "Your spending limit on this shared brain is used up",
            };
          }
          return checkProviderModelEnabled(
            access?.share
              ? { enabled: true, models: access.models }
              : access?.provider,
            model,
          );
        },
        canUseApiBrain: (u, b, br) =>
          providers.resolveBrainModel(u, b, br) !== null,
      },
      userId,
      bot,
      brain,
    );
  const limits = runtimeLimits({ now });
  const resolveProviderDisplayName = (
    userId: UserId,
    providerId: import("@bokybot/protocol").ProviderId,
  ) =>
    (
      storage.providers.get(userId, providerId) ??
      brainAccess(storage, userId, providerId)?.provider
    )?.name;
  const quotaNotice = createQuotaNoticePoster({
    storage,
    stream,
    resolvers: {
      resolveAccountLabel: (userId, runtimeId, accountId) => {
        const label = storage.runtimeAccounts
          .getForUser(runtimeId, accountId, userId, isOwner(userId))
          ?.label?.trim();
        return label ? label : undefined;
      },
      resolveProviderName: resolveProviderDisplayName,
    },
    logger,
    now,
  });
  const resolveBackupBrain = (
    userId: UserId,
    bot: Bot,
    currentBrain: Bot["brain"],
    triedBrains?: readonly import("@bokybot/protocol").BotBrain[],
  ) =>
    resolveBackupBrainCandidate(
      {
        defaultBackupBrain: () => storage.runtimeSettings.backupBrainRef(),
        isOwner,
        hasRuntime: hasManagedRuntime,
        isRateLimited: (runtimeId, accountId) =>
          limits.until(runtimeId, accountId) !== undefined,
        resolvePresetBrain,
        canUseApiBrain: (u, b, brain) =>
          providers.resolveBrainModel(u, b, brain) !== null,
      },
      userId,
      bot,
      currentBrain,
      triedBrains,
    );
  let agentLoop: ReturnType<typeof createAgentLoop> | undefined;
  const loop = () => wired(agentLoop, "the agent loop");
  const maxConcurrentTasks = resolveMaxConcurrentTasks();
  const resolveWatchDevice = (
    userId: UserId,
    bot: Bot,
    deviceRef: string,
  ):
    | { ok: true; deviceId: DeviceId }
    | { ok: false; code: "invalid_params" | "forbidden"; message: string } => {
    const trimmed = deviceRef.trim();
    if (!trimmed) {
      return {
        ok: false,
        code: "invalid_params",
        message: "Watch device cannot be empty",
      };
    }
    const owned = storage.devices.list(userId).filter((d) => !d.revokedAt);
    let deviceId: DeviceId | null = null;
    if (DeviceId.safeParse(trimmed).success) {
      const hit = owned.find((d) => d.id === trimmed);
      deviceId = hit ? hit.id : null;
    } else {
      const handles = assignDeviceHandles(owned, userId);
      deviceId = resolveDeviceHandle(handles, trimmed);
    }
    if (!deviceId) {
      return {
        ok: false,
        code: "invalid_params",
        message: `Unknown or unowned watch device: ${trimmed}`,
      };
    }
    const dev = storage.devices.get(userId, deviceId);
    if (!dev || dev.revokedAt !== undefined || dev.userId !== userId) {
      return {
        ok: false,
        code: "forbidden",
        message: "Watch device must be an active device owned by you",
      };
    }
    if (
      bot.allowedDevices !== "all" &&
      !bot.allowedDevices.includes(deviceId)
    ) {
      return {
        ok: false,
        code: "forbidden",
        message:
          "This bot does not have permission to access that watch device",
      };
    }
    return { ok: true, deviceId };
  };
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
    send: (userId, params, origin) => loop().send(userId, params, origin),
    cancelApprovalsForConversation: approvals.cancelForConversation,
    permissionGrants: storage.permissionGrants,
    onRemovedRepoGrants: (removed) =>
      gitRepos.cleanupRemovedRepoGrants(removed),
    stopConversation: (userId, conversationId, opts) =>
      loop().stopConversation(userId, conversationId, opts),
    hasActiveRun: (conversationId) => loop().hasActiveRun(conversationId),
    activeTaskConversations: () => loop().activeTaskConversations(),
    maxConcurrentTasks,
    settledTaskTtlMs: () =>
      resolveLiveHistoryRetentionDays(config, storage.hubConfigSettings) *
      24 *
      60 *
      60 *
      1000,
    desktopHelp,
    browserHelp,
    isOwner,
    resolveBackupBrain,
    quotaNotice,
    runtimeLimitUntil: (runtimeId, accountId) =>
      limits.until(runtimeId, accountId),
    listBrains: async (userId) =>
      (await deps.runtimes.brains.list(userId)).brains,
    validateBrainOverride: validateTaskBrainOverride,
    resolveProviderName: resolveProviderDisplayName,
    runtimeEnabled: (runtimeId) => storage.runtimeSettings.enabled(runtimeId),
    resolvePresetBrain,
    resolveWatchDevice,
    runWatchCommand: async ({
      userId,
      bot,
      deviceId,
      command,
      cwd,
      risk,
      timeoutMs,
    }) => {
      const dev = storage.devices.get(userId, deviceId);
      if (!dev || dev.revokedAt !== undefined || dev.userId !== userId) {
        return {
          ok: false,
          output: "",
          errorCode: "permission_revoked",
          errorMessage: "Device is missing, revoked, or not owned by user",
        };
      }
      if (
        bot.allowedDevices !== "all" &&
        !bot.allowedDevices.includes(deviceId)
      ) {
        return {
          ok: false,
          output: "",
          errorCode: "permission_revoked",
          errorMessage: "Bot no longer has access to this device",
        };
      }
      const liveMode = resolveEffectiveApprovalMode(storage, {
        userId,
        bot,
        deviceId,
        ownerRequest: bot.userId === userId,
      });
      if (liveMode === "paranoid") {
        return {
          ok: false,
          output: "",
          errorCode: "permission_revoked",
          errorMessage:
            "Device approval mode is paranoid; unattended watch probes are paused",
        };
      }
      try {
        const res = await nodes.router.call({
          userId,
          deviceId,
          allowedDevices: bot.allowedDevices,
          tool: "shell",
          args: {
            command,
            ...(cwd !== undefined ? { cwd } : {}),
            timeoutMs,
          },
          risk,
          botId: bot.id,
          timeoutMs,
        });
        return {
          ok: res.status === "ok",
          output: res.output,
          exitCode: res.exitCode,
          ...(res.error
            ? { errorCode: res.error.code, errorMessage: res.error.message }
            : {}),
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          errorCode:
            err && typeof err === "object" && "code" in err
              ? String((err as { code?: unknown }).code)
              : "route_error",
          errorMessage:
            err instanceof Error ? err.message : "Device watch probe failed",
        };
      }
    },
    ...(config.modelPrices ? { prices: config.modelPrices } : {}),
    reconcileOrphanedRunUsage: (run, at) => {
      const bot = storage.bots.get(run.userId, run.botId);
      if (!bot) return undefined;
      const task = projects.getByConversation(run.userId, run.conversationId);
      const effectiveBrain =
        task?.activeBackupBrain ?? task?.brainOverride ?? bot.brain;
      if (
        effectiveBrain?.kind !== "harness" ||
        effectiveBrain.runtimeId !== "antigravity"
      ) {
        return undefined;
      }
      const accountId = effectiveBrain.accountId ?? "default";
      const sessionKey =
        `antigravity:${accountId}:${bot.id}` as import("@bokybot/protocol").RuntimeId;
      const resumeId =
        storage.runtimeSessions.get(
          run.userId,
          run.conversationId,
          sessionKey,
        ) ??
        storage.runtimeSessions.get(
          run.userId,
          run.conversationId,
          "antigravity",
        );
      if (!resumeId) return undefined;
      const home = accountDirs(config.dataDir, "antigravity", accountId).home;
      const snap = readAntigravityTranscriptUsageSync(home, resumeId, {
        minCreatedAtMs: Math.max(0, run.startedAt - 2_000),
        maxCreatedAtMs: at + 5_000,
      });
      if (
        !snap ||
        (snap.usage.inputTokens === 0 && snap.usage.outputTokens === 0)
      ) {
        return undefined;
      }
      return snap.usage;
    },
    isFeatureEnabled: () => feature("projects"),
    logger,
    now,
  });
  let projectsEnabled = feature("projects");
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
      if (
        event.type === "run.started" ||
        event.type === "run.updated" ||
        event.type === "run.finished"
      ) {
        projects.onRunEvent(event);
      } else if (event.type === "trace.step") {
        projects.onTraceStep(event.data.step);
      } else if (
        event.type === "approval.requested" ||
        event.type === "approval.resolved" ||
        event.type === "secret.requested" ||
        event.type === "secret.resolved" ||
        event.type === "browser.help" ||
        event.type === "desktop.help"
      ) {
        projects.onTaskStateHint(event);
      } else if (event.type === "hub.settings.changed") {
        const next = event.data.settings.features.projects;
        if (next !== projectsEnabled) {
          projectsEnabled = next;
          if (next) projects.start();
          else projects.stop();
        }
      }
    }
    return result;
  }) as typeof stream.commit;
  const projectTools = createProjectTools({
    service: projects,
    isOwner,
    isFeatureEnabled: () => feature("projects"),
    watchDeviceApprovalMode: (userId, bot, deviceRef) => {
      const resolved = resolveWatchDevice(userId, bot, deviceRef);
      if (!resolved.ok) return null;
      return resolveEffectiveApprovalMode(storage, {
        userId,
        bot,
        deviceId: resolved.deviceId,
        ownerRequest: bot.userId === userId,
      });
    },
  });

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

  let dispatchClient: ConfigToolsOptions["dispatch"] | undefined;
  const configState: ConfigState = {
    bot: (userId, id) => storage.bots.get(userId, id),
    bots: (userId) => storage.bots.list(userId),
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
    isOwner,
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
  deps.registerConfigStepUpCall((userId, call) =>
    changePowerNeedsStepUp(call.tool, call.args, configState, userId),
  );

  const sandboxFileBridge = createSandboxFileBridge({
    resolveHost: deps.resolveSandboxHost,
    sign: (input) => deps.hubKey.sign(input),
    now,
  });

  const hubTools = [
    ...configToolObjects,
    ...bossRecipes.tools,
    ...capabilityTools,
    sendFileTool({
      folders: async (userId, bot, allowedDevices) => {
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
      sandboxFiles: {
        stat: (userId, bot, paths) =>
          sandboxFileBridge.stat(userId, bot.id, paths),
        readStream: (userId, bot, relPath, size) =>
          sandboxFileBridge.readStream(userId, bot.id, relPath, size),
      },
      attachments,
      maxBytes: config.fileMaxBytes,
    }),
    sandboxCopyTool({
      resolveDevice: (userId, handle) =>
        nodes.deviceDirectory(userId).resolve(handle) ?? undefined,
      getAccessibleDevice: (userId, deviceId) =>
        storage.devices.getAccessible(userId, deviceId),
      getDeviceByOwner: (ownerId, deviceId) =>
        storage.devices.get(ownerId, deviceId),
      inheritedScope: (userId, bot) =>
        inheritedDeviceScope(storage.devices, userId, bot) ?? undefined,
      getLiveNode: (deviceId) => nodes.registry.get(deviceId),
      getLiveBot: (userId, botId) => storage.bots.getVisible(userId, botId),
      sandboxCeiling: (deviceId) =>
        nodes.registry.get(deviceId)?.maxSandboxMode,
      workspaceDir: (ctx) =>
        ownerScratchDir((botId) => botWorkspace(config.dataDir, botId), ctx),
      sandboxFiles: sandboxFileBridge,
      maxBytes: config.fileMaxBytes,
    }),
    webFetchTool({
      scratchDir: (ctx) =>
        ownerScratchDir((botId) => botWorkspace(config.dataDir, botId), ctx),
      maxDownloadBytes: config.fileMaxBytes,
    }),
    ...connectorHubTools,
    ...agentMail.tools,
    ...gitRepos.tools,
    ...externalAppTools,
    ...gatewayToolObjects,
    thinkTool,
    todoTool({
      onWrite: ({ userId, conversationId, items }) =>
        projects.onTodoWrite(userId, conversationId, items),
    }),
    skillReadTool({ skills, recordUse: (name) => curator.recordUse(name) }),
    vaultItems.tool,
    ...wikiTools(wiki),
    deviceFactsHubTool(facts),
    featureTool(routines.tool, "routines", feature),
    proactive.tool,
    secrets.tool,
    ...secretUses.tools,
    ...vaultUses.tools,
    ...vaultLogins.tools,
    ...vaultPasskeys.tools,
    ...vaultCards.tools,
    ...vaultSsh.tools,
    ...(secrets.storeTool ? [secrets.storeTool] : []),
    ...projectTools,
    ...botTools({
      isOwner,
      brains: (userId) => deps.runtimes.brains.list(userId),
      authoring: () => bots.authoring,
    }),
  ];
  const toolNames = new Set([
    ...nodeTools.map((t) => t.spec.name),
    ...hubTools.map((t) => t.def.spec.name),
    SUBAGENT_TOOL,
    DELEGATE_TOOL,
    ORDER_TOOL,
    HANDOFF_TOOL,
  ]);
  const baseToolCatalog = () => [
    ...nodeTools.map((t) => ({
      name: t.spec.name,
      summary: t.spec.description,
    })),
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
  const connectorCatalog = (userId: UserId) =>
    [...composio.toolCatalog(userId), ...remoteMcp.toolCatalog(userId)].slice(
      0,
      Math.max(0, LIMITS.list - baseToolCatalog().length),
    );
  const toolNamesFor = (userId: UserId): ReadonlySet<string> =>
    new Set([...toolNames, ...connectorCatalog(userId).map((e) => e.name)]);
  const toolCatalog = (userId: UserId) => [
    ...baseToolCatalog(),
    ...connectorCatalog(userId),
  ];

  const audioTranscriptCache = createAudioTranscriptCache(256);
  const resolveAudioCapability = async (
    userId: UserId,
    bot: Bot,
    brainOverride?: BotBrain,
  ): Promise<AudioInputCapability> => {
    try {
      const visible = storage.bots.getVisible(userId, bot.id);
      if (!visible) return NO_AUDIO_INPUT;
      const target =
        brainOverride ?? effectivePrimaryBrain(visible, resolvePresetBrain);
      if (target) {
        const norm = normalizeBrain(target);
        if (norm.kind === "harness" || norm.kind === "runtime") {
          // Never probe a harness for anyone but the owner of both the bot and the account.
          const accountId = norm.accountId ?? "default";
          if (
            visible.userId !== userId ||
            !hasManagedRuntime(norm.runtimeId, accountId, userId)
          ) {
            return NO_AUDIO_INPUT;
          }
          const adapter = runtimeRegistry.get(norm.runtimeId);
          return (
            (await adapter?.audioInput?.(norm.model, accountId)) ??
            NO_AUDIO_INPUT
          );
        }
        return await providers.resolveAudioInput(
          userId,
          visible,
          brainOverride ? norm : undefined,
        );
      }
      return await providers.resolveAudioInput(userId, visible);
    } catch {
      return NO_AUDIO_INPUT;
    }
  };
  const transcribeAudio = async (
    bot: Bot,
    input: {
      userId: UserId;
      attachmentId: AttachmentId;
      mediaType: string;
      bytes: Uint8Array;
      signal?: AbortSignal | undefined;
    },
  ): Promise<AudioTranscribeOutcome> => {
    const cached = audioTranscriptCache.get(input.userId, input.attachmentId);
    if (cached) return { ok: true, text: cached };
    if ("error" in capabilities.resolve("stt", bot)) {
      return { ok: false, reason: "no_stt" };
    }
    if (input.bytes.byteLength > MAX_TRANSCRIBE_BYTES) {
      return { ok: false, reason: "too_large" };
    }
    const audioMime = validateVoiceAudioBytes(input.mediaType, input.bytes);
    if (!audioMime) return { ok: false, reason: "failed" };
    try {
      const timeout = AbortSignal.timeout(STT_TIMEOUT_MS);
      const signal = input.signal
        ? AbortSignal.any([input.signal, timeout])
        : timeout;
      const res = await capabilities.run(
        "stt",
        { text: "Transcribe the recording." },
        {
          bot,
          userId: input.userId,
          tainted: true,
          signal,
          attachment: new Blob([new Uint8Array(input.bytes)], {
            type: audioMime,
          }),
        },
      );
      if (res.status !== "ok") return { ok: false, reason: "failed" };
      const cleaned = scrubCredentials(
        logger.scrub(cleanUntrusted(res.output)),
      ).trim();
      if (
        !cleaned ||
        isLikelySilenceHallucination(cleaned, input.bytes.byteLength)
      ) {
        return { ok: false, reason: "failed" };
      }
      audioTranscriptCache.set(input.userId, input.attachmentId, cleaned);
      return { ok: true, text: cleaned };
    } catch {
      return { ok: false, reason: "failed" };
    }
  };

  const agent = createAgentLoop({
    storage,
    stream,
    router: nodes.router,
    devices: (userId, bot) =>
      nodes.deviceDirectory(
        userId,
        bot ? inheritedDeviceScope(storage.devices, userId, bot) : null,
      ),
    provider: modelFor,
    providerForBrain: (bot, userId, brain) =>
      providers.resolveBrainModel(userId, bot, brain),
    pricingOf: providers.pricingOf,
    resolvePresetBrain,
    resolveBackupBrain,
    resolveAudioCapability,
    transcribeAudio,
    cachedAudioTranscript: (userId, attachmentId) =>
      audioTranscriptCache.get(userId, attachmentId),
    isInlinedAudioTranscript: (userId, attachmentId) =>
      audioTranscriptCache.isInlined(userId, attachmentId),
    sharing: () => feature("sharing"),
    tools: nodeTools,
    hubTools,
    hubToolsFor: (userId, bot) => [
      ...composio.toolsFor(userId, bot),
      ...remoteMcp.toolsFor(userId, bot),
    ],
    capabilityTools: (userId, bot) =>
      [
        ...capabilityTools,
        ...gitRepos.tools,
        ...externalAppTools,
        ...gatewayToolObjects,
      ]
        .filter((t) => t.offeredTo?.(userId, bot))
        .map((t) => t.def.spec.name),
    capabilityContext: capabilities.context,
    gitRepoContext: (userId, bot) => gitRepos.promptContext(userId, bot),
    externalAppContext: (userId, bot, conversationId, externalTurn) =>
      [
        bridge.promptContext(userId, bot, conversationId, externalTurn),
        gateways.promptContext(userId, bot),
      ]
        .filter((s) => s.trim() !== "")
        .join("\n\n"),
    prepareRepos: (userId, bot, signal) =>
      gitRepos.prepareBotRepos(userId, bot, signal),
    sandboxCeiling: (deviceId) => nodes.registry.get(deviceId)?.maxSandboxMode,
    quarantine,
    attachments,
    skills,
    pinnedWiki: (userId) => wiki.listPinned(userId),
    primaryBotName: (userId) =>
      storage.bots.list(userId).find((b) => b.primary)?.name ?? null,
    authorize: approvals.authorize,
    requestPermission: approvals.requestPermission,
    isOwner,
    toolCatalog,
    isToolValid: (userId, tool) =>
      toolNamesFor(userId).has(tool) ||
      (MCP_NAME.test(tool) && !tool.startsWith("mcp_hub_")),
    listGitAccounts: (userId) => gitRepos.listAccounts(userId),
    onRemovedRepoGrants: (removed) =>
      gitRepos.cleanupRemovedRepoGrants(removed),
    ...(deps.progressJudge ? { progressJudge: deps.progressJudge } : {}),
    subagents: {},
    specialists: DEFAULT_SPECIALISTS,
    handoffs: {},
    onRunEnd: (userId, run) => {
      screenPreview?.runEnded(userId, run.conversationId);
      projects.onRunSettled(run);
      secrets.clearRun(userId, run.id);
      approvals.clearRun(run.id);
      const removedRepos = storage.permissionGrants.deleteForRun(
        userId,
        run.id,
      );
      if (removedRepos.length > 0) {
        gitRepos.cleanupRemovedRepoGrants(removedRepos);
      }
      void learner.consider(userId, run);
    },
    taskForConversation: (userId, conversationId) =>
      projects.getByConversation(userId, conversationId),
    quotaNotice,
    onTaskQuotaNotice: (input) => projects.notifyTaskQuota(input),
    validateTaskBrainOverride,
    taskBrainsPrompt: (userId, bot) =>
      formatTaskBrainsPromptSummary(
        deps.runtimes.brains.cachedList(userId),
        bot,
        {
          resolvePresetBrain,
          runtimeEnabled: (runtimeId) =>
            storage.runtimeSettings.enabled(runtimeId),
        },
      ),
    onTaskRuntimeTimer: (userId, taskId, timer) =>
      projects.captureRuntimeTimer(userId, taskId, timer),
    hasPendingTaskCheckin: (userId, taskId) =>
      projects.hasPendingCheckin(userId, taskId),
    browserHelp,
    desktopHelp,
    resolveSandboxHost: deps.resolveSandboxHost,
    publicOrigin: deps.publicOrigin,
    registerSandboxDesktop: (entry) => deps.desktop.registerSandboxBox(entry),
    computerUse,
    ...(screenPreview ? { screenPreview } : {}),
    hasActiveScreenSession: (userId, deviceId, conversationId) =>
      approvals.hasActiveScreenSession(userId, deviceId, conversationId) !==
      null,
    terminalSessions: deps.terminalSessions,
    runSudo: secrets.runSudo,
    ...(config.sessionTokenBudget
      ? { sessionTokenBudget: config.sessionTokenBudget }
      : {}),
    ...(config.modelPrices ? { prices: config.modelPrices } : {}),
    maxActiveTasksPerUser: maxConcurrentTasks,
    mcpTools: (userId, directory, bot) =>
      mcpToolsFor(nodes.registry, directory, bot, userId),
    runtimes: {
      saveImage: (userId, callId, media) =>
        attachments.save(userId, callId, media),
      registry: runtimeRegistry,
      dataDir: config.dataDir,
      folders: botFolders,
      limits,
    },
    logger,
    now,
  });
  agentLoop = agent;
  const origAgentClose = agent.close.bind(agent);
  agent.close = async () => {
    projects.stop();
    await origAgentClose();
    try {
      projects.onCleanShutdown();
    } catch {
      // Never let streak cleanup prevent `projects.close()`.
    }
    await projects.close();
  };

  const proxy = createLlmProxy({
    storage,
    usage: usageRepo(storage.db),
    resolve: (userId, ref) => providers.resolveRef(userId, ref),
    hubKeyId: hubKey.keyId,
    isOwner,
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

  const runtimeAuthMode = runtimeAuthModeOf(config);

  // Multi-user rooms: every bot turn runs on its own owner's account via the ordinary agent loop.
  const rooms = createRooms({
    storage,
    stream,
    send: (userId, params, origin) => agent.send(userId, params, origin),
    cancel: (userId, runId) => agent.cancel(userId, runId),
    runtimeAuthMode,
    logger,
    now,
  });

  const bots = createBotManager({
    storage,
    stream,
    toolNames: toolNamesFor,
    toolCatalog,
    skillNames: () => new Set(skills().map((s) => s.name)),
    isOwner,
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
    runtimeAuthMode,
    beforeBotDelete: (bot, chats) => {
      routines.deleteForBot(bot.id);
      proactive.deleteForBot(bot.id);
      projects.beforeBotDelete(bot.id);
      rooms.onBotDeleted(bot.id);
      void gateways.deleteForBot(bot.id).catch((err) => {
        logger.warn("gateway: deleteForBot cleanup failed", {
          botId: bot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      agent.stopBot(bot.id);
      for (const chat of chats) agent.stopConversation(chat.userId, chat.id);
    },
    hubDataDir: config.dataDir,
    gitAccounts: { get: (userId, id) => gitRepos.getAccount(userId, id) },
    onBotReposChange: (userId, botId, current, removed) =>
      gitRepos.onBotReposChange(userId, botId, current, removed),
    hasGroupGateway: (userId, botId) => gateways.hasGroupGateway(userId, botId),
    now,
  });

  return {
    agent,
    routines,
    rooms,
    proactive,
    projects,
    proxy,
    bots,
    configTools: configToolObjects,
    toolNames,
    toolNamesFor,
    toolCatalog,
    audioRouting: {
      resolveCapability: (userId, bot, brainOverride) =>
        resolveAudioCapability(userId, bot, brainOverride),
      cacheTranscript: (userId, attachmentId, text) =>
        audioTranscriptCache.set(userId, attachmentId, text, { inlined: true }),
    },
    bindDispatch: (dispatch) => {
      dispatchClient = dispatch;
    },
  };
}
