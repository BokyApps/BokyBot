import {
  type Bot,
  type BotPermissionGrant,
  BotRepoPermission,
  type DeviceId,
  defineTool,
  GitAccountId,
  type GitAccountView,
  GitRepoSegment,
  type TaskId,
  TrustSource,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { MCP_NAME } from "../bots/manage.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import type { Storage } from "../storage/index.ts";
import { repoTargetKey } from "../storage/permission-grants.ts";
import { type HubTool, toolError } from "../tools/types.ts";
import {
  cleanJustification,
  isForbiddenJitTool,
  normalizeJitToolName,
  REQUEST_PERMISSION_TOOL,
} from "./permission-policy.ts";
import type {
  PermissionRequestInput,
  PermissionRequestResult,
} from "./service.ts";

export { REQUEST_PERMISSION_TOOL } from "./permission-policy.ts";

export const requestPermissionDef = defineTool({
  name: REQUEST_PERMISSION_TOOL,
  description:
    "Ask the user for permission to use an owned device, a Hub/device tool, or a connected Git repository that this bot does not yet have access to. Provide a brief plain-English reason (1-2 sentences). Never retry after Deny.",
  params: z.object({
    kind: z.enum(["device", "tool", "repo"]),
    deviceName: z
      .string()
      .min(1)
      .max(160)
      .describe("Device handle, name, or ID when kind is 'device'")
      .optional(),
    tool: z
      .string()
      .min(1)
      .max(64)
      .describe("Tool name when kind is 'tool'")
      .optional(),
    repo: z
      .string()
      .min(1)
      .max(260)
      .describe("Repository in 'owner/name' format when kind is 'repo'")
      .optional(),
    permission: BotRepoPermission.describe(
      "Repository permission tier when kind is 'repo' (defaults to 'read')",
    ).optional(),
    accountId: GitAccountId.describe(
      "Git account ID to disambiguate when multiple Git accounts are connected",
    ).optional(),
    reason: z
      .string()
      .min(1)
      .max(300)
      .describe(
        "Concise 1-2 sentence plain-English explanation of why this permission is needed",
      ),
  }),
  targetable: false,
  risk: "read",
});

export interface PermissionToolDeps {
  storage: Pick<Storage, "devices" | "bots">;
  directory: DeviceDirectory;
  isOwner: (userId: UserId) => boolean;
  jitEligible: boolean;
  taskId?: TaskId | undefined;
  requestPermission: (
    req: PermissionRequestInput,
  ) => Promise<PermissionRequestResult>;
  toolCatalog?: (
    userId: UserId,
  ) => readonly { name: string; summary?: string }[];
  isToolValid?: (userId: UserId, tool: string) => boolean;
  listGitAccounts?: (userId: UserId) => readonly GitAccountView[];
  onApproved: (
    grant: BotPermissionGrant,
    scope: "already" | "permanent" | "task",
  ) => void;
  getEffectiveBot: () => Bot;
  prepareRepos?: (
    userId: UserId,
    bot: Bot,
    signal: AbortSignal,
  ) => Promise<void>;
}

function summarizeCatalogLine(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const line = raw.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (!line) return undefined;
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

export function createPermissionTool(deps: PermissionToolDeps): HubTool {
  return {
    def: requestPermissionDef,
    source: "hub",
    taints: false,
    offeredTo: (userId, bot) =>
      deps.jitEligible &&
      bot !== undefined &&
      bot.userId === userId &&
      deps.isOwner(userId),
    async run(args, ctx) {
      if (
        !deps.jitEligible ||
        !ctx.runId ||
        !ctx.conversationId ||
        !ctx.callId ||
        ctx.unattended ||
        ctx.emailRun ||
        ctx.externalApp ||
        ctx.bot.userId !== ctx.userId ||
        !deps.isOwner(ctx.userId)
      ) {
        return toolError(
          "not_allowed",
          "Permission requests are only available in owner-attended chats and background tasks.",
        );
      }

      const kind = args.kind as "device" | "tool" | "repo";
      const justification = cleanJustification(
        typeof args.reason === "string" ? args.reason : undefined,
      );
      if (!justification) {
        return toolError(
          "invalid_args",
          "Please provide a concise plain-English reason for requesting this permission.",
        );
      }

      const bot = deps.getEffectiveBot();
      let grant: BotPermissionGrant;

      if (kind === "device") {
        const rawRef =
          typeof args.deviceName === "string"
            ? args.deviceName
            : typeof args.device === "string"
              ? args.device
              : "";
        const ref = rawRef.trim();
        if (!ref) {
          return toolError(
            "invalid_args",
            "Specify `deviceName` (device handle, name, or ID) when kind is 'device'.",
          );
        }
        const resolvedId =
          deps.directory.resolve(ref) ??
          deps.storage.devices
            .list(ctx.userId)
            .find(
              (d) =>
                d.revokedAt === undefined &&
                (d.id === (ref as DeviceId) ||
                  d.name.toLowerCase() === ref.toLowerCase()),
            )?.id;
        if (!resolvedId) {
          return toolError(
            "unknown_device",
            "No owned device matches that name.",
          );
        }
        const device = deps.storage.devices.get(ctx.userId, resolvedId);
        if (
          !device ||
          device.userId !== ctx.userId ||
          device.revokedAt !== undefined
        ) {
          return toolError(
            "not_allowed",
            "You can only request access to active devices owned by the user.",
          );
        }
        const deviceOnline = deps.directory.online.some(
          (h) => h.device.id === device.id,
        );
        grant = {
          kind: "device",
          botId: bot.id,
          botName: bot.name,
          ...(deps.taskId ? { taskId: deps.taskId } : {}),
          justification,
          deviceId: device.id,
          deviceName: device.name,
          deviceOnline,
        };
      } else if (kind === "tool") {
        const rawToolName =
          typeof args.tool === "string" ? args.tool.trim() : "";
        const toolName = normalizeJitToolName(rawToolName);
        if (!toolName) {
          return toolError(
            "invalid_args",
            "Specify the `tool` name when kind is 'tool'.",
          );
        }
        if (isForbiddenJitTool(toolName)) {
          return toolError(
            "not_allowed",
            `The tool "${toolName}" cannot be requested via permission cards.`,
          );
        }
        const catalog = deps.toolCatalog?.(ctx.userId) ?? [];
        const entry = catalog.find((c) => c.name === toolName);
        const valid =
          entry !== undefined ||
          (deps.isToolValid
            ? deps.isToolValid(ctx.userId, toolName)
            : MCP_NAME.test(toolName) && !toolName.startsWith("mcp_hub_"));
        if (!valid) {
          return toolError(
            "unknown_tool",
            `Unknown tool "${toolName}". Only Hub, device, capability, or MCP tools can be requested.`,
          );
        }
        const toolSummary = summarizeCatalogLine(entry?.summary);
        grant = {
          kind: "tool",
          botId: bot.id,
          botName: bot.name,
          ...(deps.taskId ? { taskId: deps.taskId } : {}),
          justification,
          tool: toolName,
          ...(toolSummary ? { toolSummary } : {}),
        };
      } else {
        const rawRepo = typeof args.repo === "string" ? args.repo.trim() : "";
        const parts = rawRepo.split("/");
        if (parts.length !== 2) {
          return toolError(
            "invalid_args",
            "Specify `repo` in 'owner/name' format when kind is 'repo'.",
          );
        }
        const ownerParsed = GitRepoSegment.safeParse(parts[0]);
        const nameParsed = GitRepoSegment.safeParse(parts[1]);
        if (!ownerParsed.success || !nameParsed.success) {
          return toolError(
            "invalid_args",
            "Repository must be a valid 'owner/name' pair.",
          );
        }
        const owner = ownerParsed.data;
        const name = nameParsed.data;
        const permission =
          (args.permission as "read" | "branch_pr" | "write" | undefined) ??
          "read";
        const accounts = deps.listGitAccounts?.(ctx.userId) ?? [];
        if (accounts.length === 0) {
          return toolError(
            "not_available",
            "No Git accounts are connected. Ask the user to connect one in Settings.",
          );
        }
        const wantedAccountId = args.accountId as GitAccountId | undefined;
        let account: GitAccountView | undefined;
        if (wantedAccountId) {
          account = accounts.find((a) => a.id === wantedAccountId);
          if (!account) {
            return toolError(
              "invalid_args",
              "That Git account ID was not found.",
            );
          }
        } else {
          // If upgrading an already-attached repo, reuse its account unambiguously.
          const existingMatches = (bot.repos ?? []).filter(
            (r) =>
              r.owner.toLowerCase() === owner.toLowerCase() &&
              r.name.toLowerCase() === name.toLowerCase(),
          );
          if (existingMatches.length === 1 && existingMatches[0]) {
            account = accounts.find(
              (a) => a.id === existingMatches[0]?.accountId,
            );
          }
          if (!account) {
            if (accounts.length === 1) {
              account = accounts[0];
            } else {
              const choices = accounts
                .map((a) => `${a.id} (${a.provider}: ${a.label})`)
                .join(", ");
              return toolError(
                "invalid_args",
                `Multiple Git accounts are connected; pass accountId to disambiguate: ${choices}`,
              );
            }
          }
        }
        if (!account) {
          return toolError(
            "invalid_args",
            "Could not resolve a connected Git account for that repository.",
          );
        }
        const targetKey = repoTargetKey({
          accountId: account.id,
          owner,
          name,
        });
        const existingRepo = (bot.repos ?? []).find(
          (r) => repoTargetKey(r) === targetKey,
        );
        grant = {
          kind: "repo",
          botId: bot.id,
          botName: bot.name,
          ...(deps.taskId ? { taskId: deps.taskId } : {}),
          justification,
          accountId: account.id,
          provider: account.provider,
          baseUrl: account.baseUrl,
          owner,
          name,
          ...(existingRepo?.defaultBranch
            ? { defaultBranch: existingRepo.defaultBranch }
            : {}),
          permission,
          ...(existingRepo
            ? { previousPermission: existingRepo.permission }
            : {}),
        };
      }

      const parsedSources: TrustSource[] = [];
      for (const s of ctx.taintSources ?? []) {
        const parsed = TrustSource.safeParse(s);
        if (parsed.success) parsedSources.push(parsed.data);
      }

      const res = await deps.requestPermission({
        userId: ctx.userId,
        bot,
        runId: ctx.runId,
        conversationId: ctx.conversationId,
        callId: ctx.callId,
        grant,
        tainted: ctx.tainted,
        taintSources: parsedSources,
        signal: ctx.signal,
      });

      if (res.decision === "deny") {
        return toolError(
          "denied",
          `Permission denied (${res.reason}). Do not ask for this permission again in this run.`,
        );
      }

      deps.onApproved(grant, res.scope);
      if (grant.kind === "repo" && deps.prepareRepos) {
        await deps.prepareRepos(ctx.userId, deps.getEffectiveBot(), ctx.signal);
      }

      const scopeText =
        res.scope === "already"
          ? "already available"
          : res.scope === "permanent"
            ? "granted permanently"
            : deps.taskId
              ? "granted for this task"
              : "granted for this reply";
      const targetText =
        grant.kind === "device"
          ? `device "${grant.deviceName}"`
          : grant.kind === "tool"
            ? `tool "${grant.tool}"`
            : `repository "${grant.owner}/${grant.name}" (${grant.permission})`;
      return {
        status: "ok",
        output: `Permission ${scopeText} for ${targetText}. It is active immediately — you can use it now.`,
        truncated: false,
      };
    },
  };
}
