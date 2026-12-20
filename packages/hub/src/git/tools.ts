import { access } from "node:fs/promises";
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

const PERM_LABEL: Record<BotRepoPermission, string> = {
  read: "read-only",
  branch_pr: "branches & PRs",
  write: "full write",
};
const owned = (u: HubToolContext["userId"], bot?: Bot) =>
  Boolean(bot && bot.userId === u);
const hasAnyRepo = (u: HubToolContext["userId"], bot?: Bot) =>
  owned(u, bot) && (bot?.repos?.length ?? 0) > 0;
const hasBranchPr = (u: HubToolContext["userId"], bot?: Bot) =>
  owned(u, bot) &&
  Boolean(
    bot?.repos?.some(
      (r) => r.permission === "branch_pr" || r.permission === "write",
    ),
  );
const hasWrite = (u: HubToolContext["userId"], bot?: Bot) =>
  owned(u, bot) && Boolean(bot?.repos?.some((r) => r.permission === "write"));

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
  if (!repos.length)
    return { error: "This bot does not have access to any Git repositories." };
  const available = repos.map((r) => `${r.owner}/${r.name}`).join(", ");
  const query = raw?.trim();
  if (!query)
    return repos.length === 1 && repos[0]
      ? repos[0]
      : { error: `Specify which repository in \`repo\` (${available}).` };
  const parsed = parseRepoRef(query);
  if (parsed) {
    const ownerL = parsed.owner.toLowerCase();
    const nameL = parsed.name.toLowerCase();
    const matches = repos.filter(
      (r) =>
        r.owner.toLowerCase() === ownerL &&
        r.name.toLowerCase() === nameL &&
        (!parsed.host || hostOf(r.baseUrl) === parsed.host),
    );
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1)
      return {
        error: `Multiple accounts match ${parsed.owner}/${parsed.name}; pass the full repository URL to disambiguate.`,
      };
  } else if (!query.includes("/")) {
    const nameL = query.toLowerCase();
    const matches = repos.filter((r) => r.name.toLowerCase() === nameL);
    if (matches.length === 1 && matches[0]) return matches[0];
    if (matches.length > 1)
      return {
        error: `Multiple repositories are named "${query}"; use owner/repo (${available}).`,
      };
  }
  return {
    error: `Repository "${query}" is not granted to this bot (available: ${available}).`,
  };
}

const scrubResult = (
  logger: Logger,
  res: HubToolResult,
  ...secrets: string[]
): HubToolResult => ({
  ...res,
  output: scrubValues(logger, res.output, ...secrets),
  ...(res.error ? { error: scrubError(logger, res.error, ...secrets) } : {}),
});
const okResult = (text: string): HubToolResult => ({
  status: "ok",
  ...clipOutput(stripInvisible(text), LIMITS.toolOutput),
});

function mapFailure(error: unknown): HubToolResult {
  if (error instanceof GitPermissionError)
    return toolError("forbidden", error.message);
  if (error instanceof GitWorkspaceError)
    return toolError("failed", error.message);
  if (error instanceof GitApiError) {
    if (error.status === 401 || error.status === 403)
      return toolError("auth_failed", error.message);
    if (error.status === 404) return toolError("not_found", error.message);
    return toolError("failed", error.message);
  }
  return toolError("failed", "Git repository operation failed.");
}

const fmtComments = (
  comments: { author?: string; createdAt?: string; body: string }[],
) =>
  comments.length
    ? `\n\nComments (${comments.length}):\n${comments.map((c) => `- ${c.author ?? "unknown"} (${c.createdAt ?? ""}):\n  ${c.body}`).join("\n")}`
    : "";

