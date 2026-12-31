/** RF-12: managed-runtime manager, harness scanner, logins, adapters, brains, and subscription usage. */
import { join } from "node:path";
import type {
  BotId,
  ManagedRuntimeId,
  SubscriptionUsage,
} from "@bokybot/protocol";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { resolveLiveHistoryRetentionDays } from "../config/resolve.ts";
import type { ProviderService } from "../providers/index.ts";
import { accountDirs, checkedAccountHome } from "../runtimes/account-home.ts";
import { findBwrap } from "../runtimes/acp.ts";
import {
  ANTIGRAVITY_ACCOUNT,
  antigravityRuntime,
  verifiedAntigravityInstall,
} from "../runtimes/antigravity.ts";
import { antigravitySignedIn } from "../runtimes/antigravity-paths.ts";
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
  providers: ProviderService;
  onSignedIn?: (runtimeId: ManagedRuntimeId, accountId: string) => unknown;
  onApprovalBrainChange?: () => void;
}

export interface WireRuntimes {
  runtimeManager: ReturnType<typeof createRuntimeManager>;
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
  const { storage, vault, stream } = deps.boot;
  const env = config.runtimeEnv ?? {};
  const enabled = (id: ManagedRuntimeId) => storage.runtimeSettings.enabled(id);
  const unavailable = (subscription: string, err?: unknown) =>
    logger.warn("subscription usage unavailable", {
      subscription,
      ...(err !== undefined
        ? { error: err instanceof Error ? err.message : "unknown" }
        : {}),
    });

  let invalidate: (() => void) | undefined;
  let invalidateModels: ((id?: ManagedRuntimeId) => void) | undefined;
  const runtimeManager = createRuntimeManager({
    dataDir: config.dataDir,
    env,
    logger,
    onChange: (id, ok) => {
      invalidate?.();
      invalidateModels?.(id);
      if (ok && id === "opencode" && !enabled("opencode")) {
        storage.runtimeSettings.setEnabled("opencode", true);
      }
    },
  });

