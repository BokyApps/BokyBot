/**
 * RF-12: quarantine (H-64), composite approvals (H-13), accounts/sessions (R11/H-11),
 * boot sweeps, secret services/Vault items (SV-02…SV-08), and connection authenticator.
 */
import {
  COMPUTER_USE_SESSION_TOOLS,
  SCREEN_TOOL_NAMES,
} from "@bokybot/node/tools";
import {
  type Bot,
  type BotBrain,
  type BotId,
  type BotPermissionGrant,
  CLIENT_FEATURE_SECRET_SUDO,
  type ConversationId,
  type DeviceId,
  ErrorCode,
  type GitAccountId,
  isApprovalChatModel,
  type ModelRef,
  modelEnabled,
  NODE_FEATURE_SHELL_SUDO,
  NODE_FEATURE_TERMINAL_SECRET,
  type Provider,
  ProviderAddParams,
  RpcError,
  type TaskId,
  type TaskState,
  type UserId,
} from "@bokybot/protocol";
import {
  type Accounts,
  accountsAuthenticator,
  assertRecentAuth,
  createAccounts,
  sessionConnections,
} from "../accounts/index.ts";
import type { ResolvedModel } from "../agent/loop.ts";
import { createProgressJudge, type ProgressJudge } from "../agent/watchdog.ts";
import {
  type HarnessJudgeOptions,
  type HarnessJudgeResolver,
  harnessJudgeResolver,
} from "../approvals/harness-judge.ts";
import { createModelJudge, type Judge } from "../approvals/judge.ts";
import {
  type JudgeSlot,
  type JudgeSource,
  judgeChain,
} from "../approvals/judge-chain.ts";
import { type Approvals, createApprovals } from "../approvals/service.ts";
import { pickFastUtilityModel } from "../approvals/utility-model.ts";
import { BOOTSTRAP_USER_ID, createTokenAuthenticator } from "../auth.ts";
import { CHANGE_POWER_TOOL } from "../bots/config-tools.ts";
import { resolveLiveHistoryRetentionDays } from "../config/resolve.ts";
import { sweepExpiredTopics } from "../conversations/topics.ts";
import { ownerScratchDir } from "../files/scratch.ts";
import type { NodeService } from "../nodes/index.ts";
import type { TerminalSessions } from "../nodes/terminal-sessions.ts";
import { deviceSigAuthenticator } from "../pairing/index.ts";
import type { ProviderService } from "../providers/index.ts";
import {
  createQuarantine,
  createStoredSweep,
  type StoredSweep,
} from "../quarantine/index.ts";
import { isHubOwnersAccount } from "../runtimes/account-access.ts";
import { harnessNotReady } from "../runtimes/brains.ts";
import { botWorkspace } from "../runtimes/folders.ts";
import { harnessEnv } from "../runtimes/scan.ts";
import {
  createSecretStore,
  createSecrets,
  createSecretUses,
  SECRET_STORE_TOOL,
} from "../secrets/index.ts";
import type { RemovedRepoGrant } from "../storage/permission-grants.ts";
import type { Emit } from "../stream/index.ts";
import { createVaultCards } from "../vault-items/cards.ts";
import {
  createVaultItems,
  createVaultSsh,
  VAULT_SWEEP_MS,
  type VaultItems,
} from "../vault-items/index.ts";
import { createVaultLogins } from "../vault-items/logins.ts";
import { createVaultPasskeys } from "../vault-items/passkeys.ts";
import { createVaultUses } from "../vault-items/use.ts";
import type { ModelFor, WireContext } from "./common.ts";
import type { WireNodes } from "./nodes.ts";
import type { WireRuntimes } from "./runtimes.ts";
import type { WireStorage } from "./storage.ts";

