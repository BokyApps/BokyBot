import {
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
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
import type { RuntimeLoginService } from "./login.ts";
import type { RuntimeManager } from "./manager.ts";
import { assertOwner } from "./stdio-rpc.ts";

export function runtimeHandler(
  manager: RuntimeManager,
  storage: Pick<
    Storage,
    "db" | "users" | "bots" | "audit" | "runtimeSettings" | "runtimeAccounts"
  >,
  scan: (options?: { fresh?: boolean }) => Promise<HarnessView[]>,
  now: () => number = Date.now,
  login?: RuntimeLoginService,
  invalidate?: () => void,
): ConnectionHandler {
  const owner = (userId: string) =>
    assertOwner(storage.users, userId, RpcError, ErrorCode.Forbidden);
  /** Each user drives sign-in for their own accounts only. */
  const signIn = (
    userId: UserId,
    runtimeId: ManagedRuntimeId,
    accountId = "default",
  ) => {
    assertOwnsAccount(storage, userId, runtimeId, accountId);
    if (!login)
      throw new RpcError(ErrorCode.Conflict, "sign-in is not available");
    return login;
  };
  return {
    client: {
      methods: {
        "runtime.list": async (conn) => {
          assertEnabledUser(storage, conn.identity.userId);
          const bots = storage.bots.list(conn.identity.userId, {
            includeArchived: true,
          });
          return {
            runtimes: (await manager.list()).map((runtime) => ({
              ...runtime,
              bots: bots
                .filter(
                  (b) =>
                    b.brain?.kind === "harness" &&
                    b.brain.runtimeId === runtime.id,
                )
                .slice(0, 256)
                .map((b) => ({ id: b.id, name: b.name })),
              enabled: storage.runtimeSettings.enabled(runtime.id),
            })),
          };
        },
        "runtime.scan": async (conn, params) => {
          const userId = conn.identity.userId;
          assertEnabledUser(storage, userId);
          const harnesses = harnessesForUser(
            storage,
            userId,
            await scan({ fresh: params.fresh ?? true }),
          );
          const activeLogin = login?.active(conn.identity.userId);
          return { harnesses, ...(activeLogin ? { activeLogin } : {}) };
        },
        "runtime.check": async (conn) => {
          owner(conn.identity.userId);
          await manager.check();
          return { ok: true };
        },
        "runtime.install": (conn, { runtimeId }) => {
          const userId = conn.identity.userId;
          owner(userId);
          try {
            const task = manager.install(runtimeId);
            const id = storage.audit.open({
              userId,
              ts: now(),
              kind: "runtime.install",
              detail: { runtimeId },
            });
            void task
              .then((outcome) =>
                storage.audit.close(userId, id, {
                  status: outcome.ok ? "finished" : "failed",
                  closedAt: now(),
                  detail: outcome.ok
                    ? { runtimeId, version: outcome.version }
                    : { runtimeId, error: outcome.error },
                }),
              )
              .catch(() => {})
              .finally(() => invalidate?.());
          } catch {
            throw new RpcError(
              ErrorCode.Conflict,
              "runtime installation is already in progress",
            );
          }
          return { ok: true };
        },
        "runtime.cancel": (conn, { runtimeId }) => {
          owner(conn.identity.userId);
          manager.cancel(runtimeId);
          return { ok: true };
        },
        "runtime.enable": (conn, { runtimeId, enabled }) => {
          const userId = conn.identity.userId;
          owner(userId);
          storage.db.transaction(() => {
            storage.runtimeSettings.setEnabled(runtimeId, enabled);
            const ts = now();
            const id = storage.audit.open({
              userId,
              ts,
              kind: "runtime.enable",
              detail: { runtimeId, enabled },
            });
            storage.audit.close(userId, id, {
              status: "finished",
              closedAt: ts,
            });
          })();
          invalidate?.();
          return { ok: true };
        },
        "runtime.login.start": async (
          conn,
          { runtimeId, accountId, replace },
        ) => {
          const userId = conn.identity.userId;
          const service = signIn(userId, runtimeId, accountId);
          if (
            !isEnabledHubOwner(storage, userId) &&
            !storage.runtimeSettings.enabled(runtimeId)
          )
            throw new RpcError(
              ErrorCode.Conflict,
              "this harness is off on this Hub; ask the Hub owner to turn it on",
            );
          const attemptId = await service.start(
            userId,
            runtimeId,
            accountId,
            replace ? { replace: true } : {},
          );
          return { ok: true, attemptId };
        },
        "runtime.login.submit": (conn, { runtimeId, code, accountId }) => {
          const userId = conn.identity.userId;
          signIn(userId, runtimeId, accountId).submit(
            runtimeId,
            code,
            accountId ?? "default",
            userId,
          );
          return { ok: true };
        },
        "runtime.login.cancel": (conn, { runtimeId, accountId }) => {
          const userId = conn.identity.userId;
          signIn(userId, runtimeId, accountId).cancel(
            runtimeId,
            accountId ?? "default",
            userId,
          );
          return { ok: true };
        },
        "runtime.login.signOut": async (conn, { runtimeId, accountId }) => {
          await signIn(conn.identity.userId, runtimeId, accountId).signOut(
            runtimeId,
            accountId,
          );
          return { ok: true };
        },
      },
    },
  };
}
