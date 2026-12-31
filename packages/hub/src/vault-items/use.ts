/**
 * `vault_run` (SV-05): run a command on a device with an API key from the Secret Vault in
 * one environment variable. Always asks a person; output and errors are scrubbed; confined
 * bots stay confined via `sandboxDispatch` (INV-26).
 */
import {
  type DeviceId,
  defineTool,
  hashArgs,
  type UserId,
  VaultEnvName,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import {
  canRunConfined,
  type SandboxMode,
  sandboxDispatch,
} from "../agent/sandbox.ts";
import type { Logger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import {
  auditDeniedCall,
  botUseCtx,
  dispatchAuditedDeviceCall,
  Handle,
  invalidArgs,
} from "../secrets/exec-helpers.ts";
import type { AuditRepo } from "../storage/index.ts";
import { type HubTool, type HubToolResult, toolError } from "../tools/types.ts";
import { VAULT_RUN_TOOL } from "./names.ts";
import type { VaultItems } from "./service.ts";

export { VAULT_RUN_TOOL };

/** Node `shell` tool command cap (N-02, `MAX_COMMAND_CHARS`). */
const MAX_COMMAND_CHARS = 100_000;

export interface VaultUsesOptions {
  items: Pick<VaultItems, "resolveForBot">;
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  alwaysAsk: (call: CallToAuthorize) => Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  sandboxCeiling?: (deviceId: DeviceId) => SandboxMode | undefined;
  logger: Logger;
  now?: () => number;
}

export function createVaultUses(options: VaultUsesOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  const params = z.object({
    item: Handle,
    deviceName: z.string().min(1).max(128),
    command: z.string().min(1).max(MAX_COMMAND_CHARS),
    cwd: z.string().min(1).max(4096).optional(),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  });

  const tool: HubTool = {
    def: defineTool({
      name: VAULT_RUN_TOOL,
      description: [
        "Run a command on a device with an API key from the user's Secret Vault in one",
        "environment variable, so the key never enters the chat. Name the item by its",
        "`vlt_…` handle, the device, and the command; the item must be an API key shared",
        "with you. The user is always asked first, and the command's output is scrubbed of",
        "the key.",
      ].join(" "),
      params,
      targetable: false,
      risk: "exec",
      egress: true,
    }),
    source: "shell",
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = params.safeParse(raw);
      if (!parsed.success) return invalidArgs(VAULT_RUN_TOOL);
      const { item: handle, deviceName, command, cwd, timeoutMs } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_RUN_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) return invalidArgs(VAULT_RUN_TOOL);
      const { runId, callId } = ctx;

      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_RUN_TOOL}: no device by that name`,
        );
      }

      const first = items.resolveForBot(botUseCtx(ctx), handle, {
        type: "api_key",
        tool: VAULT_RUN_TOOL,
        record: false,
      });
      if ("error" in first) {
        return toolError("unknown_handle", `${VAULT_RUN_TOOL}: ${first.error}`);
      }
      const item = first.item;
      const envName = item.envName;
      if (envName === undefined || !VaultEnvName.safeParse(envName).success) {
        return toolError(
          "invalid_item",
          `${VAULT_RUN_TOOL}: that item has no environment name a command may use`,
        );
      }

      const args = {
        item: handle,
        deviceName,
        command,
        ...(cwd === undefined ? {} : { cwd }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      };
      const argsHash = await hashArgs(args);
      const decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId,
        tool: tool.def.spec,
        args,
        deviceId,
        risk: "exec",
        tainted: ctx.tainted,
        ...(ctx.emailRun ? { emailRun: true } : {}),
        ...(ctx.externalApp ? { externalApp: true } : {}),
        callId,
        signal: ctx.signal,
        ignoreYolo: true,
        summary: `Use "${item.name}" as $${envName} in a command on ${deviceName}`,
      });
      if (decision.decision === "deny") {
        auditDeniedCall(options.audit, now, {
          userId: ctx.userId,
          botId: ctx.bot.id,
          runId,
          callId,
          deviceId,
          tool: VAULT_RUN_TOOL,
          argsHash,
          approvalId: decision.approvalId,
        });
        return toolError("denied", `${VAULT_RUN_TOOL}: ${decision.reason}`);
      }

      const resolved = items.resolveForBot(botUseCtx(ctx), handle, {
        type: "api_key",
        tool: VAULT_RUN_TOOL,
      });
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_RUN_TOOL}: ${resolved.error}`,
        );
      }
      const value = resolved.values.key;
      const sendArgs: Record<string, unknown> = {
        command,
        env: { [envName]: value },
        ...(cwd === undefined ? {} : { cwd }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      };

      return dispatchAuditedDeviceCall({
        router: options.router,
        audit: options.audit,
        logger,
        now,
        sandboxCeiling: options.sandboxCeiling,
        ctx,
        runId,
        callId,
        deviceId,
        hubTool: VAULT_RUN_TOOL,
        nodeTool: "shell",
        nodeArgs: sendArgs,
        risk: "exec",
        botId: ctx.bot.id,
        timeoutMs,
        argsHash,
        decision,
        auditKind: "vault.run",
        auditDetail: {
          handle,
          name: item.name,
          envName,
          command:
            command.length > 4_000 ? `${command.slice(0, 4_000)}…` : command,
        },
        secretValue: value,
        failCode: "run_failed",
        failMessage: "the command could not be run",
        confine: ({ mode, deviceId: targetId }) => {
          if (!canRunConfined("shell")) {
            throw new ToolRouteError(
              "sandbox_confined",
              undefined,
              "shell cannot run in this bot's sandbox; give the bot full access to use it",
            );
          }
          if (mode === "host") return;
          return sandboxDispatch({
            tool: "shell",
            args: sendArgs,
            bot: ctx.bot,
            mode,
            deviceId: targetId,
          });
        },
      });
    },
  };

  return { tools: [tool] };
}

export type VaultUses = ReturnType<typeof createVaultUses>;
