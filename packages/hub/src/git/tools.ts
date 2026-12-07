import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type Bot,
  type BotRepoAccess,
  type BotRepoPermission,
  defineTool,
  LIMITS,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Logger } from "../log.ts";
import { scrubError, scrubValues } from "../secrets/redact.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import { type GitAccountCredentials, type GitApi, GitApiError } from "./api.ts";
import { parseRepoRef } from "./url.ts";
import {
  GitPermissionError,
  GitWorkspaceError,
  type PushRepoResult,
  type SyncRepoResult,
} from "./workspace.ts";

export interface GitResolvedBotAccount {
  account: GitAccountCredentials & {
    username?: string;
    email?: string;
    label: string;
  };
  token: string;
}

export interface GitToolsDeps {
  api: GitApi;
  logger: Logger;
  localPathOf: (botId: Bot["id"], repo: BotRepoAccess) => string;
  resolveAccountForBot: (
    ctx: Pick<HubToolContext, "userId" | "bot">,
    accountId: BotRepoAccess["accountId"],
    tool: string,
  ) => GitResolvedBotAccount | { error: string };
  syncRepo: (
    ctx: HubToolContext,
    repo: BotRepoAccess,
  ) => Promise<SyncRepoResult>;
  pushRepo: (
    ctx: HubToolContext,
    repo: BotRepoAccess,
    opts: { branch?: string; force?: boolean },
  ) => Promise<PushRepoResult>;
  markUsed: (
    userId: HubToolContext["userId"],
    accountId: BotRepoAccess["accountId"],
  ) => void;
}

const MAX_REPOS_SUMMARY = 300;
const PERM_LABEL: Record<BotRepoPermission, string> = {
  read: "read-only",
  branch_pr: "branches & PRs",
  write: "full write",
};

function hasAnyRepo(userId: HubToolContext["userId"], bot?: Bot): boolean {
  return Boolean(bot && bot.userId === userId && (bot.repos?.length ?? 0) > 0);
}

function hasBranchPr(userId: HubToolContext["userId"], bot?: Bot): boolean {
  return Boolean(
    bot &&
      bot.userId === userId &&
      (bot.repos ?? []).some(
        (r) => r.permission === "branch_pr" || r.permission === "write",
      ),
  );
}

function hasWrite(userId: HubToolContext["userId"], bot?: Bot): boolean {
  return Boolean(
    bot &&
      bot.userId === userId &&
      (bot.repos ?? []).some((r) => r.permission === "write"),
  );
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}

export function resolveBotRepo(
  bot: Bot,
  raw?: string,
): BotRepoAccess | { error: string } {
  const repos = bot.repos ?? [];
  if (repos.length === 0) {
    return {
      error: "This bot does not have access to any Git repositories.",
    };
  }
  const available = repos.map((r) => `${r.owner}/${r.name}`).join(", ");
  const query = raw?.trim();
  if (!query) {
    if (repos.length === 1 && repos[0]) return repos[0];
    return {
      error: `Specify which repository in \`repo\` (${available}).`,
    };
  }
  const parsed = parseRepoRef(query);
  if (parsed) {
    const ownerL = parsed.owner.toLowerCase();
    const nameL = parsed.name.toLowerCase();
    const matches = repos.filter((r) => {
      if (r.owner.toLowerCase() !== ownerL || r.name.toLowerCase() !== nameL) {
        return false;
      }
      if (parsed.host && hostOf(r.baseUrl) !== parsed.host) return false;
      return true;
    });
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1) {
      return {
        error: `Multiple accounts match ${parsed.owner}/${parsed.name}; pass the full repository URL to disambiguate.`,
      };
    }
  } else if (!query.includes("/")) {
    const nameL = query.toLowerCase();
    const matches = repos.filter((r) => r.name.toLowerCase() === nameL);
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1) {
      return {
        error: `Multiple repositories are named "${query}"; use owner/repo (${available}).`,
      };
    }
  }
  return {
    error: `Repository "${query}" is not granted to this bot (available: ${available}).`,
  };
}