  // Owner-created bots (personal or explicitly shared after ToS ban-risk confirmation)
  // may run on the Hub owner's harnesses; non-owner bots remain refused.
  const ownerOnly = (botId: BotId) => {
    const bot = storage.bots
      .list(BOOTSTRAP_USER_ID)
      .find((b) => b.id === botId);
    return bot?.userId === BOOTSTRAP_USER_ID;
  };
  const claudeAuth = (): ClaudeAuthMode => {
    if (config.claudeCodeAuth !== "api-key") return { mode: "subscription" };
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

  const baseRt = (id: ManagedRuntimeId) => ({
    accountExists: (accountId: string) =>
      !!storage.runtimeAccounts.get(id, accountId),
    dataDir: config.dataDir,
    env,
    detect: () => runtimeManager.detect(id),
    enabled: () => enabled(id),
    ownerOnly,
    logger,
  });
  const deny = config.runtimeDenyAccounts
    ? { denyAccounts: config.runtimeDenyAccounts }
    : {};
  const claudeCode = claudeCodeRuntime({
    ...baseRt("claude-code"),
    auth: claudeAuth,
    historyRetentionDays: () =>
      resolveLiveHistoryRetentionDays(config, storage.hubConfigSettings),
    ...deny,
  });
  const codexOptions: CodexOptions = {
    ...baseRt("codex"),
    auth: codexAuth,
    ...deny,
  };
  const codex = codexRuntime(codexOptions);
  const grok = grokRuntime(baseRt("grok"));
  const opencode = opencodeRuntime(baseRt("opencode"));
  const commandcode = commandcodeRuntime(baseRt("commandcode"));
  const antigravity = antigravityRuntime({
    dataDir: config.dataDir,
    env,
    maxConcurrent: () => {
      if (env.BOKY_ANTIGRAVITY_MAX_CONCURRENT?.trim()) return undefined;
      const stored = storage.hubConfigSettings?.get("antigravityMaxConcurrent");
      if (
        stored &&
        typeof stored.value === "number" &&
        Number.isInteger(stored.value) &&
        stored.value >= 1
      ) {
        return stored.value;
      }
      return config.antigravityMaxConcurrent;
    },
    detect: () => runtimeManager.detect("antigravity"),
    enabled: () => enabled("antigravity"),
    ownerOnly,
    referencedSessions: () =>
      storage.runtimeSessions.listResumeIds("antigravity"),
    logger,
    now,
  });

  const commandcodeUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("commandcode")) return null;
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
  let bwrapFound: Promise<string | undefined> | undefined;
  const opencodeGo = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("opencode")) return null;
    const accounts: SubscriptionUsage["accounts"] = [];
    for (const a of storage.runtimeAccounts.list("opencode").slice(0, 16)) {
      bwrapFound ??= findBwrap(env.PATH);
      const key = await opencodeGoKey(
        accountDirs(config.dataDir, "opencode", a.id).home,
        { bwrap: await bwrapFound },
      );
      if (!key) continue;
      const label =
        a.label || a.email || (a.id === "default" ? "OpenCode Go" : a.id);
      try {
        accounts.push({ label, windows: await opencodeGoUsage(key) });
      } catch (err) {
        unavailable("opencode-go", err);
        accounts.push({ label, windows: [], unavailable: true });
      }
    }
    return accounts.length
      ? { id: "opencode-go", checkedAt: now(), accounts }
      : null;
  };
  const grokUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("grok")) return null;
    const path = (await runtimeManager.detect("grok")).path;
    if (!path) return null;
    const accounts = (
      await Promise.all(
        storage.runtimeAccounts
          .list("grok")
          .slice(0, 16)
          .map(
            async (
              a,
            ): Promise<SubscriptionUsage["accounts"][number] | null> => {
              const home = accountDirs(config.dataDir, "grok", a.id).home;
              if (
                !(await Bun.file(join(home, ".grok", "auth.json")).exists())
              ) {
                return null;
              }
              const label = a.label || a.email || "Grok";
              try {
                const windows = await grokPlanUsage({
                  path,
                  env: harnessEnv(config.dataDir, env, "grok", a.id),
                  cwd: await checkedAccountHome(config.dataDir, "grok", a.id),
                });
                if (windows) return { label, windows };
              } catch {
                // Fall through to unavailable.
              }
              unavailable("grok");
              return { label, windows: [], unavailable: true };
            },
          ),
      )
    ).filter((a) => a !== null);
    return accounts.length ? { id: "grok", checkedAt: now(), accounts } : null;
  };
  const antigravityUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("antigravity")) return null;
    if (
      !verifiedAntigravityInstall(await runtimeManager.detect("antigravity"))
    ) {
      return null;
    }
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
      const raw = await antigravity.usage();
      const windows = raw ? (usageView(raw, now())?.windows ?? []) : [];
      if (windows.length) {
        return {
          id: "antigravity",
          checkedAt: now(),
          accounts: [{ label, windows }],
        };
      }
    } catch {
      // Fall through to unavailable.
    }
    unavailable("antigravity");
    return {
      id: "antigravity",
      checkedAt: now(),
      accounts: [{ label, windows: [], unavailable: true }],
    };
  };
  const claudeUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("claude-code")) return null;
    const accounts = (
      await Promise.all(
        storage.runtimeAccounts
          .list("claude-code")
          .slice(0, 16)
          .filter(
            (a) => a.id !== "default" || claudeAuth().mode === "subscription",
          )
          .map(
            async (
              a,
            ): Promise<SubscriptionUsage["accounts"][number] | null> => {
              const { home } = accountDirs(config.dataDir, "claude-code", a.id);
              if (!(await Bun.file(join(home, ".credentials.json")).exists())) {
                return null;
              }
              const label = a.label || a.email || "Claude Code";
              const windows = await claudePlanUsage({ home }).catch(() => null);
              if (windows) return { label, windows };
              unavailable("claude-code");
              return { label, windows: [], unavailable: true };
            },
          ),
      )
    ).filter((a) => a !== null);
    return accounts.length
      ? { id: "claude-code", checkedAt: now(), accounts }
      : null;
  };
  const codexUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("codex")) return null;
    const accounts = (
      await Promise.all(
        storage.runtimeAccounts
          .list("codex")
          .slice(0, 16)
          .filter(
            (a) => a.id !== "default" || codexAuth().mode === "subscription",
          )
          .map(
            async (
              a,
            ): Promise<SubscriptionUsage["accounts"][number] | null> => {
              const { home } = accountDirs(config.dataDir, "codex", a.id);
              if (!(await Bun.file(join(home, "auth.json")).exists())) {
                return null;
              }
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
              unavailable("codex");
              return { label, windows: [], unavailable: true };
            },
          ),
      )
    ).filter((a) => a !== null);
    return accounts.length ? { id: "codex", checkedAt: now(), accounts } : null;
  };

  const subscriptions = subscriptionUsage({
    enabled: (id) =>
      id === "opencode-go"
        ? enabled("opencode")
        : id === "claude-code" ||
            id === "codex" ||
            id === "commandcode" ||
            id === "grok" ||
            id === "antigravity"
          ? enabled(id)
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
  const harnesses = harnessScanner({
    accounts: (id) => {
      storage.runtimeAccounts.ensureDefault(id, now());
      return storage.runtimeAccounts.list(id);
    },
    accountStatus: (id, accountId, email) =>
      storage.runtimeAccounts.status(id, accountId, email),
    allowSwarm: (runtimeId, accountId) =>
      storage.runtimeSettings.allowSwarm(`harness:${runtimeId}:${accountId}`),
    subtaskGuardrails: (runtimeId, accountId) =>
      storage.runtimeSettings.subtaskGuardrails(
        `harness:${runtimeId}:${accountId}`,
      ),
    dataDir: config.dataDir,
    env,
    managed: (id, signal) => runtimeManager.managed(id, signal),
    claudeAuth,
    codexAuth,
    ...deny,
  });
  invalidate = harnesses.invalidate;
  const login = runtimeLogin({
    onSignedIn: async (id, accountId) => {
      invalidateModels?.(id);
      if (!enabled(id)) storage.runtimeSettings.setEnabled(id, true);
      await deps.onSignedIn?.(id, accountId);
    },
    accountExists: (id, accountId) =>
      !!storage.runtimeAccounts.get(id, accountId),
    dataDir: config.dataDir,
    env,
    scan: harnesses.scan,
    invalidate: harnesses.invalidate,
    publish: (userId, event) =>
      stream.commit((emit) =>
        emit(userId, { type: "runtime.login", data: { login: event } }),
      ),
    logger,
  });
  const adapters = {
    codex,
    grok,
    antigravity,
    opencode,
    commandcode,
    "claude-code": claudeCode,
  } as const;
  const brains = createBrains({
    storage,
    scan: harnesses.scan,
    adapter: (id) => adapters[id],
    apiBrains: providers.apiBrains,
    cachedApiBrains: providers.cachedApiBrains,
    onChange: () => harnesses.invalidate(),
    ...(deps.onApprovalBrainChange
      ? { onApprovalBrainChange: deps.onApprovalBrainChange }
      : {}),
    now,
  });
  invalidateModels = brains.invalidateModels;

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
