/**
 * DF-57 (`docs/design/brains.md` (a), (c)): every brain a bot can think with, as one list,
 * and OB-88's Approval brain. A harness account (Claude Code, Codex) and an API provider are
 * equal citizens: either can be picked for a bot. (OB-89 dropped the Hub default brain.)
 *
 * Owner only, like the cards and providers it is built from. Nothing here reads, copies or
 * returns a credential: a harness reports its account email, a provider its name.
 */
import {
  type BotBrain,
  type BrainModel,
  type BrainRef,
  type BrainView,
  ErrorCode,
  type HarnessView,
  ManagedRuntimeId,
  modelEnabled,
  normalizeBrain,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import { checkModel } from "../providers/manage.ts";
import type { Storage } from "../storage/index.ts";
import type { RuntimeAdapter } from "./types.ts";

const NAMES: Record<ManagedRuntimeId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  commandcode: "Command Code",
};
/** A harness's model list is asked for at most this often, and waited for this long. */
const MODELS_TTL_MS = 5 * 60_000;
/** M5: serve cached harness models stale-while-revalidate up to 30 minutes. */
const MODELS_STALE_MS = 30 * 60_000;
/** A harness that couldn't list them is asked again after this, not on every read. */
const FAILED_TTL_MS = 60_000;
const MODELS_TIMEOUT_MS = 15_000;

export interface BrainHandlerOptions {
  storage: Pick<
    Storage,
    | "db"
    | "users"
    | "audit"
    | "modelPresets"
    | "providers"
    | "runtimeSettings"
    | "runtimeAccounts"
  >;
  /** DF-47's harness scan. */
  scan: () => Promise<HarnessView[]>;
  /** The adapter for a runtime, for its model list. */
  adapter: (
    id: ManagedRuntimeId,
    accountId?: string,
  ) => Pick<RuntimeAdapter, "models"> | undefined;
  /** The user's enabled providers as brains (`ProviderService.apiBrains`). */
  apiBrains: (userId: UserId) => Promise<BrainView[]>;
  /** Called after per-brain settings change so cached scans can be invalidated. */
  onChange?: () => void;
  now?: () => number;
}

/** Why a harness can't be picked now, in the card's words (DF-50); undefined when ready. */
export function harnessNotReady(h: HarnessView): string | undefined {
  if (h.found === "none") return "Not installed";
  if (h.tooOld) return "Too old: update it in Settings";
  if (h.signIn === "refused") return "This account can't be used here";
  if (h.signIn !== "signed-in") return "Not signed in";
  return undefined;
}

export function brainHandler(options: BrainHandlerOptions): ConnectionHandler {
  return createBrains(options).handler;
}

/** What `brain.list` answers: every brain. */
export interface BrainList {
  brains: BrainView[];
}

/**
 * DF-57's handler, plus OB-01's `list`: the same list for a bot's `list_brains`, read for
 * the run's user. The caller checks that user is the owner, as `brain.list` does.
 */
