/** OB-11: xAI Grok CLI brain over stdio ACP with Hub-owned rules trust and OB-73 error mapping. */
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BotId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { NO_AUDIO_INPUT } from "../providers/audio.ts";
import { accountDirs } from "./account-home.ts";
import { type AcpRuntimeOptions, acpRuntime } from "./acp.ts";
import { harnessEnv, run } from "./scan.ts";
import {
  guardHarnessSession,
  isRecord,
  readRegularFileLimited,
} from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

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

export const GROK_ASK_ALL = {
  permissions: { ask: ["Bash", "Edit", "Write", "WebFetch", "MCPTool"] },
} as const;

export const GROK_NO_CREDITS =
  "Your Grok account has no credits or subscription for Grok Build. Check it at grok.com.";

const OUT_OF_CREDITS = [
  /"http_status"\s*:\s*"?402"?(?!\d)/,
  /\bstatus 402\b/i,
  /\b402 Payment Required\b/i,
];

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** OB-73: returns only boolean so untrusted Grok error text never leaves this function (INV-01). */
export function grokOutOfCredits(...values: unknown[]): boolean {
  const says = (value: unknown, depth: number): boolean => {
    if (depth > 6) return false;
    if (typeof value === "string") {
      if (OUT_OF_CREDITS.some((p) => p.test(value))) return true;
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
    if (says(value, 0)) return true;
    if (typeof value === "string")
      for (const line of value.split("\n"))
        if (says(parsedJson(line.trim()) ?? line, 0)) return true;
  }
  return false;
}

export interface GrokRuntimeOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  accountExists?(accountId: string): boolean;
  enabled(): boolean;
  /** The bot's owner is the user who owns this account. */
  ownerOnly(botId: BotId, accountId?: string): boolean;
  logger: Pick<Logger, "warn">;
  listModels?: typeof run;
  acp?: Pick<AcpRuntimeOptions, "spawn" | "bwrap" | "setupMs">;
}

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

/** OB-98: atomically updates `<home>/.grok/trusted_folders.toml` for Hub rules folders (#565). */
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
  for (const f of [...folders]) folders.add(await realpath(f).catch(() => f));
  const grok = join(home, ".grok");
  const found = await lstat(grok).catch(() => null);
  if (found && (found.isSymbolicLink() || !found.isDirectory()))
    await rm(grok, { recursive: true, force: true });
  await mkdir(grok, { recursive: true, mode: 0o700 });
  const at = Math.floor(now() / 1000);
  const existing =
    (await readRegularFileLimited(
      join(grok, "trusted_folders.toml"),
      1024 * 1024,
    )) ?? "";
  const toml = [
    ...keptTrustBlocks(existing, folders),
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
  const envFor = (accountId: string) =>
    harnessEnv(options.dataDir, options.env, "grok", accountId);
  const adapters = new Map<string, RuntimeAdapter>();
  const forAccount = (accountId: string): RuntimeAdapter => {
    let adapter = adapters.get(accountId);
    if (!adapter) {
      adapter = acpRuntime({
        id: "grok",
        args: ["agent", "stdio"],
        detect: options.detect,
        env: envFor(accountId),
        home: accountDirs(options.dataDir, "grok", accountId).home,
        gated: true,
        loadsRulesFile: true,
        errorText: (err) =>
          grokOutOfCredits(err) ? GROK_NO_CREDITS : undefined,
        ...options.acp,
      });
      adapters.set(accountId, adapter);
    }
    return adapter;
  };
  const prepare = (accountId: string) =>
    rm(
      join(
        accountDirs(options.dataDir, "grok", accountId).home,
        ".claude",
        "settings.json",
      ),
      {
        force: true,
      },
    );

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = await guardHarnessSession(
      { runtimeId: "grok", name: "Grok", ensureHome: true, ...options },
      spec,
    );
    if (!(await options.detect()).path)
      throw new RuntimeRefused("Grok is not installed on this Hub");
    await prepare(accountId);
    await trustRulesFolders(
      accountDirs(options.dataDir, "grok", accountId).home,
      options.dataDir,
      spec.cwd,
    ).catch(() => {
      throw new RuntimeRefused("Grok could not be given this bot's rules");
    });
    return forAccount(accountId).openSession(spec);
  }

  return {
    id: "grok",
    detect: options.detect,
    authStatus: () => forAccount("default").authStatus(),
    signIn: (mode) => forAccount("default").signIn(mode),
    models: async (accountId = "default") => {
      await prepare(accountId);
      const known = await forAccount(accountId)
        .models(accountId)
        .catch(() => [] as RuntimeModel[]);
      if (known.length) return known;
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
    audioInput: (model, accountId = "default") =>
      forAccount(accountId).audioInput?.(model, accountId) ?? NO_AUDIO_INPUT,
    // Empirically verified: Grok CLI ships built-in web search and X search enabled by default.
    nativeWebSearch: true,
    openSession,
  };
}
