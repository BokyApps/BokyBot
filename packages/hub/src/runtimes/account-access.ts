/** Who may see and use which harness account. Every surface asks here, so none can drift. */
import {
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";

export type AccountAccessStorage = Pick<Storage, "users" | "runtimeAccounts">;

export function isEnabledHubOwner(
  storage: Pick<Storage, "users">,
  userId: UserId,
): boolean {
  const user = storage.users.get(userId);
  return user?.role === "owner" && !user.disabled;
}

export function assertEnabledUser(
  storage: Pick<Storage, "users">,
  userId: UserId,
): void {
  const user = storage.users.get(userId);
  if (!user || user.disabled)
    throw new RpcError(ErrorCode.Forbidden, "not allowed");
}

/** True only for the user who owns the account; the Hub owner has no way into a member's. */
export function ownsAccount(
  storage: AccountAccessStorage,
  userId: UserId,
  runtimeId: ManagedRuntimeId,
  accountId: string,
): boolean {
  const user = storage.users.get(userId);
  if (!user || user.disabled) return false;
  const hubOwner = user.role === "owner";
  // The `default` row is only written by the first scan, and is always the Hub owner's.
  if (accountId === "default") return hubOwner;
  return (
    storage.runtimeAccounts.getForUser(
      runtimeId,
      accountId,
      userId,
      hubOwner,
    ) !== undefined
  );
}

/** An account of the Hub owner's, whoever asks: for Hub-wide work such as approvals and usage. */
export function isHubOwnersAccount(
  storage: AccountAccessStorage,
  runtimeId: ManagedRuntimeId,
  accountId: string,
): boolean {
  if (accountId === "default") return true;
  const account = storage.runtimeAccounts.get(runtimeId, accountId);
  if (!account) return false;
  return (
    account.ownerUserId === null ||
    storage.users.get(account.ownerUserId)?.role === "owner"
  );
}

/** Refuses with the same error for another user's account and one that doesn't exist. */
export function assertOwnsAccount(
  storage: AccountAccessStorage,
  userId: UserId,
  runtimeId: ManagedRuntimeId,
  accountId: string,
): void {
  assertEnabledUser(storage, userId);
  if (ownsAccount(storage, userId, runtimeId, accountId)) return;
  if (accountId === "default")
    throw new RpcError(ErrorCode.Forbidden, "not allowed");
  throw new RpcError(ErrorCode.NotFound, "account not found");
}

/** The scan as one user may see it: nobody else's accounts, emails, or sign-in state. */
export function harnessesForUser(
  storage: AccountAccessStorage,
  userId: UserId,
  rows: readonly HarnessView[],
): HarnessView[] {
  const hubOwner = isEnabledHubOwner(storage, userId);
  return rows.map((row) => {
    const owned = row.accounts?.filter((a) =>
      ownsAccount(storage, userId, row.id as ManagedRuntimeId, a.id),
    );
    if (hubOwner) return owned ? { ...row, accounts: owned } : row;
    // The row's own sign-in state and path describe the Hub owner's `default` account.
    const { account: _account, path: _path, mode: _mode, ...install } = row;
    return { ...install, signIn: "unknown", accounts: owned ?? [] };
  });
}
