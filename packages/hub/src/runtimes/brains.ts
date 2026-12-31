/** DF-57 / OB-88: unified brain catalog, Approval brain selection, and swarm toggle RPCs. */
import {
  approvalModelRejectionReason,
  type BotBrain,
  type BrainModel,
  type BrainRef,
  type BrainView,
  ErrorCode,
  type HarnessView,
  isApprovalChatModel,
  isDecisionModel,
  ManagedRuntimeId,
  makeBrainBudget,
  modelEnabled,
  normalizeBrain,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import { checkModel } from "../providers/manage.ts";
import type { Storage } from "../storage/index.ts";
import {
  assertEnabledUser,
  harnessesForUser,
  isEnabledHubOwner,
  ownsAccount,
} from "./account-access.ts";
import { assertOwner } from "./stdio-rpc.ts";
import type { RuntimeAdapter } from "./types.ts";

const NAMES: Record<ManagedRuntimeId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};
const MODELS_TTL_MS = 5 * 60_000;
const MODELS_STALE_MS = 30 * 60_000;
const FAILED_TTL_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;
const HARNESS_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;

export interface BrainHandlerOptions {
  storage: Pick<
    Storage,
    | "db"
    | "users"
    | "bots"
    | "audit"
    | "modelPresets"
    | "providers"
    | "runtimeSettings"
    | "runtimeAccounts"
  > &
    Partial<Pick<Storage, "brainShares">>;
  scan: () => Promise<HarnessView[]>;
  adapter: (
    id: ManagedRuntimeId,
    accountId?: string,
  ) => Pick<RuntimeAdapter, "models"> | undefined;
  apiBrains: (userId: UserId) => Promise<BrainView[]>;
  cachedApiBrains?: ((userId: UserId) => BrainView[]) | undefined;
  onChange?: () => void;
  onApprovalBrainChange?: () => void;
  now?: () => number;
}

export function harnessNotReady(h: HarnessView): string | undefined {
  if (h.found === "none") return "Not installed";
  if (h.tooOld)
    return h.id === "commandcode"
      ? "Too old: update the Hub image or Command Code CLI"
      : "Too old: update it in Settings";
  if (h.signIn === "refused") return "This account can't be used here";
  return h.signIn !== "signed-in" ? "Not signed in" : undefined;
}

export const brainHandler = (options: BrainHandlerOptions): ConnectionHandler =>
  createBrains(options).handler;

export interface BrainList {
  brains: BrainView[];
}

