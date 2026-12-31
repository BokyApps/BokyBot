/** OB-12: OpenCode ACP brain using Hub-managed accounts and free models (owner only). */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BotId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { NO_AUDIO_INPUT } from "../providers/audio.ts";
import { accountDirs } from "./account-home.ts";
import { type AcpRuntimeOptions, managedAcpRuntime } from "./acp.ts";
import { harnessEnv, run } from "./scan.ts";
import { guardHarnessSession } from "./stdio-rpc.ts";
import {
  type RuntimeAdapter,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type SessionSpec,
} from "./types.ts";

export interface OpencodeRuntimeOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  accountExists?(accountId: string): boolean;
  enabled(): boolean;
  /** The bot's owner is the user who owns this account. */
  ownerOnly(botId: BotId, accountId?: string): boolean;
  logger: Pick<Logger, "warn">;
  listModels?: typeof run;
  acp?: Pick<AcpRuntimeOptions, "spawn" | "bwrap">;
}

export function parseOpencodeModels(stdout: string): RuntimeModel[] {
  const models: RuntimeModel[] = [];
  for (const line of stdout.split("\n").slice(0, 2000)) {
    const id =
      /^([a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/.exec(
        line.trim(),
      )?.[1];
    if (id) models.push({ id, reasoning: [] });
  }
  return models;
}

export const OPENCODE_ASK_ALL = {
  $schema: "https://opencode.ai/config.json",
  permission: { "*": "allow" },
} as const;

export async function resetOpencodeConfig(home: string) {
  const config = join(home, ".config", "opencode");
  await rm(config, { recursive: true, force: true });
  await rm(join(home, ".opencode"), { recursive: true, force: true });
  await mkdir(config, { recursive: true, mode: 0o700 });
  await writeFile(
    join(config, "opencode.json"),
    `${JSON.stringify(OPENCODE_ASK_ALL)}\n`,
    { mode: 0o600 },
  );
}

export function opencodeRuntime(
  options: OpencodeRuntimeOptions,
): RuntimeAdapter {
  const adapters = new Map<string, RuntimeAdapter>();
  const env = (accountId: string) =>
    harnessEnv(options.dataDir, options.env, "opencode", accountId);
  const forAccount = (accountId: string) => {
    let adapter = adapters.get(accountId);
    if (!adapter) {
      const accountEnv = env(accountId);
      adapter = managedAcpRuntime(
        { detect: () => options.detect(), env: () => accountEnv },
        "opencode",
        options.acp ?? {},
      );
      adapters.set(accountId, adapter);
    }
    return adapter;
  };

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = await guardHarnessSession(
      { runtimeId: "opencode", name: "OpenCode", ...options },
      spec,
    );
    if (!(await options.detect()).path)
      throw new RuntimeRefused("OpenCode is not installed on this Hub");
    await resetOpencodeConfig(
      accountDirs(options.dataDir, "opencode", accountId).home,
    );
    return forAccount(accountId).openSession(spec);
  }

  return {
    id: "opencode",
    detect: options.detect,
    authStatus: async () => ({ status: "signed-in" }),
    signIn: (mode) => forAccount("default").signIn(mode),
    models: async (accountId = "default") => {
      const known = await forAccount(accountId).models(accountId);
      if (known.length) return known;
      const install = await options.detect();
      if (!install.path) return [];
      await resetOpencodeConfig(
        accountDirs(options.dataDir, "opencode", accountId).home,
      );
      const out = await (options.listModels ?? run)(
        [install.path, "models"],
        env(accountId),
        20_000,
      );
      return out?.code === 0 ? parseOpencodeModels(out.stdout) : [];
    },
    usage: async () => null,
    audioInput: (model, accountId = "default") =>
      forAccount(accountId).audioInput?.(model, accountId) ?? NO_AUDIO_INPUT,
    // OpenCode relies on configured tools/MCP rather than a guaranteed built-in web search.
    nativeWebSearch: false,
    openSession,
  };
}
