/** OB-98: symlink-safe per-(bot, user[, taskScope]) rules folder (`AGENTS.md` + `CLAUDE.md`). */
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
export const RULES_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const TEMP =
  /^\.(?:AGENTS|CLAUDE)\.md\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const STALE_TEMP_MS = 60_000;

export const RULES_HEADER =
  "# BokyBot rules\n\nBokyBot writes this file at the start of every session, and any edit to it is replaced. Change the bot in BokyBot's settings instead.";

export function rulesFolderPath(
  dataDir: string,
  botId: string,
  userId: string,
  taskScope?: string,
): string {
  if (!ID.test(botId)) throw new RuntimeRefused("invalid bot id");
  if (!ID.test(userId)) throw new RuntimeRefused("invalid user id");
  if (taskScope !== undefined && !ID.test(taskScope))
    throw new RuntimeRefused("invalid task scope");
  const base = resolve(dataDir);
  return taskScope === undefined
    ? join(base, "bots", botId, "rules", userId)
    : join(base, "bots", botId, "task-rules", userId, taskScope);
}

/** AGENTS.md whole; CLAUDE.md imports it (no GEMINI.md: agy loads both, #565). */
export const rulesFiles = (
  rules: string,
): Record<(typeof RULES_FILES)[number], string> => ({
  "AGENTS.md": `${RULES_HEADER}\n\n${rules.trim()}\n`,
  "CLAUDE.md": "@AGENTS.md\n",
});

async function ensureDir(path: string, replace: boolean) {
  for (let tries = 0; tries < 3; tries++) {
    const found = await lstat(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (found && !found.isSymbolicLink() && found.isDirectory()) return;
    if (found) {
      if (!replace)
        throw new RuntimeRefused("the bot's folder is not a folder");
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
    if (taskScope !== undefined)
      await ensureDir(join(rootFolder, userId), true);
    await ensureDir(dir, true);
    const real = await realpath(dir);
    const realData = await realpath(data);
    const expectedReal =
      taskScope === undefined
        ? join(realData, "bots", botId, "rules", userId)
        : join(realData, "bots", botId, "task-rules", userId, taskScope);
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
