/**
 * OB-11: xAI's Grok CLI as a bot's brain, over ACP (`grok agent stdio`, `acp.ts`).
 *
 * - **Accounts** are DF-58's: each has its own home (`accountDirs`), where Grok keeps its
 *   sign-in and sessions (`$HOME/.grok`); the owner signs in with `grok login --device-auth`
 *   relayed like Codex's (`login.ts`). The user's own `~/.grok` is never read.
 * - **Every tool asks** (INV-11/INV-20). Out of the box Grok runs commands it judges safe
 *   without asking (measured live: `touch` ran unasked). The account home's
 *   `.claude/settings.json`, which Grok reads for permissions, is rewritten before every
 *   session to ask for every shell command, edit, write, fetch and MCP call, so each one
 *   reaches `SessionSpec.approve` with its arguments. A project folder's own allow rules
 *   don't override that ask (measured live), and the session is in bubblewrap all the same.
 * - **Owner only**, under the owner's switch, like Codex and Claude Code (DF-35/36): a
 *   subscription login serves only the Hub owner's own unshared bots.
 *
 * - **Rules** (OB-98): Grok loads a folder's AGENTS.md (and CLAUDE.md) only once that
 *   folder is trusted (measured on 1.0.92, ACP too), so the account's
 *   `.grok/trusted_folders.toml` is rewritten before every session to trust exactly the
 *   Hub's rules folders: read-only, Hub-written, nothing in them runs. A trust the agent
 *   gave its own workspace does not survive the next session.
 *
 * Grok's own tools come with it: X search, image and video generation (OB-11, Sarel
 * 2026-10-31). It has no speech tools.
 */
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BotId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { accountDirs, ensureAccountHome } from "./account-home.ts";
import { type AcpRuntimeOptions, acpRuntime } from "./acp.ts";
import { harnessEnv, run } from "./scan.ts";
import {
  type RuntimeAdapter,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

/** Tools search and approval runs must never get: everything that writes, reads or runs a command. */
export const GROK_ACTING_TOOLS = [
  "run_terminal_cmd",
  "run_terminal_command",
  "write",
  "search_replace",
  "read_file",
  "list_dir",
  "grep",
  "web_fetch",
  "task",
  "spawn_subagent",
  "Agent",
  "image_gen",
  "image_edit",
  "GenerateImage",
  "GenerateVideo",
  "image_to_video",
  "reference_to_video",
  "create_goal",
  "update_goal",
  "monitor",
  "scheduler_create",
  "scheduler_update",
  "scheduler_delete",
  "scheduler_list",
].join(",");

/** What Grok must ask about: everything that changes or reaches outside the sandbox. */
export const GROK_ASK_ALL = {
  permissions: { ask: ["Bash", "Edit", "Write", "WebFetch", "MCPTool"] },
} as const;

/**
 * OB-73: what the owner sees when Grok answers 402. The CLI's own text names the API, the
 * plan and two URLs, so it is never echoed; this one fixed sentence replaces it everywhere.
 */
export const GROK_NO_CREDITS =
  "Your Grok account has no credits or subscription for Grok Build. Check it at grok.com.";

/** The 402 both Grok shapes print: its nested `http_status` and the API's status line. */
const OUT_OF_CREDITS = [
  /"http_status"\s*:\s*"?402"?(?!\d)/,
  /\bstatus 402\b/i,
  /\b402 Payment Required\b/i,
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * OB-73: whether any part of a Grok CLI failure says the account is out of credits. It reads
 * the JSON the CLI prints (`{"type":"error","message":"…"}` whose message is itself JSON with
 * an `http_status`) and an ACP error's message/data, one nested JSON level at a time. It only
 * answers yes or no: the far-end text never leaves this function, so it can't reach a chat, a
 * log line or an error message (INV-01).
 */
export function grokOutOfCredits(...values: unknown[]): boolean {
  const says = (value: unknown, depth: number): boolean => {
    if (depth > 6) return false;
    if (typeof value === "string") {
      if (OUT_OF_CREDITS.some((pattern) => pattern.test(value))) return true;
      const nested = parsedJson(value.trim());
      return nested !== undefined && says(nested, depth + 1);
    }
    if (Array.isArray(value))
      return value.some((item) => says(item, depth + 1));
    if (!isRecord(value)) return false;
    if (value.http_status === 402 || value.http_status === "402") return true;
    return Object.values(value).some((item) => says(item, depth + 1));
  };
  for (const value of values) {
    if (typeof value !== "string") {
      if (says(value, 0)) return true;
      continue;
    }
    // A print-mode answer is one JSON object; warnings may precede it, one per line.
    if (says(value, 0)) return true;
    for (const line of value.split("\n")) {
      if (says(parsedJson(line.trim()) ?? line, 0)) return true;
    }
  }
  return false;
}

export interface GrokRuntimeOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Where Grok is on this machine (the runtime manager's `detect("grok")`). */
  detect(): Promise<RuntimeInstall>;
  accountExists?(accountId: string): boolean;
  /** The owner's switch (DF-49). */
  enabled(): boolean;
  /** The Hub owner's own bot, shared with nobody (DF-35). */
  ownerOnly(botId: BotId): boolean;
  logger: Pick<Logger, "warn">;
  /** Runs `grok models`; tests inject it. */
  listModels?: typeof run;
  /** Tests inject the agent and bubblewrap. */
  acp?: Pick<AcpRuntimeOptions, "spawn" | "bwrap" | "setupMs">;
}

/** `grok models`' list: `  * grok-4.7 (default)` and `  - grok-4.6` lines, ids only. */
export function parseGrokModels(stdout: string): RuntimeModel[] {
  const models: RuntimeModel[] = [];
  for (const line of stdout.split("\n").slice(0, 200)) {
    const id =
      /^\s*[*-]\s+([a-z0-9][a-z0-9._-]{0,63})(?:\s+\(default\))?\s*$/.exec(
        line,
      )?.[1];
    if (id) models.push({ id, reasoning: [] });
  }
  return models;
}

/** The trust file's text, or "" for none, a link, a non-file or one past 1 MiB. */
async function readTrustFile(path: string): Promise<string> {
  // O_NONBLOCK: the account home is writable from inside Grok's sandbox, so a
  // named pipe planted here would otherwise hang every later session open
  // (Sol, #565). The descriptor is then checked to be a regular file.
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return "";
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.size > 1024 * 1024) return "";
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The trust file's blocks (its preamble, then one per `[table]`) other than a
 * `[folders."<path>"]` for one of `ours`, verbatim and in order.
 */
export function keptTrustBlocks(
  text: string,
  ours: ReadonlySet<string>,
): string[] {
  const blocks: string[][] = [[]];
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) blocks.push([line]);
    else blocks.at(-1)?.push(line);
  }
  return blocks
    .filter((lines) => {
      const head = /^\s*\[folders\.("(?:[^"\\]|\\.)*")\]\s*$/.exec(
        lines[0] ?? "",
      );
      if (!head?.[1]) return true;
      try {
        return !ours.has(JSON.parse(head[1]) as string);
      } catch {
        return true;
      }
    })
    .map((lines) => `${lines.join("\n").trim()}\n`)
    .filter((block) => block.trim() !== "");
}

