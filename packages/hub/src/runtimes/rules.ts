/**
 * OB-98 (`docs/design/harness-rules-file.md`): every harness brain gets the Hub's rules the
 * way it gets a project's own: a rules file in the folder it starts in, which the harness
 * loads itself. No system prompt, no hidden first-turn message.
 *
 * The folder is `<dataDir>/bots/<botId>/rules/<userId>/`: per bot, because the rules are
 * the bot's, and per user, because a shared bot's rules carry that user's devices and
 * primary bot, which must never reach another user's session. It lives in the Hub's data
 * dir, so no runtime sandbox can write it (it is read-only to them: `RuntimeSandbox.readOnly`),
 * and the Hub rewrites it at every session open as the backstop for one that did.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { RuntimeRefused } from "./types.ts";

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** What the folder holds; anything else in it is removed at every open. */
export const RULES_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

/** A write in flight from a concurrent open: `.AGENTS.md.<uuid>.tmp`. */
const TEMP =
  /^\.(?:AGENTS|CLAUDE)\.md\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
/** A temp file this old is a crashed write, not a concurrent one. */
const STALE_TEMP_MS = 60_000;

export const RULES_HEADER =
  "# BokyBot rules\n\nBokyBot writes this file at the start of every session, and any edit to it is replaced. Change the bot in BokyBot's settings instead.";

/**
 * `<dataDir>/bots/<botId>/rules/<userId>` for normal chats, or
 * `<dataDir>/bots/<botId>/task-rules/<userId>/<taskScope>` when running in a
 * background task thread so concurrent main-chat and task sessions never
 * overwrite each other's AGENTS.md.
 */
export function rulesFolderPath(
  dataDir: string,
  botId: string,
  userId: string,
  taskScope?: string,
): string {
  if (!ID.test(botId)) throw new RuntimeRefused("invalid bot id");
  if (!ID.test(userId)) throw new RuntimeRefused("invalid user id");
  if (taskScope !== undefined && !ID.test(taskScope)) {
    throw new RuntimeRefused("invalid task scope");
  }
  const base = resolve(dataDir);
  return taskScope === undefined
    ? join(base, "bots", botId, "rules", userId)
    : join(base, "bots", botId, "task-rules", userId, taskScope);
}

/** The files' text: AGENTS.md whole, CLAUDE.md an import of it. */
export function rulesFiles(
  rules: string,
): Record<(typeof RULES_FILES)[number], string> {
  const agents = `${RULES_HEADER}\n\n${rules.trim()}\n`;
  return {
    "AGENTS.md": agents,
    // Claude Code reads AGENTS.md itself only when no CLAUDE.md is found up the tree, so
    // the import is what makes it certain; it dedupes the file (checked on 2.1.332).
    "CLAUDE.md": "@AGENTS.md\n",
    // No GEMINI.md (Sol, #565): Antigravity's agy reads both it and AGENTS.md from the cwd
    // (OB-99, from its 1.5.14 binary), so a copy would give it the rules twice.
  };
}

/**
 * Makes (or repairs) one directory under the data dir without following a link: a
 * component that is a symlink or not a directory is removed when `replace` (the Hub alone
 * owns it) and refused otherwise.
 */
async function ensureDir(path: string, replace: boolean) {
  // Sol, #565: two first opens (two chats, or two users of a shared bot) race to make the
  // same folder, so one that exists after a failed `mkdir` is checked again, not refused.
  for (let tries = 0; tries < 3; tries++) {
    const found = await lstat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (found && !found.isSymbolicLink() && found.isDirectory()) return;
    if (found) {
      if (!replace)
        throw new RuntimeRefused("the bot's folder is not a folder");
      // `rm` takes the link itself, never what it points at.
      await rm(path, { recursive: true, force: true });
    }
    try {
      await mkdir(path, { mode: 0o700 });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new RuntimeRefused("the bot's folder kept changing");
}

/**
 * Writes the rules folder for one (bot, user) and returns its path. Symlink-safe (OB-98):
 * no component the Hub makes is followed if it became a link, a file is written to a fresh
 * `O_EXCL | O_NOFOLLOW` temp and renamed over its name (a rename replaces a link, never
 * writes through it), and the folder is checked to really be where it should be.
 */
export async function writeRulesFolder(
  dataDir: string,
  botId: string,
  userId: string,
  rules: string,
  now: () => number = Date.now,
  taskScope?: string,
): Promise<string> {
  const dir = rulesFolderPath(dataDir, botId, userId, taskScope);
  const data = resolve(dataDir);
  const bots = join(data, "bots");
  const bot = join(bots, botId);
  const rootFolder = join(
    bot,
    taskScope === undefined ? "rules" : "task-rules",
  );
  try {
    await mkdir(data, { recursive: true, mode: 0o700 });
    await ensureDir(bots, false);
    await ensureDir(bot, false);
    await ensureDir(rootFolder, true);
    if (taskScope !== undefined) {
      await ensureDir(join(rootFolder, userId), true);
    }
    await ensureDir(dir, true);
    // A link anywhere above (the data dir itself may be one, by the owner's choice) is
    // fine; one inside the bot's folder is not.
    const real = await realpath(dir);
    const expectedReal =
      taskScope === undefined
        ? join(await realpath(data), "bots", botId, "rules", userId)
        : join(
            await realpath(data),
            "bots",
            botId,
            "task-rules",
            userId,
            taskScope,
          );
    if (real !== expectedReal)
      throw new RuntimeRefused("the bot's rules folder moved");
    await chmod(dir, 0o700);
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const s = await lstat(path).catch(() => null);
      if (!s) continue;
      const ours =
        (RULES_FILES as readonly string[]).includes(name) &&
        s.isFile() &&
        !s.isSymbolicLink();
      const inFlight =
        TEMP.test(name) && s.isFile() && now() - s.mtimeMs < STALE_TEMP_MS;
      // A harness's own state, a planted `.claude/settings.json`, a link: all go, so the
      // folder holds only what the Hub wrote.
      if (!ours && !inFlight) await rm(path, { recursive: true, force: true });
    }
    for (const [name, text] of Object.entries(rulesFiles(rules))) {
      const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
      const handle = await open(
        temp,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.writeFile(text);
      } finally {
        await handle.close();
      }
      await rename(temp, join(dir, name));
    }
    return dir;
  } catch (e) {
    if (e instanceof RuntimeRefused) throw e;
    throw new RuntimeRefused("the Hub could not write this bot's rules");
  }
}

/**
 * OB-98: the rules files of every folder above `dir`, which Claude Code would otherwise
 * load too (it walks up to `/`). The data dir may sit in a checkout with its own
 * CLAUDE.md; a bot's rules are the Hub's alone.
 */
export function ancestorRulesFiles(dir: string): string[] {
  const out: string[] = [];
  for (let d = dirname(resolve(dir)); ; d = dirname(d)) {
    const at = (name: string) => (d === "/" ? `/${name}` : `${d}/${name}`);
    out.push(
      at("CLAUDE.md"),
      at("CLAUDE.local.md"),
      at("AGENTS.md"),
      at(".claude/**"),
    );
    if (dirname(d) === d) break;
  }
  return out;
}
