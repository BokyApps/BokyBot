/**
 * H-89: reading a git worktree's own metadata, without running git.
 *
 * The janitor decides by content, not by name: which card a worktree belongs to comes
 * from the branch it is on (`card/<card id>`), read out of the worktree's own git files.
 * A directory called anything at all is still that card's worktree.
 *
 * Nothing here runs `git`, reads a config, or follows a hook: the janitor reads three
 * files (`HEAD`, the loose ref and `packed-refs`) and stops. A card's worktree is
 * untrusted content (INV-16), so nothing in it may decide anything but which card it
 * belongs to.
 */
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CardId } from "@bokybot/protocol";

/** What the janitor reads out of a worktree. */
export interface WorktreeInfo {
  /** The branch the worktree is on (`card/<card id>`), or "" when it is detached. */
  branch: string;
  /** The card the branch names, when it names one. */
  cardId: CardId | null;
  /** The commit the worktree's HEAD points at, when it is known. */
  head: string | null;
}

const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
/** The branch a card run works on (H-67): `card/<card id>`. */
const CARD_BRANCH = /^card\/(crd_[A-Za-z0-9]{6,64})$/;

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** The git directory of a worktree: `.git` is a file (a linked worktree) or a directory. */
async function gitDirOf(dir: string): Promise<string | null> {
  const dot = join(dir, ".git");
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(dot);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return dot;
  if (!stat.isFile()) return null;
  const text = await readText(dot);
  if (text === null) return null;
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match?.[1]) return null;
  const path = match[1].trim();
  // A relative gitdir is relative to the worktree, never to the process's cwd.
  return resolve(dir, path);
}

/** The commit a ref points at: the loose ref file first, then `packed-refs`. */
async function refCommit(gitDir: string, ref: string): Promise<string | null> {
  const loose = await readText(join(gitDir, ref));
  const fromLoose = loose?.trim() ?? "";
  if (SHA.test(fromLoose)) return fromLoose;
  const packed = await readText(join(gitDir, "packed-refs"));
  if (packed === null) return null;
  for (const line of packed.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("^")) {
      continue;
    }
    const [sha, name] = trimmed.split(" ");
    if (name === ref && sha && SHA.test(sha)) return sha;
  }
  return null;
}

/**
 * Reads one directory as a worktree. Null when it isn't one: no `.git`, no `HEAD`, or a
 * `.git` that points nowhere. The janitor leaves such a directory alone.
 */
export async function readWorktree(dir: string): Promise<WorktreeInfo | null> {
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(dir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  const gitDir = await gitDirOf(dir);
  if (gitDir === null) return null;
  const head = await readText(join(gitDir, "HEAD"));
  if (head === null) return null;
  const line = head.trim();
  if (line.startsWith("ref:")) {
    const ref = line.slice(4).trim();
    const branch = ref.startsWith("refs/heads/")
      ? ref.slice("refs/heads/".length)
      : "";
    const card = CARD_BRANCH.exec(branch);
    const cardId = card?.[1];
    return {
      branch,
      cardId: cardId ? (cardId as CardId) : null,
      head: await refCommit(gitDir, ref),
    };
  }
  if (SHA.test(line)) {
    // A detached HEAD: a commit, but no branch, so no card.
    return { branch: "", cardId: null, head: line };
  }
  return null;
}
