/** DF-58: each user lists, adds, renames, and removes their own runtime accounts, never another's. */
import { randomUUID } from "node:crypto";
import {
  type BotBrain,
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
  normalizeBrain,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";
import {
  assertEnabledUser,
  assertOwnsAccount,
  harnessesForUser,
  isEnabledHubOwner,
} from "./account-access.ts";
import { createAccountHome, deleteAccountHome } from "./account-home.ts";
import {
  type AccountIsolation,
  ISOLATION_UNAVAILABLE,
} from "./account-isolation.ts";
import type { RuntimeLoginService } from "./login.ts";

export const MAX_ACCOUNTS_PER_USER = 5;

export function runtimeAccountHandler(options: {
  storage: Storage;
  dataDir: string;
  scan(): Promise<HarnessView[]>;
  invalidate?(): void;
  login: RuntimeLoginService;
  isolation?: Pick<AccountIsolation, "available">;
  now?: () => number;
}): ConnectionHandler {
  const { storage, login } = options;
  const busy = new Set<string>();
  const previews = new Map<string, string>();
  const requireAccount = (
    userId: UserId,
    runtimeId: ManagedRuntimeId,
    accountId: string,
  ) => {
    assertOwnsAccount(storage, userId, runtimeId, accountId);
    if (!storage.runtimeAccounts.get(runtimeId, accountId))
      throw new RpcError(ErrorCode.NotFound, "account not found");
  };
  const exclusive = async <T>(
    userId: UserId,
    runtimeId: ManagedRuntimeId,
    action: () => Promise<T>,
  ) => {
    const key = `${userId}:${runtimeId}`;
    if (busy.has(key))
      throw new RpcError(ErrorCode.Conflict, "account change in progress");
    busy.add(key);
    try {
      return await action();
    } finally {
      busy.delete(key);
    }
  };
  return {
    client: {
      methods: {
        "runtime.account.list": async (conn, { runtimeId }) => {
          const userId = conn.identity.userId;
          assertEnabledUser(storage, userId);
          const mine = harnessesForUser(storage, userId, await options.scan());
          return {
            accounts: mine.find((h) => h.id === runtimeId)?.accounts ?? [],
          };
        },
        "runtime.account.add": async (conn, { runtimeId }) => {
          const userId = conn.identity.userId;
          assertEnabledUser(storage, userId);
          const hubOwner = isEnabledHubOwner(storage, userId);
          // Turning a harness on for the Hub stays the Hub owner's decision.
          if (!hubOwner && !storage.runtimeSettings.enabled(runtimeId))
            throw new RpcError(
              ErrorCode.Conflict,
              "this harness is off on this Hub; ask the Hub owner to turn it on",
            );
          if (!hubOwner && options.isolation?.available() === false)
            throw new RpcError(ErrorCode.Conflict, ISOLATION_UNAVAILABLE);
          if (login.hasActive())
            throw new RpcError(
              ErrorCode.Conflict,
              "a sign-in is already running",
            );
          return exclusive(userId, runtimeId, async () => {
            const harness = (await options.scan()).find(
              (h) => h.id === runtimeId,
            );
            if (!harness || harness.found === "none" || harness.tooOld)
              throw new RpcError(
                ErrorCode.Conflict,
                "runtime is not ready for sign-in",
              );
            const mine = storage.runtimeAccounts.listForUser(
              runtimeId,
              userId,
              hubOwner,
            );
            if (mine.length >= MAX_ACCOUNTS_PER_USER)
              throw new RpcError(
                ErrorCode.Conflict,
                `at most ${MAX_ACCOUNTS_PER_USER} accounts per harness`,
              );
            const accountId = `a-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
            await login.start(userId, runtimeId, accountId, {
              createAccount: async () => {
                await createAccountHome(options.dataDir, runtimeId, accountId);
                storage.runtimeAccounts.add(
                  runtimeId,
                  accountId,
                  (options.now ?? Date.now)(),
                  userId,
                );
                options.invalidate?.();
              },
            });
            return { accountId };
          });
        },
        "runtime.account.rename": (conn, { runtimeId, accountId, label }) => {
          requireAccount(conn.identity.userId, runtimeId, accountId);
          storage.runtimeAccounts.rename(runtimeId, accountId, label);
          options.invalidate?.();
          return { ok: true };
        },
        "runtime.account.remove": async (
          conn,
          { runtimeId, accountId, confirm },
        ) => {
          const userId = conn.identity.userId;
          assertEnabledUser(storage, userId);
          const hubOwner = isEnabledHubOwner(storage, userId);
          if (accountId === "default")
            throw new RpcError(
              ErrorCode.Conflict,
              "default account cannot be removed",
            );
          requireAccount(userId, runtimeId, accountId);
          return exclusive(userId, runtimeId, async () => {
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
            // Only the Hub owner's bots may fall back to `default`: it is their account.
            const first = (await options.scan())
              .find((h) => h.id === runtimeId)
              ?.accounts?.find((a) => a.id === "default");
            const fallback: BotBrain =
              hubOwner && first?.ready
                ? { kind: "harness", runtimeId, accountId: "default" }
                : { kind: "api" };
            // Where a member's CLI can't start, deleting the home below is the sign-out.
            if (hubOwner || options.isolation?.available() !== false)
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
