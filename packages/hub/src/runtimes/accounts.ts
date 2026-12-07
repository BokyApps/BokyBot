/** DF-58: only authenticated owner actions create, sign in or remove an account. */
import { randomUUID } from "node:crypto";
import {
  type BotBrain,
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
  normalizeBrain,
  RpcError,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";
import { createAccountHome, deleteAccountHome } from "./account-home.ts";
import type { RuntimeLoginService } from "./login.ts";

export function runtimeAccountHandler(options: {
  storage: Storage;
  dataDir: string;
  scan(): Promise<HarnessView[]>;
  /** OB-58: an account added, renamed or removed makes the cached scan stale. */
  invalidate?(): void;
  login: RuntimeLoginService;
  /** OB-26: takes a removed account's login out of the pool. */
  unpool?(runtimeId: ManagedRuntimeId, accountId: string): Promise<void>;
  now?: () => number;
}): ConnectionHandler {
  const { storage, login } = options;
  const busy = new Set<ManagedRuntimeId>();
  const previews = new Map<string, string>();
  const owner = (conn: ClientConnection) => {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
  };
  const requireAccount = (runtimeId: ManagedRuntimeId, accountId: string) => {
    if (!storage.runtimeAccounts.get(runtimeId, accountId))
      throw new RpcError(ErrorCode.NotFound, "account not found");
  };
  const exclusive = async <T>(
    runtimeId: ManagedRuntimeId,
    action: () => Promise<T>,
  ) => {
    if (busy.has(runtimeId))
      throw new RpcError(ErrorCode.Conflict, "account change in progress");
    busy.add(runtimeId);
    try {
      return await action();
    } finally {
      busy.delete(runtimeId);
    }
  };
  return {
    client: {
      methods: {
        "runtime.account.list": async (conn, { runtimeId }) => {
          owner(conn);
          return {
            accounts:
              (await options.scan()).find((h) => h.id === runtimeId)
                ?.accounts ?? [],
          };
        },
        "runtime.account.add": async (conn, { runtimeId }) => {
          owner(conn);
          // OB-99: one Antigravity account per Hub and no rotation (the owner's guard):
          // its one slot is `default`, signed in with `runtime.login.start`.
          if (runtimeId === "antigravity")
            throw new RpcError(
              ErrorCode.Conflict,
              "Antigravity allows one account per Hub",
            );
          return exclusive(runtimeId, async () => {
            const harness = (await options.scan()).find(
              (h) => h.id === runtimeId,
            );
            if (!harness || harness.found === "none" || harness.tooOld)
              throw new RpcError(
                ErrorCode.Conflict,
                "runtime is not ready for sign-in",
              );
            if (storage.runtimeAccounts.list(runtimeId).length >= 5)
              throw new RpcError(
                ErrorCode.Conflict,
                "at most 5 accounts per harness",
              );
            const accountId = `a-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
            await createAccountHome(options.dataDir, runtimeId, accountId);
            storage.runtimeAccounts.add(
              runtimeId,
              accountId,
              (options.now ?? Date.now)(),
            );
            // OB-58: the new account is part of the next scan, cached or not.
            options.invalidate?.();
            // A failed/cancelled login leaves the empty account visible for retry or removal.
            await login.start(conn.identity.userId, runtimeId, accountId);
            return { accountId };
          });
        },
        "runtime.account.rename": (conn, { runtimeId, accountId, label }) => {
          owner(conn);
          requireAccount(runtimeId, accountId);
          storage.runtimeAccounts.rename(runtimeId, accountId, label);
          // OB-58: the label is in every scanned row.
          options.invalidate?.();
          return { ok: true };
        },
        "runtime.account.remove": async (
          conn,
          { runtimeId, accountId, confirm },
        ) => {
          owner(conn);
          if (accountId === "default")
            throw new RpcError(
              ErrorCode.Conflict,
              "default account cannot be removed",
            );
          requireAccount(runtimeId, accountId);
          return exclusive(runtimeId, async () => {
            const userId = conn.identity.userId;
            // Match agent/harness/helpers.ts's harnessOf: only a bot's own harness brain
            // (OB-89: none is inherited from a Hub default).
            const affected = () =>
              storage.bots
                .list(userId, { includeArchived: true })
                .filter((b) => {
                  const brain =
                    b.brain && b.brain.kind !== "api"
                      ? normalizeBrain(b.brain)
                      : null;
                  return (
                    brain?.kind === "harness" &&
                    brain.runtimeId === runtimeId &&
                    brain.accountId === accountId
                  );
                });
            const bots = affected().map((b) => ({ id: b.id, name: b.name }));
            const snapshot = (rows: typeof bots) =>
              JSON.stringify(rows.map((b) => b.id).sort());
            const key = `${userId}:${runtimeId}:${accountId}`;
            if (!confirm) {
              previews.set(key, snapshot(bots));
              return { bots, removed: false };
            }
            const unchanged = () => {
              if (previews.get(key) !== snapshot(affected()))
                throw new RpcError(
                  ErrorCode.Conflict,
                  "preview affected bots again before removing",
                );
            };
            unchanged();
            const harness = (await options.scan()).find(
              (h) => h.id === runtimeId,
            );
            const first = harness?.accounts?.find((a) => a.id === "default");
            // OB-89: with no Hub default, a bot whose account goes moves to the runtime's
            // default account when that is ready, and otherwise has no brain ("pick a brain").
            const fallback: BotBrain = first?.ready
              ? { kind: "harness", runtimeId, accountId: "default" }
              : { kind: "api" };
            await login.signOut(runtimeId, accountId);
            // Before the home goes: the pool marker inside it names the proxy credential.
            await options.unpool?.(runtimeId, accountId);
            unchanged();
            await deleteAccountHome(options.dataDir, runtimeId, accountId);
            storage.db.transaction(() => {
              // Re-read after the CLI exits: no bot can keep a removed account reference.
              for (const b of affected()) {
                storage.db
                  .query(
                    "DELETE FROM runtime_sessions WHERE user_id = ? AND runtime_id GLOB ?",
                  )
                  .run(userId, `*:${b.id}`);
                storage.bots.update(userId, b.id, { brain: fallback });
              }
              // OB-88: never swap or clear `approval_brain` when an account is removed;
              // leaving the stale selection makes judging fail closed to a person.
              storage.runtimeAccounts.remove(runtimeId, accountId);
              storage.runtimeSettings.deleteBrainSettings(
                `harness:${runtimeId}:${accountId}`,
              );
            })();
            // OB-58: a removed account is gone from the next scan too.
            options.invalidate?.();
            previews.delete(key);
            return { bots, removed: true };
          });
        },
      },
    },
  };
}
