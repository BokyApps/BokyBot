/** DF-58: account ids are names, never paths. No credential contents pass this seam. */
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BrainAccountId, ManagedRuntimeId } from "@bokybot/protocol";

export function accountDirs(
  dataDir: string,
  runtimeId: string,
  accountId = "default",
) {
  ManagedRuntimeId.parse(runtimeId);
  BrainAccountId.parse(accountId);
  const base = join(dataDir, "runtimes", runtimeId);
  const root =
    accountId === "default" ? base : join(base, "accounts", accountId);
  return { home: join(root, "home"), shellHome: join(root, "shell") };
}

/** Refuse aliases before launching a CLI or deleting anything (INV-07). */
export async function checkedAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  const { home, shellHome } = accountDirs(dataDir, runtimeId, accountId);
  if (accountId === "default") return home;
  const base = resolve(dataDir, "runtimes", runtimeId, "accounts");
  const expected = resolve(home);
  // Checking every component also refuses a parent symlink into another account.
  for (const path of [
    base,
    resolve(base, accountId),
    expected,
    ...(runtimeId === "claude-code" ? [resolve(shellHome)] : []),
  ]) {
    if ((await lstat(path)).isSymbolicLink() || (await realpath(path)) !== path)
      throw new Error("account home is not contained");
  }
  return expected;
}

export async function createAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  const dirs = accountDirs(dataDir, runtimeId, accountId);
  if (accountId === "default")
    throw new Error("default account already exists");
  const base = resolve(dataDir, "runtimes", runtimeId, "accounts");
  await mkdir(base, { recursive: true, mode: 0o700 });
  if ((await realpath(base)) !== base)
    throw new Error("account home is not contained");
  await mkdir(resolve(base, accountId), { mode: 0o700 });
  await mkdir(dirs.home, { mode: 0o700 });
  await mkdir(dirs.shellHome, { mode: 0o700 });
  await checkedAccountHome(dataDir, runtimeId, accountId);
}

/**
 * OB-69d: the account's folders, made when missing. The "pool" account is the Hub's own
 * slot for "let the pool choose"; it has no `runtime.account.add` row, but a Grok brain on
 * the pool still needs a private home for its settings and sessions.
 */
export async function ensureAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  if (accountId === "default")
    return checkedAccountHome(dataDir, runtimeId, accountId);
  try {
    await createAccountHome(dataDir, runtimeId, accountId);
  } catch {
    // Already there, or a component that `checkedAccountHome` refuses below.
  }
  return checkedAccountHome(dataDir, runtimeId, accountId);
}

export async function deleteAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  if (accountId === "default")
    throw new Error("default account cannot be removed");
  const home = await checkedAccountHome(dataDir, runtimeId, accountId);
  // Deliberately leave the parent and shell dir; only the confirmed home is removed.
  await rm(home, { recursive: true });
}
