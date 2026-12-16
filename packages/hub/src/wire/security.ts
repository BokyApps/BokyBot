/**
 * RF-12: the Hub's security wiring, extracted verbatim from `assemble.ts`: the quarantine
 * holds (H-64), the composite approvals service (H-13, with every always-ask rule and the
 * OB-52 step-up gates), accounts and sessions (R11/H-11), the boot sweeps, the secret
 * services and Secret Vault items (SV-02…SV-08), and the connection authenticator.
 */

import { SCREEN_TOOL_NAMES } from "@bokybot/node/tools";
import {
  type Bot,
  type BotBrain,
  type BotId,
  CLIENT_FEATURE_SECRET_SUDO,
  type DeviceId,
  ErrorCode,
  type ModelRef,
  modelEnabled,
  NODE_FEATURE_SHELL_SUDO,
  NODE_FEATURE_TERMINAL_SECRET,
  type Provider,
  ProviderAddParams,
  RpcError,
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
  harnessJudgeResolver,
} from "../approvals/harness-judge.ts";
import { createModelJudge, type Judge } from "../approvals/judge.ts";
import {
  type JudgeSlot,
  type JudgeSource,
  judgeChain,
} from "../approvals/judge-chain.ts";
import { type Approvals, createApprovals } from "../approvals/service.ts";
import { BOOTSTRAP_USER_ID, createTokenAuthenticator } from "../auth.ts";
import { CHANGE_POWER_TOOL } from "../bots/config-tools.ts";
import { sweepExpiredTopics } from "../conversations/topics.ts";
import type { NodeService } from "../nodes/index.ts";
import type { TerminalSessions } from "../nodes/terminal-sessions.ts";
import { deviceSigAuthenticator } from "../pairing/index.ts";
import type { ProviderService } from "../providers/index.ts";
import {
  createQuarantine,
  createStoredSweep,
  type StoredSweep,
} from "../quarantine/index.ts";
import { harnessNotReady } from "../runtimes/brains.ts";
import { harnessEnv } from "../runtimes/scan.ts";
import {
  createSecretStore,
  createSecrets,
  createSecretUses,
  SECRET_STORE_TOOL,
} from "../secrets/index.ts";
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
  /**
   * H-13: the run user's own model, for Auto's judge (Boss). The provider service wires after
   * this step, so the judge reads it through the late binding it always had.
   */
  modelFor: ModelFor;
  resolveBrainApi?: (
    userId: UserId,
    ref: ModelRef,
    botId: BotId,
  ) => ResolvedModel | null;
  harnessRun?: HarnessJudgeOptions["run"];
  /**
   * Resolves the owner's configured API Approval Brain (`brain.approval.set`). Late-bound
   * to `providers.resolveRef(BOOTSTRAP_USER_ID, ...)`.
   */
  resolveApprovalApi?: (
    ref: ModelRef,
    requester: UserId,
  ) => ResolvedModel | null;
  /** RA-02: `accounts` is made after this; the call only happens once the Hub is assembled. */
  accounts: () => Accounts;
  /** OB-58: the managed runtimes wire after this; the judge only runs once they exist. */
  runtimes: () => WireRuntimes;
  /** OB-52: the config tools' own rule, registered once they are built (see `wireAgent`). */
  stepUpCall: (
    userId: UserId,
    call: { tool: string; args: Record<string, unknown> },
  ) => boolean;
  /**
   * Auto's approval model, Boss (H-13). Default: the configured Approval Brain, else the run
   * user's own model / harness judge. `null`: none, so every ask goes to a person (a
   * scripted test model can't also play the judge).
   */
  judge?: Judge | null;
  /** How long an approval waits for a person. Default `APPROVAL_TTL_MS`. */
  approvalTtlMs?: number;
}

export interface WireApprovals {
  /** H-64: where a credential a run found is held, with its expiry sweep. */
  quarantine: ReturnType<typeof createQuarantine>;
  approvals: Approvals;
  /**
   * OB-102: the Approval Brain's look at a long chat run, resolved exactly as the approval
   * judge is. Null when the judge was replaced or turned off (tests): a scripted model
   * mustn't also be asked how a run is going.
   */
  progressJudge: ProgressJudge | null;
}

