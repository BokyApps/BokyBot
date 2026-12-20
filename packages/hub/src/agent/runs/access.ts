import type {
  Bot,
  BotPermissionGrant,
  BotRepoAccess,
  BridgeReadScope,
  ConversationId,
  DeviceId,
  HarnessBrain,
  Run,
  TaskId,
  ToolSpec,
  UserId,
} from "@bokybot/protocol";
import { createPermissionTool } from "../../approvals/permission-tool.ts";
import type { LlmToolDef } from "../../providers/index.ts";
import {
  repoTargetKey,
  type StoredPermissionPayload,
  widerRepoPermission,
} from "../../storage/permission-grants.ts";
import type { HubTool } from "../../tools/types.ts";
import {
  type PreparedRunTools,
  prepareRunTools,
  type ToolCatalogue,
} from "./tools.ts";
import type {
  AgentLoopOptions,
  Delegation,
  HandoffContext,
  TaskExecutionContext,
} from "./types.ts";

export interface RunAccess {
  readonly jitEligible: boolean;
  bot(): Bot;
  allowedDevices(): Bot["allowedDevices"];
  storedTools(): ReadonlySet<string>;
  enabled(): ToolSpec[];
  llmTools(): LlmToolDef[];
  runTools(): ReadonlyMap<string, HubTool>;
  prepared(): PreparedRunTools;
  apply(grant: BotPermissionGrant): ToolSpec[];
  onAdded(cb: (added: readonly ToolSpec[]) => void): () => void;
}

function mergeAllowedDevices(
  current: Bot["allowedDevices"],
  deviceId: DeviceId,
): Bot["allowedDevices"] {
  if (current === "all") return "all";
  return current.includes(deviceId) ? current : [...current, deviceId];
}

function mergeRepoAccess(
  current: readonly BotRepoAccess[] | undefined,
  incoming: BotRepoAccess,
): BotRepoAccess[] {
  const existing = current ? [...current] : [];
  const key = repoTargetKey(incoming);
  const idx = existing.findIndex((r) => repoTargetKey(r) === key);
  if (idx >= 0) {
    const prev = existing[idx] as BotRepoAccess;
    existing[idx] = {
      ...prev,
      ...incoming,
      permission: widerRepoPermission(prev.permission, incoming.permission),
    };
    return existing;
  }
  existing.push(incoming);
  return existing;
}

function applyPayloadToBot(
  bot: Bot,
  allowedDevices: Bot["allowedDevices"],
  payload: StoredPermissionPayload,
): { bot: Bot; allowedDevices: Bot["allowedDevices"] } {
  if (payload.kind === "device") {
    return {
      bot: {
        ...bot,
        allowedDevices: mergeAllowedDevices(
          bot.allowedDevices,
          payload.deviceId,
        ),
      },
      allowedDevices: mergeAllowedDevices(allowedDevices, payload.deviceId),
    };
  }
  if (payload.kind === "tool") {
    return {
      bot: bot.tools.includes(payload.tool)
        ? bot
        : { ...bot, tools: [...bot.tools, payload.tool] },
      allowedDevices,
    };
  }
  return {
    bot: {
      ...bot,
      repos: mergeRepoAccess(bot.repos, payload.repo),
    },
    allowedDevices,
  };
}

function grantToPayload(grant: BotPermissionGrant): StoredPermissionPayload {
  if (grant.kind === "device") {
    return { kind: "device", deviceId: grant.deviceId };
  }
  if (grant.kind === "tool") {
    return { kind: "tool", tool: grant.tool };
  }
  return {
    kind: "repo",
    repo: {
      accountId: grant.accountId,
      provider: grant.provider,
      baseUrl: grant.baseUrl,
      owner: grant.owner,
      name: grant.name,
      ...(grant.defaultBranch ? { defaultBranch: grant.defaultBranch } : {}),
      permission: grant.permission,
    },
  };
}