function scrubResult(
  logger: Logger,
  result: HubToolResult,
  ...secrets: string[]
): HubToolResult {
  const output = scrubValues(logger, result.output, ...secrets);
  return {
    ...result,
    output,
    ...(result.error
      ? { error: scrubError(logger, result.error, ...secrets) }
      : {}),
  };
}

function okResult(text: string): HubToolResult {
  const clipped = clipOutput(stripInvisible(text), LIMITS.toolOutput);
  return { status: "ok", ...clipped };
}

function mapFailure(error: unknown): HubToolResult {
  if (error instanceof GitPermissionError) {
    return toolError("forbidden", error.message);
  }
  if (error instanceof GitWorkspaceError) {
    return toolError("failed", error.message);
  }
  if (error instanceof GitApiError) {
    if (error.status === 401 || error.status === 403) {
      return toolError("auth_failed", error.message);
    }
    if (error.status === 404) {
      return toolError("not_found", error.message);
    }
    return toolError("failed", error.message);
  }
  return toolError("failed", "Git repository operation failed.");
}

const repoParam = z.string().trim().min(1).max(MAX_REPOS_SUMMARY).optional();

const repoListDef = defineTool({
  name: "repo_list",
  description:
    "List the GitHub and Forgejo repositories this bot has access to, including each repo's permission level (read-only, branches & PRs, or full write) and local clone directory path.",
  params: z.object({}),
  targetable: false,
  risk: "read",
  egress: false,
});