/**
 * Sol's re-check of #550: whether an API model can still serve as the Approval brain. The
 * provider must be the owner's and enabled, and the model must not be switched off in its
 * model filter; Settings shows anything else as unavailable, so judging asks a person.
 */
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
  /gemini-2\.5/i,
  /gemini-3/i,
  /gemini-4/i,
  /grok/i,
];
function approvalModel(provider: Provider): string | undefined {
  const enabled = provider.models.filter(
    (m) => m && modelEnabled(m, provider.modelFilter),
  );
  const pool = enabled.length
    ? enabled
    : provider.modelFilter?.mode === "only"
      ? provider.modelFilter.ids
      : [];
  for (const family of preferredModels) {
    const best = pool.find((m) => family.test(m));
    if (best) return best;
  }
  return pool[0];
}

export function wireApprovals(deps: WireApprovalsDeps): WireApprovals {
  const { config, logger, now, boot, modelFor } = deps;
  const { storage, vault, stream, mcpPins } = boot;
  // Called only when a call is judged, after the runtime manager's wire step runs.
  const harnessJudge = harnessJudgeResolver({
    now,
    ...(deps.harnessRun ? { run: deps.harnessRun } : {}),
    binary: async (id) => await deps.runtimes().runtimeManager.managed(id),
    accounts: (id) => storage.runtimeAccounts.list(id).map((a) => a.id),
    onAccountBroken: () => deps.runtimes().harnesses?.invalidate?.(),
    enabled: (id) => storage.runtimeSettings.enabled(id),
    env: (id, accountId) =>
      harnessEnv(config.dataDir, config.runtimeEnv ?? {}, id, accountId),
    // OB-88: a removed account is gone; never run against a deleted slot.
    accountExists: (id, accountId) =>
      accountId === "default" ||
      storage.runtimeAccounts.get(id, accountId) !== undefined,
    // OB-88: an unready, signed-out, or refused account is skipped.
    accountReady: async (id, accountId) => {
      const harnesses = deps.runtimes().harnesses;
      if (!harnesses) return true;
      const row = (await harnesses.scan()).find((h) => h.id === id);
      if (row?.adapter !== "ready") return false;
      if (row.accounts)
        return row.accounts.some(
          (a) => a.id === accountId && a.ready && !a.refused,
        );
      return accountId === "default" && !harnessNotReady(row);
    },
  });
  // D-06 tenant & billing isolation: the owner's configured Approval brain (harness or API)
  // and owner harnesses serve only the owner's runs. Every slot for a member belongs to
  // that member, never billing or routing prompts through the owner's private providers.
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
      else if (chosen.providerId && chosen.model) {
        const ref = { providerId: chosen.providerId, model: chosen.model };
        api("approval-brain", ref, () => {
          const resolved = deps.resolveApprovalApi?.(ref, userId) ?? null;
          return resolved && chosen.reasoning
            ? { ...resolved, reasoningEffort: chosen.reasoning }
            : resolved;
        });
      } else unavailable();
    }
    const botModel = (source: "boss-brain" | "requester", b: Bot) => {
      // resolveModel charges the stored bot's owner. Never borrow a shared bot's payer.
      if (b.userId !== userId) return;
      const ref = b.modelPresetId
        ? storage.modelPresets.getUsable(userId, b.modelPresetId)
        : (b.model ??
          (b.brain?.kind === "api" && b.brain.providerId && b.brain.model
            ? { providerId: b.brain.providerId, model: b.brain.model }
            : null));
      if (ref) {
        api(source, ref, () =>
          approvalModelUsable(storage, userId, ref)
            ? modelFor(b, userId)
            : null,
        );
      } else {
        // Injected models may have no stored reference. Preserve no-model when absent.
        const resolved = modelFor(b, userId);
        if (resolved)
          slots.push({
            kind: "api",
            source,
            provider: b.id,
            model: resolved.model,
            resolve: () => resolved,
          });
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
      if (boss.brain && boss.brain.kind !== "api")
        harness("boss-brain", boss.brain);
      else botModel("boss-brain", boss);
      botBackup("boss-backup", boss);
    }
    if (!bot.brain || bot.brain.kind === "api") botModel("requester", bot);
    else if (isOwner) {
      const own = harnessJudge.ownCandidateForBot(bot);
      if (own)
        slots.push({ kind: "harness", source: "requester", candidate: own });
    }
    botBackup("requester-backup", bot);
    if (isOwner)
      for (const candidate of harnessJudge.ownerHarnessCandidates())
        slots.push({ kind: "harness", source: "owner-harness", candidate });
    if (deps.resolveBrainApi)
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
    return judgeChain(slots, {
      harness: harnessJudge,
      onAttempt: (attempt) => {
        if (attempt.source === "approval-brain" && attempt.result === "failed")
          unavailable();
        logger.info("approval judge attempt", { purpose, ...attempt });
      },
    });
  };
  // H-64: credentials a run finds are held in the vault, replaced by a placeholder, and
  // offered to their owner (`secret.quarantined`; the card is U-34).
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  // H-13: device policies, approvals, and Auto's approval model (Boss).
  const approvals = createApprovals({
    storage,
    stream,
    ...(deps.judge !== null
      ? {
          judge:
            deps.judge ??
            createModelJudge({
              provider: resolveJudgeModel,
              // OB-87: why it escalated, so a failed or missing judge is not mistaken for a
              // real doubt. Never the request, the arguments or the model's text.
              // Auto mode: a judge that failed or found no model falls back — open on a
              // routine call, closed on a high-impact one — and the log says which.
              onOutcome: (outcome, detail, action) =>
                logger.info("approval judge outcome", {
                  outcome,
                  ...action,
                  ...(detail ? { fallback: detail.fallback } : {}),
                }),
            }),
        }
      : {}),
    ...(deps.approvalTtlMs !== undefined ? { ttlMs: deps.approvalTtlMs } : {}),
    // N-20: GUI control asks a person in Paranoid and Auto (INV-09, T4.12): a click or a
    // keystroke on the user's screen is never left to a model. Yolo asks nobody.
    alwaysAsk: (deviceId, tool) =>
      (SCREEN_TOOL_NAMES as readonly string[]).includes(tool) ||
      mcpPins.alwaysAsk(deviceId, tool),
    // RA-25: a 10-minute screen session covers exactly the screen tools (N-20's four and
    // RD-02's desktop box), never an MCP server's always-ask tool or any other call.
    screenTool: (tool) =>
      (SCREEN_TOOL_NAMES as readonly string[]).includes(tool),
    // H-66: a place a credential was found asks a person in Paranoid and goes to Boss in Auto.
    recordedSource: quarantine.recordedAt,
    // H-63: the external secret-store write asks the owner in Paranoid and Auto.
    // OB-52: a power-widening settings change is never judged by Boss; a person answers
    // every card in Paranoid and Auto. Yolo has no approvals at all, but a step-up method
    // still needs an active owner session at dispatch.
    alwaysAskTool: (tool) =>
      tool === SECRET_STORE_TOOL || tool === CHANGE_POWER_TOOL,
    // OB-52: a step-up method reached through change_power still needs the person's click
    // on the approval card; the click's active signed-in session is the proof (the
    // recent-sign-in wall was removed 2026-12-16). `accounts` is built after this, like the
    // config tools; both are only asked once the Hub is assembled.
    stepUp: (conn) =>
      assertRecentAuth(conn, {
        recent: deps.accounts().recentAuth,
        trusted: deps.accounts().trustedSession,
        claimed: deps.accounts().claimed,
      }),
    stepUpCall: deps.stepUpCall,
    logger,
    now,
  });
  const progressJudge =
    deps.judge === undefined
      ? createProgressJudge({
          provider: (bot, userId) => resolveJudgeModel(bot, userId, "progress"),
        })
      : null;
  return { quarantine, approvals, progressJudge };
}

