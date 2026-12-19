/**
 * OB-99: the only Hub file naming Antigravity's sign-in files. Checks existence via lstat
 * and deletes symlink-safely; never opens or reads token contents.
 */
import type { Stats } from "node:fs";
import { lstat, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

const SIGN_IN_FILES = ["antigravity-oauth-token", "acp_token.json"] as const;

export async function antigravityManagedPath(
  profileRoot: string,
  segments: readonly string[],
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: Stats } | undefined> {
  let current = profileRoot;
  let info: Stats | undefined;
  for (const [i, seg] of segments.entries()) {
    current = join(current, seg);
    info = await lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && i === segments.length - 1;
    if (
      !info ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    )
      return undefined;
  }
  return info && (await realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

export const antigravityProfileRoot = (
  dir: string,
): Promise<string | undefined> => realpath(dir).catch(() => undefined);

export async function antigravitySignedIn(home: string): Promise<boolean> {
  const root = await antigravityProfileRoot(home);
  if (!root) return false;
  for (const name of SIGN_IN_FILES) {
    const entry = await antigravityManagedPath(
      root,
      ["antigravity-acp", name],
      "file",
    );
    if (entry && entry.info.size > 0) return true;
  }
  return false;
}

export async function clearAntigravityAuth(home: string): Promise<void> {
  const root = await antigravityProfileRoot(home);
  if (!root) return;
  for (const name of SIGN_IN_FILES) {
    const entry = await antigravityManagedPath(
      root,
      ["antigravity-acp", name],
      "file",
    );
    if (entry) await rm(entry.path, { force: true });
  }
}
