/**
 * `vault_run` (SV-05): use an API key as is on a device. The model names a vault item, a
 * device and a command; the Hub resolves the key (its bots, its status, its expiry), asks a
 * person, and only then sends the node `shell` call with the key in the item's one
 * environment variable.
 *
 * - **The value goes only into the node call's args, at dispatch.** The trace step, the
 *   approval card and every audit row hold the handle, the device and the command (H-62's
 *   rule for `secret_write_file`, INV-07's carve-out).
 * - **It always asks.** Approvals can express only "always on this device" (`always_device`),
 *   which would set `exec` to auto for every command on that device — a far wider grant than
 *   this item. There is no per-(item, device) scope to offer, so every use is one card, and
 *   `approvals/service.ts` refuses an "always" on it for the same reason it refuses one on a
 *   secret write. A tainted run asks too (INV-10); the card says why.
 * - **The result is scrubbed** of the key, raw and in every encoding, before the model sees
 *   it: a command that prints `$TAVILY_API_KEY`, or base64 of it, leaves the model nothing.
 * - **Confined bots stay confined** (INV-26): a `sandboxed` or `scoped` bot's command is sent
 *   as the node's `sandbox` call, with the key in its `env`, exactly as the loop sends its
 *   own `shell` calls.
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
  resolveSandboxMode,
  type SandboxMode,
  sandboxDispatch,
} from "../agent/sandbox.ts";
import type { Logger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import { scrubError, scrubValues } from "../secrets/redact.ts";
import type { AuditRepo } from "../storage/index.ts";
import { type HubTool, type HubToolResult, toolError } from "../tools/types.ts";
import { VAULT_RUN_TOOL } from "./names.ts";
import type { VaultItems } from "./service.ts";

export { VAULT_RUN_TOOL };

/**
 * The node `shell` tool's own command cap (N-02, `MAX_COMMAND_CHARS`). Repeated rather than
 * imported: the node package does not export it, and a Hub-side cap that drifted higher
 * would just be refused by the node after the approval.
 */
const MAX_COMMAND_CHARS = 100_000;

export interface VaultUsesOptions {
  items: Pick<VaultItems, "resolveForBot">;
  /** The run user's devices, as every device-reaching tool resolves a name (H-61). */
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  /** Asks a person, whatever the mode (SEC-14); `approvals.alwaysAskFor`. */
  alwaysAsk: (call: CallToAuthorize) => Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  /** The node's own `maxSandboxMode` (SB-04), the ceiling a call can't go above. */
  sandboxCeiling?: (deviceId: DeviceId) => SandboxMode | undefined;
  logger: Logger;
  now?: () => number;
}

