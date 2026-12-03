/**
 * OB-99: the only place the Hub names Antigravity's own credential files, and it never
 * opens them. The Hub checks that a sign-in file *exists* (lstat, symlink-safe) to show
 * "signed in", and deletes it on sign-out; reading the token, refreshing it or calling any
 * Google endpoint with it is what got T3 Code told its users' accounts could be flagged
 * (docs/design/antigravity-brain.md). `tests/security/antigravity.test.ts` fails if any
 * Antigravity source reads these files or talks to Google itself.
 */
import type { Stats } from "node:fs";
import { lstat, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

/** Where `agy acp --login` keeps its sign-in under `--app-data-dir antigravity-acp`. */
const SIGN_IN_FILES = ["antigravity-oauth-token", "acp_token.json"] as const;

/**
 * Proves a native Antigravity entry is at its literal path beneath `profileRoot`: every
 * component exists with the expected type and none is a symlink, so a link planted in the
 * account home can't point the Hub at a file outside it.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: readonly string[],
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: Stats } | undefined> {
  let current = profileRoot;
  let info: Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    info = await lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

export const antigravityProfileRoot = (
  profileDirectory: string,
): Promise<string | undefined> =>
  realpath(profileDirectory).catch(() => undefined);

/**
 * True when the account home holds a non-empty, non-symlinked sign-in file. Existence only:
 * the file is never opened (DF-58's "status comes from the CLI, never from reading its
 * credential files" — agy has no status command, so presence is the most it may know).
 */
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

/** Sign-out: deletes the sign-in files symlink-safely, never following a planted link. */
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