export interface WireAccountsDeps extends WireContext {
  boot: WireStorage;
  nodes: NodeService;
  /**
   * H-11 review LOW 1: a disabled user's runs stop now, not when they time out. The agent
   * loop wires after this step, so the accounts service reads it through this hook.
   */
  cancelAllFor: (userId: UserId) => void;
  /** Ends active External Bot Bridge streams, waits, and webhook retries for a disabled user. */
  revokeExternalFor?: (userId: UserId) => void;
}

export interface WireAccounts {
  sessions: ReturnType<typeof sessionConnections>;
  accounts: Accounts;
  /** Expired sessions lose their live sockets within a minute (review F4). */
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
      // H-31: a revoked session stops being woken (INV-17).
      push.removeSessions(digests);
    },
    liveSessionDigests: sessions.digests,
    onMemberCreated: seedUser,
    onUserDisabled: (userId) => {
      // Their runs stop now, not when they time out (H-11 review LOW 1).
      deps.cancelAllFor(userId);
      deps.revokeExternalFor?.(userId);
      // Sessions are ended by the accounts service; their devices' connections go here.
      for (const node of nodes.registry.list()) {
        if (node.userId === userId) {
          nodes.registry.disconnect(node.deviceId, "revoked");
        }
      }
      // A disabled user is not woken either.
      push.removeUser(userId);
    },
    onClaimed: () => {
      // The bootstrap token is nobody once the Hub has an owner (R11): its clients and its
      // nodes go. Nodes come back by joining (H-12).
      sessions.revokeTokenClients();
      for (const node of nodes.registry.list()) {
        if (node.conn.identity.bootstrap) {
          nodes.registry.disconnect(node.deviceId, "revoked");
        }
      }
    },
  });
  // Expired or idle sessions lose their live sockets within a minute (review F4, OB-94).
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
  storedSweep: StoredSweep;
}