const repoSyncDef = defineTool({
  name: "repo_sync",
  description:
    "Clone or fetch and fast-forward pull one repository (or all granted repositories) into the bot's local workspace.",
  params: z.object({
    repo: repoParam,
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

const repoReadDef = defineTool({
  name: "repo_read",
  description:
    "Read a file or list a directory in a granted GitHub/Forgejo repository over the API (for quick remote reads or refs without checking out locally).",
  params: z.object({
    repo: repoParam,
    path: z.string().max(1000).optional(),
    ref: z.string().trim().min(1).max(128).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

const repoIssuesDef = defineTool({
  name: "repo_issues",
  description:
    "List issues in a granted GitHub/Forgejo repository, or read a single issue with its comments when `number` is given.",
  params: z.object({
    repo: repoParam,
    number: z.number().int().min(1).optional(),
    state: z.enum(["open", "closed", "all"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

const repoPrsDef = defineTool({
  name: "repo_prs",
  description:
    "List pull requests in a granted GitHub/Forgejo repository, or inspect one pull request's details, changed files, and comments when `number` is given.",
  params: z.object({
    repo: repoParam,
    number: z.number().int().min(1).optional(),
    state: z.enum(["open", "closed", "all"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  targetable: false,
  risk: "read",
  egress: true,
});

const repoPushDef = defineTool({
  name: "repo_push",
  description:
    "Push committed local changes from this bot's repository clone to origin. Respects the repository's permission level (disabled for read-only; non-default branches only for branches & PRs).",
  params: z.object({
    repo: repoParam,
    branch: z.string().trim().min(1).max(128).optional(),
    force: z.boolean().optional(),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const repoCreateIssueDef = defineTool({
  name: "repo_create_issue",
  description:
    "Create a new issue in a granted GitHub/Forgejo repository (requires Branches & PRs or Full write access).",
  params: z.object({
    repo: repoParam,
    title: z.string().trim().min(1).max(500),
    body: z.string().max(30_000).optional(),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const repoCreatePrDef = defineTool({
  name: "repo_create_pr",
  description:
    "Open a pull request in a granted GitHub/Forgejo repository (requires Branches & PRs or Full write access).",
  params: z.object({
    repo: repoParam,
    title: z.string().trim().min(1).max(500),
    head: z.string().trim().min(1).max(128),
    base: z.string().trim().min(1).max(128).optional(),
    body: z.string().max(30_000).optional(),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const repoCommentDef = defineTool({
  name: "repo_comment",
  description:
    "Post a comment on an issue or pull request in a granted GitHub/Forgejo repository (requires Branches & PRs or Full write access).",
  params: z.object({
    repo: repoParam,
    number: z.number().int().min(1),
    body: z.string().trim().min(1).max(20_000),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const repoMergePrDef = defineTool({
  name: "repo_merge_pr",
  description:
    "Merge an open pull request in a granted GitHub/Forgejo repository (requires Full write access).",
  params: z.object({
    repo: repoParam,
    number: z.number().int().min(1),
    method: z.enum(["merge", "squash", "rebase"]).optional(),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

export const GIT_TOOL_NAMES = [
  repoListDef.spec.name,
  repoSyncDef.spec.name,
  repoReadDef.spec.name,
  repoIssuesDef.spec.name,
  repoPrsDef.spec.name,
  repoPushDef.spec.name,
  repoCreateIssueDef.spec.name,
  repoCreatePrDef.spec.name,
  repoCommentDef.spec.name,
  repoMergePrDef.spec.name,
] as const;

export function gitRepoTools(deps: GitToolsDeps): HubTool[] {
  const {
    api,
    logger,
    localPathOf,
    resolveAccountForBot,
    syncRepo,
    pushRepo,
    markUsed,
  } = deps;

  const ensureOwner = (ctx: HubToolContext): HubToolResult | null =>
    ctx.bot.userId !== ctx.userId
      ? toolError(
          "forbidden",
          "This bot belongs to another user and cannot access your Git repositories.",
        )
      : null;

  const withRepoApi = async (
    ctx: HubToolContext,
    repoArg: string | undefined,
    minPerm: BotRepoPermission,
    run: (resolved: {
      repo: BotRepoAccess;
      account: GitResolvedBotAccount["account"];
      token: string;
    }) => Promise<HubToolResult>,
  ): Promise<HubToolResult> => {
    const denied = ensureOwner(ctx);
    if (denied) return denied;
    const repo = resolveBotRepo(ctx.bot, repoArg);
    if ("error" in repo) return toolError("invalid_input", repo.error);
    if (minPerm === "branch_pr" && repo.permission === "read") {
      return toolError(
        "forbidden",
        `${repo.owner}/${repo.name} is granted as read-only.`,
      );
    }
    if (minPerm === "write" && repo.permission !== "write") {
      return toolError(
        "forbidden",
        `${repo.owner}/${repo.name} does not have full write access (current: ${PERM_LABEL[repo.permission]}).`,
      );
    }
    const resolved = resolveAccountForBot(ctx, repo.accountId, "git_api");
    if ("error" in resolved) {
      return toolError("auth_failed", resolved.error);
    }
    try {
      const result = await run({
        repo,
        account: resolved.account,
        token: resolved.token,
      });
      markUsed(ctx.userId, repo.accountId);
      return scrubResult(logger, result, resolved.token);
    } catch (err) {
      return scrubResult(logger, mapFailure(err), resolved.token);
    }
  };

  return [
    {
      def: repoListDef,
      source: "file",
      taints: false,
      offeredTo: hasAnyRepo,
      async run(_args, ctx) {
        const denied = ensureOwner(ctx);
        if (denied) return denied;
        const repos = ctx.bot.repos ?? [];
        if (repos.length === 0) {
          return okResult("No Git repositories are configured for this bot.");
        }
        const lines = repos.map((r) => {
          const dir = localPathOf(ctx.bot.id, r);
          const cloned = existsSync(join(dir, ".git"));
          return [
            `- ${r.owner}/${r.name} (${r.provider} @ ${r.baseUrl})`,
            `  permission: ${PERM_LABEL[r.permission]} (${r.permission})`,
            `  default branch: ${r.defaultBranch ?? "main"}`,
            `  local path: ${dir} [${cloned ? "cloned" : "not cloned yet — run repo_sync"}]`,
          ].join("\n");
        });
        return okResult(lines.join("\n"));
      },
    },
    {
      def: repoSyncDef,
      source: "web",
      offeredTo: hasAnyRepo,
      async run(args, ctx) {
        const denied = ensureOwner(ctx);
        if (denied) return denied;
        const rawRepo = typeof args.repo === "string" ? args.repo : undefined;
        let targets: BotRepoAccess[];
        if (rawRepo) {
          const r = resolveBotRepo(ctx.bot, rawRepo);
          if ("error" in r) return toolError("invalid_input", r.error);
          targets = [r];
        } else {
          targets = [...(ctx.bot.repos ?? [])];
          if (targets.length === 0) {
            return toolError(
              "invalid_input",
              "No Git repositories are granted to this bot.",
            );
          }
        }
        const secretsToScrub: string[] = [];
        const lines: string[] = [];
        let allOk = true;
        for (const target of targets) {
          const resolved = resolveAccountForBot(
            ctx,
            target.accountId,
            "repo_sync",
          );
          if (!("error" in resolved)) {
            secretsToScrub.push(resolved.token);
          }
          try {
            const res = await syncRepo(ctx, target);
            lines.push(
              `${target.owner}/${target.name}: ${res.status} (branch ${res.branch}, sha ${res.headSha || "unknown"})\n  path: ${res.localPath}`,
            );
          } catch (err) {
            allOk = false;
            const mapped = mapFailure(err);
            lines.push(
              `${target.owner}/${target.name}: error — ${mapped.output}`,
            );
          }
        }
        const out = okResult(lines.join("\n"));
        return scrubResult(
          logger,
          allOk
            ? out
            : {
                ...out,
                ...(targets.length === 1
                  ? {
                      status: "error" as const,
                      error: { code: "failed", message: out.output },
                    }
                  : {}),
              },
          ...secretsToScrub,
        );
      },
    },
    {
      def: repoReadDef,
      source: "web",
      offeredTo: hasAnyRepo,
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "read",
          async ({ repo, account, token }) => {
            const path = typeof args.path === "string" ? args.path : "";
            const ref = typeof args.ref === "string" ? args.ref : undefined;
            const res = await api.readPath(
              account,
              token,
              repo.owner,
              repo.name,
              path,
              ref,
            );
            if (res.kind === "dir") {
              const rows = (res.entries ?? []).map(
                (e) =>
                  `${e.type === "dir" ? "[dir]" : "[file]"} ${e.path}${e.size !== undefined ? ` (${e.size} B)` : ""}`,
              );
              return okResult(
                `Directory ${repo.owner}/${repo.name}:${res.path}\n${rows.join("\n") || "(empty)"}`,
              );
            }
            return okResult(
              `File ${repo.owner}/${repo.name}:${res.path}${res.sha ? ` (sha ${res.sha})` : ""}${res.truncated ? " [truncated]" : ""}\n\n${res.content ?? ""}`,
            );
          },
        );
      },
    },
    {
      def: repoIssuesDef,
      source: "web",
      offeredTo: hasAnyRepo,
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "read",
          async ({ repo, account, token }) => {
            const issueNum =
              typeof args.number === "number" ? args.number : undefined;
            if (issueNum !== undefined) {
              const issue = await api.getIssue(
                account,
                token,
                repo.owner,
                repo.name,
                issueNum,
              );
              const commentText =
                issue.comments.length > 0
                  ? `\n\nComments (${issue.comments.length}):\n` +
                    issue.comments
                      .map(
                        (c) =>
                          `- ${c.author ?? "unknown"} (${c.createdAt ?? ""}):\n  ${c.body}`,
                      )
                      .join("\n")
                  : "";
              return okResult(
                `#${issue.number} [${issue.state}] ${issue.title}\nURL: ${issue.url}\nAuthor: ${issue.author ?? "unknown"}\nLabels: ${issue.labels.join(", ") || "none"}\n\n${issue.body || "(no description)"}${commentText}`,
              );
            }
            const state =
              args.state === "open" ||
              args.state === "closed" ||
              args.state === "all"
                ? args.state
                : "open";
            const limit = typeof args.limit === "number" ? args.limit : 20;
            const issues = await api.listIssues(
              account,
              token,
              repo.owner,
              repo.name,
              { state, limit },
            );
            if (issues.length === 0) {
              return okResult(
                `No ${state} issues in ${repo.owner}/${repo.name}.`,
              );
            }
            return okResult(
              issues
                .map(
                  (i) =>
                    `#${i.number} [${i.state}] ${i.title}${i.author ? ` (@${i.author})` : ""}${i.labels.length ? ` [${i.labels.join(", ")}]` : ""}\n  ${i.url}`,
                )
                .join("\n"),
            );
          },
        );
      },
    },
    {
      def: repoPrsDef,
      source: "web",
      offeredTo: hasAnyRepo,
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "read",
          async ({ repo, account, token }) => {
            const prNum =
              typeof args.number === "number" ? args.number : undefined;
            if (prNum !== undefined) {
              const pr = await api.getPr(
                account,
                token,
                repo.owner,
                repo.name,
                prNum,
              );
              const filesText =
                pr.files.length > 0
                  ? `\n\nChanged files (${pr.files.length}):\n` +
                    pr.files
                      .map(
                        (f) =>
                          `- ${f.filename} (${f.status}${f.additions !== undefined ? ` +${f.additions}/-${f.deletions ?? 0}` : ""})`,
                      )
                      .join("\n")
                  : "";
              const commentText =
                pr.comments.length > 0
                  ? `\n\nComments (${pr.comments.length}):\n` +
                    pr.comments
                      .map(
                        (c) =>
                          `- ${c.author ?? "unknown"} (${c.createdAt ?? ""}):\n  ${c.body}`,
                      )
                      .join("\n")
                  : "";
              return okResult(
                `PR #${pr.number} [${pr.state}${pr.merged ? ", merged" : ""}${pr.draft ? ", draft" : ""}] ${pr.title}\n${pr.head} -> ${pr.base}\nURL: ${pr.url}\nAuthor: ${pr.author ?? "unknown"}\n\n${pr.body || "(no description)"}${filesText}${commentText}`,
              );
            }
            const state =
              args.state === "open" ||
              args.state === "closed" ||
              args.state === "all"
                ? args.state
                : "open";
            const limit = typeof args.limit === "number" ? args.limit : 20;
            const prs = await api.listPrs(
              account,
              token,
              repo.owner,
              repo.name,
              {
                state,
                limit,
              },
            );
            if (prs.length === 0) {
              return okResult(
                `No ${state} pull requests in ${repo.owner}/${repo.name}.`,
              );
            }
            return okResult(
              prs
                .map(
                  (p) =>
                    `PR #${p.number} [${p.state}${p.draft ? ", draft" : ""}] ${p.title} (${p.head} -> ${p.base})\n  ${p.url}`,
                )
                .join("\n"),
            );
          },
        );
      },
    },
    {
      def: repoPushDef,
      source: "web",
      offeredTo: hasBranchPr,
      summarize: (args) => {
        const r = typeof args.repo === "string" ? args.repo : "repository";
        const b = typeof args.branch === "string" ? ` (${args.branch})` : "";
        return `Push local commits to ${r}${b}`;
      },
      async run(args, ctx) {
        const denied = ensureOwner(ctx);
        if (denied) return denied;
        const repo = resolveBotRepo(
          ctx.bot,
          typeof args.repo === "string" ? args.repo : undefined,
        );
        if ("error" in repo) return toolError("invalid_input", repo.error);
        const resolved = resolveAccountForBot(ctx, repo.accountId, "repo_push");
        if ("error" in resolved)
          return toolError("auth_failed", resolved.error);
        try {
          const res = await pushRepo(ctx, repo, {
            ...(typeof args.branch === "string" ? { branch: args.branch } : {}),
            ...(args.force === true ? { force: true } : {}),
          });
          markUsed(ctx.userId, repo.accountId);
          return scrubResult(
            logger,
            okResult(
              `Pushed ${repo.owner}/${repo.name} branch ${res.branch} (${res.headSha})\n${res.output}`,
            ),
            resolved.token,
          );
        } catch (err) {
          return scrubResult(logger, mapFailure(err), resolved.token);
        }
      },
    },
    {
      def: repoCreateIssueDef,
      source: "web",
      offeredTo: hasBranchPr,
      summarize: (args) => {
        const r = typeof args.repo === "string" ? args.repo : "repository";
        const t = typeof args.title === "string" ? args.title.slice(0, 60) : "";
        return `Create issue in ${r}: "${t}"`;
      },
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "branch_pr",
          async ({ repo, account, token }) => {
            const created = await api.createIssue(
              account,
              token,
              repo.owner,
              repo.name,
              {
                title: String(args.title ?? ""),
                ...(typeof args.body === "string" ? { body: args.body } : {}),
              },
            );
            return okResult(
              `Created issue #${created.number}: ${created.title}\n${created.url}`,
            );
          },
        );
      },
    },
    {
      def: repoCreatePrDef,
      source: "web",
      offeredTo: hasBranchPr,
      summarize: (args) => {
        const r = typeof args.repo === "string" ? args.repo : "repository";
        const head = typeof args.head === "string" ? args.head : "";
        return `Open PR from ${head} in ${r}`;
      },
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "branch_pr",
          async ({ repo, account, token }) => {
            const base =
              typeof args.base === "string" && args.base.trim()
                ? args.base.trim()
                : repo.defaultBranch || "main";
            const created = await api.createPr(
              account,
              token,
              repo.owner,
              repo.name,
              {
                title: String(args.title ?? ""),
                head: String(args.head ?? ""),
                base,
                ...(typeof args.body === "string" ? { body: args.body } : {}),
              },
            );
            return okResult(
              `Created PR #${created.number} (${created.head} -> ${created.base}): ${created.title}\n${created.url}`,
            );
          },
        );
      },
    },
    {
      def: repoCommentDef,
      source: "web",
      offeredTo: hasBranchPr,
      summarize: (args) => {
        const r = typeof args.repo === "string" ? args.repo : "repository";
        const n = typeof args.number === "number" ? args.number : 0;
        return `Comment on #${n} in ${r}`;
      },
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "branch_pr",
          async ({ repo, account, token }) => {
            const res = await api.comment(
              account,
              token,
              repo.owner,
              repo.name,
              Number(args.number),
              String(args.body ?? ""),
            );
            return okResult(
              `Commented on #${args.number} in ${repo.owner}/${repo.name}${res.url ? `\n${res.url}` : ""}`,
            );
          },
        );
      },
    },
    {
      def: repoMergePrDef,
      source: "web",
      offeredTo: hasWrite,
      summarize: (args) => {
        const r = typeof args.repo === "string" ? args.repo : "repository";
        const n = typeof args.number === "number" ? args.number : 0;
        return `Merge PR #${n} in ${r}`;
      },
      async run(args, ctx) {
        return withRepoApi(
          ctx,
          typeof args.repo === "string" ? args.repo : undefined,
          "write",
          async ({ repo, account, token }) => {
            const method =
              args.method === "squash" || args.method === "rebase"
                ? args.method
                : "merge";
            const res = await api.mergePr(
              account,
              token,
              repo.owner,
              repo.name,
              Number(args.number),
              method,
            );
            return okResult(
              `PR #${args.number} merge (${method}): ${res.merged ? "merged" : "not merged"}${res.sha ? ` (sha ${res.sha})` : ""}${res.message ? ` — ${res.message}` : ""}`,
            );
          },
        );
      },
    },
  ];
}