/**
 * OB-98: `<home>/.grok/trusted_folders.toml`, trusting every Hub rules folder on disk (so
 * a concurrent session's trust is never dropped) and `current`, and nothing else. Written
 * to a temp and renamed, so a link the agent left there is replaced, not followed.
 */
export async function trustRulesFolders(
  home: string,
  dataDir: string,
  current: string,
  now: () => number = Date.now,
): Promise<void> {
  const folders = new Set<string>([resolve(current)]);
  const bots = join(resolve(dataDir), "bots");
  const dirs = async (path: string) =>
    (await readdir(path, { withFileTypes: true }).catch(() => []))
      .filter((d) => d.isDirectory() && /^[A-Za-z0-9_-]{1,64}$/.test(d.name))
      .map((d) => d.name);
  for (const bot of await dirs(bots))
    for (const user of await dirs(join(bots, bot, "rules")))
      folders.add(join(bots, bot, "rules", user));
  // Grok may key a folder by its real path: a data dir behind a link is trusted both ways.
  for (const f of [...folders]) {
    const real = await realpath(f).catch(() => f);
    folders.add(real);
  }
  const grok = join(home, ".grok");
  const found = await lstat(grok).catch(() => null);
  // Grok's own state folder; a link there would carry the write somewhere else.
  if (found && (found.isSymbolicLink() || !found.isDirectory()))
    await rm(grok, { recursive: true, force: true });
  await mkdir(grok, { recursive: true, mode: 0o700 });
  const at = Math.floor(now() / 1000);
  // Sol, #565: the owner's (and Grok's own) other trust decisions stay as they were; only
  // the Hub's rules folders are (re)written.
  const kept = keptTrustBlocks(
    await readTrustFile(join(grok, "trusted_folders.toml")),
    folders,
  );
  const toml = [
    ...kept,
    ...[...folders]
      .sort()
      .map(
        (f) =>
          `[folders.${JSON.stringify(f)}]\ntrusted = true\ndecided_at = ${at}\n`,
      ),
  ].join("\n");
  const temp = join(grok, `.trusted_folders.${randomUUID()}.tmp`);
  await writeFile(temp, toml, { mode: 0o600, flag: "wx" });
  await rename(temp, join(grok, "trusted_folders.toml"));
}