export function createBrains(options: BrainHandlerOptions): {
  handler: ConnectionHandler;
  list(userId: UserId): Promise<BrainList>;
  summary(userId: UserId): Promise<BrainList>;
  /** OB-89: the check a brain picked for a bot passes (a starter's, an Approval brain). */
  valid(userId: UserId, sent: BotBrain): Promise<BotBrain>;
} {
  const { storage, scan } = options;
  const now = options.now ?? Date.now;
  const models = new Map<
    string,
    { at: number; ttl: number; list: BrainModel[] }
  >();
  const modelsPending = new Map<string, Promise<BrainModel[]>>();

  const owner = (conn: ClientConnection) => {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
  };

  /** A harness's own catalog (`RuntimeAdapter.models`), cached; empty when it can't say. */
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      let run: Promise<BrainModel[]> | undefined;
      const clearPending = () => {
        if (run !== undefined && modelsPending.get(key) === run) {
          modelsPending.delete(key);
        }
      };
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
          // Out of a child process: untrusted text, kept inside the schema's caps.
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
          models.set(key, { at: now(), ttl: MODELS_TTL_MS, list });
          return list;
        } catch {
          models.set(key, { at: now(), ttl: FAILED_TTL_MS, list: [] });
          return [];
        } finally {
          clearTimeout(timer);
          clearPending();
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

  const harnessBrains = async (includeModels = true): Promise<BrainView[]> => {
    // OB-58: read every account's model list at once, in the scan's own order. One slow
    // CLI (the first, uncached read of Codex's sign-in) must not hold up the next account.
    const pending: {
      brain: Omit<BrainView, "models">;
      id: ManagedRuntimeId;
      accountId: string;
      reason: string | undefined;
    }[] = [];
    for (const h of await scan()) {
      const id = ManagedRuntimeId.safeParse(h.id);
      if (!id.success || h.adapter !== "ready") continue;
      const accounts: {
        id: string;
        label: string;
        email: string | null | undefined;
        reason?: string | undefined;
        pooled?: boolean | undefined;
      }[] = h.accounts ?? [
        {
          id: "default",
          label: "",
          email: h.account,
          reason: harnessNotReady(h),
        },
      ];
      // OB-69d: a runtime with pooled accounts also offers "let the pool choose", named
      // once between its accounts. Picking an account's brain pins that account.
      const pooled = accounts.some((a) => a.pooled === true);
      const rows = pooled
        ? [
            ...accounts,
            {
              id: "pool",
              label: "Pool (any account)",
              email: null,
              reason: undefined,
              pooled: true,
            },
          ]
        : accounts;
      for (const a of rows) {
        const reason = a.reason;
        const idKey = `harness:${id.data}:${a.id}`;
        const allowSwarm = storage.runtimeSettings.allowSwarm(idKey);
        pending.push({
          id: id.data,
          accountId: a.id,
          reason,
          brain: {
            id: idKey,
            ref: { kind: "harness", runtimeId: id.data, accountId: a.id },
            label: a.label
              ? `${NAMES[id.data]} – ${a.label}`.slice(0, 200)
              : NAMES[id.data],
            ...(a.email ? { account: a.email } : {}),
            ready: reason === undefined,
            ...(a.pooled === true ? { pooled: true } : {}),
            ...(reason ? { reason } : {}),
            ...(allowSwarm ? { allowSwarm: true } : {}),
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

  /** Checks a brain the owner chose; returns it as stored. Never trusts its ids. */
  const validBrain = async (
    userId: UserId,
    sent: BotBrain,
  ): Promise<BotBrain> => {
    const brain = normalizeBrain(sent);
    if (brain.kind === "harness") {
      const id = ManagedRuntimeId.safeParse(brain.runtimeId);
      if (!id.success)
        throw new RpcError(ErrorCode.InvalidParams, "brain: not a brain");
      const row = (await scan()).find((h) => h.id === id.data);
      // OB-69d: "Pool (any account)" is a real choice once one account is pooled.
      if (brain.accountId === "pool") {
        if (!row?.accounts?.some((a) => a.pooled === true))
          throw new RpcError(ErrorCode.Conflict, "brain is not ready");
        return brain;
      }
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
    // W-02: only a tested provider, and only a model the owner turned on (DF-40).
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

  const list = async (userId: UserId): Promise<BrainList> => {
    const [harnesses, apis] = await Promise.all([
      harnessBrains(),
      options.apiBrains(userId),
    ]);
    return { brains: [...harnesses, ...apis].slice(0, 64) };
  };

  const summary = async (userId: UserId): Promise<BrainList> => {
    const [harnesses, apis] = await Promise.all([
      harnessBrains(false),
      options.apiBrains(userId),
    ]);
    return { brains: [...harnesses, ...apis].slice(0, 64) };
  };

  const handler: ConnectionHandler = {
    client: {
      methods: {
        "brain.list": async (conn) => {
          owner(conn);
          return list(conn.identity.userId);
        },
        "brain.approval.get": (conn) => {
          owner(conn);
          return { brain: storage.runtimeSettings.approvalBrainRef() };
        },
        "brain.approval.set": async (conn, { brain: sent }) => {
          owner(conn);
          const userId = conn.identity.userId;
          const brain = sent === null ? null : await validBrain(userId, sent);
          // OB-99: judging approvals is automated work, and Antigravity answers only chats
          // the owner types; said by name so the owner knows why.
          if (brain?.kind === "harness" && brain.runtimeId === "antigravity") {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "approval brain: Antigravity answers only chats you type, so it can't judge approvals",
            );
          }
          // Only Claude Code, Codex (which have locked-down tool-less judge turns) and API
          // models can serve as the Approval Brain. Refuse other harnesses fail-closed.
          if (
            brain?.kind === "harness" &&
            brain.runtimeId !== "claude-code" &&
            brain.runtimeId !== "codex"
          ) {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "approval brain: choose Claude Code, Codex, or an API model",
            );
          }
          storage.db.transaction(() => {
            storage.runtimeSettings.setApprovalBrain(brain);
            const runtime =
              brain?.kind === "harness"
                ? ManagedRuntimeId.parse(brain.runtimeId)
                : undefined;
            if (runtime) storage.runtimeSettings.setEnabled(runtime, true);
            const ts = now();
            const id = storage.audit.open({
              userId,
              ts,
              kind: "brain.approval",
              detail: {
                brain:
                  brain?.kind === "harness"
                    ? `harness:${brain.runtimeId}:${brain.accountId}`
                    : brain?.kind === "api"
                      ? `api:${brain.providerId}`
                      : null,
              },
            });
            storage.audit.close(userId, id, {
              status: "finished",
              closedAt: ts,
            });
          })();
          return { brain };
        },
        "brain.swarm.set": (conn, { brain, allowSwarm }) => {
          owner(conn);
          const userId = conn.identity.userId;
          let id: string;
          let normalized: BrainRef;
          if (brain.kind === "harness") {
            const parsed = ManagedRuntimeId.safeParse(brain.runtimeId);
            if (!parsed.success) {
              throw new RpcError(ErrorCode.InvalidParams, "brain: not a brain");
            }
            if (
              brain.accountId !== "default" &&
              brain.accountId !== "pool" &&
              !storage.runtimeAccounts.get(parsed.data, brain.accountId)
            ) {
              throw new RpcError(ErrorCode.NotFound, "account not found");
            }
            id = `harness:${parsed.data}:${brain.accountId}`;
            normalized = {
              kind: "harness",
              runtimeId: parsed.data,
              accountId: brain.accountId,
            };
          } else {
            if (!storage.providers.get(userId, brain.providerId)) {
              throw new RpcError(ErrorCode.NotFound, "provider not found");
            }
            id = `api:${brain.providerId}`;
            normalized = { kind: "api", providerId: brain.providerId };
          }
          storage.db.transaction(() => {
            const ts = now();
            storage.runtimeSettings.setAllowSwarm(id, allowSwarm, ts);
            const auditId = storage.audit.open({
              userId,
              ts,
              kind: "brain.swarm",
              detail: { brain: id, allowSwarm },
            });
            storage.audit.close(userId, auditId, {
              status: "finished",
              closedAt: ts,
            });
          })();
          options.onChange?.();
          return { brain: normalized, allowSwarm };
        },
      },
    },
  };
  return { handler, list, summary, valid: validBrain };
}
