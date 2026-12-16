import { ErrorCode, type HarnessView, RpcError } from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";
import type { RuntimeLoginService } from "./login.ts";
import type { RuntimeManager } from "./manager.ts";

export function runtimeHandler(
  manager: RuntimeManager,
  storage: Pick<Storage, "db" | "users" | "bots" | "audit" | "runtimeSettings">,
  /** DF-47: every harness on this Hub (`scan.ts`). OB-58: `fresh` skips its cache. */
  scan: (options?: { fresh?: boolean }) => Promise<HarnessView[]>,
  now: () => number = Date.now,
  /** DF-48: the guided sign-in; a Hub without one refuses it. */
  login?: RuntimeLoginService,
  /** OB-58: an install or an enable changed what the cached scan would report. */
  invalidate?: () => void,
): ConnectionHandler {
  const owner = (conn: ClientConnection) => {
    const user = storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
  };
  const signIn = (conn: ClientConnection) => {
    owner(conn);
    if (!login)
      throw new RpcError(ErrorCode.Conflict, "sign-in is not available");
    return login;
  };
  return {
    client: {
      methods: {
        "runtime.list": async (conn) => {
          owner(conn);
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
              // DF-49/DF-36: both runtime brains have the owner's switch.
              enabled: storage.runtimeSettings.enabled(runtime.id),
            })),
          };
        },
        "runtime.scan": async (conn, params) => {
          owner(conn);
          // OB-58: "Check again" and default explicit scans ask the CLIs; passive mounts pass `fresh: false`.
          const harnesses = await scan({ fresh: params.fresh ?? true });
          // A sign-in started in another tab, on another device or before a reload.
          const activeLogin = login?.active(conn.identity.userId);
          return { harnesses, ...(activeLogin ? { activeLogin } : {}) };
        },
        "runtime.check": async (conn) => {
          owner(conn);
          await manager.check();
          return { ok: true };
        },
        "runtime.install": (conn, { runtimeId }) => {
          owner(conn);
          try {
            const task = manager.install(runtimeId);
            const id = storage.audit.open({
              userId: conn.identity.userId,
              ts: now(),
              kind: "runtime.install",
              detail: { runtimeId },
            });
            // DF-54: a failed install closes its row as failed, with the manager's reason.
            void task
              .then((outcome) =>
                storage.audit.close(conn.identity.userId, id, {
                  status: outcome.ok ? "finished" : "failed",
                  closedAt: now(),
                  detail: outcome.ok
                    ? { runtimeId, version: outcome.version }
                    : { runtimeId, error: outcome.error },
                }),
              )
              .catch(() => {})
              // OB-58: an installed (or repaired) copy changed what the scan reports.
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
          owner(conn);
          manager.cancel(runtimeId);
          return { ok: true };
        },
        // DF-49: replaces the `BOKY_EXPERIMENTAL_CLAUDE_CODE` gate. The setting and its
        // audit line are written together, so no change goes unrecorded.
        "runtime.enable": (conn, { runtimeId, enabled }) => {
          owner(conn);
          storage.db.transaction(() => {
            storage.runtimeSettings.setEnabled(runtimeId, enabled);
            const ts = now();
            const id = storage.audit.open({
              userId: conn.identity.userId,
              ts,
              kind: "runtime.enable",
              detail: { runtimeId, enabled },
            });
            storage.audit.close(conn.identity.userId, id, {
              status: "finished",
              closedAt: ts,
            });
          })();
          // OB-58: the switch is not in a scan row, but a switch is an install-class change.
          invalidate?.();
          return { ok: true };
        },
        "runtime.login.start": async (
          conn,
          { runtimeId, accountId, replace },
        ) => {
          const attemptId = await signIn(conn).start(
            conn.identity.userId,
            runtimeId,
            accountId,
            replace ? { replace: true } : {},
          );
          return { ok: true, attemptId };
        },
        "runtime.login.submit": (conn, { runtimeId, code, accountId }) => {
          signIn(conn).submit(runtimeId, code, accountId);
          return { ok: true };
        },
        "runtime.login.cancel": (conn, { runtimeId, accountId }) => {
          signIn(conn).cancel(runtimeId, accountId);
          return { ok: true };
        },
        "runtime.login.signOut": async (conn, { runtimeId, accountId }) => {
          await signIn(conn).signOut(runtimeId, accountId);
          return { ok: true };
        },
      },
    },
  };
}
