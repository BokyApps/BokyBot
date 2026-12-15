import { z } from "zod";
import { LIMITS, Name, Timestamp } from "./common.ts";
import { GitAccountId } from "./ids.ts";

/** Supported hosted / self-hosted Git forges. */
export const GitProviderKind = z.enum(["github", "forgejo"]);
export type GitProviderKind = z.infer<typeof GitProviderKind>;

/**
 * Three-tier per-repo permission granted to a bot:
 * - `read`: clone/pull + read files, issues, and PRs. No push or mutating API calls.
 * - `branch_pr`: push to non-default branches, create/comment on issues & PRs (refuses
 *   pushing to the default branch and refuses merging PRs).
 * - `write`: full push (including default branch), create/comment/merge PRs & issues.
 */
export const BotRepoPermission = z.enum(["read", "branch_pr", "write"]);
export type BotRepoPermission = z.infer<typeof BotRepoPermission>;

export const GIT_REPO_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

export const GitRepoSegment = z
  .string()
  .regex(GIT_REPO_SEGMENT, "invalid repository owner or name")
  .refine((s) => s !== "." && s !== "..", "invalid repository segment");

/** Connected GitHub or Forgejo account metadata (token stays sealed in the Vault). */
export const GitAccountView = z.object({
  id: GitAccountId,
  provider: GitProviderKind,
  label: Name,
  baseUrl: z.string().min(1).max(2048),
  username: z.string().max(LIMITS.name).optional(),
  email: z.string().max(LIMITS.name).optional(),
  status: z.enum(["connected", "unverified", "error"]),
  lastError: z.string().max(1000).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  lastUsedAt: Timestamp.optional(),
});
export type GitAccountView = z.infer<typeof GitAccountView>;

/** Repository summary returned by the GitHub / Forgejo account repository browser. */
export const GitRepoSummary = z.object({
  accountId: GitAccountId,
  provider: GitProviderKind,
  owner: GitRepoSegment,
  name: GitRepoSegment,
  fullName: z.string().min(1).max(260),
  description: z.string().max(1000).optional(),
  defaultBranch: z.string().min(1).max(128),
  private: z.boolean(),
  htmlUrl: z.string().max(2048),
  cloneUrl: z.string().max(2048),
  updatedAt: z.string().max(64).optional(),
});
export type GitRepoSummary = z.infer<typeof GitRepoSummary>;

/** Per-bot repository grant stored on `Bot.repos`. */
export const BotRepoAccess = z.object({
  accountId: GitAccountId,
  provider: GitProviderKind,
  baseUrl: z.string().min(1).max(2048),
  owner: GitRepoSegment,
  name: GitRepoSegment,
  defaultBranch: z.string().min(1).max(128).optional(),
  permission: BotRepoPermission,
});
export type BotRepoAccess = z.infer<typeof BotRepoAccess>;

export const GitAccountAddParams = z.object({
  provider: GitProviderKind,
  label: Name,
  baseUrl: z.string().trim().max(2048).optional(),
  token: z.string().trim().min(1).max(LIMITS.token),
  username: z.string().trim().max(LIMITS.name).optional(),
  email: z.string().trim().max(LIMITS.name).optional(),
  verify: z.boolean().optional(),
});
export type GitAccountAddParams = z.infer<typeof GitAccountAddParams>;

export const GitAccountUpdateParams = z.object({
  id: GitAccountId,
  label: Name.optional(),
  token: z.string().trim().min(1).max(LIMITS.token).optional(),
  username: z.string().trim().max(LIMITS.name).nullable().optional(),
  email: z.string().trim().max(LIMITS.name).nullable().optional(),
  verify: z.boolean().optional(),
});
export type GitAccountUpdateParams = z.infer<typeof GitAccountUpdateParams>;

export const GitRepoSyncEntry = z.object({
  accountId: GitAccountId,
  owner: GitRepoSegment,
  name: GitRepoSegment,
  ok: z.boolean(),
  status: z.enum(["cloned", "updated", "clean", "dirty"]).optional(),
  branch: z.string().max(256).optional(),
  headSha: z.string().max(64).optional(),
  defaultBranch: z.string().max(128).optional(),
  localPath: z.string().max(LIMITS.sandboxPath).optional(),
  error: z.string().max(1000).optional(),
});
export type GitRepoSyncEntry = z.infer<typeof GitRepoSyncEntry>;

export const GitWorkspaceDiffEntry = z.object({
  label: z.string().min(1).max(260),
  owner: GitRepoSegment.optional(),
  name: GitRepoSegment.optional(),
  branch: z.string().max(256),
  headSha: z.string().max(64),
  dirty: z.boolean(),
  changedFiles: z.number().int().nonnegative(),
  untrackedFiles: z.array(z.string().max(512)).max(100),
  diff: z.string().max(250_000),
  truncated: z.boolean(),
});
export type GitWorkspaceDiffEntry = z.infer<typeof GitWorkspaceDiffEntry>;