export interface WireApprovalsDeps extends WireContext {
  boot: WireStorage;
  modelFor: ModelFor;
  resolveBrainApi?: (
    userId: UserId,
    ref: ModelRef,
    botId: BotId,
  ) => ResolvedModel | null;
  harnessRun?: HarnessJudgeOptions["run"];
  resolveApprovalApi?: (
    ref: ModelRef,
    requester: UserId,
  ) => ResolvedModel | null;
  accounts: () => Accounts;
  runtimes: () => WireRuntimes;
  stepUpCall: (
    userId: UserId,
    call: { tool: string; args: Record<string, unknown> },
  ) => boolean;
  grantPermission?: (
    emit: Emit,
    userId: UserId,
    botId: BotId,
    grant: BotPermissionGrant,
  ) => Bot | null;
  isToolValid?: (userId: UserId, tool: string) => boolean;
  hasGitAccount?: (userId: UserId, accountId: GitAccountId) => boolean;
  getTask?: (userId: UserId, taskId: TaskId) => { state: TaskState } | null;
  taskForConversation?: (
    userId: UserId,
    conversationId: ConversationId,
  ) => {
    id: TaskId;
    state?: TaskState | undefined;
    prompt?: string | undefined;
    sourceConversationId?: ConversationId | undefined;
  } | null;
  onRemovedRepoGrants?: (removed: readonly RemovedRepoGrant[]) => void;
  judge?: Judge | null;
  approvalTtlMs?: number;
}

export interface WireApprovals {
  quarantine: ReturnType<typeof createQuarantine>;
  approvals: Approvals;
  progressJudge: ProgressJudge | null;
  harnessJudge: HarnessJudgeResolver;
}

export function approvalModelUsable(
  storage: Pick<WireStorage["storage"], "providers">,
  ownerId: UserId,
  ref: ModelRef,
): boolean {
  const provider = storage.providers.getUsable(ownerId, ref.providerId);
  return !!provider && modelEnabled(ref.model, provider.modelFilter);
}

const preferredModels = [
  /claude.*sonnet/i,
  /claude.*opus/i,
  /claude.*haiku/i,
  /gpt-5/i,
  /gpt-4\.1/i,
  /gpt-4o/i,
  /gemini-flash(?:-lite)?-latest$/i,
  /gemini-3\.[5-9]-flash/i,
  /gemini-3/i,
  /gemini-pro-latest$/i,
  /gemini-4-(?:neon|helium|carbon|hydrogen)/i,
  /gemini-4(?!-argon)/i,
  /gemini-2\.5/i,
  /grok/i,
];

function approvalModel(provider: Provider): string | undefined {
  const enabled = provider.models.filter(
    (m) => m && modelEnabled(m, provider.modelFilter),
  );
  const rawPool = enabled.length
    ? enabled
    : provider.modelFilter?.mode === "only"
      ? provider.modelFilter.ids
      : [];
  const pool = rawPool.filter(isApprovalChatModel);
  for (const family of preferredModels) {
    const best = pool.find((m) => family.test(m));
    if (best) return best;
  }
  return pool[0];
}

