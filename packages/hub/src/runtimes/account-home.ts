/** DF-58: symlink-safe per-account home directory management (INV-07). */
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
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

export async function checkedAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  const { home, shellHome } = accountDirs(dataDir, runtimeId, accountId);
  if (accountId === "default") return home;
  const base = resolve(dataDir, "runtimes", runtimeId, "accounts");
  const expected = resolve(home);
  for (const p of [
    base,
    resolve(base, accountId),
    expected,
    ...(runtimeId === "claude-code" ? [resolve(shellHome)] : []),
  ]) {
    if ((await lstat(p)).isSymbolicLink() || (await realpath(p)) !== p)
      throw new Error("account home is not contained");
  }
  await dropEscapingLinks(expected);
  return expected;
}

/**
 * The Hub resets a few settings folders inside an account home. A CLI could have swapped one for a
 * link to someone else's files, so any that lead out of the home are unlinked before it does.
 */
async function dropEscapingLinks(home: string) {
  for (const entry of await readdir(home, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const path = join(home, entry.name);
    const target = await realpath(path).catch(() => null);
    if (!target?.startsWith(`${home}${sep}`)) await rm(path, { force: true });
  }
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

export async function ensureAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  if (accountId !== "default")
    await createAccountHome(dataDir, runtimeId, accountId).catch(() => {});
  return checkedAccountHome(dataDir, runtimeId, accountId);
}

export async function deleteAccountHome(
  dataDir: string,
  runtimeId: string,
  accountId: string,
) {
  if (accountId === "default")
    throw new Error("default account cannot be removed");
  await rm(await checkedAccountHome(dataDir, runtimeId, accountId), {
    recursive: true,
  });
}
