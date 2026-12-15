import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmSync } from "node:fs";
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
  storage: Pick<Storage, "db" | "bots">;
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

function toView(row: GitAccountRow): GitAccountView {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    baseUrl: row.base_url,
    ...(row.username ? { username: row.username } : {}),
    ...(row.email ? { email: row.email } : {}),
    status: row.status,
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_used_at !== null ? { lastUsedAt: row.last_used_at } : {}),
  };
}

function repoSyncKey(
  botId: BotId,
  r: Pick<BotRepoAccess, "accountId" | "owner" | "name">,
): string {
  return `${botId}:${r.accountId}:${r.owner.toLowerCase()}/${r.name.toLowerCase()}`;
}

function createGitAccountsRepo(db: Database) {
  const cols = `id, user_id, provider, label, base_url, username, email, vault_ref, status, last_error, created_at, updated_at, last_used_at`;

  return {
    list(userId: UserId): GitAccountRow[] {
      return db
        .query<GitAccountRow, [string]>(
          `SELECT ${cols} FROM git_accounts WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId);
    },
    get(userId: UserId, id: GitAccountId): GitAccountRow | null {
      return (
        db
          .query<GitAccountRow, [string, string]>(
            `SELECT ${cols} FROM git_accounts WHERE id = ? AND user_id = ?`,
          )
          .get(id, userId) ?? null
      );
    },
    insert(row: GitAccountRow): void {
      db.query(
        `INSERT INTO git_accounts (${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.user_id,
        row.provider,
        row.label,
        row.base_url,
        row.username,
        row.email,
        row.vault_ref,
        row.status,
        row.last_error,
        row.created_at,
        row.updated_at,
        row.last_used_at,
      );
    },
    update(
      userId: UserId,
      id: GitAccountId,
      patch: Partial<{
        label: string;
        username: string | null;
        email: string | null;
        vault_ref: string;
        status: "connected" | "unverified" | "error";
        last_error: string | null;
        updated_at: number;
        last_used_at: number | null;
      }>,
    ): GitAccountRow | null {
      const existing = this.get(userId, id);
      if (!existing) return null;
      const next: GitAccountRow = { ...existing, ...patch };
      db.query(
        `UPDATE git_accounts
         SET label = ?, username = ?, email = ?, vault_ref = ?, status = ?, last_error = ?, updated_at = ?, last_used_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        next.label,
        next.username,
        next.email,
        next.vault_ref,
        next.status,
        next.last_error,
        next.updated_at,
        next.last_used_at,
        id,
        userId,
      );
      return next;
    },
    touchUse(userId: UserId, id: GitAccountId, at: number): void {
      db.query(
        `UPDATE git_accounts SET last_used_at = ? WHERE id = ? AND user_id = ?`,
      ).run(at, id, userId);
    },
    remove(userId: UserId, id: GitAccountId): boolean {
      const info = db
        .query(`DELETE FROM git_accounts WHERE id = ? AND user_id = ?`)
        .run(id, userId);
      return info.changes > 0;
    },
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

  const localPathOf = (botId: BotId, access: BotRepoAccess): string =>
    repoLocalDir(
      botWorkspace(dataDir, botId),
      access.baseUrl,
      access.owner,
      access.name,
    );

  const resolveAccountForOwner = (
    userId: UserId,
    id: GitAccountId,
    tool: string,
  ): { row: GitAccountRow; token: string } => {
    const row = repo.get(userId, id);
    if (!row) {
      throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
    }
    const found = items.resolveForOwner(userId, row.vault_ref, {
      type: "api_key",
      tool,
    });
    if ("error" in found) {
      throw new RpcError(ErrorCode.InvalidParams, found.error);
    }
    return { row, token: found.values.key };
  };

  const resolveAccountForBot = (
    ctx: Pick<HubToolContext, "userId" | "bot">,
    id: GitAccountId,
    tool: string,
  ):
    | {
        row: GitAccountRow;
        account: {
          id: GitAccountId;
          provider: GitProviderKind;
          baseUrl: string;
          username?: string;
          email?: string;
          label: string;
        };
        token: string;
      }
    | { error: string } => {
    if (ctx.bot.userId !== ctx.userId) {
      return {
        error:
          "this bot belongs to another user, so it cannot use your Git accounts",
      };
    }
    const row = repo.get(ctx.userId, id);
    if (!row) {
      return { error: "the configured Git account is no longer connected" };
    }
    const found = items.resolveForBot(
      { userId: ctx.userId, bot: { id: ctx.bot.id, userId: ctx.bot.userId } },
      row.vault_ref,
      { type: "api_key", tool },
    );
    if ("error" in found) {
      return { error: found.error };
    }
    return {
      row,
      account: {
        id: row.id,
        provider: row.provider,
        baseUrl: row.base_url,
        label: row.label,
        ...(row.username ? { username: row.username } : {}),
        ...(row.email ? { email: row.email } : {}),
      },
      token: found.values.key,
    };
  };

  const syncSingleRepo = async (
    userId: UserId,
    bot: Bot,
    access: BotRepoAccess,
    opts: { force: boolean; signal?: AbortSignal; useBotAuth: boolean },
  ): Promise<GitRepoSyncEntry> => {
    const targetDir = localPathOf(bot.id, access);
    const key = repoSyncKey(bot.id, access);
    let token = "";
    let accountRow: GitAccountRow;
    if (opts.useBotAuth) {
      const resolved = resolveAccountForBot(
        { userId, bot },
        access.accountId,
        "git.bot.sync",
      );
      if ("error" in resolved) {
        return {
          accountId: access.accountId,
          owner: access.owner,
          name: access.name,
          ok: false,
          error: resolved.error,
        };
      }
      accountRow = resolved.row;
      token = resolved.token;
    } else {
      const resolved = resolveAccountForOwner(
        userId,
        access.accountId,
        "git.bot.sync",
      );
      accountRow = resolved.row;
      token = resolved.token;
    }

    if (
      !opts.force &&
      existsSync(join(targetDir, ".git")) &&
      now() - (lastSyncedAt.get(key) ?? 0) < SYNC_FRESH_MS
    ) {
      return {
        accountId: access.accountId,
        owner: access.owner,
        name: access.name,
        ok: true,
        status: "clean",
        ...(access.defaultBranch
          ? { defaultBranch: access.defaultBranch }
          : {}),
        localPath: targetDir,
      };
    }

    try {
      const res = await syncClone({
        targetDir,
        cloneUrl: cloneUrlOf(accountRow.base_url, access.owner, access.name),
        ...(accountRow.username ? { username: accountRow.username } : {}),
        token,
        gitName: accountRow.username ?? accountRow.label,
        ...(accountRow.email ? { gitEmail: accountRow.email } : {}),
        ...(access.defaultBranch
          ? { defaultBranch: access.defaultBranch }
          : {}),
        timeoutMs: opts.force ? 60_000 : 25_000,
        ...(opts.signal ? { signal: opts.signal } : {}),
        logger,
      });
      const at = now();
      lastSyncedAt.set(key, at);
      repo.touchUse(userId, accountRow.id, at);
      return {
        accountId: access.accountId,
        owner: access.owner,
        name: access.name,
        ok: true,
        status: res.status,
        branch: res.branch,
        headSha: res.headSha,
        defaultBranch: res.defaultBranch,
        localPath: res.localPath,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : "sync failed";
      return {
        accountId: access.accountId,
        owner: access.owner,
        name: access.name,
        ok: false,
        error: scrubValues(logger, rawMsg, token).slice(0, 500),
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
    if (!bot) {
      throw new RpcError(ErrorCode.NotFound, "no bot by that id");
    }
    const entries = (bot.repos ?? []).filter((r) => {
      if (opts.accountId && r.accountId !== opts.accountId) return false;
      if (opts.owner && r.owner.toLowerCase() !== opts.owner.toLowerCase()) {
        return false;
      }
      if (opts.name && r.name.toLowerCase() !== opts.name.toLowerCase()) {
        return false;
      }
      return true;
    });
    const results: GitRepoSyncEntry[] = [];
    for (const r of entries) {
      if (opts.signal?.aborted) break;
      if (opts.skipUnverified) {
        const acc = repo.get(userId, r.accountId);
        if (acc?.status === "unverified") continue;
      }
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

  const cleanupRemovedRepos = (
    botId: BotId,
    removed: readonly BotRepoAccess[],
  ): void => {
    const reposRoot = resolve(botWorkspace(dataDir, botId), "repos");
    for (const r of removed) {
      lastSyncedAt.delete(repoSyncKey(botId, r));
      try {
        const targetDir = localPathOf(botId, r);
        if (!targetDir.startsWith(reposRoot + sep)) continue;
        if (existsSync(targetDir)) {
          rmSync(targetDir, { recursive: true, force: true });
        }
        // Prune empty owner and host parent folders up to `repos/`.
        let cur = dirname(targetDir);
        while (cur.startsWith(reposRoot + sep) && existsSync(cur)) {
          if (readdirSync(cur).length > 0) break;
          rmSync(cur, { recursive: true, force: true });
          cur = dirname(cur);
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

  const tools: HubTool[] = gitRepoTools({
    api,
    logger,
    localPathOf,
    resolveAccountForBot: (ctx, id, tool) => {
      const resolved = resolveAccountForBot(ctx, id, tool);
      if ("error" in resolved) return resolved;
      return { account: resolved.account, token: resolved.token };
    },
    syncRepo: async (ctx, access) => {
      const resolved = resolveAccountForBot(ctx, access.accountId, "repo_sync");
      if ("error" in resolved) throw new GitPermissionError(resolved.error);
      const targetDir = localPathOf(ctx.bot.id, access);
      const res = await syncClone({
        targetDir,
        cloneUrl: cloneUrlOf(resolved.row.base_url, access.owner, access.name),
        ...(resolved.row.username ? { username: resolved.row.username } : {}),
        token: resolved.token,
        gitName: resolved.row.username ?? resolved.row.label,
        ...(resolved.row.email ? { gitEmail: resolved.row.email } : {}),
        ...(access.defaultBranch
          ? { defaultBranch: access.defaultBranch }
          : {}),
        timeoutMs: 60_000,
        signal: ctx.signal,
        logger,
      });
      const at = now();
      lastSyncedAt.set(repoSyncKey(ctx.bot.id, access), at);
      repo.touchUse(ctx.userId, resolved.row.id, at);
      return res;
    },
    pushRepo: async (ctx, access, opts) => {
      const resolved = resolveAccountForBot(ctx, access.accountId, "repo_push");
      if ("error" in resolved) throw new GitPermissionError(resolved.error);
      return pushClone({
        targetDir: localPathOf(ctx.bot.id, access),
        cloneUrl: cloneUrlOf(resolved.row.base_url, access.owner, access.name),
        ...(resolved.row.username ? { username: resolved.row.username } : {}),
        token: resolved.token,
        permission: access.permission,
        ...(access.defaultBranch
          ? { defaultBranch: access.defaultBranch }
          : {}),
        ...(opts.branch ? { branch: opts.branch } : {}),
        ...(opts.force ? { force: true } : {}),
        timeoutMs: 60_000,
        signal: ctx.signal,
        logger,
      });
    },
    markUsed: (userId, id) => {
      repo.touchUse(userId, id, now());
    },
  });

  const methods: NonNullable<
    PeerHandler<typeof ClientToHub, ClientConnection>["methods"]
  > = {
    "git.account.list": (conn) => ({
      accounts: repo.list(conn.identity.userId).map(toView),
    }),

    "git.account.add": async (conn, params) => {
      const userId = conn.identity.userId;
      const norm = normalizeGitBaseUrl(params.provider, params.baseUrl);
      if ("error" in norm) {
        throw new RpcError(ErrorCode.InvalidParams, norm.error);
      }
      const id = newId("gitAccount");
      const shouldVerify = params.verify !== false;
      const explicitUsername = params.username?.trim() || undefined;
      let whoami: { username: string; email?: string } | undefined;
      if (shouldVerify) {
        const release = logger.addSecret(params.token);
        try {
          whoami = await api.whoami(
            { id, provider: params.provider, baseUrl: norm.baseUrl },
            params.token,
          );
        } catch (err) {
          release();
          const msg =
            err instanceof Error ? err.message : "verification failed";
          throw new RpcError(
            ErrorCode.InvalidParams,
            scrubValues(logger, msg, params.token),
          );
        }
        release();
      }

      const label = params.label.trim();
      const rawUsername = explicitUsername ?? whoami?.username ?? null;
      const email = params.email?.trim() || whoami?.email || null;
      const item = items.add(userId, {
        type: "api_key",
        fields: {
          name: `Git: ${label}`.slice(0, 128),
          service: "custom",
          hosts: norm.vaultHosts,
          bots: "all",
        },
        values: { type: "api_key", key: params.token },
        source: "settings",
      });

      const at = now();
      const row: GitAccountRow = {
        id,
        user_id: userId,
        provider: params.provider,
        label,
        base_url: norm.baseUrl,
        username: rawUsername ? cleanUntrusted(rawUsername) : null,
        email: email ? cleanUntrusted(email) : null,
        vault_ref: item.id,
        status: shouldVerify ? "connected" : "unverified",
        last_error: null,
        created_at: at,
        updated_at: at,
        last_used_at: shouldVerify ? at : null,
      };
      try {
        repo.insert(row);
      } catch (err) {
        items.removeOwned(userId, item.id);
        throw err;
      }
      options.onChange?.();
      return { account: toView(row) };
    },

    "git.account.update": async (conn, params) => {
      const userId = conn.identity.userId;
      const existing = repo.get(userId, params.id);
      if (!existing) {
        throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
      }
      const at = now();
      let nextVaultRef = existing.vault_ref;
      let nextUsername = existing.username;
      let nextStatus = existing.status;
      let nextLastError = existing.last_error;
      let nextLastUsedAt = existing.last_used_at;

      if (params.username !== undefined) {
        const trimmedUsername =
          params.username === null ? "" : params.username.trim();
        nextUsername = trimmedUsername ? cleanUntrusted(trimmedUsername) : null;
      }

      if (params.token !== undefined) {
        const norm = normalizeGitBaseUrl(existing.provider, existing.base_url);
        if ("error" in norm) {
          throw new RpcError(ErrorCode.InvalidParams, norm.error);
        }
        const shouldVerify = params.verify !== false;
        if (shouldVerify) {
          const release = logger.addSecret(params.token);
          try {
            const whoami = await api.whoami(
              {
                id: existing.id,
                provider: existing.provider,
                baseUrl: existing.base_url,
              },
              params.token,
            );
            if (params.username === undefined) {
              nextUsername = cleanUntrusted(whoami.username);
            }
            nextStatus = "connected";
            nextLastError = null;
            nextLastUsedAt = at;
          } catch (err) {
            release();
            const msg =
              err instanceof Error ? err.message : "verification failed";
            throw new RpcError(
              ErrorCode.InvalidParams,
              scrubValues(logger, msg, params.token),
            );
          }
          release();
        } else {
          nextStatus = "unverified";
          nextLastError = null;
        }

        const nextLabel = params.label?.trim() || existing.label;
        const item = items.add(userId, {
          type: "api_key",
          fields: {
            name: `Git: ${nextLabel}`.slice(0, 128),
            service: "custom",
            hosts: norm.vaultHosts,
            bots: "all",
          },
          values: { type: "api_key", key: params.token },
          source: "settings",
        });
        nextVaultRef = item.id;
      }

      const updated = repo.update(userId, params.id, {
        ...(params.label !== undefined ? { label: params.label.trim() } : {}),
        ...(params.email !== undefined
          ? {
              email: params.email === null ? null : params.email.trim() || null,
            }
          : {}),
        vault_ref: nextVaultRef,
        username: nextUsername,
        status: nextStatus,
        last_error: nextLastError,
        updated_at: at,
        last_used_at: nextLastUsedAt,
      });
      if (!updated) {
        if (nextVaultRef !== existing.vault_ref) {
          items.removeOwned(userId, nextVaultRef);
        }
        throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
      }
      if (nextVaultRef !== existing.vault_ref) {
        try {
          items.removeOwned(userId, existing.vault_ref);
        } catch {
          // best effort
        }
      }
      options.onChange?.();
      return { account: toView(updated) };
    },

    "git.account.remove": (conn, params) => {
      const userId = conn.identity.userId;
      const existing = repo.get(userId, params.id);
      if (!existing) return { removed: false };
      const removed = repo.remove(userId, params.id);
      if (!removed) return { removed: false };
      try {
        items.removeOwned(userId, existing.vault_ref);
      } catch {
        // best effort
      }

      for (const bot of storage.bots.list(userId)) {
        if (!bot.repos?.some((r) => r.accountId === params.id)) continue;
        const stripped = bot.repos.filter((r) => r.accountId === params.id);
        const remaining = bot.repos.filter((r) => r.accountId !== params.id);
        const updatedBot = storage.bots.update(userId, bot.id, {
          repos: remaining,
        });
        if (updatedBot) {
          stream.commit((emit) => {
            emit(userId, {
              type: "bot.changed",
              data: { bot: updatedBot },
            });
          });
        }
        cleanupRemovedRepos(bot.id, stripped);
      }
      options.onChange?.();
      return { removed: true };
    },

    "git.account.test": async (conn, params) => {
      const userId = conn.identity.userId;
      const existing = repo.get(userId, params.id);
      if (!existing) {
        throw new RpcError(ErrorCode.NotFound, "no Git account by that id");
      }
      const at = now();
      const found = items.resolveForOwner(userId, existing.vault_ref, {
        type: "api_key",
        tool: "git.account.test",
      });
      if ("error" in found) {
        const updated = repo.update(userId, params.id, {
          status: "error",
          last_error: found.error,
          updated_at: at,
        });
        return { account: toView(updated ?? existing) };
      }
      const token = found.values.key;
      const release = logger.addSecret(token);
      try {
        const whoami = await api.whoami(
          {
            id: existing.id,
            provider: existing.provider,
            baseUrl: existing.base_url,
          },
          token,
        );
        const updated = repo.update(userId, params.id, {
          username: cleanUntrusted(whoami.username),
          status: "connected",
          last_error: null,
          last_used_at: at,
          updated_at: at,
        });
        return { account: toView(updated ?? existing) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "verification failed";
        const safeMsg = cleanUntrusted(scrubValues(logger, msg, token)).slice(
          0,
          500,
        );
        const updated = repo.update(userId, params.id, {
          status: "error",
          last_error: safeMsg,
          updated_at: at,
        });
        return { account: toView(updated ?? existing) };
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
      const release = logger.addSecret(token);
      try {
        const res = await api.listRepos(
          {
            id: row.id,
            provider: row.provider,
            baseUrl: row.base_url,
          },
          token,
          {
            ...(params.query !== undefined ? { query: params.query } : {}),
            ...(params.page !== undefined ? { page: params.page } : {}),
            perPage: 100,
          },
        );
        repo.touchUse(userId, row.id, now());
        return res;
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "failed listing repositories";
        throw new RpcError(
          ErrorCode.InvalidParams,
          scrubValues(logger, msg, token),
        );
      } finally {
        release();
      }
    },

    "git.bot.sync": async (conn, params) => {
      const results = await syncBotRepos(conn.identity.userId, params.botId, {
        ...(params.accountId ? { accountId: params.accountId } : {}),
        ...(params.owner ? { owner: params.owner } : {}),
        ...(params.name ? { name: params.name } : {}),
        force: true,
      });
      return { results };
    },

    "git.workspace.diff": async (conn, params) => {
      const userId = conn.identity.userId;
      const bot = storage.bots.get(userId, params.botId);
      if (!bot) {
        throw new RpcError(ErrorCode.NotFound, "no bot by that id");
      }
      const wsRoot = resolve(botWorkspace(dataDir, bot.id));
      const seenDirs = new Set<string>();
      const targets: {
        dir: string;
        label: string;
        owner?: string;
        name?: string;
      }[] = [];

      const ownerFilter = params.owner?.trim().toLowerCase();
      const nameFilter = params.name?.trim().toLowerCase();

      for (const access of bot.repos ?? []) {
        if (ownerFilter && access.owner.toLowerCase() !== ownerFilter) continue;
        if (nameFilter && access.name.toLowerCase() !== nameFilter) continue;
        const dir = resolve(localPathOf(bot.id, access));
        if (!dir.startsWith(`${wsRoot}${sep}`) && dir !== wsRoot) continue;
        if (seenDirs.has(dir)) continue;
        seenDirs.add(dir);
        targets.push({
          dir,
          label: `${access.owner}/${access.name}`,
          owner: access.owner,
          name: access.name,
        });
      }

      if (!ownerFilter && !nameFilter) {
        if (!seenDirs.has(wsRoot) && existsSync(join(wsRoot, ".git"))) {
          seenDirs.add(wsRoot);
          targets.push({ dir: wsRoot, label: `${bot.name} workspace` });
        }
        try {
          for (const dirent of readdirSync(wsRoot, { withFileTypes: true })) {
            if (
              !dirent.isDirectory() ||
              dirent.isSymbolicLink() ||
              dirent.name === "repos" ||
              dirent.name.startsWith(".")
            ) {
              continue;
            }
            const sub = resolve(wsRoot, dirent.name);
            if (!sub.startsWith(`${wsRoot}${sep}`) || seenDirs.has(sub)) {
              continue;
            }
            if (existsSync(join(sub, ".git"))) {
              seenDirs.add(sub);
              targets.push({ dir: sub, label: dirent.name });
            }
          }
        } catch {
          // workspace unreadable or empty
        }
      }

      const entries: GitWorkspaceDiffEntry[] = [];
      for (const target of targets.slice(0, LIMITS.list)) {
        const res = await diffClone({ targetDir: target.dir, logger });
        if (!res) continue;
        entries.push({
          label: cleanUntrusted(target.label).slice(0, 260) || "workspace",
          ...(target.owner ? { owner: target.owner } : {}),
          ...(target.name ? { name: target.name } : {}),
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

  const handler: ConnectionHandler = {
    client: { methods },
  };

  return {
    handler,
    tools,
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
    async prepareBotRepos(
      userId: UserId,
      bot: Bot,
      signal?: AbortSignal,
    ): Promise<void> {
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
    ): void {
      cleanupRemovedRepos(botId, removed);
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
    promptContext(userId: UserId, bot: Bot): string {
      if (bot.userId !== userId || !bot.repos?.length) return "";
      const entries = bot.repos.map((r) => {
        const dir = localPathOf(bot.id, r);
        const acc = repo.get(userId, r.accountId);
        return [
          `- ${r.owner}/${r.name} (${r.provider} @ ${r.baseUrl})`,
          `  default branch: ${r.defaultBranch ?? "main"}`,
          `  permission: ${PERM_LABEL[r.permission]}`,
          `  local clone path: ${dir}`,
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