export function wireSweeps(deps: WireSweepsDeps): WireSweeps {
  const { logger, now, quarantine } = deps;
  const { storage, stream, attachments } = deps.boot;
  // H-64: an unanswered hold leaves the vault at its expiry, whether or not anything runs.
  const quarantineSweep = setInterval(() => {
    try {
      quarantine.sweep();
    } catch (e) {
      logger.warn("the quarantine sweep failed", {
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  }, 60_000);
  quarantineSweep.unref?.();
  // OB-47: an upload that never became a message is nobody's file. An hourly sweep removes
  // the ones older than a day; a new upload also evicts stale ones before it stores.
  const uploadSweep = setInterval(
    () => {
      void attachments.evictUnclaimed().catch((e: unknown) => {
        logger.warn("the upload sweep failed", {
          error: e instanceof Error ? e.name : "unknown",
        });
      });
    },
    60 * 60 * 1000,
  );
  uploadSweep.unref?.();
  // OB-61/OB-66: an idle topical chat is deleted, not archived. On start (after a restart
  // the week may have passed), then hourly; a run going or an approval waiting is left alone.
  const sweepTopics = () => {
    try {
      sweepExpiredTopics({ storage, stream, now });
    } catch (e) {
      logger.warn("the topical chat sweep failed", {
        error: e instanceof Error ? e.name : "unknown",
      });
    }
  };
  sweepTopics();
  const topicSweep = setInterval(sweepTopics, 60 * 60 * 1000);
  topicSweep.unref?.();
  // H-65: credentials stored before H-64 ran are swept once, in the background, and again
  // whenever the owner asks (`secret.scan`). It resumes where a restart left it.
  const storedSweep = createStoredSweep({
    db: storage.db,
    hold: quarantine.hold,
    logger,
    isOwner: (userId) => userId === BOOTSTRAP_USER_ID,
  });
  storedSweep.start();
  return { quarantineSweep, uploadSweep, topicSweep, storedSweep };
}

export interface WireSecretsDeps extends WireContext {
  boot: WireStorage;
  quarantine: WireApprovals["quarantine"];
  approvals: Approvals;
  nodes: NodeService;
  /** OB-92: the terminal sessions runs opened, for a card's password, and their masks. */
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
  // H-63: writing a secret to an external store with the machine credentials. None means
  // the `store` use is refused (the tool isn't offered).
  const storeCfg = config.externalSecrets;
  const externalStore =
    storeCfg?.openbao || storeCfg?.bitwarden
      ? createSecretStore({
          ...(storeCfg.openbao ? { openbao: storeCfg.openbao } : {}),
          ...(storeCfg.bitwarden ? { bitwarden: storeCfg.bitwarden } : {}),
          logger,
        })
      : undefined;
  // SV-12: a device a user owns outright (not one shared with them): the only devices a
  // Vault sudo password may be saved for.
  const ownsDevice = (userId: UserId, deviceId: DeviceId): boolean =>
    nodes
      .deviceDirectory(userId)
      .handles.some(
        (h) =>
          h.device.id === deviceId && !h.shared && h.device.userId === userId,
      );
  // SV-02: the Secret Vault's items. Values are sealed in the same vault; a list never
  // needs to open one. The sweep is its own timer, like the quarantine's.
  const vaultItems = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    ownsDevice,
    now,
  });
  // H-61: a bot that enables `secret_request` may ask for a key; the value goes to the vault.
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: (userId) => nodes.deviceDirectory(userId),
    // OB-92: a sudo password typed on the card goes to the node of a device the user owns,
    // which types it into the terminal session a run opened once it has checked that sudo
    // itself is waiting there. The live policy is the one a `terminal_send` would get.
    terminal: {
      sessions: deps.terminalSessions,
      node: (deviceId) => {
        const node = nodes.registry.get(deviceId);
        return node
          ? {
              maxSandboxMode: node.maxSandboxMode,
              // Item 6 of Sol's re-review: only a node whose hello named the method.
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
      device: (userId, deviceId) => {
        const found = nodes
          .deviceDirectory(userId)
          .handles.find((h) => h.device.id === deviceId);
        return found
          ? {
              name: found.device.name,
              owned: !found.shared && found.device.userId === userId,
            }
          : null;
      },
    },
    // OB-95: run-scoped sudo password held in Hub memory for host-mode `shell` and this
    // run's terminal sessions on an owned Linux node advertising `shell.sudo`, gated on a
    // connected client advertising `secret.sudo`.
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
      device: (userId, deviceId) => {
        const found = nodes
          .deviceDirectory(userId)
          .handles.find((h) => h.device.id === deviceId);
        return found
          ? {
              name: found.device.name,
              owned: !found.shared && found.device.userId === userId,
            }
          : null;
      },
      clientSupports: (userId) =>
        stream.hasClientFeature(userId, CLIENT_FEATURE_SECRET_SUDO),
      // SV-12: a sudo password saved in the Vault for the device serves a run with no card.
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
  // SV-02: an expired vault item leaves the row and the vault at its expiry too, so a
  // person sees it go without having to open the Vault screen first.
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
  // H-62: the tools that use a handle on the Hub — add a provider, call the bound host, and
  // the one INV-07 carve-out, a device-file write that always asks (decisions.md 2026-10-11).
  const secretUses = createSecretUses({
    secrets,
    // SV-05: `secret_http_request` takes a Secret Vault API key, bound to its item's hosts.
    vaultItems,
    addProvider: async (userId, input) => {
      // Down `provider.add`'s own path, with its own parsing (H-62 review): the tool's
      // schema is looser than `ProviderAddParams` (a name isn't trimmed), and a fabricated
      // connection would skip every check the wire performs before a handler runs.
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
    // SB-03b: the node's own ceiling (SB-04, OQ-09) caps the write like any other call.
    sandboxCeiling: (deviceId) => nodes.registry.get(deviceId)?.maxSandboxMode,
    ...(config.httpRequestAllow ? { allow: config.httpRequestAllow } : {}),
    logger,
    now,
  });
  // SV-05: use a vault key as is on a device, with the value in one env variable. It asks
  // a person every time; see `vault-items/use.ts` for why there is no "always".
  const vaultUses = createVaultUses({
    items: vaultItems,
    devices: (userId) => nodes.deviceDirectory(userId),
    alwaysAsk: approvals.alwaysAskFor,
    router: nodes.router,
    audit: storage.audit,
    sandboxCeiling: (deviceId) => nodes.registry.get(deviceId)?.maxSandboxMode,
    logger,
    now,
  });
  // SV-06: sign in to a website with a saved login, and answer MFA with a code the Hub
  // computes. Every sign-in asks a person; see `vault-items/logins.ts`.
  const vaultLogins = createVaultLogins({
    items: vaultItems,
    devices: (userId) => nodes.deviceDirectory(userId),
    alwaysAsk: approvals.alwaysAskFor,
    router: nodes.router,
    audit: storage.audit,
    logger,
    now,
  });
  // SV-08: the bot's own passkey on a site, made in its browser and kept in the vault.
  // Every registration and sign-in asks a person; see `vault-items/passkeys.ts`.
  const vaultPasskeys = createVaultPasskeys({
    items: vaultItems,
    devices: (userId) => nodes.deviceDirectory(userId),
    alwaysAsk: approvals.alwaysAskFor,
    router: nodes.router,
    audit: storage.audit,
    logger,
    now,
  });
  // SV-07: fill a saved payment card into a checkout page. Every payment asks a person, in
  // every mode; see `vault-items/cards.ts`.
  const vaultCards = createVaultCards({
    items: vaultItems,
    devices: (userId) => nodes.deviceDirectory(userId),
    alwaysAsk: approvals.alwaysAskFor,
    router: nodes.router,
    audit: storage.audit,
    logger,
    now,
  });
  const vaultSsh = createVaultSsh({
    items: vaultItems,
    audit: storage.audit,
    dataDir: config.dataDir,
    logger,
    now,
  });
  return {
    secrets,
    vaultItems,
    vaultSweep,
    secretUses,
    vaultUses,
    vaultLogins,
    vaultPasskeys,
    vaultCards,
    vaultSsh,
  };
}

export interface WireAuthenticatorDeps extends WireContext {
  boot: WireStorage;
  accounts: Accounts;
  hubKey: WireNodes["hubKey"];
}

/** The composite token+session+device-signature authenticator every peer connection passes. */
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