export function wireApprovals(deps: WireApprovalsDeps): WireApprovals {
  const { config, logger, now, boot, modelFor } = deps;
  const { storage, vault, stream, mcpPins } = boot;
  const harnessJudge = harnessJudgeResolver({
    now,
    ...(deps.harnessRun ? { run: deps.harnessRun } : {}),
    binary: async (id) => await deps.runtimes().runtimeManager.managed(id),
    // The judge is Hub-wide, so it runs only on the Hub owner's accounts.
    accounts: (id) =>
      storage.runtimeAccounts
        .list(id)
        .map((a) => a.id)
        .filter((accountId) => isHubOwnersAccount(storage, id, accountId)),
    onAccountBroken: () => deps.runtimes().harnesses?.invalidate?.(),
    enabled: (id) => storage.runtimeSettings.enabled(id),
    env: (id, accountId) => {
      const base = harnessEnv(
        config.dataDir,
        config.runtimeEnv ?? {},
        id,
        accountId,
      );
      return id === "claude-code"
        ? {
            ...base,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1",
          }
        : base;
    },
    accountExists: (id, accountId) =>
      isHubOwnersAccount(storage, id, accountId),
    accountReady: async (id, accountId) => {
      if (!isHubOwnersAccount(storage, id, accountId)) return false;
      const harnesses = deps.runtimes().harnesses;
      if (!harnesses) return true;
      const row = (await harnesses.scan()).find((h) => h.id === id);
      if (row?.adapter !== "ready") return false;
      if (row.accounts) {
        return row.accounts.some(
          (a) => a.id === accountId && a.ready && !a.refused,
        );
      }
      return accountId === "default" && !harnessNotReady(row);
    },
  });

  const resolveJudgeModel = (
    bot: Bot,
    userId: UserId,
    purpose: "approval" | "progress" = "approval",
  ): ResolvedModel | null => {
    const isOwner = storage.users.get(userId)?.role === "owner";
    const slots: JudgeSlot[] = [];
    const unavailable = () =>
      logger.warn("approval brain unavailable; trying other eligible brains");
    const harness = (source: JudgeSource, brain: BotBrain) => {
      if (!isOwner) return;
      const candidate = harnessJudge.candidateForBrain(brain);
      if (candidate) slots.push({ kind: "harness", source, candidate });
      else if (source === "approval-brain") unavailable();
    };
    const api = (
      source: JudgeSource,
      ref: ModelRef,
      resolve: () => ResolvedModel | null,
    ) => {
      slots.push({
        kind: "api",
        source,
        provider: ref.providerId,
        model: ref.model,
        resolve,
      });
    };
    const chosen = storage.runtimeSettings.approvalBrainRef();
    if (chosen && isOwner) {
      if (chosen.kind !== "api") harness("approval-brain", chosen);
      else if (chosen.providerId) {
        let modelId = chosen.model;
        if (modelId) {
          if (!isApprovalChatModel(modelId)) {
            modelId = undefined;
          }
        } else {
          const provider = storage.providers.getUsable(
            userId,
            chosen.providerId,
          );
          const auto = provider ? approvalModel(provider) : undefined;
          modelId = auto && isApprovalChatModel(auto) ? auto : undefined;
        }
        if (modelId) {
          const ref = { providerId: chosen.providerId, model: modelId };
          api("approval-brain", ref, () => {
            const resolved = deps.resolveApprovalApi?.(ref, userId) ?? null;
            return resolved && chosen.reasoning
              ? { ...resolved, reasoningEffort: chosen.reasoning }
              : resolved;
          });
        } else unavailable();
      } else unavailable();
    }
    const botModel = (source: "boss-brain" | "requester", b: Bot) => {
      if (b.userId !== userId) return;
      const ref = b.modelPresetId
        ? storage.modelPresets.getUsable(userId, b.modelPresetId)
        : (b.model ??
          (b.brain?.kind === "api" && b.brain.providerId && b.brain.model
            ? { providerId: b.brain.providerId, model: b.brain.model }
            : null));
      if (ref) {
        if (purpose === "approval" && deps.resolveBrainApi) {
          const provider = storage.providers.getUsable(userId, ref.providerId);
          const fast = provider
            ? pickFastUtilityModel(provider, ref.model)
            : null;
          if (fast) {
            const fastRef: ModelRef = {
              providerId: ref.providerId,
              model: fast,
            };
            api(source, fastRef, () =>
              approvalModelUsable(storage, userId, fastRef)
                ? (deps.resolveBrainApi?.(userId, fastRef, b.id) ?? null)
                : null,
            );
          }
        }
        api(source, ref, () =>
          approvalModelUsable(storage, userId, ref)
            ? modelFor(b, userId)
            : null,
        );
      } else {
        const resolved = modelFor(b, userId);
        if (resolved) {
          slots.push({
            kind: "api",
            source,
            provider: b.id,
            model: resolved.model,
            resolve: () => resolved,
          });
        }
      }
    };
    const botBackup = (source: "boss-backup" | "requester-backup", b: Bot) => {
      const backup = b.backupBrain;
      if (!backup) return;
      if (backup.kind !== "api") harness(source, backup);
      else if (
        b.userId === userId &&
        backup.providerId &&
        backup.model &&
        deps.resolveBrainApi
      ) {
        const ref = { providerId: backup.providerId, model: backup.model };
        api(source, ref, () => {
          if (!approvalModelUsable(storage, userId, ref)) return null;
          const resolved = deps.resolveBrainApi?.(userId, ref, b.id) ?? null;
          return resolved && backup.reasoning
            ? { ...resolved, reasoningEffort: backup.reasoning }
            : resolved;
        });
      }
    };
    const boss = storage.bots
      .list(userId)
      .find((b) => b.primary === true && b.userId === userId);
    if (boss) {
      if (boss.brain && boss.brain.kind !== "api") {
        harness("boss-brain", boss.brain);
      } else botModel("boss-brain", boss);
      botBackup("boss-backup", boss);
    }
    if (!bot.brain || bot.brain.kind === "api") botModel("requester", bot);
    else if (isOwner) {
      const own = harnessJudge.ownCandidateForBot(bot);
      if (own) {
        slots.push({ kind: "harness", source: "requester", candidate: own });
      }
    }
    botBackup("requester-backup", bot);
    if (isOwner) {
      for (const candidate of harnessJudge.ownerHarnessCandidates()) {
        slots.push({ kind: "harness", source: "owner-harness", candidate });
      }
    }
    if (deps.resolveBrainApi) {
      for (const provider of storage.providers.listUsable(userId)) {
        const model = approvalModel(provider);
        if (!model) continue;
        const ref = { providerId: provider.id, model };
        api(
          "user-api",
          ref,
          () => deps.resolveBrainApi?.(userId, ref, bot.id) ?? null,
        );
      }
    }
    return judgeChain(slots, {
      harness: harnessJudge,
      onAttempt: (attempt) => {
        if (
          attempt.source === "approval-brain" &&
          attempt.result === "failed"
        ) {
          unavailable();
        }
        logger.info("approval judge attempt", { purpose, ...attempt });
      },
    });
  };

  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  const isScreenTool = (tool: string) =>
    (SCREEN_TOOL_NAMES as readonly string[]).includes(tool);
  const isComputerUseSessionTool = (tool: string) =>
    (COMPUTER_USE_SESSION_TOOLS as readonly string[]).includes(tool);
  const approvals = createApprovals({
    storage,
    stream,
    judgeModelId: ({ userId }) => {
      const chosen = storage.runtimeSettings.approvalBrainRef();
      if (!chosen) return "default";
      if (chosen.kind === "api") {
        let modelId = chosen.model;
        if (!modelId && chosen.providerId) {
          const provider = storage.providers.getUsable(
            userId,
            chosen.providerId,
          );
          modelId = provider ? approvalModel(provider) : undefined;
        }
        return `api:${chosen.providerId ?? ""}:${modelId ?? ""}:${chosen.reasoning ?? ""}`;
      }
      return `harness:${chosen.runtimeId}:${chosen.accountId ?? ""}:${chosen.model ?? ""}:${chosen.reasoning ?? ""}`;
    },
    ...(deps.judge !== null
      ? {
          judge:
            deps.judge ??
            createModelJudge({
              provider: resolveJudgeModel,
              onOutcome: (outcome, detail, action) =>
                logger.info("approval judge outcome", {
                  outcome,
                  ...action,
                  ...(detail ? { fallback: detail.fallback } : {}),
                }),
              onUsage: (rec) => {
                if (!rec.runId) return;
                storage.runs.recordUtilityUsage?.(
                  rec.userId,
                  rec.runId,
                  "approvalJudge",
                  {
                    inputTokens: rec.inputTokens,
                    outputTokens: rec.outputTokens,
                    ...(rec.cachedInputTokens !== undefined
                      ? { cachedInputTokens: rec.cachedInputTokens }
                      : {}),
                    ...(rec.costUsd !== undefined
                      ? { costUsd: rec.costUsd }
                      : {}),
                  },
                );
              },
            }),
        }
      : {}),
    ...(deps.approvalTtlMs !== undefined ? { ttlMs: deps.approvalTtlMs } : {}),
    alwaysAsk: (deviceId, tool) =>
      isScreenTool(tool) || mcpPins.alwaysAsk(deviceId, tool),
    screenTool: isScreenTool,
    screenSessionTool: isComputerUseSessionTool,
    recordedSource: quarantine.recordedAt,
    alwaysAskTool: (tool) =>
      tool === SECRET_STORE_TOOL || tool === CHANGE_POWER_TOOL,
    stepUp: (conn) =>
      assertRecentAuth(conn, {
        recent: deps.accounts().recentAuth,
        trusted: deps.accounts().trustedSession,
        claimed: deps.accounts().claimed,
      }),
    stepUpCall: deps.stepUpCall,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
    ...(deps.grantPermission ? { grantPermission: deps.grantPermission } : {}),
    ...(deps.isToolValid ? { isToolValid: deps.isToolValid } : {}),
    ...(deps.hasGitAccount ? { hasGitAccount: deps.hasGitAccount } : {}),
    ...(deps.getTask ? { getTask: deps.getTask } : {}),
    ...(deps.taskForConversation
      ? { taskForConversation: deps.taskForConversation }
      : {}),
    ...(deps.onRemovedRepoGrants
      ? { onRemovedRepoGrants: deps.onRemovedRepoGrants }
      : {}),
    logger,
    now,
  });
  const progressJudge =
    deps.judge === undefined
      ? createProgressJudge({
          provider: (bot, userId) => resolveJudgeModel(bot, userId, "progress"),
          onUsage: (rec) => {
            if (!rec.runId) return;
            storage.runs.recordUtilityUsage?.(
              rec.userId,
              rec.runId,
              "watchdog",
              {
                inputTokens: rec.inputTokens,
                outputTokens: rec.outputTokens,
                ...(rec.cachedInputTokens !== undefined
                  ? { cachedInputTokens: rec.cachedInputTokens }
                  : {}),
                ...(rec.costUsd !== undefined ? { costUsd: rec.costUsd } : {}),
              },
            );
          },
        })
      : null;
  return { quarantine, approvals, progressJudge, harnessJudge };
}

