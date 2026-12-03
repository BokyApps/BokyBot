/**
 * OB-69d: the pool's Settings surface. `runtime.pool.list` names a runtime's pooled
 * accounts for the Brains card and the capability Account select; `runtime.pool.move`
 * is the owner's "Move to the pool" for a direct Grok login. Both are owner only; the
 * list never carries a credential, a key or an endpoint, and the move only names an
 * account the Hub already has.
 */
import { ErrorCode, type PoolMoveResult, RpcError } from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Storage } from "../storage/index.ts";
import type { CliProxyManagement } from "./cliproxy/management.ts";
import {
  POOLABLE,
  type PoolableRuntime,
  pooledAccountsFor,
} from "./cliproxy/pool.ts";

const poolable = (id: string): id is PoolableRuntime =>
  POOLABLE.some((r) => r === id);

export function runtimePoolHandler(options: {
  storage: Pick<Storage, "users" | "runtimeAccounts">;
  dataDir: string;
  /** The live management client, or null while the proxy is off. */
  management(): Pick<CliProxyManagement, "credentials"> | null;
  move(runtimeId: PoolableRuntime, accountId: string): Promise<PoolMoveResult>;
  /** Tests build the list with an injected client this way; production uses `management`. */
  accounts?(runtimeId: PoolableRuntime): string[];
}): ConnectionHandler {
  const owner = (conn: ClientConnection) => {
    const user = options.storage.users.get(conn.identity.userId);
    if (user?.role !== "owner" || user.disabled)
      throw new RpcError(ErrorCode.Forbidden, "not allowed");
  };
  const accounts = (runtimeId: PoolableRuntime) => {
    if (options.accounts) return options.accounts(runtimeId);
    options.storage.runtimeAccounts.ensureDefault(runtimeId, Date.now());
    return options.storage.runtimeAccounts.list(runtimeId).map((a) => a.id);
  };
  return {
    client: {
      methods: {
        "runtime.pool.list": async (conn, { runtimeId }) => {
          owner(conn);
          if (!poolable(runtimeId)) return { accounts: [] };
          const management = options.management();
          if (!management) return { accounts: [] };
          return {
            accounts: await pooledAccountsFor({
              dataDir: options.dataDir,
              runtimeId,
              accounts: () => accounts(runtimeId),
              credentials: () => management.credentials(),
            }),
          };
        },
        "runtime.pool.move": async (conn, { runtimeId, accountId }) => {
          owner(conn);
          if (!poolable(runtimeId))
            throw new RpcError(ErrorCode.NotFound, "account not found");
          if (!options.storage.runtimeAccounts.get(runtimeId, accountId))
            throw new RpcError(ErrorCode.NotFound, "account not found");
          return options.move(runtimeId, accountId);
        },
      },
    },
  };
}