const repoParam = z.string().trim().min(1).max(300).optional();
const stateParam = z.enum(["open", "closed", "all"]).optional();
const limitParam = z.number().int().min(1).max(50).optional();
const s = (v: unknown) => (typeof v === "string" ? v : undefined);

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
  const ensureOwner = (ctx: HubToolContext) =>
    ctx.bot.userId !== ctx.userId
      ? toolError(
          "forbidden",
          "This bot belongs to another user and cannot access your Git repositories.",
        )
      : null;

  type RepoRun = (
    r: {
      repo: BotRepoAccess;
      account: GitResolvedBotAccount["account"];
      token: string;
    },
    args: Record<string, unknown>,
    ctx: HubToolContext,
  ) => Promise<HubToolResult>;

  const repoAction = (
    name: string,
    description: string,
    params: z.ZodRawShape,
    opts: {
      risk: "read" | "write";
      minPerm: BotRepoPermission;
      toolId?: string;
      offeredTo: HubTool["offeredTo"];
      summarize?: HubTool["summarize"];
    },
    fn: RepoRun,
  ): HubTool => ({
    def: defineTool({
      name,
      description,
      params: z.object({ repo: repoParam, ...params }),
      targetable: false,
      risk: opts.risk,
      egress: true,
    }),
    source: "web",
    ...(opts.offeredTo !== undefined ? { offeredTo: opts.offeredTo } : {}),
    ...(opts.summarize ? { summarize: opts.summarize } : {}),
    async run(args, ctx) {
      const denied = ensureOwner(ctx);
      if (denied) return denied;
      const repo = resolveBotRepo(ctx.bot, s(args.repo));
      if ("error" in repo) return toolError("invalid_input", repo.error);
      if (opts.minPerm === "branch_pr" && repo.permission === "read") {
        return toolError(
          "forbidden",
          `${repo.owner}/${repo.name} is granted as read-only.`,
        );
      }
      if (opts.minPerm === "write" && repo.permission !== "write") {
        return toolError(
          "forbidden",
          `${repo.owner}/${repo.name} does not have full write access (current: ${PERM_LABEL[repo.permission]}).`,
        );
      }
      const resolved = resolveAccountForBot(
        ctx,
        repo.accountId,
        opts.toolId ?? "git_api",
      );
      if ("error" in resolved) return toolError("auth_failed", resolved.error);
      try {
        const res = await fn(
          { repo, account: resolved.account, token: resolved.token },
          args,
          ctx,
        );
        markUsed(ctx.userId, repo.accountId);
        return scrubResult(logger, res, resolved.token);
      } catch (err) {
        return scrubResult(logger, mapFailure(err), resolved.token);
      }
    },
  });

  return [
    {
      def: defineTool({
        name: "repo_list",
        description:
          "List the GitHub and Forgejo repositories this bot has access to, including each repo's permission level (read-only, branches & PRs, or full write) and local clone directory path.",
        params: z.object({}),
        targetable: false,
        risk: "read",
        egress: false,
      }),
      source: "file",
      taints: false,
      offeredTo: hasAnyRepo,
      async run(_args, ctx) {
        const denied = ensureOwner(ctx);
        if (denied) return denied;
        const repos = ctx.bot.repos ?? [];
        if (!repos.length)
          return okResult("No Git repositories are configured for this bot.");
        const lines = await Promise.all(
          repos.map(async (r) => {
            const dir = localPathOf(ctx.bot.id, r);
            const cloned = await access(join(dir, ".git")).then(
              () => true,
              () => false,
            );
            return [
              `- ${r.owner}/${r.name} (${r.provider} @ ${r.baseUrl})`,
              `  permission: ${PERM_LABEL[r.permission]} (${r.permission})`,
              `  default branch: ${r.defaultBranch ?? "main"}`,
              `  local path: ${dir} [${cloned ? "cloned" : "not cloned yet — run repo_sync"}]`,
            ].join("\n");
          }),
        );
        return okResult(lines.join("\n"));
      },
    },
    {
      def: defineTool({
        name: "repo_sync",
        description:
          "Clone or fetch and fast-forward pull one repository (or all granted repositories) into the bot's local workspace.",
        params: z.object({ repo: repoParam }),
        targetable: false,
        risk: "read",
        egress: true,
      }),
      source: "web",
      offeredTo: hasAnyRepo,
      async run(args, ctx) {
        const denied = ensureOwner(ctx);
        if (denied) return denied;
        const rawRepo = s(args.repo);
        let targets: BotRepoAccess[];
        if (rawRepo) {
          const r = resolveBotRepo(ctx.bot, rawRepo);
          if ("error" in r) return toolError("invalid_input", r.error);
          targets = [r];
        } else {
          targets = [...(ctx.bot.repos ?? [])];
          if (!targets.length)
            return toolError(
              "invalid_input",
              "No Git repositories are granted to this bot.",
            );
        }
        const secrets: string[] = [];
        const lines: string[] = [];
        let allOk = true;
        for (const target of targets) {
          const resolved = resolveAccountForBot(
            ctx,
            target.accountId,
            "repo_sync",
          );
          if (!("error" in resolved)) secrets.push(resolved.token);
          try {
            const res = await syncRepo(ctx, target);
            lines.push(
              `${target.owner}/${target.name}: ${res.status} (branch ${res.branch}, sha ${res.headSha || "unknown"})\n  path: ${res.localPath}`,
            );
          } catch (err) {
            allOk = false;
            lines.push(
              `${target.owner}/${target.name}: error — ${mapFailure(err).output}`,
            );
          }
        }
        const out = okResult(lines.join("\n"));
        return scrubResult(
          logger,
          allOk || targets.length > 1
            ? out
            : {
                ...out,
                status: "error" as const,
                error: { code: "failed", message: out.output },
              },
          ...secrets,
        );
      },
    },
    repoAction(
      "repo_read",
      "Read a file or list a directory in a granted GitHub/Forgejo repository over the API (for quick remote reads or refs without checking out locally).",
      {
        path: z.string().max(1000).optional(),
        ref: z.string().trim().min(1).max(128).optional(),
      },
      { risk: "read", minPerm: "read", offeredTo: hasAnyRepo },
      async ({ repo, account, token }, args) => {
        const res = await api.readPath(
          account,
          token,
          repo.owner,
          repo.name,
          s(args.path) ?? "",
          s(args.ref),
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
    ),
    repoAction(
      "repo_issues",
      "List issues in a granted GitHub/Forgejo repository, or read a single issue with its comments when `number` is given.",
      {
        number: z.number().int().min(1).optional(),
        state: stateParam,
        limit: limitParam,
      },
      { risk: "read", minPerm: "read", offeredTo: hasAnyRepo },
      async ({ repo, account, token }, args) => {
        if (typeof args.number === "number") {
          const i = await api.getIssue(
            account,
            token,
            repo.owner,
            repo.name,
            args.number,
          );
          return okResult(
            `#${i.number} [${i.state}] ${i.title}\nURL: ${i.url}\nAuthor: ${i.author ?? "unknown"}\nLabels: ${i.labels.join(", ") || "none"}\n\n${i.body || "(no description)"}${fmtComments(i.comments)}`,
          );
        }
        const state =
          args.state === "closed" || args.state === "all" ? args.state : "open";
        const issues = await api.listIssues(
          account,
          token,
          repo.owner,
          repo.name,
          { state, limit: typeof args.limit === "number" ? args.limit : 20 },
        );
        return okResult(
          issues.length
            ? issues
                .map(
                  (i) =>
                    `#${i.number} [${i.state}] ${i.title}${i.author ? ` (@${i.author})` : ""}${i.labels.length ? ` [${i.labels.join(", ")}]` : ""}\n  ${i.url}`,
                )
                .join("\n")
            : `No ${state} issues in ${repo.owner}/${repo.name}.`,
        );
      },
    ),
    repoAction(
      "repo_prs",
      "List pull requests in a granted GitHub/Forgejo repository, or inspect one pull request's details, changed files, and comments when `number` is given.",
      {
        number: z.number().int().min(1).optional(),
        state: stateParam,
        limit: limitParam,
      },
      { risk: "read", minPerm: "read", offeredTo: hasAnyRepo },
      async ({ repo, account, token }, args) => {
        if (typeof args.number === "number") {
          const pr = await api.getPr(
            account,
            token,
            repo.owner,
            repo.name,
            args.number,
          );
          const files = pr.files.length
            ? `\n\nChanged files (${pr.files.length}):\n${pr.files.map((f) => `- ${f.filename} (${f.status}${f.additions !== undefined ? ` +${f.additions}/-${f.deletions ?? 0}` : ""})`).join("\n")}`
            : "";
          return okResult(
            `PR #${pr.number} [${pr.state}${pr.merged ? ", merged" : ""}${pr.draft ? ", draft" : ""}] ${pr.title}\n${pr.head} -> ${pr.base}\nURL: ${pr.url}\nAuthor: ${pr.author ?? "unknown"}\n\n${pr.body || "(no description)"}${files}${fmtComments(pr.comments)}`,
          );
        }
        const state =
          args.state === "closed" || args.state === "all" ? args.state : "open";
        const prs = await api.listPrs(account, token, repo.owner, repo.name, {
          state,
          limit: typeof args.limit === "number" ? args.limit : 20,
        });
        return okResult(
          prs.length
            ? prs
                .map(
                  (p) =>
                    `PR #${p.number} [${p.state}${p.draft ? ", draft" : ""}] ${p.title} (${p.head} -> ${p.base})\n  ${p.url}`,
                )
                .join("\n")
            : `No ${state} pull requests in ${repo.owner}/${repo.name}.`,
        );
      },
    ),
    repoAction(
      "repo_push",
      "Push committed local changes from this bot's repository clone to origin. Respects the repository's permission level (disabled for read-only; non-default branches only for branches & PRs).",
      {
        branch: z.string().trim().min(1).max(128).optional(),
        force: z.boolean().optional(),
      },
      {
        risk: "write",
        minPerm: "read",
        toolId: "repo_push",
        offeredTo: hasBranchPr,
        summarize: (args) =>
          `Push local commits to ${s(args.repo) ?? "repository"}${s(args.branch) ? ` (${s(args.branch)})` : ""}`,
      },
      async ({ repo }, args, ctx) => {
        const branch = s(args.branch);
        const res = await pushRepo(ctx, repo, {
          ...(branch ? { branch } : {}),
          ...(args.force === true ? { force: true } : {}),
        });
        return okResult(
          `Pushed ${repo.owner}/${repo.name} branch ${res.branch} (${res.headSha})\n${res.output}`,
        );
      },
    ),
    repoAction(
      "repo_create_issue",
      "Create a new issue in a granted GitHub/Forgejo repository (requires Branches & PRs or Full write access).",
      {
        title: z.string().trim().min(1).max(500),
        body: z.string().max(30_000).optional(),
      },
      {
        risk: "write",
        minPerm: "branch_pr",
        offeredTo: hasBranchPr,
        summarize: (args) =>
          `Create issue in ${s(args.repo) ?? "repository"}: "${(s(args.title) ?? "").slice(0, 60)}"`,
      },
      async ({ repo, account, token }, args) => {
        const body = s(args.body);
        const created = await api.createIssue(
          account,
          token,
          repo.owner,
          repo.name,
          {
            title: String(args.title ?? ""),
            ...(body !== undefined ? { body } : {}),
          },
        );
        return okResult(
          `Created issue #${created.number}: ${created.title}\n${created.url}`,
        );
      },
    ),
    repoAction(
      "repo_create_pr",
      "Open a pull request in a granted GitHub/Forgejo repository (requires Branches & PRs or Full write access).",
      {
        title: z.string().trim().min(1).max(500),
        head: z.string().trim().min(1).max(128),
        base: z.string().trim().min(1).max(128).optional(),
        body: z.string().max(30_000).optional(),
      },
      {
        risk: "write",
        minPerm: "branch_pr",
        offeredTo: hasBranchPr,
        summarize: (args) =>
          `Open PR from ${s(args.head) ?? ""} in ${s(args.repo) ?? "repository"}`,
      },
      async ({ repo, account, token }, args) => {
        const body = s(args.body);
        const created = await api.createPr(
          account,
          token,
          repo.owner,
          repo.name,
          {
            title: String(args.title ?? ""),
            head: String(args.head ?? ""),
            base: s(args.base)?.trim() || repo.defaultBranch || "main",
            ...(body !== undefined ? { body } : {}),
          },
        );
        return okResult(
          `Created PR #${created.number} (${created.head} -> ${created.base}): ${created.title}\n${created.url}`,
        );
      },
    ),
    repoAction(
      "repo_comment",
      "Post a comment on an issue or pull request in a granted GitHub/Forgejo repository (requires Branches & PRs or Full write access).",
      {
        number: z.number().int().min(1),
        body: z.string().trim().min(1).max(20_000),
      },
      {
        risk: "write",
        minPerm: "branch_pr",
        offeredTo: hasBranchPr,
        summarize: (args) =>
          `Comment on #${typeof args.number === "number" ? args.number : 0} in ${s(args.repo) ?? "repository"}`,
      },
      async ({ repo, account, token }, args) => {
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
    ),
    repoAction(
      "repo_merge_pr",
      "Merge an open pull request in a granted GitHub/Forgejo repository (requires Full write access).",
      {
        number: z.number().int().min(1),
        method: z.enum(["merge", "squash", "rebase"]).optional(),
      },
      {
        risk: "write",
        minPerm: "write",
        offeredTo: hasWrite,
        summarize: (args) =>
          `Merge PR #${typeof args.number === "number" ? args.number : 0} in ${s(args.repo) ?? "repository"}`,
      },
      async ({ repo, account, token }, args) => {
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
    ),
  ];
}