export interface WireAccountsDeps extends WireContext {
  boot: WireStorage;
  nodes: NodeService;
  cancelAllFor: (userId: UserId) => void;
  revokeExternalFor?: (userId: UserId) => void;
}

export interface WireAccounts {
  sessions: ReturnType<typeof sessionConnections>;
  accounts: Accounts;
  sweep: ReturnType<typeof setInterval>;
}

export function wireAccounts(deps: WireAccountsDeps): WireAccounts {
  const { config, logger, now, nodes } = deps;
  const { storage, vault, push, seedUser } = deps.boot;
  const sessions = sessionConnections();
  const accounts = createAccounts({
    db: storage.db,
    vault,
    logger,
    ownerId: BOOTSTRAP_USER_ID,
    now,
    onRevoke: (digests) => {
      sessions.revoke(digests);
      push.removeSessions(digests);
    },
    liveSessionDigests: sessions.digests,
    onMemberCreated: seedUser,
    onUserDeleted: (userId) => storage.users.removeMember(userId),
    onUserDisabled: (userId) => {
      deps.cancelAllFor(userId);
      deps.revokeExternalFor?.(userId);
      for (const node of nodes.registry.list()) {
        if (node.userId === userId) {
          nodes.registry.disconnect(node.deviceId, "revoked");
        }
      }
      push.removeUser(userId);
    },
    onClaimed: () => {
      sessions.revokeTokenClients();
      for (const node of nodes.registry.list()) {
        if (node.conn.identity.bootstrap) {
          nodes.registry.disconnect(node.deviceId, "revoked");
        }
      }
    },
  });
  const sweep = setInterval(() => accounts.sweepSessions(), 60_000);
  sweep.unref?.();
  if (config.recoverOwner) {
    accounts.resetOwner();
    logger.warn(
      "owner recovery: the owner's login was removed; the next visitor to the Hub becomes its admin",
    );
  }
  return { sessions, accounts, sweep };
}

