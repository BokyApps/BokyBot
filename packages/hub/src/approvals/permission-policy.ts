import type { BotPermissionGrant, BotRepoPermission } from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { Logger } from "../log.ts";

export const REQUEST_PERMISSION_TOOL = "request_permission";

export const JIT_NESTING_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "delegate",
  "handoff",
  "order",
]);

/**
 * Tools that can NEVER be requested via Just-In-Time (JIT) permission cards:
 * Boss Hub-config tools, bot-authoring tools, Boss recipe tools, nesting tools,
 * and `request_permission` itself.
 *
 * Kept free of module-graph cycles (verified against live sets in tests).
 */
export const FORBIDDEN_JIT_TOOLS: ReadonlySet<string> = new Set([
  // BOSS_CONFIG_TOOLS
  "read_settings",
  "change_setting",
  "change_power",
  // BOT_AUTHORING_TOOLS
  "list_brains",
  "read_bot",
  "create_bot",
  "update_bot",
  "delete_bot",
  // BOSS_RECIPE_TOOLS
  "recipe_draft",
  "recipe_test",
  "recipe_save",
  "recipe_list",
  "recipe_delete",
  // NESTING_TOOLS
  "subagent",
  "delegate",
  "handoff",
  "order",
  // Self
  REQUEST_PERMISSION_TOOL,
]);

export function isForbiddenJitTool(tool: string): boolean {
  return FORBIDDEN_JIT_TOOLS.has(tool);
}

const REPO_PERM_WORD: Readonly<Record<BotRepoPermission, string>> = {
  read: "read",
  branch_pr: "branch & PR",
  write: "full write",
};

export function cleanJustification(
  raw: string | undefined,
  logger?: Pick<Logger, "scrub">,
): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = cleanUntrusted(raw);
  const scrubbed = logger ? logger.scrub(cleaned) : cleaned;
  const normalized = scrubbed.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > 300 ? `${normalized.slice(0, 299)}…` : normalized;
}

/** Hub-authored summary line for approvals and audit rows (never raw model justification). */
export function permissionGrantSummary(grant: BotPermissionGrant): string {
  const bot = cleanUntrusted(grant.botName).slice(0, 80) || "Bot";
  if (grant.kind === "device") {
    const device = cleanUntrusted(grant.deviceName).slice(0, 80) || "device";
    return grant.forTool
      ? `Allow ${bot} to use ${device} for ${grant.forTool}`
      : `Allow ${bot} to use ${device}`;
  }
  if (grant.kind === "tool") {
    return `Allow ${bot} to use tool ${grant.tool}`;
  }
  const perm = REPO_PERM_WORD[grant.permission];
  return `Allow ${bot} ${perm} access to ${grant.owner}/${grant.name}`;
}

/** Canonical arguments hashed by `hashArgs` and bound to `approval.respond`. */
export function permissionGrantArgs(
  grant: BotPermissionGrant,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    kind: grant.kind,
    botId: grant.botId,
    ...(grant.taskId ? { taskId: grant.taskId } : {}),
    ...(grant.justification ? { reason: grant.justification } : {}),
  };
  if (grant.kind === "device") {
    return {
      ...base,
      deviceId: grant.deviceId,
      deviceName: grant.deviceName,
      ...(grant.forTool ? { forTool: grant.forTool } : {}),
    };
  }
  if (grant.kind === "tool") {
    return {
      ...base,
      tool: grant.tool,
    };
  }
  return {
    ...base,
    accountId: grant.accountId,
    owner: grant.owner,
    name: grant.name,
    permission: grant.permission,
  };
}
