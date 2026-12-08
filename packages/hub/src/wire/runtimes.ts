/**
 * RF-12: the Hub's managed-runtime wiring, extracted verbatim from `assemble.ts`: the
 * runtime manager, the subscription proxy and its pool (OB-25/OB-26/OB-69d), the harness
 * scanner every sign-in reads (OB-58), the CLI and pool logins, the Claude Code / Codex /
 * Grok / OpenCode / Command Code adapters, the brains over them, and the sidebar's
 * subscription usage (OB-28).
 */

import { join } from "node:path";
import type {
  BotId,
  ManagedRuntimeId,
  SubscriptionUsage,
  UserId,
} from "@bokybot/protocol";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { hubChildEnv } from "../child-env.ts";
import type { ProviderService } from "../providers/index.ts";
import {
  accountDirs,
  checkedAccountHome,
  deleteAccountHome,
} from "../runtimes/account-home.ts";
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
import { cliProxyCommand, cliProxyHome } from "../runtimes/cliproxy/install.ts";
import {
  credentialName,
  POOLABLE,
  type PoolableRuntime,
  type PoolRoute,
  poolAccount,
  pooledAccount,
  poolPrefix,
  poolRouteFor,
  poolScanStatus,
  poolSignedInAccounts,
  reconcilePool,
  unpoolAccount,
} from "../runtimes/cliproxy/pool.ts";
import { poolLogin } from "../runtimes/cliproxy/pool-login.ts";
import {
  type CliProxy,
  createCliProxy,
} from "../runtimes/cliproxy/supervisor.ts";
import { subscriptionUsage } from "../runtimes/cliproxy/usage.ts";
import { type CodexAuthMode, codexRuntime } from "../runtimes/codex.ts";
import { commandcodeRuntime } from "../runtimes/commandcode.ts";
import { grokRuntime, verifyPooledGrok } from "../runtimes/grok.ts";
import { grokPlanUsage } from "../runtimes/grok-usage.ts";
import { usageView } from "../runtimes/limits.ts";
import { type RuntimeLoginService, runtimeLogin } from "../runtimes/login.ts";
import { createRuntimeManager } from "../runtimes/manager.ts";
import { opencodeRuntime } from "../runtimes/opencode.ts";
import { opencodeGoKey, opencodeGoUsage } from "../runtimes/opencode-usage.ts";
import { harnessEnv, harnessScanner } from "../runtimes/scan.ts";
import type { WireContext } from "./common.ts";
import type { WireStorage } from "./storage.ts";

export interface WireRuntimesDeps extends WireContext {
  boot: WireStorage;
  /** H-16: the API brains the harness accounts sit beside. */
  providers: ProviderService;
  /** Called after a successful runtime sign-in (CLI or pool) so capabilities can auto-wire. */
  onSignedIn?: (runtimeId: ManagedRuntimeId, accountId: string) => unknown;
}