export function createRunAccess(params: {
  options: AgentLoopOptions;
  tools: ToolCatalogue;
  userId: UserId;
  bot: Bot;
  run: Run;
  conversationId: ConversationId;
  taskId?: TaskId | undefined;
  allowedDevices: Bot["allowedDevices"];
  unattended: boolean;
  fromRoutine: boolean;
  emailRun: boolean;
  externalApp: boolean;
  servedProxy: boolean;
  externalReadScopes?: readonly BridgeReadScope[] | undefined;
  delegation: Delegation | undefined;
  fromHandoff: HandoffContext | undefined;
  handoffDepth: number;
  maxHandoffs: number;
  runtimeBrain: HarnessBrain | undefined;
  taskContext?: TaskExecutionContext | undefined;
}): RunAccess {
  const {
    options,
    tools,
    userId,
    run,
    conversationId,
    taskId,
    unattended,
    fromRoutine,
    emailRun,
    externalApp,
    servedProxy,
    externalReadScopes,
    delegation,
    fromHandoff,
    handoffDepth,
    maxHandoffs,
    runtimeBrain,
    taskContext,
  } = params;
  const { storage } = options;

  const isOwner = (uid: UserId): boolean =>
    options.isOwner
      ? options.isOwner(uid)
      : storage.users.get(uid)?.role === "owner";

  const jitEligible =
    options.requestPermission !== undefined &&
    params.bot.userId === userId &&
    isOwner(userId) &&
    delegation === undefined &&
    fromHandoff === undefined &&
    handoffDepth === 0 &&
    !fromRoutine &&
    !unattended &&
    !emailRun &&
    !externalApp &&
    !servedProxy &&
    (run.trigger === "user" || run.trigger === "task");

  let effectiveBot: Bot = {
    ...params.bot,
    allowedDevices: params.allowedDevices,
  };
  let effectiveAllowedDevices: Bot["allowedDevices"] = params.allowedDevices;

  if (jitEligible && storage.permissionGrants) {
    const active = storage.permissionGrants.listActive(userId, params.bot.id, {
      conversationId,
      ...(taskId ? { taskId } : {}),
      runId: run.id,
    });
    for (const row of active) {
      const next = applyPayloadToBot(
        effectiveBot,
        effectiveAllowedDevices,
        row.payload,
      );
      effectiveBot = next.bot;
      effectiveAllowedDevices = next.allowedDevices;
    }
  }

  let storedToolSet = new Set<string>(effectiveBot.tools);
  const listeners = new Set<(added: readonly ToolSpec[]) => void>();

  const buildPermissionTool = (): HubTool | undefined => {
    if (!jitEligible || !options.requestPermission) return undefined;
    return createPermissionTool({
      storage,
      directory: options.devices(userId),
      isOwner,
      jitEligible,
      ...(taskId ? { taskId } : {}),
      requestPermission: options.requestPermission,
      ...(options.toolCatalog ? { toolCatalog: options.toolCatalog } : {}),
      ...(options.isToolValid ? { isToolValid: options.isToolValid } : {}),
      ...(options.listGitAccounts
        ? { listGitAccounts: options.listGitAccounts }
        : {}),
      onApproved: (grant) => {
        access.apply(grant);
      },
      getEffectiveBot: () => effectiveBot,
      ...(options.prepareRepos ? { prepareRepos: options.prepareRepos } : {}),
    });
  };

  let permissionTool: HubTool | undefined;
  const buildPrepared = (): PreparedRunTools =>
    prepareRunTools({
      options,
      tools,
      userId,
      bot: effectiveBot,
      conversationId,
      allowedDevices: effectiveAllowedDevices,
      originDeviceId: run.originDeviceId,
      unattended,
      fromRoutine,
      delegation,
      fromHandoff,
      handoffDepth,
      maxHandoffs,
      runtimeBrain,
      taskContext,
      external: externalApp,
      ...(externalReadScopes ? { externalReadScopes } : {}),
      jitEligible,
      permissionTool,
    });

  let currentPrepared: PreparedRunTools;
  const access: RunAccess = {
    jitEligible,
    bot: () => effectiveBot,
    allowedDevices: () => effectiveAllowedDevices,
    storedTools: () => storedToolSet,
    enabled: () => currentPrepared.enabled,
    llmTools: () => currentPrepared.llmTools,
    runTools: () => currentPrepared.runTools,
    prepared: () => currentPrepared,
    apply(grant) {
      const prevNames = new Set(currentPrepared.enabled.map((s) => s.name));
      const next = applyPayloadToBot(
        effectiveBot,
        effectiveAllowedDevices,
        grantToPayload(grant),
      );
      effectiveBot = next.bot;
      effectiveAllowedDevices = next.allowedDevices;
      storedToolSet = new Set(effectiveBot.tools);
      currentPrepared = buildPrepared();
      const added = currentPrepared.enabled.filter(
        (s) => !prevNames.has(s.name),
      );
      if (added.length > 0) {
        for (const cb of [...listeners]) {
          try {
            cb(added);
          } catch {
            // Isolate listener errors so grant activation never fails.
          }
        }
      }
      return added;
    },
    onAdded(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };

  permissionTool = buildPermissionTool();
  currentPrepared = buildPrepared();

  return access;
}