export interface WireSweepsDeps extends WireContext {
  boot: WireStorage;
  quarantine: WireApprovals["quarantine"];
}

export interface WireSweeps {
  quarantineSweep: ReturnType<typeof setInterval>;
  uploadSweep: ReturnType<typeof setInterval>;
  topicSweep: ReturnType<typeof setInterval>;
  telemetrySweep: ReturnType<typeof setInterval>;
  storedSweep: StoredSweep;
}

export function wireSweeps(deps: WireSweepsDeps): WireSweeps {
  const { config, logger, now, quarantine } = deps;
  const { storage, stream, attachments } = deps.boot;
  const guarded = (label: string, fn: () => void) => () => {
    try {
      fn();
    } catch (e) {
      logger.warn(label, { error: e instanceof Error ? e.name : "unknown" });
    }
  };
  const interval = (fn: () => void, ms: number) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  };
  const quarantineSweep = interval(
    guarded("the quarantine sweep failed", () => quarantine.sweep()),
    60_000,
  );
  const uploadSweep = interval(
    () => {
      void attachments.evictUnclaimed().catch((e: unknown) => {
        logger.warn("the upload sweep failed", {
          error: e instanceof Error ? e.name : "unknown",
        });
      });
    },
    60 * 60 * 1000,
  );
  const sweepTopics = guarded("the topical chat sweep failed", () =>
    sweepExpiredTopics({ storage, stream, now }),
  );
  sweepTopics();
  const topicSweep = interval(sweepTopics, 60 * 60 * 1000);
  const sweepTelemetry = guarded("the telemetry retention sweep failed", () => {
    const retentionDays = resolveLiveHistoryRetentionDays(
      config,
      storage.hubConfigSettings,
    );
    const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000;
    storage.telemetry?.pruneOlderThan(cutoff);
  });
  sweepTelemetry();
  const telemetrySweep = interval(sweepTelemetry, 60 * 60 * 1000);
  const storedSweep = createStoredSweep({
    db: storage.db,
    hold: quarantine.hold,
    logger,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
  });
  storedSweep.start();
  return {
    quarantineSweep,
    uploadSweep,
    topicSweep,
    telemetrySweep,
    storedSweep,
  };
}

