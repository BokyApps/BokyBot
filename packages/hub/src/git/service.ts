import type { Database } from "bun:sqlite";
import { access, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  type Bot,
  type BotId,
  type BotRepoAccess,
  type BotRepoPermission,
  type ClientToHub,
  ErrorCode,
  type GitAccountId,
  type GitAccountView,
  type GitProviderKind,
  type GitRepoSummary,
  type GitRepoSyncEntry,
  type GitWorkspaceDiffEntry,
  LIMITS,
  newId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler, PeerHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import { botWorkspace } from "../runtimes/folders.ts";
import { scrubValues } from "../secrets/redact.ts";
import type { Storage } from "../storage/index.ts";
import {
  type RemovedRepoGrant,
  repoTargetKey,
} from "../storage/permission-grants.ts";
import type { EventStream } from "../stream/index.ts";
import type { HubTool, HubToolContext } from "../tools/types.ts";
import type { VaultItems } from "../vault-items/index.ts";
import { createGitApi, type GitApi } from "./api.ts";
import { gitRepoTools } from "./tools.ts";
import { cloneUrlOf, normalizeGitBaseUrl, repoLocalDir } from "./url.ts";
import {
  diffRepoClone,
  GitPermissionError,
  pushRepoClone,
  syncRepoClone,
} from "./workspace.ts";

interface GitAccountRow {
  id: GitAccountId;
  user_id: UserId;
  provider: GitProviderKind;
  label: string;
  base_url: string;
  username: string | null;
  email: string | null;
  vault_ref: string;
  status: "connected" | "unverified" | "error";
  last_error: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

export interface GitServiceOptions {
  storage: Pick<Storage, "db" | "bots"> &
    Partial<Pick<Storage, "users" | "permissionGrants">>;
  stream: Pick<EventStream, "commit">;
  items: Pick<
    VaultItems,
    "add" | "resolveForOwner" | "resolveForBot" | "removeOwned"
  >;
  dataDir: string;
  logger: Logger;
  api?: GitApi;
  syncClone?: typeof syncRepoClone;
  pushClone?: typeof pushRepoClone;
  diffClone?: typeof diffRepoClone;
  onChange?: () => void;
  now?: () => number;
}

const SYNC_FRESH_MS = 60_000;
const PERM_LABEL: Record<BotRepoPermission, string> = {
  read: "read-only (clone, read files/issues/PRs; no push or mutations)",
  branch_pr:
    "branches & PRs (push non-default branches, create/comment issues & PRs; no push to default branch, no merge)",
  write: "full write (push any branch, create/comment/merge issues & PRs)",
};

const pathExists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );
const repoSyncKey = (
  botId: BotId,
  r: Pick<BotRepoAccess, "accountId" | "owner" | "name">,
) => `${botId}:${r.accountId}:${r.owner.toLowerCase()}/${r.name.toLowerCase()}`;

function toView(r: GitAccountRow): GitAccountView {
  return {
    id: r.id,
    provider: r.provider,
    label: r.label,
    baseUrl: r.base_url,
    ...(r.username ? { username: r.username } : {}),
    ...(r.email ? { email: r.email } : {}),
    status: r.status,
    ...(r.last_error ? { lastError: r.last_error } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.last_used_at !== null ? { lastUsedAt: r.last_used_at } : {}),
  };
}

function createGitAccountsRepo(db: Database) {
  const cols =
    "id, user_id, provider, label, base_url, username, email, vault_ref, status, last_error, created_at, updated_at, last_used_at";
  const get = (userId: UserId, id: GitAccountId) =>
    db
      .query<GitAccountRow, [string, string]>(
        `SELECT ${cols} FROM git_accounts WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId) ?? null;

  return {
    list: (userId: UserId) =>
      db
        .query<GitAccountRow, [string]>(
          `SELECT ${cols} FROM git_accounts WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId),
    get,
    insert: (r: GitAccountRow) =>
      db
        .query(
          `INSERT INTO git_accounts (${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          r.id,
          r.user_id,
          r.provider,
          r.label,
          r.base_url,
          r.username,
          r.email,
          r.vault_ref,
          r.status,
          r.last_error,
          r.created_at,
          r.updated_at,
          r.last_used_at,
        ),
    update(
      userId: UserId,
      id: GitAccountId,
      patch: Partial<
        Omit<
          GitAccountRow,
          "id" | "user_id" | "provider" | "base_url" | "created_at"
        >
      >,
    ) {
      const existing = get(userId, id);
      if (!existing) return null;
      const n = { ...existing, ...patch };
      db.query(
        "UPDATE git_accounts SET label = ?, username = ?, email = ?, vault_ref = ?, status = ?, last_error = ?, updated_at = ?, last_used_at = ? WHERE id = ? AND user_id = ?",
      ).run(
        n.label,
        n.username,
        n.email,
        n.vault_ref,
        n.status,
        n.last_error,
        n.updated_at,
        n.last_used_at,
        id,
        userId,
      );
      return n;
    },
    touchUse: (userId: UserId, id: GitAccountId, at: number) =>
      db
        .query(
          "UPDATE git_accounts SET last_used_at = ? WHERE id = ? AND user_id = ?",
        )
        .run(at, id, userId),
    remove: (userId: UserId, id: GitAccountId) =>
      db
        .query("DELETE FROM git_accounts WHERE id = ? AND user_id = ?")
        .run(id, userId).changes > 0,
  };
}

export function createGitService(options: GitServiceOptions) {
  const { storage, stream, items, dataDir, logger } = options;
  const now = options.now ?? Date.now;
  const api = options.api ?? createGitApi();
  const syncClone = options.syncClone ?? syncRepoClone;
  const pushClone = options.pushClone ?? pushRepoClone;
  const diffClone = options.diffClone ?? diffRepoClone;
  const repo = createGitAccountsRepo(storage.db);
  const lastSyncedAt = new Map<string, number>();

  const isOwnerUser = (userId: UserId) =>
    storage.users
      ? storage.users.get(userId)?.role === "owner"
      : storage.db
          .query<{ role: string }, [string]>(
            "SELECT role FROM users WHERE id = ?",
          )
          .get(userId)?.role === "owner";

  const creds = (
    row: Pick<GitAccountRow, "id" | "provider" | "base_url">,
    allowPrivate: boolean,
  ) => ({
    id: row.id,
    provider: row.provider,
    baseUrl: row.base_url,
    allowPrivate,
  });

  const withSecret = async <T>(
    token: string,
    fallback: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const release = logger.addSecret(token);
    try {
      return await fn();
    } catch (err) {
      throw new RpcError(
        ErrorCode.InvalidParams,
        scrubValues(
          logger,
          err instanceof Error ? err.message : fallback,
          token,
        ),
      );
    } finally {
      release();
    }
  };

  const localPathOf = (botId: BotId, a: BotRepoAccess) =>
    repoLocalDir(botWorkspace(dataDir, botId), a.baseUrl, a.owner, a.name);

  const resolveAccountForOwner = (
    userId: UserId,
    id: GitAccountId,
    tool: string,
  ) => {
    const row = repo.get(userId, id);
    if (!row)
      throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
    const found = items.resolveForOwner(userId, row.vault_ref, {
      type: "api_key",
      tool,
    });
    if ("error" in found)
      throw new RpcError(ErrorCode.InvalidParams, found.error);
    return { row, token: found.values.key };
  };

  const resolveAccountForBot = (
    ctx: Pick<HubToolContext, "userId" | "bot">,
    id: GitAccountId,
    tool: string,
  ) => {
    if (ctx.bot.userId !== ctx.userId)
      return {
        error:
          "this bot belongs to another user, so it cannot use your Git accounts",
      };
    const row = repo.get(ctx.userId, id);
    if (!row)
      return { error: "the configured Git account is no longer connected" };
    const found = items.resolveForBot(
      { userId: ctx.userId, bot: { id: ctx.bot.id, userId: ctx.bot.userId } },
      row.vault_ref,
      { type: "api_key", tool },
    );
    if ("error" in found) return { error: found.error };
    return {
      row,
      account: {
        ...creds(row, isOwnerUser(ctx.userId)),
        label: row.label,
        ...(row.username ? { username: row.username } : {}),
        ...(row.email ? { email: row.email } : {}),
      },
      token: found.values.key,
    };
  };

  const runSync = async (
    userId: UserId,
    botId: BotId,
    row: GitAccountRow,
    token: string,
    entry: BotRepoAccess,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => {
    const res = await syncClone({
      targetDir: localPathOf(botId, entry),
      cloneUrl: cloneUrlOf(row.base_url, entry.owner, entry.name),
      ...(row.username ? { username: row.username } : {}),
      token,
      gitName: row.username ?? row.label,
      ...(row.email ? { gitEmail: row.email } : {}),
      ...(entry.defaultBranch ? { defaultBranch: entry.defaultBranch } : {}),
      allowPrivate: isOwnerUser(userId),
      timeoutMs,
      ...(signal ? { signal } : {}),
      logger,
    });
    const at = now();
    lastSyncedAt.set(repoSyncKey(botId, entry), at);
    repo.touchUse(userId, row.id, at);
    return res;
  };

  const syncSingleRepo = async (
    userId: UserId,
    bot: Bot,
    entry: BotRepoAccess,
    opts: { force: boolean; signal?: AbortSignal; useBotAuth: boolean },
  ): Promise<GitRepoSyncEntry> => {
    const targetDir = localPathOf(bot.id, entry);
    let token = "";
    let row: GitAccountRow;
    if (opts.useBotAuth) {
      const r = resolveAccountForBot(
        { userId, bot },
        entry.accountId,
        "git.bot.sync",
      );
      if ("error" in r)
        return {
          accountId: entry.accountId,
          owner: entry.owner,
          name: entry.name,
          ok: false,
          error: r.error,
        };
      row = r.row;
      token = r.token;
    } else {
      const r = resolveAccountForOwner(userId, entry.accountId, "git.bot.sync");
      row = r.row;
      token = r.token;
    }
    if (
      !opts.force &&
      (await pathExists(join(targetDir, ".git"))) &&
      now() - (lastSyncedAt.get(repoSyncKey(bot.id, entry)) ?? 0) <
        SYNC_FRESH_MS
    ) {
      return {
        accountId: entry.accountId,
        owner: entry.owner,
        name: entry.name,
        ok: true,
        status: "clean",
        ...(entry.defaultBranch ? { defaultBranch: entry.defaultBranch } : {}),
        localPath: targetDir,
      };
    }
    try {
      const res = await runSync(
        userId,
        bot.id,
        row,
        token,
        entry,
        opts.force ? 60_000 : 25_000,
        opts.signal,
      );
      return {
        accountId: entry.accountId,
        owner: entry.owner,
        name: entry.name,
        ok: true,
        status: res.status,
        branch: res.branch,
        headSha: res.headSha,
        defaultBranch: res.defaultBranch,
        localPath: res.localPath,
      };
    } catch (err) {
      return {
        accountId: entry.accountId,
        owner: entry.owner,
        name: entry.name,
        ok: false,
        error: scrubValues(
          logger,
          err instanceof Error ? err.message : "sync failed",
          token,
        ).slice(0, 500),
      };
    }
  };

  const syncBotRepos = async (
    userId: UserId,
    botId: BotId,
    opts: {
      accountId?: GitAccountId;
      owner?: string;
      name?: string;
      force?: boolean;
      skipUnverified?: boolean;
      signal?: AbortSignal;
      forBot?: Bot;
    } = {},
  ): Promise<GitRepoSyncEntry[]> => {
    const bot = opts.forBot ?? storage.bots.get(userId, botId);
    if (!bot) throw new RpcError(ErrorCode.NotFound, "no bot by that id");
    const entries = (bot.repos ?? []).filter(
      (r) =>
        (!opts.accountId || r.accountId === opts.accountId) &&
        (!opts.owner || r.owner.toLowerCase() === opts.owner.toLowerCase()) &&
        (!opts.name || r.name.toLowerCase() === opts.name.toLowerCase()),
    );
    const results: GitRepoSyncEntry[] = [];
    for (const r of entries) {
      if (opts.signal?.aborted) break;
      if (
        opts.skipUnverified &&
        repo.get(userId, r.accountId)?.status === "unverified"
      )
        continue;
      results.push(
        await syncSingleRepo(userId, bot, r, {
          force: opts.force === true,
          ...(opts.signal ? { signal: opts.signal } : {}),
          useBotAuth: opts.forBot !== undefined,
        }),
      );
    }
    return results;
  };

  const cleanupRemovedRepos = async (
    botId: BotId,
    removed: readonly BotRepoAccess[],
  ) => {
    const reposRoot = resolve(botWorkspace(dataDir, botId), "repos");
    for (const r of removed) {
      lastSyncedAt.delete(repoSyncKey(botId, r));
      try {
        const targetDir = localPathOf(botId, r);
        if (!targetDir.startsWith(reposRoot + sep)) continue;
        if (await pathExists(targetDir))
          await rm(targetDir, { recursive: true, force: true });
        for (
          let cur = dirname(targetDir);
          cur.startsWith(reposRoot + sep) && (await pathExists(cur));
          cur = dirname(cur)
        ) {
          if ((await readdir(cur)).length > 0) break;
          await rm(cur, { recursive: true, force: true });
        }
      } catch (err) {
        logger.warn("failed removing cloned repository directory", {
          botId,
          repo: `${r.owner}/${r.name}`,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const saveVaultToken = (
    userId: UserId,
    label: string,
    hosts: string[],
    token: string,
  ) =>
    items.add(userId, {
      type: "api_key",
      fields: {
        name: `Git: ${label}`.slice(0, 128),
        service: "custom",
        hosts,
        bots: "all",
      },
      values: { type: "api_key", key: token },
      source: "settings",
    }).id;

  const tools: HubTool[] = gitRepoTools({
    api,
    logger,
    localPathOf,
    resolveAccountForBot: (ctx, id, tool) => {
      const r = resolveAccountForBot(ctx, id, tool);
      return "error" in r ? r : { account: r.account, token: r.token };
    },
    syncRepo: async (ctx, entry) => {
      const r = resolveAccountForBot(ctx, entry.accountId, "repo_sync");
      if ("error" in r) throw new GitPermissionError(r.error);
      return runSync(
        ctx.userId,
        ctx.bot.id,
        r.row,
        r.token,
        entry,
        60_000,
        ctx.signal,
      );
    },
    pushRepo: async (ctx, entry, opts) => {
      const r = resolveAccountForBot(ctx, entry.accountId, "repo_push");
      if ("error" in r) throw new GitPermissionError(r.error);
      return pushClone({
        targetDir: localPathOf(ctx.bot.id, entry),
        cloneUrl: cloneUrlOf(r.row.base_url, entry.owner, entry.name),
        ...(r.row.username ? { username: r.row.username } : {}),
        token: r.token,
        permission: entry.permission,
        ...(entry.defaultBranch ? { defaultBranch: entry.defaultBranch } : {}),
        ...(opts.branch ? { branch: opts.branch } : {}),
        ...(opts.force ? { force: true } : {}),
        allowPrivate: isOwnerUser(ctx.userId),
        timeoutMs: 60_000,
        signal: ctx.signal,
        logger,
      });
    },
    markUsed: (userId, id) => repo.touchUse(userId, id, now()),
  });

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "git.account.list": (conn) => ({
      accounts: repo.list(conn.identity.userId).map(toView),
    }),

    "git.account.add": async (conn, params) => {
      const userId = conn.identity.userId;
      const allowPrivate = isOwnerUser(userId);
      const norm = normalizeGitBaseUrl(params.provider, params.baseUrl, {
        allowPrivate,
      });
      if ("error" in norm)
        throw new RpcError(ErrorCode.InvalidParams, norm.error);
      const id = newId("gitAccount");
      const verify = params.verify !== false;
      const whoami = verify
        ? await withSecret(params.token, "verification failed", () =>
            api.whoami(
              {
                id,
                provider: params.provider,
                baseUrl: norm.baseUrl,
                allowPrivate,
              },
              params.token,
            ),
          )
        : undefined;
      const label = params.label.trim();
      const rawUser = params.username?.trim() || whoami?.username || null;
      const email = params.email?.trim() || whoami?.email || null;
      const vaultRef = saveVaultToken(
        userId,
        label,
        norm.vaultHosts,
        params.token,
      );
      const at = now();
      const row: GitAccountRow = {
        id,
        user_id: userId,
        provider: params.provider,
        label,
        base_url: norm.baseUrl,
        username: rawUser ? cleanUntrusted(rawUser) : null,
        email: email ? cleanUntrusted(email) : null,
        vault_ref: vaultRef,
        status: verify ? "connected" : "unverified",
        last_error: null,
        created_at: at,
        updated_at: at,
        last_used_at: verify ? at : null,
      };
      try {
        repo.insert(row);
      } catch (err) {
        items.removeOwned(userId, vaultRef);
        throw err;
      }
      options.onChange?.();
      return { account: toView(row) };
    },

    "git.account.update": async (conn, params) => {
      const userId = conn.identity.userId;
      const existing = repo.get(userId, params.id);
      if (!existing)
        throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
      const at = now();
      const allowPrivate = isOwnerUser(userId);
      let vault_ref = existing.vault_ref;
      let username =
        params.username !== undefined
          ? (params.username ?? "").trim()
            ? cleanUntrusted((params.username ?? "").trim())
            : null
          : existing.username;
      let status = existing.status;
      let last_error = existing.last_error;
      let last_used_at = existing.last_used_at;

      if (params.token !== undefined) {
        const norm = normalizeGitBaseUrl(existing.provider, existing.base_url, {
          allowPrivate,
        });
        if ("error" in norm)
          throw new RpcError(ErrorCode.InvalidParams, norm.error);
        if (params.verify !== false) {
          const whoami = await withSecret(
            params.token,
            "verification failed",
            () =>
              api.whoami(creds(existing, allowPrivate), params.token as string),
          );
          if (params.username === undefined)
            username = cleanUntrusted(whoami.username);
          status = "connected";
          last_used_at = at;
        } else {
          status = "unverified";
        }
        last_error = null;
        vault_ref = saveVaultToken(
          userId,
          params.label?.trim() || existing.label,
          norm.vaultHosts,
          params.token,
        );
      }

      const updated = repo.update(userId, params.id, {
        ...(params.label !== undefined ? { label: params.label.trim() } : {}),
        ...(params.email !== undefined
          ? {
              email: params.email === null ? null : params.email.trim() || null,
            }
          : {}),
        vault_ref,
        username,
        status,
        last_error,
        updated_at: at,
        last_used_at,
      });
      if (!updated) {
        if (vault_ref !== existing.vault_ref)
          items.removeOwned(userId, vault_ref);
        throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
      }
      if (vault_ref !== existing.vault_ref) {
        try {
          items.removeOwned(userId, existing.vault_ref);
        } catch {}
      }
      options.onChange?.();
      return { account: toView(updated) };
    },

    "git.account.remove": async (conn, params) => {
      const userId = conn.identity.userId;
      const existing = repo.get(userId, params.id);
      if (!existing || !repo.remove(userId, params.id))
        return { removed: false };
      try {
        items.removeOwned(userId, existing.vault_ref);
      } catch {}
      for (const bot of storage.bots.list(userId)) {
        if (!bot.repos?.some((r) => r.accountId === params.id)) continue;
        const stripped = bot.repos.filter((r) => r.accountId === params.id);
        const updatedBot = storage.bots.update(userId, bot.id, {
          repos: bot.repos.filter((r) => r.accountId !== params.id),
        });
        if (updatedBot)
          stream.commit((emit) =>
            emit(userId, { type: "bot.changed", data: { bot: updatedBot } }),
          );
        await cleanupRemovedRepos(bot.id, stripped);
      }
      const removedGrants =
        storage.permissionGrants?.deleteForGitAccount(userId, params.id) ?? [];
      if (removedGrants.length > 0) {
        const byBot = new Map<BotId, BotRepoAccess[]>();
        for (const r of removedGrants) {
          const list = byBot.get(r.botId) ?? [];
          list.push(r.repo);
          byBot.set(r.botId, list);
        }
        for (const [botId, repos] of byBot) {
          await cleanupRemovedRepos(botId, repos);
        }
      }
      options.onChange?.();
      return { removed: true };
    },

    "git.account.test": async (conn, params) => {
      const userId = conn.identity.userId;
      const existing = repo.get(userId, params.id);
      if (!existing)
        throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
      const at = now();
      const found = items.resolveForOwner(userId, existing.vault_ref, {
        type: "api_key",
        tool: "git.account.test",
      });
      if ("error" in found) {
        return {
          account: toView(
            repo.update(userId, params.id, {
              status: "error",
              last_error: found.error,
              updated_at: at,
            }) ?? existing,
          ),
        };
      }
      const token = found.values.key;
      const release = logger.addSecret(token);
      try {
        const whoami = await api.whoami(
          creds(existing, isOwnerUser(userId)),
          token,
        );
        return {
          account: toView(
            repo.update(userId, params.id, {
              username: cleanUntrusted(whoami.username),
              status: "connected",
              last_error: null,
              last_used_at: at,
              updated_at: at,
            }) ?? existing,
          ),
        };
      } catch (err) {
        const safe = cleanUntrusted(
          scrubValues(
            logger,
            err instanceof Error ? err.message : "verification failed",
            token,
          ),
        ).slice(0, 500);
        return {
          account: toView(
            repo.update(userId, params.id, {
              status: "error",
              last_error: safe,
              updated_at: at,
            }) ?? existing,
          ),
        };
      } finally {
        release();
      }
    },

    "git.repos": async (
      conn,
      params,
    ): Promise<{ repos: GitRepoSummary[]; hasMore: boolean }> => {
      const userId = conn.identity.userId;
      const { row, token } = resolveAccountForOwner(
        userId,
        params.accountId,
        "git.repos",
      );
      return withSecret(token, "failed listing repositories", async () => {
        const res = await api.listRepos(
          creds(row, isOwnerUser(userId)),
          token,
          {
            ...(params.query !== undefined ? { query: params.query } : {}),
            ...(params.page !== undefined ? { page: params.page } : {}),
            perPage: 100,
          },
        );
        repo.touchUse(userId, row.id, now());
        return res;
      });
    },

    "git.bot.sync": async (conn, params) => ({
      results: await syncBotRepos(conn.identity.userId, params.botId, {
        ...(params.accountId ? { accountId: params.accountId } : {}),
        ...(params.owner ? { owner: params.owner } : {}),
        ...(params.name ? { name: params.name } : {}),
        force: true,
      }),
    }),

    "git.workspace.diff": async (conn, params) => {
      const bot = storage.bots.get(conn.identity.userId, params.botId);
      if (!bot) throw new RpcError(ErrorCode.NotFound, "no bot by that id");
      const wsRoot = resolve(botWorkspace(dataDir, bot.id));
      const seen = new Set<string>();
      const targets: {
        dir: string;
        label: string;
        owner?: string;
        name?: string;
      }[] = [];
      const ownerF = params.owner?.trim().toLowerCase();
      const nameF = params.name?.trim().toLowerCase();

      for (const a of bot.repos ?? []) {
        if (
          (ownerF && a.owner.toLowerCase() !== ownerF) ||
          (nameF && a.name.toLowerCase() !== nameF)
        )
          continue;
        const dir = resolve(localPathOf(bot.id, a));
        if (
          (!dir.startsWith(`${wsRoot}${sep}`) && dir !== wsRoot) ||
          seen.has(dir)
        )
          continue;
        seen.add(dir);
        targets.push({
          dir,
          label: `${a.owner}/${a.name}`,
          owner: a.owner,
          name: a.name,
        });
      }

      if (!ownerF && !nameF) {
        if (!seen.has(wsRoot) && (await pathExists(join(wsRoot, ".git")))) {
          seen.add(wsRoot);
          targets.push({ dir: wsRoot, label: `${bot.name} workspace` });
        }
        try {
          for (const d of await readdir(wsRoot, { withFileTypes: true })) {
            if (
              !d.isDirectory() ||
              d.isSymbolicLink() ||
              d.name === "repos" ||
              d.name.startsWith(".")
            )
              continue;
            const sub = resolve(wsRoot, d.name);
            if (
              sub.startsWith(`${wsRoot}${sep}`) &&
              !seen.has(sub) &&
              (await pathExists(join(sub, ".git")))
            ) {
              seen.add(sub);
              targets.push({ dir: sub, label: d.name });
            }
          }
        } catch {}
      }

      const entries: GitWorkspaceDiffEntry[] = [];
      for (const t of targets.slice(0, LIMITS.list)) {
        const res = await diffClone({ targetDir: t.dir, logger });
        if (!res) continue;
        entries.push({
          label: cleanUntrusted(t.label).slice(0, 260) || "workspace",
          ...(t.owner ? { owner: t.owner } : {}),
          ...(t.name ? { name: t.name } : {}),
          branch: cleanUntrusted(res.branch).slice(0, 256),
          headSha: cleanUntrusted(res.headSha).slice(0, 64),
          dirty: res.dirty,
          changedFiles: res.changedFiles,
          untrackedFiles: res.untrackedFiles.map((f) =>
            cleanUntrusted(f).slice(0, 512),
          ),
          diff: cleanUntrusted(res.diff),
          truncated: res.truncated,
        });
      }
      return { entries };
    },
  };

  const qActiveRepoGrant = storage.db.query<
    { present: number },
    [string, string, string]
  >(
    "SELECT 1 AS present FROM bot_permission_grants WHERE user_id = ? AND bot_id = ? AND kind = 'repo' AND target_key = ? LIMIT 1",
  );

  const cleanupRemovedRepoGrants = (removed: readonly RemovedRepoGrant[]) => {
    if (removed.length === 0) return;
    const byBot = new Map<BotId, BotRepoAccess[]>();
    for (const item of removed) {
      const targetKey = repoTargetKey(item.repo);
      const bot = storage.bots.get(item.userId, item.botId);
      const permanentKeys = new Set(
        (bot?.repos ?? []).map((r) => repoTargetKey(r)),
      );
      if (permanentKeys.has(targetKey)) continue;
      // Do not wipe a shared bot clone directory while another task/run still holds a grant.
      try {
        if (qActiveRepoGrant.get(item.userId, item.botId, targetKey)) continue;
      } catch {
        // Older in-memory test DBs without v139 table fall through cleanly.
      }
      const list = byBot.get(item.botId) ?? [];
      list.push(item.repo);
      byBot.set(item.botId, list);
    }
    for (const [botId, repos] of byBot) {
      void cleanupRemovedRepos(botId, repos).catch(() => {});
    }
  };

  return {
    handler: { client: { methods } } satisfies ConnectionHandler,
    tools,
    listAccounts(userId: UserId): GitAccountView[] {
      return repo.list(userId).map(toView);
    },
    getAccount(
      userId: UserId,
      id: GitAccountId,
    ): { provider: GitProviderKind; baseUrl: string } | null {
      const row = repo.get(userId, id);
      return row ? { provider: row.provider, baseUrl: row.base_url } : null;
    },
    localPathOf,
    syncBotRepos,
    cleanupRemovedRepos,
    cleanupRemovedRepoGrants,
    async prepareBotRepos(userId: UserId, bot: Bot, signal?: AbortSignal) {
      if (bot.userId !== userId || !bot.repos?.length) return;
      try {
        await syncBotRepos(userId, bot.id, {
          force: false,
          skipUnverified: true,
          ...(signal ? { signal } : {}),
          forBot: bot,
        });
      } catch (err) {
        logger.warn("failed preparing bot Git repositories", {
          botId: bot.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    onBotReposChange(
      userId: UserId,
      botId: BotId,
      current: readonly BotRepoAccess[],
      removed: readonly BotRepoAccess[],
    ) {
      void cleanupRemovedRepos(botId, removed).catch(() => {});
      if (current.length > 0) {
        void syncBotRepos(userId, botId, {
          force: false,
          skipUnverified: true,
        }).catch((err) => {
          logger.warn("initial background clone for bot repositories failed", {
            botId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    },
    promptContext(userId: UserId, bot: Bot) {
      if (bot.userId !== userId || !bot.repos?.length) return "";
      const entries = bot.repos.map((r) => {
        const acc = repo.get(userId, r.accountId);
        return [
          `- ${r.owner}/${r.name} (${r.provider} @ ${r.baseUrl})`,
          `  default branch: ${r.defaultBranch ?? "main"}`,
          `  permission: ${PERM_LABEL[r.permission]}`,
          `  local clone path: ${localPathOf(bot.id, r)}`,
          ...(acc?.status === "unverified"
            ? [
                "  note: account saved without Hub verification (may only be reachable via a paired Node)",
              ]
            : []),
        ].join("\n");
      });
      return [
        "## Git repositories",
        "You have access to the following GitHub/Forgejo repositories. Local clones live at the workspace paths listed below so you can inspect, edit, branch, and commit locally with shell/file tools:",
        entries.join("\n"),
        "Credentials are never stored in `.git/config`. Use `repo_sync` to clone/fetch/pull updates, `repo_push` to push committed branches cleanly according to each repo's permission tier, and `repo_read`, `repo_issues`, `repo_prs`, `repo_create_issue`, `repo_create_pr`, `repo_comment`, and `repo_merge_pr` for GitHub/Forgejo operations.",
      ].join("\n\n");
    },
  };
}

export type GitService = ReturnType<typeof createGitService>;