export function createVaultUses(options: VaultUsesOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  const params = z.object({
    /** The vault item, by its `vlt_…` handle. Never its value. */
    item: z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/),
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
      // A command with a credential: the trace step and the audit row say `exec`, and a
      // tainted run's card says so (INV-10).
      risk: "exec",
      egress: true,
    }),
    source: "shell",
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = params.safeParse(raw);
      if (!parsed.success) return invalidArgs();
      const { item: handle, deviceName, command, cwd, timeoutMs } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_RUN_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) return invalidArgs();
      const { runId, callId } = ctx;

      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_RUN_TOOL}: no device by that name`,
        );
      }

      // Authorize without recording: a use that is denied or never dispatched leaves no
      // `vault.used` row and no `lastUsedAt`.
      const first = items.resolveForBot(
        {
          userId: ctx.userId,
          bot: { id: ctx.bot.id, userId: ctx.bot.userId },
        },
        handle,
        { type: "api_key", tool: VAULT_RUN_TOOL, record: false },
      );
      if ("error" in first) {
        return toolError("unknown_handle", `${VAULT_RUN_TOOL}: ${first.error}`);
      }
      const item = first.item;
      const envName = item.envName;
      if (envName === undefined || !VaultEnvName.safeParse(envName).success) {
        // The schema refuses such a name at `vault.add`; a row that somehow holds one is
        // refused here too, so the node never gets `PATH` or `LD_PRELOAD` (SV-05).
        return toolError(
          "invalid_item",
          `${VAULT_RUN_TOOL}: that item has no environment name a command may use`,
        );
      }

      // The card, the trace and the audit row carry these args: the handle, never a value.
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
        summary: `Use "${item.name}" as $${envName} in a command on ${deviceName}`,
      });
      if (decision.decision === "deny") {
        // INV-20: a denied call is audited with the decision and its approval, which the
        // loop's row can't say because it passes the call through (`ALWAYS_ASKS_ITSELF`).
        const at = now();
        const refusedId = options.audit.open({
          userId: ctx.userId,
          botId: ctx.bot.id,
          runId,
          callId,
          deviceId,
          tool: VAULT_RUN_TOOL,
          argsHash,
          decision: "deny",
          ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
          ts: at,
          kind: "tool.denied",
        });
        options.audit.close(ctx.userId, refusedId, {
          status: "denied",
          closedAt: at,
        });
        return toolError("denied", `${VAULT_RUN_TOOL}: ${decision.reason}`);
      }

      // The person said yes to this item; re-read it under the same rules in case it was
      // revoked, expired or deleted while the card waited. This is the recorded use.
      const resolved = items.resolveForBot(
        {
          userId: ctx.userId,
          bot: { id: ctx.bot.id, userId: ctx.bot.userId },
        },
        handle,
        { type: "api_key", tool: VAULT_RUN_TOOL },
      );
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

      let auditId: number | undefined;
      try {
        const result = await options.router.call({
          userId: ctx.userId,
          deviceId,
          // INV-12: the run's devices, never the bot's own set widened by a model.
          allowedDevices: ctx.allowedDevices ?? ctx.bot.allowedDevices,
          tool: "shell",
          args: sendArgs,
          risk: "exec",
          botId: ctx.bot.id,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          signal: ctx.signal,
          callId,
          beforeDispatch: (info) => {
            // SB-03 (INV-26): the confinement is judged here, as the loop judges its own
            // `shell` calls, so a confined bot's key never runs on the host.
            const sandbox = resolveSandboxMode({
              bot: ctx.bot,
              userId: ctx.userId,
              deviceOwnerId: info.ownerId,
              ceiling: options.sandboxCeiling?.(info.deviceId),
            });
            const at = now();
            auditId = options.audit.open({
              userId: ctx.userId,
              botId: ctx.bot.id,
              runId,
              callId: info.callId,
              tool: VAULT_RUN_TOOL,
              deviceId: info.deviceId,
              argsHash,
              decision: "approved",
              ...(decision.approvalId
                ? { approvalId: decision.approvalId }
                : {}),
              ts: at,
              // The handle, the variable and the command: never the value. The log is a
              // record, not a payload, and a 100 000-character command would blow the
              // detail cap and fail the row (and the call) — so it is clipped here.
              detail: {
                handle,
                name: item.name,
                envName,
                command:
                  command.length > 4_000
                    ? `${command.slice(0, 4_000)}…`
                    : command,
                sandboxMode: sandbox.mode,
              },
              kind: "vault.run",
            });
            if (sandbox.mode === "host") return undefined;
            if (!canRunConfined("shell")) {
              throw new ToolRouteError(
                "sandbox_confined",
                undefined,
                "shell cannot run in this bot's sandbox; give the bot full access to use it",
              );
            }
            return sandboxDispatch({
              tool: "shell",
              args: sendArgs,
              bot: ctx.bot,
              mode: sandbox.mode,
              deviceId: info.deviceId,
            });
          },
        });
        if (auditId !== undefined) {
          options.audit.close(ctx.userId, auditId, {
            status: result.status,
            closedAt: now(),
          });
        }
        return {
          status: result.status === "ok" ? "ok" : "error",
          output: scrubValues(logger, result.output, value),
          truncated: result.truncated,
          ...(result.error
            ? {
                error: scrubError(logger, result.error, value),
              }
            : {}),
        };
      } catch (e) {
        if (auditId !== undefined) {
          options.audit.close(ctx.userId, auditId, {
            status: e instanceof ToolRouteError ? e.code : "error",
            closedAt: now(),
          });
        }
        return e instanceof ToolRouteError
          ? toolError(e.code, `${VAULT_RUN_TOOL}: ${e.message}`)
          : toolError(
              "run_failed",
              `${VAULT_RUN_TOOL}: the command could not be run`,
            );
      }
    },
  };

  return { tools: [tool] };
}

export type VaultUses = ReturnType<typeof createVaultUses>;

function invalidArgs(): HubToolResult {
  return toolError("invalid_args", `${VAULT_RUN_TOOL}: invalid arguments`);
}