export interface WireRuntimes {
  runtimeManager: ReturnType<typeof createRuntimeManager>;
  /** OB-25: the subscription pool, or null when it is off. Started by `main.ts`. */
  cliProxy: CliProxy | null;
  /** OB-28: the sidebar's usage bars; `main.ts` reads it once at start. */
  subscriptions: ReturnType<typeof subscriptionUsage>;
  harnesses: ReturnType<typeof harnessScanner>;
  login: RuntimeLoginService;
  /** OB-26: which accounts go through the pool (`poolRouteFor`). */
  poolable: (id: string) => id is PoolableRuntime;
  poolRoute: (
    runtimeId: PoolableRuntime,
  ) => (accountId: string) => Promise<PoolRoute>;
  /** OB-69d: the model prefix that pins one pooled account. */
  pinFor: (
    runtimeId: PoolableRuntime,
    accountId: string,
  ) => Promise<string | null>;
  brains: ReturnType<typeof createBrains>;
  claudeCode: ReturnType<typeof claudeCodeRuntime>;
  codex: ReturnType<typeof codexRuntime>;
  grok: ReturnType<typeof grokRuntime>;
  antigravity: ReturnType<typeof antigravityRuntime>;
  opencode: ReturnType<typeof opencodeRuntime>;
  commandcode: ReturnType<typeof commandcodeRuntime>;
  /** OB-69d: "Move to the pool"'s other half, for the runtime accounts handler. */
  unpoolOne: (runtimeId: string, accountId: string) => Promise<void>;
  moveToPool: (
    runtimeId: PoolableRuntime,
    accountId: string,
  ) => Promise<{ ok: boolean; reason?: string }>;
  /**
   * OB-26: before the pool serves anything, refused logins leave it and stray Hub-made
   * credentials are deleted (works with the proxy off, too). `main.ts` calls it after start.
   */
  reconcilePool: () => Promise<Awaited<ReturnType<typeof reconcilePool>>>;
  /** OB-26: the accounts already signed in move into the pool; null without a proxy. */
  poolAccounts: () => Promise<Awaited<
    ReturnType<typeof poolSignedInAccounts>
  > | null>;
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
  // OB-25: the subscription pool. Built here, started by `main.ts` once its binary is
  // installed; OB-26 points the harness adapters at `cliProxy.endpoint()`.
  const cliProxySettings = config.cliProxy;
  const cliProxy: CliProxy | null = cliProxySettings
    ? createCliProxy({
        dataDir: config.dataDir,
        logger,
        env: hubChildEnv(config.runtimeEnv ?? {}),
        command: () =>
          cliProxyCommand({
            dataDir: config.dataDir,
            ...(cliProxySettings.bin ? { bin: cliProxySettings.bin } : {}),
          }),
      })
    : null;
  // OB-26: which accounts go through the pool (`poolRouteFor`).
  const poolable = (id: string): id is PoolableRuntime =>
    POOLABLE.some((r) => r === id);
  const authDir = cliProxyHome(config.dataDir).authDir;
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
    // An account never signed in, or one moved into the pool (OB-69d), has no sign-in file
    // here: it shows nothing.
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
  // OB-28: the sidebar's usage bars; pooled accounts are read through the proxy.
  const subscriptions = subscriptionUsage({
    management: () => cliProxy?.management() ?? null,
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
    // Sol (#507): a pooled credential is shown under its account's brain name, label first
    // then email, as its Brains card is (scan.ts), so a renamed account reads as named.
    labels: async () => {
      const out = new Map<string, string>();
      for (const runtimeId of POOLABLE)
        for (const a of storage.runtimeAccounts.list(runtimeId).slice(0, 16)) {
          const marker = await pooledAccount(config.dataDir, runtimeId, a.id);
          const label = a.label || a.email || marker?.email;
          if (label)
            out.set(
              marker?.credential ?? credentialName(runtimeId, a.id),
              label,
            );
        }
      return out;
    },
    // Command Code (OB-29), OpenCode Go, Grok and Antigravity read their own plans' limits.
    // A Grok account moved into the pool (OB-69d) has no login of its own left, so it has no
    // bars yet.
    extra: async () => {
      const [cc, go, grokPlan, antigravityPlan] = await Promise.all([
        commandcodeUsage().catch(() => null),
        opencodeGo().catch(() => null),
        grokUsage().catch(() => null),
        antigravityUsage().catch(() => null),
      ]);
      return [cc, go, grokPlan, antigravityPlan].filter((s) => s !== null);
    },
    logger,
    now,
  });
  const poolRoute =
    (runtimeId: PoolableRuntime) =>
    (accountId: string): Promise<PoolRoute> =>
      poolRouteFor(
        config.dataDir,
        runtimeId,
        accountId,
        cliProxy?.endpoint() ?? null,
      );
  /**
   * OB-69d: the model prefix that pins one pooled account. Null when the slot is not in
   * the pool (or not settled), which a caller reads as "the pool's own choice".
   */
  const pinFor = async (
    runtimeId: PoolableRuntime,
    accountId: string,
  ): Promise<string | null> => {
    if (accountId === "pool") return null;
    const marker = await pooledAccount(config.dataDir, runtimeId, accountId);
    if (marker?.state !== "pooled") return null;
    return marker.prefix ?? poolPrefix(runtimeId, accountId);
  };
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
    pooled: async (id, accountId) =>
      poolable(id) ? poolScanStatus(config.dataDir, id, accountId) : null,
  });
  invalidate = harnesses.invalidate;
  const subscription = (id: PoolableRuntime) =>
    id === "grok"
      ? // OB-69d: Grok has no API-key mode here; a Grok login is always a subscription.
        true
      : (id === "claude-code" ? claudeAuth() : codexAuth()).mode ===
        "subscription";
  /** OB-26: one account into the pool, when the proxy is up and the account is a subscription. */
  const poolOne = async (
    id: string,
    accountId: string,
    email: string | null,
  ) => {
    const management = cliProxy?.management();
    if (!management || !poolable(id) || !subscription(id)) return;
    const out = await poolAccount({
      dataDir: config.dataDir,
      authDir,
      runtimeId: id,
      accountId,
      email,
      management,
      ...(config.runtimeDenyAccounts
        ? { denyAccounts: config.runtimeDenyAccounts }
        : {}),
    });
    if (out.ok && out.moved) {
      logger.info("account moved into the pool", { runtimeId: id, accountId });
      // OB-58: a pooled account reads as signed in on its marker, not through its CLI.
      harnesses.invalidate();
    } else if (!out.ok)
      logger.warn("account not pooled", {
        runtimeId: id,
        accountId,
        reason: out.reason,
      });
  };
  const unpoolOne = async (runtimeId: string, accountId: string) => {
    if (!poolable(runtimeId)) return;
    await unpoolAccount({
      dataDir: config.dataDir,
      runtimeId,
      accountId,
      authDir,
    });
    // OB-58: without its marker the account is signed in only if its CLI says so.
    harnesses.invalidate();
  };
  /**
   * OB-69d: "Move to the pool" for a direct login. The import runs the same transaction as
   * OB-26, plus one real pooled call before the CLI's token is deleted, so a login the
   * proxy cannot serve leaves the direct path exactly as it was.
   */
  const moveToPool = async (
    runtimeId: PoolableRuntime,
    accountId: string,
  ): Promise<{ ok: boolean; reason?: string }> => {
    const management = cliProxy?.management();
    if (!management)
      return {
        ok: false,
        reason:
          "The subscription proxy is off; turn it on in Settings and try again.",
      };
    if (!subscription(runtimeId))
      return {
        ok: false,
        reason: "This account is used with an API key, not a subscription.",
      };
    const harness = (await harnesses.scan()).find((h) => h.id === runtimeId);
    const account = harness?.accounts?.find((a) => a.id === accountId);
    if (account?.refused)
      return { ok: false, reason: "This account can't be used here." };
    const endpoint = cliProxy?.endpoint() ?? null;
    let out: Awaited<ReturnType<typeof poolAccount>>;
    try {
      out = await poolAccount({
        dataDir: config.dataDir,
        authDir,
        runtimeId,
        accountId,
        email: account?.email ?? null,
        management,
        ...(config.runtimeDenyAccounts
          ? { denyAccounts: config.runtimeDenyAccounts }
          : {}),
        ...(runtimeId === "grok"
          ? {
              verify: async () => {
                if (!endpoint)
                  return {
                    ok: false as const,
                    reason:
                      "The subscription proxy is not running yet; try again in a moment.",
                  };
                return verifyPooledGrok({
                  url: endpoint.url,
                  accessKey: endpoint.accessKey,
                  prefix: poolPrefix("grok", accountId),
                });
              },
            }
          : {}),
      });
    } catch {
      return {
        ok: false,
        reason: "Moving the sign-in failed; the direct login is unchanged.",
      };
    }
    if (!out.ok) return { ok: false, reason: out.reason };
    if (out.moved) {
      logger.info("account moved into the pool by its owner", {
        runtimeId,
        accountId,
      });
      harnesses.invalidate();
    }
    return { ok: true };
  };
  // OB-69d: an account added to the pool signs in through the proxy, not its CLI. The
  // wrapper keeps the same runtime.login methods, so Settings needs no second flow.
  const poolSignIn = poolLogin({
    dataDir: config.dataDir,
    management: () => cliProxy?.management() ?? null,
    publish: (userId, event) =>
      stream.commit((emit) =>
        emit(userId, { type: "runtime.login", data: { login: event } }),
      ),
    // DF-48's refusal rule: the refused credential is deleted and its Hub slot removed.
    onRefused: async (runtimeId, accountId) => {
      storage.runtimeAccounts.remove(runtimeId, accountId);
      if (accountId !== "default")
        await deleteAccountHome(config.dataDir, runtimeId, accountId).catch(
          () => {},
        );
      harnesses.invalidate();
    },
    ...(config.runtimeDenyAccounts
      ? { denyAccounts: config.runtimeDenyAccounts }
      : {}),
    onSignedIn: async (runtimeId, accountId) => {
      if (!storage.runtimeSettings.enabled(runtimeId))
        storage.runtimeSettings.setEnabled(runtimeId, true);
      await deps.onSignedIn?.(runtimeId, accountId);
    },
    invalidate: harnesses.invalidate,
    logger,
  });
  const cliLogin = runtimeLogin({
    onSignedIn: async (id, accountId, email) => {
      await poolOne(id, accountId, email);
      if (!storage.runtimeSettings.enabled(id))
        storage.runtimeSettings.setEnabled(id, true);
      await deps.onSignedIn?.(id, accountId);
    },
    onSignedOut: unpoolOne,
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
  /** Whether this runtime signs in through the pool rather than its own CLI. */
  const poolSignInFor = (runtimeId: string) =>
    runtimeId === "grok" && poolable(runtimeId) && cliProxy !== null;
  const login: RuntimeLoginService = {
    ...cliLogin,
    start: async (userId: UserId, runtimeId: ManagedRuntimeId, accountId) =>
      poolSignInFor(runtimeId)
        ? poolSignIn.start(userId, runtimeId, accountId)
        : cliLogin.start(userId, runtimeId, accountId),
    submit: (runtimeId: ManagedRuntimeId, code: string, accountId) =>
      poolSignInFor(runtimeId)
        ? void poolSignIn.submit(runtimeId, code, accountId).catch(() => {})
        : cliLogin.submit(runtimeId, code, accountId),
    cancel: (runtimeId: ManagedRuntimeId, accountId) => {
      if (poolSignInFor(runtimeId)) poolSignIn.cancel(runtimeId, accountId);
      else cliLogin.cancel(runtimeId, accountId);
    },
    signOut: async (runtimeId: ManagedRuntimeId, accountId = "default") => {
      // A pooled Grok account has no CLI login to end: take its credential out of the pool.
      // A direct Grok account (or the proxy being off) keeps the CLI's own sign-out.
      if (runtimeId === "grok" && poolSignInFor(runtimeId)) {
        const marker = await pooledAccount(config.dataDir, "grok", accountId);
        if (marker) {
          await unpoolOne(runtimeId, accountId);
          return;
        }
      }
      await cliLogin.signOut(runtimeId, accountId);
    },
    close: () => {
      cliLogin.close();
      poolSignIn.close();
    },
  };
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
    pool: poolRoute("claude-code"),
    // OB-85: only a pool with one Claude credential may run a pinned brain unpinned.
    logger,
  });
  // DF-36: Codex beside Claude Code, under the same owner switch and owner-only rule.
  const codex = codexRuntime({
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
    pool: poolRoute("codex"),
    // OB-85: only a pool with one Codex credential may run a pinned brain unpinned.
    logger,
  });

  // OB-11: Grok over ACP, under the same owner switch and owner-only rule.
  const grok = grokRuntime({
    accountExists: (accountId) =>
      !!storage.runtimeAccounts.get("grok", accountId),
    dataDir: config.dataDir,
    env: config.runtimeEnv ?? {},
    detect: () => runtimeManager.detect("grok"),
    enabled: () => storage.runtimeSettings.enabled("grok"),
    ownerOnly,
    // OB-69d: a pooled Grok account talks to the proxy with its access key; a direct one
    // is exactly as before this card.
    pool: poolRoute("grok"),
    verify: (input) => verifyPooledGrok(input),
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
  // OpenAI-compatible proxy; never pooled (usage bars are read solely via official `agy usage`).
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

  // OB-26: once the proxy is up, refused logins leave the pool and stray Hub-made
  // credentials are deleted (`main.ts` calls this after start).
  const reconcile = async () => {
    const management = cliProxy?.management() ?? null;
    const out = await reconcilePool({
      dataDir: config.dataDir,
      authDir,
      accounts: (id) => {
        storage.runtimeAccounts.ensureDefault(id, now());
        return storage.runtimeAccounts.list(id).map((a) => a.id);
      },
      ...(config.runtimeDenyAccounts
        ? { denyAccounts: config.runtimeDenyAccounts }
        : {}),
      // OB-69d: every credential the Hub owns gets its slot's pin prefix.
      ...(management ? { management } : {}),
    });
    // OB-58: a refused login leaving the pool changes what a scan would report.
    harnesses.invalidate();
    return out;
  };
  const poolAccounts = async () => {
    const management = cliProxy?.management();
    if (!management) return null;
    return poolSignedInAccounts({
      dataDir: config.dataDir,
      authDir,
      scan: harnesses.scan,
      invalidate: harnesses.invalidate,
      subscription,
      management,
      ...(config.runtimeDenyAccounts
        ? { denyAccounts: config.runtimeDenyAccounts }
        : {}),
    });
  };

  return {
    runtimeManager,
    cliProxy,
    subscriptions,
    harnesses,
    login,
    poolable,
    poolRoute,
    pinFor,
    brains,
    claudeCode,
    codex,
    grok,
    antigravity,
    opencode,
    commandcode,
    unpoolOne,
    moveToPool,
    reconcilePool: reconcile,
    poolAccounts,
  };
}