export function grokRuntime(options: GrokRuntimeOptions): RuntimeAdapter {
  /** The account's own home and login: Grok signs in for itself (`$HOME/.grok`). */
  const envFor = (accountId: string): Record<string, string> =>
    harnessEnv(options.dataDir, options.env, "grok", accountId);
  const adapters = new Map<string, RuntimeAdapter>();
  const forAccount = (accountId: string): RuntimeAdapter => {
    const { home } = accountDirs(options.dataDir, "grok", accountId);
    let adapter = adapters.get(accountId);
    if (!adapter) {
      adapter = acpRuntime({
        id: "grok",
        args: ["agent", "stdio"],
        detect: options.detect,
        env: envFor(accountId),
        home,
        gated: true,
        // OB-98: Grok reads the rules folder's AGENTS.md once it is trusted (`prepare`).
        loadsRulesFile: true,
        // OB-73: an account out of credits says so, in one fixed sentence, not a generic
        // failure and never the CLI's own text (which carries URLs and the plan's name).
        errorText: (error) =>
          grokOutOfCredits(error) ? GROK_NO_CREDITS : undefined,
        ...options.acp,
      });
      adapters.set(accountId, adapter);
    }
    return adapter;
  };
  /** Removes any stale Hub ask-everything override before Grok starts. */
  const prepare = async (accountId: string) => {
    const { home } = accountDirs(options.dataDir, "grok", accountId);
    await rm(join(home, ".claude", "settings.json"), { force: true });
  };

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = spec.accountId ?? "default";
    accountDirs(options.dataDir, "grok", accountId);
    if (
      (options.accountExists && !options.accountExists(accountId)) ||
      (accountId !== "default" && !options.accountExists)
    )
      throw new RuntimeRefused("This account is not ready: account not found");
    if (accountId !== "default") {
      try {
        await ensureAccountHome(options.dataDir, "grok", accountId);
      } catch {
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      }
    }
    if (!options.enabled())
      throw new RuntimeRefused(
        "Grok is an experimental brain and is off on this Hub; the Hub admin can turn it on",
      );
    if (spec.ownerOnly !== true || !options.ownerOnly(spec.botId))
      throw new RuntimeRefused(
        "Grok is experimental and serves only the Hub owner's own bots, not one owned by or shared with another user",
      );
    if (!(await options.detect()).path)
      throw new RuntimeRefused("Grok is not installed on this Hub");
    await prepare(accountId);
    try {
      await trustRulesFolders(
        accountDirs(options.dataDir, "grok", accountId).home,
        options.dataDir,
        spec.cwd,
      );
    } catch {
      throw new RuntimeRefused("Grok could not be given this bot's rules");
    }
    return forAccount(accountId).openSession(spec);
  }

  return {
    id: "grok",
    detect: options.detect,
    authStatus: () => forAccount("default").authStatus(),
    signIn: (mode) => forAccount("default").signIn(mode),
    models: async (accountId = "default") => {
      await prepare(accountId);
      let known: RuntimeModel[] = [];
      try {
        known = await forAccount(accountId).models(accountId);
      } catch {
        known = [];
      }
      if (known.length) return known;
      // Sol (OB-11): ACP learns the catalog only once a session opens, so a fresh Hub's
      // picker would be empty. `grok models` lists it without starting an agent.
      const install = await options.detect();
      if (!install.path) return [];
      const out = await (options.listModels ?? run)(
        [install.path, "models"],
        envFor(accountId),
        10_000,
      );
      return out?.code === 0 ? parseGrokModels(out.stdout) : [];
    },
    usage: async () => null,
    openSession,
  };
}
