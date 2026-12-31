/**
 * Sharing a brain (`brain.share.*`) and what recipients spent on it (`brain.spend.summary`).
 *
 * Every method works on the caller's own brains only. Views name a brain and people, never a
 * vault ref, key or sign-in.
 */
import {
  BRAIN_SHARE_LIMITS,
  type BrainRecipientSpend,
  type BrainRef,
  type BrainShare,
  type BrainShareUpsertParams,
  type BrainShareView,
  type BrainSpendSummary,
  classifyBrainTosRisk,
  classifyProviderTosRisk,
  ErrorCode,
  enabledModels,
  formatTosBanRiskMessage,
  HARNESS_TOS_LABELS,
  ManagedRuntimeId,
  makeBrainBudget,
  type OwnedBrainSpend,
  type ReceivedBrainBudget,
  RpcError,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type TosRiskyBrainEntry,
  type TosSharingRiskContext,
  type User,
  type UserId,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import {
  brainSpendWindows,
  type RecipientSpendRow,
  type Storage,
} from "../storage/index.ts";
import { apiBrainId, apiProviderIdOf, brainAccess } from "./brain-access.ts";
import { brainBudgetOf } from "./brain-spend.ts";

export interface BrainShareHandlerOptions {
  storage: Pick<
    Storage,
    "db" | "users" | "providers" | "brainShares" | "audit" | "runtimeAccounts"
  >;
  isOwner: (userId: UserId) => boolean;
  /** Everyone on the Hub; the handler itself drops the caller and disabled people. */
  people: () => readonly User[];
  runtimeAuthMode?: TosSharingRiskContext["runtimeAuthMode"];
  now?: () => number;
}

interface OwnedBrain {
  id: string;
  /** Set when lending it risks the owner's personal account. */
  risk: TosRiskyBrainEntry | null;
  /** False for brains with no per-token price, where a USD cap would mean nothing. */
  metered: boolean;
  /** The models a grant may name; null when the brain's models aren't listed here. */
  models: string[] | null;
}

const invalid = (message: string) =>
  new RpcError(ErrorCode.InvalidParams, message);
const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

const refId = (ref: BrainRef): string =>
  ref.kind === "api"
    ? apiBrainId(ref.providerId)
    : `harness:${ref.runtimeId}:${ref.accountId}`;

function refOf(brainId: string): BrainRef {
  const providerId = apiProviderIdOf(brainId);
  if (providerId) return { kind: "api", providerId };
  const [, runtimeId = "", ...account] = brainId.split(":");
  return { kind: "harness", runtimeId, accountId: account.join(":") };
}

export function brainShareHandler(
  options: BrainShareHandlerOptions,
): ConnectionHandler {
  const { storage } = options;
  const now = options.now ?? Date.now;

  const nameOf = (userId: UserId): string =>
    storage.users.get(userId)?.displayName ?? "Removed member";

  const others = (userId: UserId): User[] =>
    options.people().filter((p) => p.id !== userId && !p.disabled);

  const shareView = ({ ownerUserId: _o, ...share }: BrainShare) => {
    const view: BrainShareView = { ...share, brain: refOf(share.brainId) };
    if (share.targetUserId) view.targetName = nameOf(share.targetUserId);
    return view;
  };

  /** The label an owner knows a brain by, even after it was removed. */
  function labelOf(ownerUserId: UserId, brainId: string): string {
    const ref = refOf(brainId);
    if (ref.kind === "harness") {
      return HARNESS_TOS_LABELS[ref.runtimeId] ?? ref.runtimeId;
    }
    return (
      storage.providers.get(ownerUserId, ref.providerId)?.name ??
      "Removed brain"
    );
  }

  function ownedBrain(userId: UserId, ref: BrainRef): OwnedBrain {
    const id = refId(ref);
    if (ref.kind === "api") {
      const provider = storage.providers.get(userId, ref.providerId);
      if (!provider) throw notFound();
      const risk = classifyProviderTosRisk(provider);
      return {
        id,
        risk,
        metered: risk === null,
        models: enabledModels(provider.models, provider.modelFilter),
      };
    }
    // Harness sign-ins belong to the Hub owner; to anyone else they don't exist.
    const runtime = ManagedRuntimeId.safeParse(ref.runtimeId);
    if (
      !options.isOwner(userId) ||
      !runtime.success ||
      (ref.accountId !== "default" &&
        !storage.runtimeAccounts.get(runtime.data, ref.accountId))
    ) {
      throw notFound();
    }
    return {
      id,
      risk: classifyBrainTosRisk(ref, {
        runtimeAuthMode: options.runtimeAuthMode,
      }),
      metered: false,
      models: null,
    };
  }

  function assertTosConfirmed(
    userId: UserId,
    params: BrainShareUpsertParams,
    risk: TosRiskyBrainEntry,
  ): void {
    if (params.confirmTosRisk === true) return;
    const data: TosBanRiskErrorData = {
      code: TOS_BAN_RISK_ERROR_CODE,
      trigger: "share_brain",
      sharedUserCount:
        params.targetKind === "user" ? 1 : Math.max(1, others(userId).length),
      riskyBrains: [risk],
    };
    throw new RpcError(ErrorCode.Conflict, formatTosBanRiskMessage(data), data);
  }

  function audit(
    userId: UserId,
    kind: string,
    ts: number,
    share: BrainShare,
    extra: Record<string, unknown> = {},
  ): void {
    const id = storage.audit.open({
      userId,
      ts,
      kind,
      detail: {
        brain: share.brainId,
        shareId: share.id,
        target: share.targetUserId ?? "all_members",
        ...extra,
      },
    });
    storage.audit.close(userId, id, { status: "done", closedAt: ts });
  }

  function upsert(userId: UserId, params: BrainShareUpsertParams): BrainShare {
    const brain = ownedBrain(userId, params.brain);
    const { targetKind, targetUserId, dailyLimitUsd, monthlyLimitUsd } = params;
    if (
      targetUserId !== undefined &&
      !others(userId).some((p) => p.id === targetUserId)
    ) {
      throw invalid("targetUserId: choose an enabled member besides yourself");
    }
    const allowedModels = params.allowedModels && [
      ...new Set(params.allowedModels),
    ];
    if (allowedModels && !brain.models) {
      throw invalid(
        "allowedModels: only an API brain can be limited to models",
      );
    }
    if (allowedModels?.some((m) => !brain.models?.includes(m))) {
      throw invalid("allowedModels: not all of them are turned on for it");
    }
    if (
      !brain.metered &&
      (dailyLimitUsd !== null || monthlyLimitUsd !== null)
    ) {
      throw invalid(
        "dailyLimitUsd: a subscription brain has no price per token, so it can't have a spending limit",
      );
    }
    const target = { brainId: brain.id, targetKind, targetUserId };
    const before = storage.brainShares.find(userId, target);
    const confirming =
      brain.risk !== null && before?.tosRiskAckAt === undefined;
    if (brain.risk && confirming) {
      assertTosConfirmed(userId, params, brain.risk);
    }
    if (
      !before &&
      storage.brainShares.list(userId).filter((s) => s.brainId === brain.id)
        .length >= BRAIN_SHARE_LIMITS.sharesPerBrain
    ) {
      throw new RpcError(
        ErrorCode.Conflict,
        `at most ${BRAIN_SHARE_LIMITS.sharesPerBrain} shares per brain`,
      );
    }
    return storage.db.transaction(() => {
      const at = now();
      const share = storage.brainShares.upsert(userId, {
        ...target,
        allowedModels,
        dailyLimitUsd,
        monthlyLimitUsd,
        ...(confirming ? { tosRiskAckAt: at } : {}),
        at,
      });
      audit(
        userId,
        before ? "brain.share_updated" : "brain.shared",
        at,
        share,
        {
          allowedModels: allowedModels?.length ?? null,
          dailyLimitUsd,
          monthlyLimitUsd,
        },
      );
      if (brain.risk && confirming) {
        audit(userId, "brain.tos_risk_acknowledged", at, share, {
          trigger: "share_brain",
          label: brain.risk.label,
          sourceKind: brain.risk.sourceKind,
        });
      }
      return share;
    })();
  }

  function recipientSpend(
    shares: readonly BrainShare[],
    userId: UserId,
    row: RecipientSpendRow | undefined,
  ): BrainRecipientSpend {
    const grant =
      shares.find((s) => s.targetUserId === userId) ??
      shares.find((s) => s.targetKind === "all_members");
    const person = storage.users.get(userId);
    return {
      ...makeBrainBudget({
        dailyLimitUsd: grant?.dailyLimitUsd ?? null,
        monthlyLimitUsd: grant?.monthlyLimitUsd ?? null,
        dailySpentUsd: row?.dailyUsd ?? 0,
        monthlySpentUsd: row?.monthlyUsd ?? 0,
      }),
      userId,
      displayName: nameOf(userId),
      active: grant !== undefined && person !== null && !person.disabled,
      totalSpentUsd: row?.totalUsd ?? 0,
      inputTokens: row?.inputTokens ?? 0,
      outputTokens: row?.outputTokens ?? 0,
      cachedInputTokens: row?.cachedInputTokens ?? 0,
      runCount: row?.runCount ?? 0,
    };
  }

  function ownedSpend(userId: UserId, only?: string): OwnedBrainSpend[] {
    const shares = storage.brainShares.list(userId);
    const rows = storage.brainShares.ownerSpend(
      userId,
      brainSpendWindows(now()),
    );
    const brainIds = new Set([
      ...shares.map((s) => s.brainId),
      ...rows.map((r) => r.brainId),
    ]);
    const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
    return [...brainIds]
      .filter((id) => only === undefined || id === only)
      .map((brainId) => {
        const grants = shares.filter((s) => s.brainId === brainId);
        const spent = new Map(
          rows
            .filter((r) => r.brainId === brainId)
            .map((r) => [r.consumerUserId, r]),
        );
        const people = new Set([
          ...spent.keys(),
          ...grants.flatMap((s) => (s.targetUserId ? [s.targetUserId] : [])),
        ]);
        const used = [...spent.values()];
        return {
          brainId,
          label: labelOf(userId, brainId),
          dailySpentUsd: sum(used.map((r) => r.dailyUsd)),
          monthlySpentUsd: sum(used.map((r) => r.monthlyUsd)),
          totalSpentUsd: sum(used.map((r) => r.totalUsd)),
          recipients: [...people]
            .map((id) => recipientSpend(grants, id, spent.get(id)))
            .sort(
              (a, b) =>
                b.monthlySpentUsd - a.monthlySpentUsd ||
                a.displayName.localeCompare(b.displayName),
            ),
        };
      });
  }

  function receivedBudgets(
    userId: UserId,
    only?: string,
  ): ReceivedBrainBudget[] {
    return storage.brainShares.received(userId).flatMap((share) => {
      const { brainId, ownerUserId } = share;
      if (only !== undefined && brainId !== only) return [];
      const providerId = apiProviderIdOf(brainId);
      if (providerId && !brainAccess(storage, userId, providerId)?.share) {
        return [];
      }
      return [
        {
          brainId,
          label: labelOf(ownerUserId, brainId),
          ownerName: nameOf(ownerUserId),
          budget: brainBudgetOf(storage, userId, share, now()),
        },
      ];
    });
  }

  return {
    client: {
      methods: {
        "brain.share.list": (conn, { brain }) => {
          const userId = conn.identity.userId;
          const only = brain && refId(brain);
          const canShare =
            options.isOwner(userId) ||
            storage.providers.list(userId).length > 0;
          return {
            shares: storage.brainShares
              .list(userId)
              .filter((s) => only === undefined || s.brainId === only)
              .map(shareView),
            // Someone with no brain to share has no need for the member list.
            recipients: canShare
              ? others(userId).map((p) => ({
                  userId: p.id,
                  displayName: p.displayName,
                }))
              : [],
          };
        },
        "brain.share.upsert": (conn, params) => ({
          share: shareView(upsert(conn.identity.userId, params)),
        }),
        "brain.share.remove": (conn, { shareId }) => {
          const userId = conn.identity.userId;
          const share = storage.brainShares.get(userId, shareId);
          if (!share) return { removed: false };
          return storage.db.transaction(() => {
            const removed = storage.brainShares.remove(userId, shareId);
            if (removed) audit(userId, "brain.unshared", now(), share);
            return { removed };
          })();
        },
        "brain.spend.summary": (conn, { brain }): BrainSpendSummary => {
          const userId = conn.identity.userId;
          const only = brain && refId(brain);
          return {
            owned: ownedSpend(userId, only),
            received: receivedBudgets(userId, only),
          };
        },
      },
    },
  };
}
