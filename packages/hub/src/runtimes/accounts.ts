/** DF-58: owner-only RPCs to list, add, rename, and remove runtime accounts. */
import { randomUUID } from "node:crypto";
import {
  type BotBrain,
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
  normalizeBrain,
  RpcError,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";
import { createAccountHome, deleteAccountHome } from "./account-home.ts";
import type { RuntimeLoginService } from "./login.ts";
import { assertOwner } from "./stdio-rpc.ts";

export function runtimeAccountHandler(options: {
  storage: Storage;
  dataDir: string;
  scan(): Promise<HarnessView[]>;
  invalidate?(): void;
  login: RuntimeLoginService;
  now?: () => number;
}): ConnectionHandler {
  const { storage, login } = options;
  const busy = new Set<ManagedRuntimeId>();
  const previews = new Map<string, string>();
  const owner = (userId: string) =>
    assertOwner(storage.users, userId, RpcError, ErrorCode.Forbidden);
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
          owner(conn.identity.userId);
          return {
            accounts:
              (await options.scan()).find((h) => h.id === runtimeId)
                ?.accounts ?? [],
          };
        },
        "runtime.account.add": async (conn, { runtimeId }) => {
          owner(conn.identity.userId);
          // OB-99: single Antigravity account per Hub (`default` only).
          if (runtimeId === "antigravity")
            throw new RpcError(
              ErrorCode.Conflict,
              "Antigravity allows one account per Hub",
            );
          if (login.hasActive())
            throw new RpcError(
              ErrorCode.Conflict,
              "a sign-in is already running",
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
            await login.start(conn.identity.userId, runtimeId, accountId, {
              createAccount: async () => {
                await createAccountHome(options.dataDir, runtimeId, accountId);
                storage.runtimeAccounts.add(
                  runtimeId,
                  accountId,
                  (options.now ?? Date.now)(),
                );
                options.invalidate?.();
              },
            });
            return { accountId };
          });
        },
        "runtime.account.rename": (conn, { runtimeId, accountId, label }) => {
          owner(conn.identity.userId);
          requireAccount(runtimeId, accountId);
          storage.runtimeAccounts.rename(runtimeId, accountId, label);
          options.invalidate?.();
          return { ok: true };
        },
        "runtime.account.remove": async (
          conn,
          { runtimeId, accountId, confirm },
        ) => {
          const userId = conn.identity.userId;
          owner(userId);
          if (accountId === "default")
            throw new RpcError(
              ErrorCode.Conflict,
              "default account cannot be removed",
            );
          requireAccount(runtimeId, accountId);
          return exclusive(runtimeId, async () => {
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
            const first = (await options.scan())
              .find((h) => h.id === runtimeId)
              ?.accounts?.find((a) => a.id === "default");
            const fallback: BotBrain = first?.ready
              ? { kind: "harness", runtimeId, accountId: "default" }
              : { kind: "api" };
            await login.signOut(runtimeId, accountId);
            unchanged();
            await deleteAccountHome(options.dataDir, runtimeId, accountId);
            storage.db.transaction(() => {
              for (const b of affected()) {
                storage.db
                  .query(
                    "DELETE FROM runtime_sessions WHERE user_id = ? AND runtime_id GLOB ?",
                  )
                  .run(userId, `*:${b.id}`);
                storage.bots.update(userId, b.id, { brain: fallback });
              }
              // OB-88: keep approval_brain untouched so judging fails closed to a person.
              storage.runtimeAccounts.remove(runtimeId, accountId);
              storage.runtimeSettings.deleteBrainSettings(
                `harness:${runtimeId}:${accountId}`,
              );
            })();
            options.invalidate?.();
            previews.delete(key);
            return { bots, removed: true };
          });
        },
      },
    },
  };
}
