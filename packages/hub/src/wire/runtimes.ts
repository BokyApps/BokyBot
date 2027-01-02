/** RF-12: managed-runtime manager, harness scanner, logins, adapters, brains, and subscription usage. */
import { join } from "node:path";
import {
  type BotId,
  isVercelTokenPassProvider,
  type ManagedRuntimeId,
  type SubscriptionUsage,
  type UserId,
} from "@bokybot/protocol";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { resolveLiveHistoryRetentionDays } from "../config/resolve.ts";
import type { ProviderService } from "../providers/index.ts";
import {
  isEnabledHubOwner,
  isHubOwnersAccount,
  ownsAccount,
} from "../runtimes/account-access.ts";
import { accountDirs, checkedAccountHome } from "../runtimes/account-home.ts";
import {
  type AccountIsolation,
  createAccountIsolation,
} from "../runtimes/account-isolation.ts";
import { type AcpSpawn, acpSpawn, findBwrap } from "../runtimes/acp.ts";
import {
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
  codexSpawn,
} from "../runtimes/codex.ts";
import {
  commandcodeRuntime,
  commandcodeSpawn,
} from "../runtimes/commandcode.ts";
import { grokRuntime } from "../runtimes/grok.ts";
import { grokPlanUsage } from "../runtimes/grok-usage.ts";
import { usageView } from "../runtimes/limits.ts";
import { type RuntimeLoginService, runtimeLogin } from "../runtimes/login.ts";
import { createRuntimeManager } from "../runtimes/manager.ts";
import { opencodeRuntime } from "../runtimes/opencode.ts";
import { opencodeGoKey, opencodeGoUsage } from "../runtimes/opencode-usage.ts";
import { harnessEnv, harnessScanner, run } from "../runtimes/scan.ts";
import { subscriptionUsage } from "../runtimes/usage.ts";
import type { WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireRuntimesDeps extends WireContext {
  boot: WireStorage;
  providers: ProviderService;
  /** Only for the Hub owner's accounts: it may wire one into Hub-wide capabilities. */
  onSignedIn?: (runtimeId: ManagedRuntimeId, accountId: string) => unknown;
  onApprovalBrainChange?: () => void;
}

export interface WireRuntimes {
  runtimeManager: ReturnType<typeof createRuntimeManager>;
  subscriptions: ReturnType<typeof subscriptionUsage>;
  harnesses: ReturnType<typeof harnessScanner>;
  login: RuntimeLoginService;
  isolation: AccountIsolation;
  brains: ReturnType<typeof createBrains>;
  codexAuth: () => CodexAuthMode;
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

  // A bot runs only on accounts its own owner signed in to. The Hub owner's bots keep this when
  // explicitly shared, after the owner confirms the ToS account-ban warning.
  const ownerOnly =
    (id: ManagedRuntimeId) =>
    (botId: BotId, accountId = "default") => {
      const botOwner = storage.bots.ownerOf(botId);
      return botOwner !== null && ownsAccount(storage, botOwner, id, accountId);
    };
  const isolation = createAccountIsolation({
    dataDir: config.dataDir,
    PATH: env.PATH,
    hide: [config.vault.secretFile, config.vault.previousSecretFile].filter(
      (p) => p !== undefined,
    ),
    restricted: (id, accountId) => !isHubOwnersAccount(storage, id, accountId),
  });
  const isolatedAcp: AcpSpawn = (o) => {
    const [path = o.path, ...args] = isolation.wrap(
      [o.path, ...o.args],
      o.env,
      o.cwd,
    );
    return acpSpawn({ ...o, path, args });
  };
  const isolatedRun: typeof run = (argv, childEnv, timeoutMs, o) =>
    run(isolation.wrap(argv, childEnv, o?.cwd), childEnv, timeoutMs, o);
  /** Subscription usage is the Hub owner's page, so it only ever asks about their accounts. */
  const hubOwnerAccounts = (id: ManagedRuntimeId) =>
    storage.runtimeAccounts
      .list(id)
      .filter((a) => isHubOwnersAccount(storage, id, a.id))
      .slice(0, 16);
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
    ownerOnly: ownerOnly(id),
    logger,
  });
  const deny = config.runtimeDenyAccounts
    ? { denyAccounts: config.runtimeDenyAccounts }
    : {};
  const claudeCode = claudeCodeRuntime({
    ...baseRt("claude-code"),
    auth: claudeAuth,
    isolation,
    historyRetentionDays: () =>
      resolveLiveHistoryRetentionDays(config, storage.hubConfigSettings),
    ...deny,
  });
  const codexOptions: CodexOptions = {
    ...baseRt("codex"),
    auth: codexAuth,
    spawn: (argv, o) => codexSpawn(isolation.wrap(argv, o.env, o.cwd), o),
    ...deny,
  };
  const codex = codexRuntime(codexOptions);
  const grok = grokRuntime({
    ...baseRt("grok"),
    listModels: isolatedRun,
    acp: { spawn: isolatedAcp },
  });
  const opencode = opencodeRuntime({
    ...baseRt("opencode"),
    listModels: isolatedRun,
    acp: { spawn: isolatedAcp },
  });
  const commandcode = commandcodeRuntime({
    ...baseRt("commandcode"),
    run: isolatedRun,
    spawn: (argv, o) => commandcodeSpawn(isolation.wrap(argv, o.env, o.cwd), o),
  });
  const antigravity = antigravityRuntime({
    ...baseRt("antigravity"),
    spawn: isolatedAcp,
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
    referencedSessions: () =>
      storage.runtimeSessions.listResumeIds("antigravity"),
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
    for (const a of hubOwnerAccounts("opencode")) {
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
        hubOwnerAccounts("grok").map(
          async (a): Promise<SubscriptionUsage["accounts"][number] | null> => {
            const home = accountDirs(config.dataDir, "grok", a.id).home;
            if (!(await Bun.file(join(home, ".grok", "auth.json")).exists())) {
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
    const accounts: SubscriptionUsage["accounts"] = [];
    for (const a of hubOwnerAccounts("antigravity")) {
      const { home } = accountDirs(config.dataDir, "antigravity", a.id);
      if (!(await antigravitySignedIn(home))) continue;
      const label = a.label || a.email || "Antigravity";
      const raw = await antigravity.usage(a.id).catch(() => null);
      const windows = raw ? (usageView(raw, now())?.windows ?? []) : [];
      if (windows.length) {
        accounts.push({ label, windows });
        continue;
      }
      unavailable("antigravity");
      accounts.push({ label, windows: [], unavailable: true });
    }
    return accounts.length
      ? { id: "antigravity", checkedAt: now(), accounts }
      : null;
  };
  const claudeUsage = async (): Promise<SubscriptionUsage | null> => {
    if (!enabled("claude-code")) return null;
    const accounts = (
      await Promise.all(
        hubOwnerAccounts("claude-code")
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
        hubOwnerAccounts("codex")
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

  const ownerUserIds = (): UserId[] => {
    const owners = storage.users
      .list(BOOTSTRAP_USER_ID)
      .filter((u) => u.role === "owner" && !u.disabled)
      .map((u) => u.id);
    return owners.length > 0 ? owners : [BOOTSTRAP_USER_ID];
  };
  const hasVercelTokenPass = (): boolean =>
    ownerUserIds().some((uid) =>
      storage.providers
        .list(uid)
        .some((p) => p.enabled && isVercelTokenPassProvider(p)),
    );
  const vercelTokenPass = async (): Promise<SubscriptionUsage | null> => {
    if (!hasVercelTokenPass()) return null;
    return providers.vercelTokenPassUsage(ownerUserIds());
  };

  const subscriptions = subscriptionUsage({
    enabled: (id) =>
      id === "opencode-go"
        ? enabled("opencode")
        : id === "vercel-token-pass"
          ? hasVercelTokenPass()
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
      vercelTokenPass,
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
    dataDir: config.dataDir,
    env,
    managed: (id, signal) => runtimeManager.managed(id, signal),
    claudeAuth,
    codexAuth,
    isolation,
    ...deny,
  });
  invalidate = harnesses.invalidate;
  const login = runtimeLogin({
    onSignedIn: async (id, accountId, _email, userId: UserId) => {
      invalidateModels?.(id);
      // A member's sign-in changes nothing for the rest of the Hub.
      if (!isEnabledHubOwner(storage, userId)) return;
      if (!enabled(id)) storage.runtimeSettings.setEnabled(id, true);
      await deps.onSignedIn?.(id, accountId);
    },
    accountExists: (id, accountId) =>
      !!storage.runtimeAccounts.get(id, accountId),
    dataDir: config.dataDir,
    env,
    isolation,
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
    isolation,
    brains,
    codexAuth,
    claudeCode,
    codex,
    grok,
    antigravity,
    opencode,
    commandcode,
  };
}