export interface WireSecretsDeps extends WireContext {
  boot: WireStorage;
  quarantine: WireApprovals["quarantine"];
  approvals: Approvals;
  nodes: NodeService;
  terminalSessions: Pick<TerminalSessions, "find" | "addSecret">;
  providers: ProviderService;
}

export interface WireSecrets {
  secrets: ReturnType<typeof createSecrets>;
  vaultItems: VaultItems;
  vaultSweep: ReturnType<typeof setInterval>;
  secretUses: ReturnType<typeof createSecretUses>;
  vaultUses: ReturnType<typeof createVaultUses>;
  vaultLogins: ReturnType<typeof createVaultLogins>;
  vaultPasskeys: ReturnType<typeof createVaultPasskeys>;
  vaultCards: ReturnType<typeof createVaultCards>;
  vaultSsh: ReturnType<typeof createVaultSsh>;
}

export function wireSecrets(deps: WireSecretsDeps): WireSecrets {
  const { config, logger, now, quarantine, approvals, nodes, providers } = deps;
  const { storage, vault, stream } = deps.boot;
  const storeCfg = config.externalSecrets;
  const externalStore =
    storeCfg?.openbao || storeCfg?.bitwarden
      ? createSecretStore({
          ...(storeCfg.openbao ? { openbao: storeCfg.openbao } : {}),
          ...(storeCfg.bitwarden ? { bitwarden: storeCfg.bitwarden } : {}),
          logger,
        })
      : undefined;
  const ownedDevice = (userId: UserId, deviceId: DeviceId) => {
    const found = nodes
      .deviceDirectory(userId)
      .handles.find((h) => h.device.id === deviceId);
    return found
      ? {
          name: found.device.name,
          owned: !found.shared && found.device.userId === userId,
        }
      : null;
  };
  const vaultItems = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    ownsDevice: (userId, deviceId) =>
      ownedDevice(userId, deviceId)?.owned === true,
    onSecretPolicyChanged: (userId) => approvals.clearJudgeCacheForUser(userId),
    now,
  });
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: (userId) => nodes.deviceDirectory(userId),
    terminal: {
      sessions: deps.terminalSessions,
      node: (deviceId) => {
        const node = nodes.registry.get(deviceId);
        return node
          ? {
              maxSandboxMode: node.maxSandboxMode,
              terminalSecret: node.features.has(NODE_FEATURE_TERMINAL_SECRET),
              request: (method, params, options) =>
                node.conn.request(
                  method,
                  params as Parameters<
                    typeof node.conn.request<"terminal.secret">
                  >[1],
                  options,
                ),
            }
          : null;
      },
      policy: (call) => approvals.policyVerdict(call),
      device: ownedDevice,
    },
    sudo: {
      node: (deviceId) => {
        const node = nodes.registry.get(deviceId);
        return node
          ? {
              maxSandboxMode: node.maxSandboxMode,
              shellSudo: node.features.has(NODE_FEATURE_SHELL_SUDO),
            }
          : null;
      },
      policy: (call) => approvals.policyVerdict(call),
      device: ownedDevice,
      clientSupports: (userId) =>
        stream.hasClientFeature(userId, CLIENT_FEATURE_SECRET_SUDO),
      saved: (userId, bot, deviceId) =>
        vaultItems.sudoForBot({ userId, bot }, deviceId),
    },
    ...(externalStore
      ? {
          store: {
            ownerId: BOOTSTRAP_USER_ID,
            available: externalStore.available,
            save: externalStore.save,
          },
        }
      : {}),
    logger,
    now,
  });
  const vaultSweep = setInterval(() => {
    try {
      vaultItems.sweep();
    } catch (e) {
      logger.warn("the secret vault sweep failed", {
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }, VAULT_SWEEP_MS);
  vaultSweep.unref?.();
  const baseVaultTool = {
    items: vaultItems,
    devices: (userId: UserId) => nodes.deviceDirectory(userId),
    alwaysAsk: approvals.alwaysAskFor,
    router: nodes.router,
    audit: storage.audit,
    logger,
    now,
  };
  const secretUses = createSecretUses({
    secrets,
    vaultItems,
    addProvider: async (userId, input) => {
      const parsed = ProviderAddParams.safeParse(input);
      if (!parsed.success) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "provider.add: those arguments aren't a provider",
        );
      }
      const provider = await providers.addProvider(userId, parsed.data);
      return { name: provider.name };
    },
    alwaysAsk: approvals.alwaysAskFor,
    router: nodes.router,
    audit: storage.audit,
    sandboxCeiling: (deviceId) => nodes.registry.get(deviceId)?.maxSandboxMode,
    scratchDir: (ctx) =>
      ownerScratchDir((botId) => botWorkspace(config.dataDir, botId), ctx),
    maxDownloadBytes: config.fileMaxBytes,
    ...(config.httpRequestAllow ? { allow: config.httpRequestAllow } : {}),
    logger,
    now,
  });
  return {
    secrets,
    vaultItems,
    vaultSweep,
    secretUses,
    vaultUses: createVaultUses({
      ...baseVaultTool,
      sandboxCeiling: (deviceId) =>
        nodes.registry.get(deviceId)?.maxSandboxMode,
    }),
    vaultLogins: createVaultLogins(baseVaultTool),
    vaultPasskeys: createVaultPasskeys(baseVaultTool),
    vaultCards: createVaultCards(baseVaultTool),
    vaultSsh: createVaultSsh({
      items: vaultItems,
      audit: storage.audit,
      dataDir: config.dataDir,
      logger,
      now,
    }),
  };
}

export interface WireAuthenticatorDeps extends WireContext {
  boot: WireStorage;
  accounts: Accounts;
  hubKey: WireNodes["hubKey"];
}

export function wireAuthenticator(
  deps: WireAuthenticatorDeps,
): ReturnType<typeof accountsAuthenticator> {
  const { config, accounts, hubKey } = deps;
  const { storage } = deps.boot;
  return accountsAuthenticator(
    accounts,
    storage.users,
    createTokenAuthenticator({ token: config.token }),
    deviceSigAuthenticator({
      devices: storage.devices,
      hubKey,
      userActive: (userId) =>
        storage.users.get(userId as UserId)?.disabled === false,
    }),
  );
}