export function createBrains(options: BrainHandlerOptions): {
  handler: ConnectionHandler;
  list(userId: UserId): Promise<BrainList>;
  summary(userId: UserId): Promise<BrainList>;
  cachedList(userId: UserId): BrainView[];
  invalidateModels(runtimeId?: ManagedRuntimeId): void;
  valid(userId: UserId, sent: BotBrain): Promise<BotBrain>;
} {
  const { storage, scan } = options;
  const now = options.now ?? Date.now;
  let lastScan: HarnessView[] = [];
  const scanCached = async (): Promise<HarnessView[]> => {
    const scanned = await scan();
    lastScan = scanned;
    return scanned;
  };
  const models = new Map<
    string,
    { at: number; ttl: number; list: BrainModel[] }
  >();
  const modelsPending = new Map<string, Promise<BrainModel[]>>();
  let modelsEpoch = 0;
  const invalidateModels = (runtimeId?: ManagedRuntimeId): void => {
    modelsEpoch++;
    if (!runtimeId) {
      models.clear();
      modelsPending.clear();
      return;
    }
    const prefix = `${runtimeId}:`;
    for (const key of [...models.keys()]) {
      if (key.startsWith(prefix)) models.delete(key);
    }
    for (const key of [...modelsPending.keys()]) {
      if (key.startsWith(prefix)) modelsPending.delete(key);
    }
  };
  const owner = (userId: UserId) =>
    assertOwner(storage.users, userId, RpcError, ErrorCode.Forbidden);

  /**
   * Subscription brains shared with `userId`. Members see their own signed-in harnesses via
   * `harnessBrains(userId)`; shared harnesses appear read-only unless backed by the user's own sign-in.
   */
  const sharedHarnessBrains = (userId: UserId): BrainView[] =>
    (storage.brainShares?.received(userId) ?? []).flatMap((share) => {
      const [kind, runtime, ...account] = share.brainId.split(":");
      const id = ManagedRuntimeId.safeParse(runtime);
      if (kind !== "harness" || !id.success) return [];
      return [
        {
          id: share.brainId,
          ref: {
            kind: "harness" as const,
            runtimeId: id.data,
            accountId: account.join(":"),
          },
          label: NAMES[id.data],
          ready: false,
          reason: "Shared subscriptions can't run on members' own bots yet",
          models: [],
          sharedBy: {
            ownerName:
              storage.users.get(share.ownerUserId)?.displayName ??
              "Another member",
            budget: makeBrainBudget({
              dailyLimitUsd: null,
              monthlyLimitUsd: null,
              dailySpentUsd: 0,
              monthlySpentUsd: 0,
            }),
          },
        },
      ];
    });

  const audit = (
    userId: UserId,
    kind:
      | "brain.approval"
      | "brain.computer_use"
      | "brain.backup"
      | "brain.swarm"
      | "brain.subtask_guardrails",
    detail: Record<string, unknown>,
    ts: number,
  ) => {
    const id = storage.audit.open({ userId, ts, kind, detail });
    storage.audit.close(userId, id, { status: "finished", closedAt: ts });
  };

  const harnessModels = async (
    id: ManagedRuntimeId,
    accountId = "default",
  ): Promise<BrainModel[]> => {
    const key = `${id}:${accountId}`;
    const startFetch = (): Promise<BrainModel[]> => {
      const existing = modelsPending.get(key);
      if (existing) return existing;
      const adapter = options.adapter(id, accountId);
      if (!adapter) return Promise.resolve([]);
      const epoch = modelsEpoch;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let run: Promise<BrainModel[]> | undefined;
      run = (async () => {
        try {
          const listed = await Promise.race([
            adapter.models(accountId),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("timed out")),
                MODELS_TIMEOUT_MS,
              );
            }),
          ]);
          const list = listed.slice(0, 1024).flatMap((m) =>
            typeof m.id === "string" && m.id.length > 0 && m.id.length <= 200
              ? [
                  {
                    id: m.id,
                    ...(m.label && m.label.length <= 200
                      ? { label: m.label }
                      : {}),
                    reasoning: m.reasoning
                      .filter((r) => /^[a-z][a-z0-9_-]{0,31}$/.test(r))
                      .slice(0, 16),
                  },
                ]
              : [],
          );
          if (epoch === modelsEpoch) {
            models.set(key, { at: now(), ttl: MODELS_TTL_MS, list });
          }
          return list;
        } catch {
          if (epoch === modelsEpoch) {
            models.set(key, { at: now(), ttl: FAILED_TTL_MS, list: [] });
          }
          return [];
        } finally {
          clearTimeout(timer);
          if (run !== undefined && modelsPending.get(key) === run)
            modelsPending.delete(key);
        }
      })();
      modelsPending.set(key, run);
      return run;
    };
    const cached = models.get(key);
    if (cached) {
      const age = now() - cached.at;
      if (age < cached.ttl) return cached.list;
      if (cached.ttl === MODELS_TTL_MS && age < MODELS_STALE_MS) {
        void startFetch().catch(() => {});
        return cached.list;
      }
    }
    return startFetch();
  };

  const assignedHarnessBrains = (userId: UserId): Set<string> => {
    const used = new Set<string>();
    const add = (brain: BotBrain | null | undefined) => {
      if (!brain || brain.kind === "api") return;
      const n = normalizeBrain(brain);
      if (n.kind === "harness")
        used.add(`harness:${n.runtimeId}:${n.accountId}`);
    };
    add(storage.runtimeSettings.approvalBrainRef());
    add(storage.runtimeSettings.computerUseBrainRef());
    add(storage.runtimeSettings.backupBrainRef());
    for (const bot of storage.bots.list(userId, { includeArchived: true })) {
      add(bot.brain);
      add(bot.backupBrain);
    }
    return used;
  };

  const harnessBrains = async (
    userId: UserId,
    includeModels = true,
  ): Promise<BrainView[]> => {
    const used = assignedHarnessBrains(userId);
    const pending: {
      brain: Omit<BrainView, "models">;
      id: ManagedRuntimeId;
      accountId: string;
      reason: string | undefined;
    }[] = [];
    const mine = harnessesForUser(storage, userId, await scanCached());
    const hubOwner = isEnabledHubOwner(storage, userId);
    for (const h of mine) {
      const id = ManagedRuntimeId.safeParse(h.id);
      if (!id.success || h.adapter !== "ready") continue;
      const enabled = storage.runtimeSettings.enabled(id.data);
      if (!enabled && !hubOwner) continue;
      const accounts = h.accounts ?? [
        {
          id: "default",
          label: "",
          email: h.account ?? null,
          signIn: h.signIn,
          ready: harnessNotReady(h) === undefined,
          refused: h.signIn === "refused",
          reason: harnessNotReady(h),
        },
      ];
      for (const a of accounts) {
        const idKey = `harness:${id.data}:${a.id}`;
        const allowSwarm = storage.runtimeSettings.allowSwarm(idKey);
        const guardrails = storage.runtimeSettings.subtaskGuardrails(idKey);
        const hasCustomLabel =
          Boolean(a.label) &&
          a.label !== "default" &&
          a.label !== NAMES[id.data];
        const configuredOrUsed =
          h.found !== "none" ||
          a.id !== "default" ||
          hasCustomLabel ||
          Boolean(a.email) ||
          a.ready === true ||
          a.refused === true ||
          a.signIn === "signed-in" ||
          a.signIn === "refused" ||
          h.mode === "api-key" ||
          enabled ||
          allowSwarm ||
          guardrails.allowSubtaskModels ||
          guardrails.allowOtherBrains ||
          used.has(idKey);
        if (!configuredOrUsed) continue;
        pending.push({
          id: id.data,
          accountId: a.id,
          reason: a.reason,
          brain: {
            id: idKey,
            ref: { kind: "harness", runtimeId: id.data, accountId: a.id },
            label: a.label
              ? `${NAMES[id.data]} – ${a.label}`.slice(0, 200)
              : NAMES[id.data],
            ...(a.email ? { account: a.email } : {}),
            ready: a.reason === undefined,
            ...(a.reason ? { reason: a.reason } : {}),
            ...(h.mode ? { authMode: h.mode } : {}),
            ...(allowSwarm ? { allowSwarm: true } : {}),
            ...(guardrails.allowSubtaskModels
              ? { allowSubtaskModels: true }
              : {}),
            ...(guardrails.allowOtherBrains ? { allowOtherBrains: true } : {}),
          },
        });
      }
    }
    return Promise.all(
      pending.map(async ({ brain, id, accountId, reason }) => ({
        ...brain,
        models:
          !includeModels || reason ? [] : await harnessModels(id, accountId),
      })),
    );
  };

  const validBrain = async (
    userId: UserId,
    sent: BotBrain,
  ): Promise<BotBrain> => {
    const brain = normalizeBrain(sent);
    if (brain.kind === "harness") {
      const id = ManagedRuntimeId.safeParse(brain.runtimeId);
      if (!id.success)
        throw new RpcError(ErrorCode.InvalidParams, "brain: not a brain");
      const mine = harnessesForUser(storage, userId, await scanCached());
      const row = mine.find((h) => h.id === id.data);
      if (
        row?.adapter !== "ready" ||
        (row.accounts
          ? !row.accounts.some(
              (a) => a.id === brain.accountId && a.ready && !a.refused,
            )
          : brain.accountId !== "default" || harnessNotReady(row))
      )
        throw new RpcError(ErrorCode.Conflict, "brain is not ready");
      return brain;
    }
    if (brain.kind !== "api" || !brain.providerId || !brain.model)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "brain: choose a provider and one of its models",
      );
    const ref = { providerId: brain.providerId, model: brain.model };
    checkModel(storage, userId, ref);
    const provider = storage.providers.getUsable(userId, ref.providerId);
    if (
      !provider?.models.includes(ref.model) ||
      !modelEnabled(ref.model, provider.modelFilter)
    )
      throw new RpcError(
        ErrorCode.InvalidParams,
        "model: test the provider and choose an enabled model",
      );
    return brain;
  };

  const listWith = async (
    userId: UserId,
    includeModels: boolean,
  ): Promise<BrainList> => {
    const [ownHarnesses, apis] = await Promise.all([
      harnessBrains(userId, includeModels),
      options.apiBrains(userId),
    ]);
    const sharedHarnesses = sharedHarnessBrains(userId);
    const seen = new Set(ownHarnesses.map((b) => b.id));
    const harnesses = [
      ...ownHarnesses,
      ...sharedHarnesses.filter((b) => !seen.has(b.id)),
    ];
    return { brains: [...harnesses, ...apis].slice(0, 64) };
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "brain.list": async (conn) => {
          assertEnabledUser(storage, conn.identity.userId);
          return listWith(conn.identity.userId, true);
        },
        "brain.approval.get": (conn) => {
          owner(conn.identity.userId);
          return { brain: storage.runtimeSettings.approvalBrainRef() };
        },
        "brain.approval.set": async (conn, { brain: sent }) => {
          const userId = conn.identity.userId;
          owner(userId);
          // OB-99: Antigravity must never serve as an automated approval brain.
          if (sent && sent.kind !== "api" && sent.runtimeId === "antigravity")
            throw new RpcError(
              ErrorCode.InvalidParams,
              "approval brain: using Antigravity as an approval brain risks breaching Google's Terms of Service — choose Claude Code, Codex, Grok, or an API brain instead",
            );
          let brain: BotBrain | null;
          if (sent === null) {
            brain = null;
          } else if (sent.kind === "api") {
            if (!sent.providerId)
              throw new RpcError(
                ErrorCode.InvalidParams,
                "brain: choose a provider",
              );
            const provider = storage.providers.getUsable(
              userId,
              sent.providerId,
            );
            if (!provider)
              throw new RpcError(ErrorCode.NotFound, "provider not found");
            if (sent.model === undefined) {
              const hasEligible = provider.models.some(
                (m) =>
                  modelEnabled(m, provider.modelFilter) &&
                  isApprovalChatModel(m),
              );
              if (!hasEligible)
                throw new RpcError(
                  ErrorCode.InvalidParams,
                  "model: test the provider and enable at least one chat model",
                );
              brain = normalizeBrain(sent);
            } else {
              const reason = approvalModelRejectionReason(sent.model);
              if (reason) throw new RpcError(ErrorCode.InvalidParams, reason);
              brain = await validBrain(userId, sent);
            }
          } else {
            brain = await validBrain(userId, sent);
            if (
              brain.kind === "harness" &&
              brain.runtimeId !== "claude-code" &&
              brain.runtimeId !== "codex" &&
              brain.runtimeId !== "grok"
            )
              throw new RpcError(
                ErrorCode.InvalidParams,
                "approval brain: choose Claude Code, Codex, Grok, or an API brain",
              );
            if (brain.kind === "harness" && brain.model !== undefined) {
              if (!HARNESS_MODEL_ID.test(brain.model))
                throw new RpcError(
                  ErrorCode.InvalidParams,
                  "approval brain: invalid model name",
                );
              const reason = approvalModelRejectionReason(brain.model);
              if (reason) throw new RpcError(ErrorCode.InvalidParams, reason);
            }
          }
          let autoEnabled = false;
          storage.db.transaction(() => {
            storage.runtimeSettings.setApprovalBrain(brain);
            if (brain?.kind === "harness") {
              const runtime = ManagedRuntimeId.parse(brain.runtimeId);
              autoEnabled = !storage.runtimeSettings.enabled(runtime);
              storage.runtimeSettings.setEnabled(runtime, true);
            }
            audit(
              userId,
              "brain.approval",
              {
                brain:
                  brain?.kind === "harness"
                    ? `harness:${brain.runtimeId}:${brain.accountId}`
                    : brain?.kind === "api"
                      ? `api:${brain.providerId}`
                      : null,
                ...(brain?.model ? { model: brain.model } : {}),
              },
              now(),
            );
          })();
          if (autoEnabled) options.onChange?.();
          options.onApprovalBrainChange?.();
          return { brain };
        },
        "brain.computerUse.get": (conn) => {
          owner(conn.identity.userId);
          return { brain: storage.runtimeSettings.computerUseBrainRef() };
        },
        "brain.computerUse.set": async (conn, { brain: sent }) => {
          const userId = conn.identity.userId;
          owner(userId);
          // Antigravity ToS forbids automated background sub-calls (matching brain.approval.set).
          if (sent && sent.kind !== "api" && sent.runtimeId === "antigravity")
            throw new RpcError(
              ErrorCode.InvalidParams,
              "computer use brain: using Antigravity as a Computer Use brain risks breaching Google's Terms of Service — choose Claude Code, Codex, Grok, or an API brain instead",
            );
          const brain = sent === null ? null : await validBrain(userId, sent);
          let autoEnabled = false;
          storage.db.transaction(() => {
            storage.runtimeSettings.setComputerUseBrain(brain);
            if (brain?.kind === "harness") {
              const runtime = ManagedRuntimeId.parse(brain.runtimeId);
              autoEnabled = !storage.runtimeSettings.enabled(runtime);
              storage.runtimeSettings.setEnabled(runtime, true);
            }
            audit(
              userId,
              "brain.computer_use",
              {
                brain:
                  brain?.kind === "harness"
                    ? `harness:${brain.runtimeId}:${brain.accountId}`
                    : brain?.kind === "api"
                      ? `api:${brain.providerId}`
                      : null,
                ...(brain?.model ? { model: brain.model } : {}),
              },
              now(),
            );
          })();
          if (autoEnabled) options.onChange?.();
          return { brain };
        },
        "brain.backup.get": (conn) => {
          owner(conn.identity.userId);
          return { brain: storage.runtimeSettings.backupBrainRef() };
        },
        "brain.backup.set": async (conn, { brain: sent }) => {
          const userId = conn.identity.userId;
          owner(userId);
          if (sent && sent.kind !== "api" && sent.runtimeId === "antigravity")
            throw new RpcError(
              ErrorCode.InvalidParams,
              "backup brain: Antigravity can't be a backup brain; it runs only as a primary brain",
            );
          const brain = sent === null ? null : await validBrain(userId, sent);
          if (
            brain?.kind === "api" &&
            brain.model &&
            isDecisionModel(brain.model)
          ) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "backup brain: decision-only models cannot be used as a backup chat brain",
            );
          }
          if (
            brain?.kind === "harness" &&
            brain.model &&
            !HARNESS_MODEL_ID.test(brain.model)
          ) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "backup brain: model id contains invalid characters",
            );
          }
          let autoEnabled = false;
          storage.db.transaction(() => {
            storage.runtimeSettings.setBackupBrain(brain);
            if (brain?.kind === "harness") {
              const runtime = ManagedRuntimeId.parse(brain.runtimeId);
              autoEnabled = !storage.runtimeSettings.enabled(runtime);
              storage.runtimeSettings.setEnabled(runtime, true);
            }
            audit(
              userId,
              "brain.backup",
              {
                brain:
                  brain?.kind === "harness"
                    ? `harness:${brain.runtimeId}:${brain.accountId}`
                    : brain?.kind === "api"
                      ? `api:${brain.providerId}`
                      : null,
                ...(brain?.model ? { model: brain.model } : {}),
              },
              now(),
            );
          })();
          if (autoEnabled) options.onChange?.();
          return { brain };
        },
        "brain.swarm.set": (conn, { brain, allowSwarm }) => {
          const userId = conn.identity.userId;
          owner(userId);
          let id: string;
          let normalized: BrainRef;
          if (brain.kind === "harness") {
            const parsed = ManagedRuntimeId.safeParse(brain.runtimeId);
            if (!parsed.success)
              throw new RpcError(ErrorCode.InvalidParams, "brain: not a brain");
            if (!ownsAccount(storage, userId, parsed.data, brain.accountId))
              throw new RpcError(ErrorCode.NotFound, "account not found");
            id = `harness:${parsed.data}:${brain.accountId}`;
            normalized = {
              kind: "harness",
              runtimeId: parsed.data,
              accountId: brain.accountId,
            };
          } else {
            if (!storage.providers.get(userId, brain.providerId))
              throw new RpcError(ErrorCode.NotFound, "provider not found");
            id = `api:${brain.providerId}`;
            normalized = { kind: "api", providerId: brain.providerId };
          }
          storage.db.transaction(() => {
            storage.runtimeSettings.setAllowSwarm(id, allowSwarm, now());
            audit(userId, "brain.swarm", { brain: id, allowSwarm }, now());
          })();
          options.onChange?.();
          return { brain: normalized, allowSwarm };
        },
        "brain.subtaskGuardrails.set": (
          conn,
          { brain, allowSubtaskModels, allowOtherBrains },
        ) => {
          const userId = conn.identity.userId;
          owner(userId);
          let id: string;
          let normalized: BrainRef;
          if (brain.kind === "harness") {
            const parsed = ManagedRuntimeId.safeParse(brain.runtimeId);
            if (!parsed.success)
              throw new RpcError(ErrorCode.InvalidParams, "brain: not a brain");
            if (!ownsAccount(storage, userId, parsed.data, brain.accountId))
              throw new RpcError(ErrorCode.NotFound, "account not found");
            id = `harness:${parsed.data}:${brain.accountId}`;
            normalized = {
              kind: "harness",
              runtimeId: parsed.data,
              accountId: brain.accountId,
            };
          } else {
            if (!storage.providers.get(userId, brain.providerId))
              throw new RpcError(ErrorCode.NotFound, "provider not found");
            id = `api:${brain.providerId}`;
            normalized = { kind: "api", providerId: brain.providerId };
          }
          const updated = storage.db.transaction(() => {
            const ts = now();
            const next = storage.runtimeSettings.setSubtaskGuardrails(
              id,
              {
                ...(allowSubtaskModels !== undefined
                  ? { allowSubtaskModels }
                  : {}),
                ...(allowOtherBrains !== undefined ? { allowOtherBrains } : {}),
              },
              ts,
            );
            audit(
              userId,
              "brain.subtask_guardrails",
              {
                brain: id,
                allowSubtaskModels: next.allowSubtaskModels,
                allowOtherBrains: next.allowOtherBrains,
              },
              ts,
            );
            return next;
          })();
          options.onChange?.();
          return {
            brain: normalized,
            allowSubtaskModels: updated.allowSubtaskModels,
            allowOtherBrains: updated.allowOtherBrains,
          };
        },
      },
    },
  };
  const cachedList = (userId: UserId): BrainView[] => {
    const apis = options.cachedApiBrains?.(userId) ?? [];
    const used = assignedHarnessBrains(userId);
    const harnesses: BrainView[] = [];
    const hubOwner = isEnabledHubOwner(storage, userId);
    for (const h of harnessesForUser(storage, userId, lastScan)) {
      const id = ManagedRuntimeId.safeParse(h.id);
      if (!id.success || h.adapter !== "ready") continue;
      const enabled = storage.runtimeSettings.enabled(id.data);
      if (!enabled && !hubOwner) continue;
      const accounts = h.accounts ?? [
        {
          id: "default",
          label: "",
          email: h.account ?? null,
          signIn: h.signIn,
          ready: harnessNotReady(h) === undefined,
          refused: h.signIn === "refused",
          reason: harnessNotReady(h),
        },
      ];
      for (const a of accounts) {
        const idKey = `harness:${id.data}:${a.id}`;
        const allowSwarm = storage.runtimeSettings.allowSwarm(idKey);
        const guardrails = storage.runtimeSettings.subtaskGuardrails(idKey);
        const hasCustomLabel =
          Boolean(a.label) &&
          a.label !== "default" &&
          a.label !== NAMES[id.data];
        const configuredOrUsed =
          h.found !== "none" ||
          a.id !== "default" ||
          hasCustomLabel ||
          Boolean(a.email) ||
          a.ready === true ||
          a.refused === true ||
          a.signIn === "signed-in" ||
          a.signIn === "refused" ||
          h.mode === "api-key" ||
          enabled ||
          allowSwarm ||
          guardrails.allowSubtaskModels ||
          guardrails.allowOtherBrains ||
          used.has(idKey);
        if (!configuredOrUsed) continue;
        const cached = models.get(`${id.data}:${a.id}`);
        harnesses.push({
          id: idKey,
          ref: { kind: "harness", runtimeId: id.data, accountId: a.id },
          label: a.label
            ? `${NAMES[id.data]} – ${a.label}`.slice(0, 200)
            : NAMES[id.data],
          ...(a.email ? { account: a.email } : {}),
          ready: a.reason === undefined,
          ...(a.reason ? { reason: a.reason } : {}),
          ...(allowSwarm ? { allowSwarm: true } : {}),
          ...(guardrails.allowSubtaskModels
            ? { allowSubtaskModels: true }
            : {}),
          ...(guardrails.allowOtherBrains ? { allowOtherBrains: true } : {}),
          models: a.reason ? [] : (cached?.list ?? []),
        });
      }
    }
    const seen = new Set(harnesses.map((b) => b.id));
    const sharedHarnesses = sharedHarnessBrains(userId).filter(
      (b) => !seen.has(b.id),
    );
    return [...harnesses, ...sharedHarnesses, ...apis].slice(0, 64);
  };

  return {
    handler,
    list: (userId) => listWith(userId, true),
    summary: (userId) => listWith(userId, false),
    cachedList,
    invalidateModels,
    valid: validBrain,
  };
}
