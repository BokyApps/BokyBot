/**
 * OB-12: OpenCode as a bot's brain, over ACP (`opencode acp`, `acp.ts`), with its free models
 * (`opencode/*-free`, Sarel 2026-10-31) and no sign-in.
 *
 * - **Accounts** are DF-58's, each with its own home, where OpenCode keeps its config and
 *   sessions. The user's own `~/.config/opencode` is never read.
 * - **Every tool asks** (INV-11/INV-20): OpenCode allows most tools by default, so its
 *   permission is forced to ask for everything (`OPENCODE_PERMISSION`), and a bot folder's
 *   own `opencode.json` is ignored (`OPENCODE_DISABLE_PROJECT_CONFIG`). Both come from
 *   `managedAcpRuntime` (DF-39), and the session runs in bubblewrap.
 * - **Owner only**, under the owner's switch, like the other harnesses (DF-35/36).
 *
 * OpenCode's free tier has a usage limit per network: once it is reached, OpenCode retries
 * rather than failing, so a turn waits until the run's own time limit.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BotId } from "@bokybot/protocol";
import type { Logger } from "../log.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import { type AcpRuntimeOptions, managedAcpRuntime } from "./acp.ts";
import { harnessEnv, run } from "./scan.ts";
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
  ownerOnly(botId: BotId): boolean;
  logger: Pick<Logger, "warn">;
  /** Runs `opencode models`; tests inject it. */
  listModels?: typeof run;
  acp?: Pick<AcpRuntimeOptions, "spawn" | "bwrap">;
}

/** `opencode models`' list: one `provider/model` id per line. */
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

/** The only OpenCode config a Hub session runs with: every tool asks. */
export const OPENCODE_ASK_ALL = {
  $schema: "https://opencode.ai/config.json",
  permission: { "*": "ask" },
} as const;

/**
 * Sol (OB-12): OpenCode applies the last matching permission rule, so an account config
 * with `"bash": "allow"` (top level or per agent) overrode `OPENCODE_PERMISSION`, and its
 * config folders can hold plugins that run at start. The account home is writable inside
 * the sandbox, so before every session both folders are removed and only the ask-all
 * config is written back. Sessions (`~/.local/share/opencode`) stay for resume.
 */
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
    const accountId = spec.accountId ?? "default";
    accountDirs(options.dataDir, "opencode", accountId);
    if (
      (options.accountExists && !options.accountExists(accountId)) ||
      (accountId !== "default" && !options.accountExists)
    )
      throw new RuntimeRefused("This account is not ready: account not found");
    if (accountId !== "default") {
      try {
        await checkedAccountHome(options.dataDir, "opencode", accountId);
      } catch {
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      }
    }
    if (!options.enabled())
      throw new RuntimeRefused(
        "OpenCode is an experimental brain and is off on this Hub; the Hub admin can turn it on",
      );
    if (spec.ownerOnly !== true || !options.ownerOnly(spec.botId))
      throw new RuntimeRefused(
        "OpenCode is experimental and serves only the Hub owner's own bots, not one owned by or shared with another user",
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
      // ACP learns the catalog only once a session opens (Sol, OB-11): list it directly.
      const install = await options.detect();
      if (!install.path) return [];
      // `opencode models` runs outside the sandbox: never with a plugin a bot planted.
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
    openSession,
  };
}
