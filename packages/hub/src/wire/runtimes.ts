/**
 * RF-12: the Hub's managed-runtime wiring, extracted verbatim from `assemble.ts`: the
 * runtime manager, the harness scanner every sign-in reads (OB-58), the CLI logins, the
 * Claude Code / Codex / Grok / OpenCode / Command Code adapters, the brains over them, and
 * the sidebar's subscription usage (OB-28). Every harness runs straight on its own login
 * (Sarel 2026-12-09: no subscription proxy).
 */

import { join } from "node:path";
import type {
  BotId,
  ManagedRuntimeId,
  SubscriptionUsage,
} from "@bokybot/protocol";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import type { ProviderService } from "../providers/index.ts";
import { accountDirs, checkedAccountHome } from "../runtimes/account-home.ts";
import { findBwrap } from "../runtimes/acp.ts";
import {
  ANTIGRAVITY_ACCOUNT,
  antigravityRuntime,
  verifiedAntigravityInstall,
} from "../runtimes/antigravity.ts";
import { antigravitySignedIn } from "../runtimes/antigravity-paths.ts";
import { antigravityPlanUsage } from "../runtimes/antigravity-usage.ts";
import { createBrains } from "../runtimes/brains.ts";
import {
  type ClaudeAuthMode,
  claudeCodeRuntime,
} from "../runtimes/claude-code.ts";
import { claudePlanUsage } from "../runtimes/claude-usage.ts";
import {
  type CodexAuthMode,
  type CodexOptions,
  codexRuntime,
} from "../runtimes/codex.ts";
import { commandcodeRuntime } from "../runtimes/commandcode.ts";
import { grokRuntime } from "../runtimes/grok.ts";
import { grokPlanUsage } from "../runtimes/grok-usage.ts";
import { usageView } from "../runtimes/limits.ts";
import { type RuntimeLoginService, runtimeLogin } from "../runtimes/login.ts";
import { createRuntimeManager } from "../runtimes/manager.ts";
import { opencodeRuntime } from "../runtimes/opencode.ts";
import { opencodeGoKey, opencodeGoUsage } from "../runtimes/opencode-usage.ts";
import { harnessEnv, harnessScanner } from "../runtimes/scan.ts";
import { subscriptionUsage } from "../runtimes/usage.ts";
import type { WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireRuntimesDeps extends WireContext {
  boot: WireStorage;
  /** H-16: the API brains the harness accounts sit beside. */
  providers: ProviderService;
  /** Called after a successful runtime sign-in so capabilities can auto-wire. */
  onSignedIn?: (runtimeId: ManagedRuntimeId, accountId: string) => unknown;
}

export interface WireRuntimes {
  runtimeManager: ReturnType<typeof createRuntimeManager>;
  /** OB-28: the sidebar's usage bars; `main.ts` reads it once at start. */
  subscriptions: ReturnType<typeof subscriptionUsage>;
  harnesses: ReturnType<typeof harnessScanner>;
  login: RuntimeLoginService;
  brains: ReturnType<typeof createBrains>;
  claudeCode: ReturnType<typeof claudeCodeRuntime>;
  codex: ReturnType<typeof codexRuntime>;
  grok: ReturnType<typeof grokRuntime>;
  antigravity: ReturnType<typeof antigravityRuntime>;
  opencode: ReturnType<typeof opencodeRuntime>;
  commandcode: ReturnType<typeof commandcodeRuntime>;
}

export function wireRuntimes(deps: WireRuntimesDeps): WireRuntimes {
  const { config, logger, now, providers } = deps;
  const { storage, vault, stream, feature } = deps.boot;
  // OB-58: the runtime manager's change callbacks reach the harness scanner through this,
  // assigned once the scanner below exists (nothing calls it before then).
  let invalidate: (() => void) | undefined;
  const runtimeManager = createRuntimeManager({
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    logger,
    onChange: (id, ok) => {
      invalidate?.();
      if (
        ok &&
        id === "opencode" &&
        !storage.runtimeSettings.enabled("opencode")
      ) {
        storage.runtimeSettings.setEnabled("opencode", true);
      }
    },
  });
  const commandcodeUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!storage.runtimeSettings.enabled("commandcode")) return null;
    const [usage, auth] = await Promise.all([
      commandcode.usage(),
      commandcode.authStatus(),
    ]);
    return usage
      ? {
          id: "commandcode",
          checkedAt: now(),
          accounts: [
            {
              label: auth.account ?? "Command Code",
              windows: usageView(usage, now())?.windows ?? [],
            },
          ],
        }
      : null;
  };
  // The Go key is read inside bubblewrap (opencode-usage.ts); found once, as Command Code does.
  let bwrapFound: Promise<string | undefined> | undefined;
  const goBwrap = () => {
    bwrapFound ??= findBwrap(config.runtimeEnv?.PATH);
    return bwrapFound;
  };
  // An OpenCode account with no Go key shows nothing: its free models have no limits.
  const opencodeGo = async (): Promise<SubscriptionUsage | null> => {
    if (!storage.runtimeSettings.enabled("opencode")) return null;
    const accounts: SubscriptionUsage["accounts"] = [];
    for (const a of storage.runtimeAccounts.list("opencode").slice(0, 16)) {
      const key = await opencodeGoKey(
        accountDirs(config.dataDir, "opencode", a.id).home,
        { bwrap: await goBwrap() },
      );
      if (!key) continue;
      const label =
        a.label || a.email || (a.id === "default" ? "OpenCode Go" : a.id);
      try {
        accounts.push({ label, windows: await opencodeGoUsage(key) });
      } catch (err) {
        logger.warn("subscription usage unavailable", {
          subscription: "opencode-go",
          error: err instanceof Error ? err.message : "unknown",
        });
        accounts.push({ label, windows: [], unavailable: true });
      }
    }
    return accounts.length
      ? { id: "opencode-go", checkedAt: now(), accounts }
      : null;
  };
  // Sarel 2026-11-15: Grok's plan usage, one read per signed-in account (grok-usage.ts).
  const grokUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!storage.runtimeSettings.enabled("grok")) return null;
    const path = (await runtimeManager.detect("grok")).path;
    if (!path) return null;
    // An account never signed in has no sign-in file here: it shows nothing.
    const signedIn = (
      await Promise.all(
        storage.runtimeAccounts
          .list("grok")
          .slice(0, 16)
          .map(async (a) =>
            (await Bun.file(
              join(
                accountDirs(config.dataDir, "grok", a.id).home,
                ".grok",
                "auth.json",
              ),
            ).exists())
              ? a
              : null,
          ),
      )
    ).filter((a) => a !== null);
    const accounts = await Promise.all(
      signedIn.map(
        async (a): Promise<SubscriptionUsage["accounts"][number]> => {
          const label = a.label || a.email || "Grok";
          try {
            const windows = await grokPlanUsage({
              path,
              env: harnessEnv(
                config.dataDir,
                config.runtimeEnv ?? {},
                "grok",
                a.id,
              ),
              cwd: await checkedAccountHome(config.dataDir, "grok", a.id),
            });
            if (windows) return { label, windows };
          } catch {
            /* An account home that fails its check reads as unavailable. */
          }
          logger.warn("subscription usage unavailable", {
            subscription: "grok",
          });
          return { label, windows: [], unavailable: true };
        },
      ),
    );
    return accounts.length ? { id: "grok", checkedAt: now(), accounts } : null;
  };
  const antigravityUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!storage.runtimeSettings.enabled("antigravity")) return null;
    const install = await runtimeManager.detect("antigravity");
    if (!verifiedAntigravityInstall(install)) return null;
    const dirs = accountDirs(
      config.dataDir,
      "antigravity",
      ANTIGRAVITY_ACCOUNT,
    );
    if (!(await antigravitySignedIn(dirs.home))) return null;
    const account = storage.runtimeAccounts.get(
      "antigravity",
      ANTIGRAVITY_ACCOUNT,
    );
    const label = account?.label || account?.email || "Antigravity";
    try {
      const raw = await antigravityPlanUsage({
        path: install.path,
        home: dirs.home,
        env: config.runtimeEnv ?? {},
      });
      const windows = raw
        ? (usageView({ windows: raw }, now())?.windows ?? [])
        : [];
      if (windows.length)
        return {
          id: "antigravity",
          checkedAt: now(),
          accounts: [{ label, windows }],
        };
    } catch {
      /* A failed usage read is shown as unavailable below. */
    }
    logger.warn("subscription usage unavailable", {
      subscription: "antigravity",
    });
    return {
      id: "antigravity",
      checkedAt: now(),
      accounts: [{ label, windows: [], unavailable: true }],
    };
  };
  // OB-28: Claude Code's plan, one read per signed-in subscription account, straight from
  // that account's own login (claude-usage.ts).
  const claudeUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!storage.runtimeSettings.enabled("claude-code")) return null;
    const accounts = await Promise.all(
      storage.runtimeAccounts
        .list("claude-code")
        .slice(0, 16)
        // API-key mode bills the key, not the default account's plan.
        .filter(
          (a) => a.id !== "default" || claudeAuth().mode === "subscription",
        )
        .map(
          async (a): Promise<SubscriptionUsage["accounts"][number] | null> => {
            const { home } = accountDirs(config.dataDir, "claude-code", a.id);
            if (!(await Bun.file(join(home, ".credentials.json")).exists()))
              return null;
            const label = a.label || a.email || "Claude Code";
            const windows = await claudePlanUsage({ home }).catch(() => null);
            if (windows) return { label, windows };
            logger.warn("subscription usage unavailable", {
              subscription: "claude-code",
            });
            return { label, windows: [], unavailable: true };
          },
        ),
    );
    const found = accounts.filter((a) => a !== null);
    return found.length
      ? { id: "claude-code", checkedAt: now(), accounts: found }
      : null;
  };
  // OB-28: Codex's plan, asked of each account's own app server (`account/rateLimits/read`).
  const codexUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!storage.runtimeSettings.enabled("codex")) return null;
    const accounts = await Promise.all(
      storage.runtimeAccounts
        .list("codex")
        .slice(0, 16)
        .filter(
          (a) => a.id !== "default" || codexAuth().mode === "subscription",
        )
        .map(
          async (a): Promise<SubscriptionUsage["accounts"][number] | null> => {
            const { home } = accountDirs(config.dataDir, "codex", a.id);
            if (!(await Bun.file(join(home, "auth.json")).exists()))
              return null;
            const label = a.label || a.email || "Codex";
            const adapter =
              a.id === "default"
                ? codex
                : codexRuntime({
                    ...codexOptions,
                    accountId: a.id,
                    auth: () => ({ mode: "subscription" }),
                  });
            const windows =
              usageView(await adapter.usage().catch(() => null), now())
                ?.windows ?? [];
            if (windows.length) return { label, windows };
            logger.warn("subscription usage unavailable", {
              subscription: "codex",
            });
            return { label, windows: [], unavailable: true };
          },
        ),
    );
    const found = accounts.filter((a) => a !== null);
    return found.length
      ? { id: "codex", checkedAt: now(), accounts: found }
      : null;
  };
  // OB-28: the sidebar's usage bars, each brain read through its own login.
  const subscriptions = subscriptionUsage({
    enabled: (id) =>
      id === "claude-code" ||
      id === "codex" ||
      id === "commandcode" ||
      id === "grok" ||
      id === "antigravity"
        ? storage.runtimeSettings.enabled(id)
        : id === "opencode-go"
          ? storage.runtimeSettings.enabled("opencode")
          : false,
    sources: [
      claudeUsage,
      codexUsage,
      grokUsage,
      antigravityUsage,
      opencodeGo,
      commandcodeUsage,
    ],
    logger,
    now,
  });
  /** DF-35: the owner's own bot, shared with nobody: all the Claude Code brain may serve. */
  const ownerOnly = (botId: BotId) => {
    const bot = storage.bots
      .list(BOOTSTRAP_USER_ID)
      .find((b) => b.id === botId);
    return (
      bot?.userId === BOOTSTRAP_USER_ID &&
      (!feature("sharing") ||
        (bot.visibility === "personal" && !bot.sharedWith?.length))
    );
  };
  const claudeAuth = (): ClaudeAuthMode => {
    if (config.claudeCodeAuth !== "api-key") return { mode: "subscription" };
    // The vault-stored key of the owner's own Anthropic provider (DF-29).
    const provider = storage.providers
      .listUsable(BOOTSTRAP_USER_ID)
      .find((p) => p.kind === "anthropic" && p.auth === "api_key");
    const apiKey = provider?.secretRef
      ? vault.get(BOOTSTRAP_USER_ID, provider.secretRef)
      : null;
    return { mode: "api-key", ...(apiKey ? { apiKey } : {}) };
  };
  const codexAuth = (): CodexAuthMode => {
    if (config.codexAuth !== "api-key") return { mode: "subscription" };
    // DF-36: the vault-stored key of the owner's own OpenAI provider, env only. Only one
    // pointed at OpenAI itself: another OpenAI-compatible key (a local server's, say) is
    // never handed to Codex.
    const provider = storage.providers
      .listUsable(BOOTSTRAP_USER_ID)
      .find(
        (p) =>
          p.kind === "openai-compatible" &&
          p.auth === "api_key" &&
          URL.parse(p.baseUrl ?? "")?.hostname === "api.openai.com",
      );
    const apiKey = provider?.secretRef
      ? vault.get(BOOTSTRAP_USER_ID, provider.secretRef)
      : null;
    return { mode: "api-key", ...(apiKey ? { apiKey } : {}) };
  };
  const harnesses = harnessScanner({
    accounts: (id) => {
      storage.runtimeAccounts.ensureDefault(id, now());
      return storage.runtimeAccounts.list(id);
    },
    accountStatus: (id, accountId, email) =>
      storage.runtimeAccounts.status(id, accountId, email),
    allowSwarm: (runtimeId, accountId) =>
      storage.runtimeSettings.allowSwarm(`harness:${runtimeId}:${accountId}`),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    managed: (id, signal) => runtimeManager.managed(id, signal),
    claudeAuth,
    codexAuth,
    ...(config.runtimeDenyAccounts
      ? { denyAccounts: config.runtimeDenyAccounts }
      : {}),
  });
  invalidate = harnesses.invalidate;
  const login = runtimeLogin({
    onSignedIn: async (id, accountId) => {
      if (!storage.runtimeSettings.enabled(id))
        storage.runtimeSettings.setEnabled(id, true);
      await deps.onSignedIn?.(id, accountId);
    },
    accountExists: (id, accountId) =>
      !!storage.runtimeAccounts.get(id, accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    scan: harnesses.scan,
    invalidate: harnesses.invalidate,
    publish: (userId, event) =>
      stream.commit((emit) =>
        emit(userId, { type: "runtime.login", data: { login: event } }),
      ),
    logger,
  });
  const claudeCode = claudeCodeRuntime({
    accountExists: (accountId) =>
      !!storage.runtimeAccounts.get("claude-code", accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("claude-code"),
    enabled: () => storage.runtimeSettings.enabled("claude-code"),
    auth: claudeAuth,
    ownerOnly,
    ...(config.runtimeDenyAccounts
      ? { denyAccounts: config.runtimeDenyAccounts }
      : {}),
    logger,
  });
  // DF-36: Codex beside Claude Code, under the same owner switch and owner-only rule.
  const codexOptions: CodexOptions = {
    accountExists: (accountId) =>
      !!storage.runtimeAccounts.get("codex", accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("codex"),
    enabled: () => storage.runtimeSettings.enabled("codex"),
    auth: codexAuth,
    ownerOnly,
    ...(config.runtimeDenyAccounts
      ? { denyAccounts: config.runtimeDenyAccounts }
      : {}),
    logger,
  };
  const codex = codexRuntime(codexOptions);

  // OB-11: Grok over ACP, under the same owner switch and owner-only rule.
  const grok = grokRuntime({
    accountExists: (accountId) =>
      !!storage.runtimeAccounts.get("grok", accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("grok"),
    enabled: () => storage.runtimeSettings.enabled("grok"),
    ownerOnly,
    logger,
  });

  // OB-12: OpenCode over ACP, with its free models; same switch and owner-only rule.
  const opencode = opencodeRuntime({
    accountExists: (accountId) =>
      !!storage.runtimeAccounts.get("opencode", accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("opencode"),
    enabled: () => storage.runtimeSettings.enabled("opencode"),
    ownerOnly,
    logger,
  });
  // OB-29: Command Code, one headless run per turn; same switch and owner-only rule.
  const commandcode = commandcodeRuntime({
    accountExists: (accountId) =>
      !!storage.runtimeAccounts.get("commandcode", accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("commandcode"),
    enabled: () => storage.runtimeSettings.enabled("commandcode"),
    ownerOnly,
    logger,
  });

  // OB-99: agy over ACP. One account, the owner's own unshared bots, never served as an
  // OpenAI-compatible proxy; usage bars are read solely via official `agy usage`.
  const antigravity = antigravityRuntime({
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("antigravity"),
    enabled: () => storage.runtimeSettings.enabled("antigravity"),
    ownerOnly,
    logger,
    now,
  });

  const brains = createBrains({
    storage,
    scan: harnesses.scan,
    adapter: (id) =>
      id === "codex"
        ? codex
        : id === "grok"
          ? grok
          : id === "antigravity"
            ? antigravity
            : id === "opencode"
              ? opencode
              : id === "commandcode"
                ? commandcode
                : claudeCode,
    apiBrains: providers.apiBrains,
    onChange: () => harnesses.invalidate(),
    now,
  });

  return {
    runtimeManager,
    subscriptions,
    harnesses,
    login,
    brains,
    claudeCode,
    codex,
    grok,
    antigravity,
    opencode,
    commandcode,
  };
}
