/**
 * Shared browser-fill pipeline for Secret Vault tools (`vault_sign_in`, `vault_fill_totp`,
 * `vault_fill_card`, `vault_passkey_register`, `vault_passkey_sign_in`).
 *
 * Centralizes origin/site validation, device/run preflight, `alwaysAsk` card creation,
 * INV-20 denied-call auditing, INV-12 run-scoped `router.call("browser", ...)` dispatch,
 * and strict node-result parsing/scrubbing (Sol #464: never echo a node-chosen origin).
 */
import { browserTool } from "@bokybot/node/tools";
import {
  type DeviceId,
  hashArgs,
  type UserId,
  type VaultItemType,
  type VaultSite,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { Logger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import { scrubValues } from "../secrets/redact.ts";
import type { AuditRepo } from "../storage/index.ts";
import {
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  toolError,
} from "../tools/types.ts";
import type { VaultItems, VaultUse, VaultValuesOf } from "./service.ts";

/** Node `browser` tool call cap (`DEFAULT_BROWSER_TIMEOUT_MS` plus a step). */
export const BROWSER_CALL_TIMEOUT_MS = 150_000;

export const Handle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);
export const PageUrl = z.url({ protocol: /^https?$/ }).max(2048);
export const DesktopOption = z
  .boolean()
  .optional()
  .describe(
    "Fill in the desktop box's browser (the one the person sees), as browser desktop: true.",
  );

/** Shared options for vault browser tools. */
export interface BrowserFillOptions {
  items: Pick<VaultItems, "resolveForBot">;
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  alwaysAsk: (call: CallToAuthorize) => Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  logger: Logger;
  now?: () => number;
}

/** RD-04: where a fill lands, for approval card summaries. */
export function inTheBox(desktop: boolean | undefined): string {
  return desktop === true ? " in the desktop box" : "";
}

/** `localhost` and `127.0.0.0/8`: the only hosts plain `http:` may target. */
export function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost") return true;
  const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return v4?.slice(1).every((part) => Number(part) <= 255) ?? false;
}

/** Host portion of a site's `host` entry (ports excluded). */
function siteHostname(host: string): string | null {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The origin to report for a fill the node says happened on `origin`: the matching site's
 * own host, never the node's (Sol, #464). Prevents subdomain/port secret exfiltration.
 */
export function siteOriginFor(
  origin: string,
  sites: readonly VaultSite[],
): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  for (const site of sites) {
    const target = siteHostname(site.host);
    if (target === null) continue;
    if (
      hostname === target ||
      ((site.match ?? "domain") === "domain" && hostname.endsWith(`.${target}`))
    ) {
      return `${url.protocol}//${site.host.toLowerCase()}`;
    }
  }
  return null;
}

/** True when `origin`'s host matches one of `sites` (`host` exact or `domain` suffix). */
export function originMatchesSites(
  origin: string,
  sites: readonly VaultSite[],
): boolean {
  return siteOriginFor(origin, sites) !== null;
}

/** True when two site lists hold the same host+match pairs in any order (TOCTOU check). */
export function sameSites(
  a: readonly VaultSite[],
  b: readonly VaultSite[],
): boolean {
  if (a.length !== b.length) return false;
  const key = (s: VaultSite) =>
    `${siteHostname(s.host) ?? s.host}\u0000${s.match ?? "domain"}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((value, i) => value === right[i]);
}

export const useCtx = (ctx: HubToolContext) => ({
  userId: ctx.userId,
  bot: { id: ctx.bot.id, userId: ctx.bot.userId },
});

/** Record an INV-20 `tool.denied` audit row and return the tool error. */
export function auditDenied(
  options: Pick<BrowserFillOptions, "audit">,
  now: () => number,
  ctx: HubToolContext,
  runId: NonNullable<HubToolContext["runId"]>,
  callId: NonNullable<HubToolContext["callId"]>,
  deviceId: DeviceId,
  tool: string,
  argsHash: string,
  decision: Authorization,
): HubToolResult {
  const at = now();
  const id = options.audit.open({
    userId: ctx.userId,
    botId: ctx.bot.id,
    runId,
    callId,
    deviceId,
    tool,
    argsHash,
    decision: "deny",
    ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
    ts: at,
    kind: "tool.denied",
  });
  options.audit.close(ctx.userId, id, { status: "denied", closedAt: at });
  return toolError(
    "denied",
    `${tool}: ${decision.decision === "deny" ? decision.reason : "denied"}`,
  );
}

/** Open and close an audit row for a vault browser tool outcome. */
export function auditOutcome(
  options: Pick<BrowserFillOptions, "audit">,
  now: () => number,
  ctx: HubToolContext,
  runId: NonNullable<HubToolContext["runId"]>,
  callId: NonNullable<HubToolContext["callId"]>,
  deviceId: DeviceId,
  tool: string,
  argsHash: string,
  decision: Authorization,
  kind: string,
  detail: Record<string, unknown>,
  status: string,
): void {
  const at = now();
  const id = options.audit.open({
    userId: ctx.userId,
    botId: ctx.bot.id,
    runId,
    callId,
    deviceId,
    tool,
    argsHash,
    decision: decision.decision === "self_entry" ? "self_entry" : "approved",
    ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
    ts: at,
    kind,
    detail,
  });
  options.audit.close(ctx.userId, id, { status, closedAt: now() });
}

/** Parse tool args, reject unattended/missing ids, and resolve the target device id. */
export function preflightBrowserCall<T extends z.ZodType>(
  options: Pick<BrowserFillOptions, "devices">,
  toolName: string,
  schema: T,
  raw: unknown,
  ctx: HubToolContext,
  opts?: { beforeDevice?: (data: z.infer<T>) => HubToolResult | null },
):
  | {
      data: z.infer<T>;
      runId: NonNullable<HubToolContext["runId"]>;
      callId: NonNullable<HubToolContext["callId"]>;
      deviceId: DeviceId;
    }
  | HubToolResult {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return toolError("invalid_args", `${toolName}: invalid arguments`);
  }
  if (ctx.unattended) {
    return toolError(
      "refused_unattended",
      `${toolName}: a routine can't ask for approval; ask in a conversation`,
    );
  }
  if (!ctx.runId || !ctx.callId) {
    return toolError("invalid_args", `${toolName}: invalid arguments`);
  }
  const checkErr = opts?.beforeDevice?.(parsed.data);
  if (checkErr) return checkErr;
  const deviceName = (parsed.data as { deviceName: string }).deviceName;
  const deviceId = options.devices(ctx.userId).resolve(deviceName);
  if (deviceId === null) {
    return toolError("no_device", `${toolName}: no device by that name`);
  }
  return {
    data: parsed.data,
    runId: ctx.runId,
    callId: ctx.callId,
    deviceId,
  };
}

/** Resolve an item without/with recording, mapping refusal to `unknown_handle`. */
export function resolveVaultItem<T extends VaultItemType>(
  items: Pick<VaultItems, "resolveForBot">,
  toolName: string,
  ctx: HubToolContext,
  handle: string,
  type: T,
  record: boolean,
): VaultUse<T> | HubToolResult {
  const resolved = items.resolveForBot(useCtx(ctx), handle, {
    type,
    tool: toolName,
    record,
  });
  if ("error" in resolved) {
    return toolError("unknown_handle", `${toolName}: ${resolved.error}`);
  }
  return resolved;
}

export function isToolError(v: unknown): v is HubToolResult {
  return (
    typeof v === "object" &&
    v !== null &&
    "status" in v &&
    "output" in v &&
    "truncated" in v
  );
}

/** Authorize a browser fill with `alwaysAsk`, auditing denials per INV-20. */
export async function authorizeBrowserCall(
  options: Pick<BrowserFillOptions, "alwaysAsk" | "audit">,
  now: () => number,
  tool: HubTool,
  ctx: HubToolContext,
  runId: NonNullable<HubToolContext["runId"]>,
  callId: NonNullable<HubToolContext["callId"]>,
  deviceId: DeviceId,
  args: Record<string, unknown>,
  summary: string,
  skipAsk = false,
): Promise<{ argsHash: string; decision: Authorization } | HubToolResult> {
  const argsHash = await hashArgs(args);
  const decision: Authorization = skipAsk
    ? { decision: "allow" }
    : await options.alwaysAsk({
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
        summary,
      });
  if (decision.decision === "deny") {
    return auditDenied(
      options,
      now,
      ctx,
      runId,
      callId,
      deviceId,
      tool.def.spec.name,
      argsHash,
      decision,
    );
  }
  return { argsHash, decision };
}

/** Validate `browserTool.params` and dispatch through `router.call` with INV-12 scoping. */
export async function dispatchBrowserCall(
  options: Pick<BrowserFillOptions, "router">,
  toolName: string,
  ctx: HubToolContext,
  deviceId: DeviceId,
  callId: NonNullable<HubToolContext["callId"]>,
  send: Record<string, unknown>,
  msgs: {
    invalidCode: string;
    invalid: string;
    failCode: string;
    fail: string;
  },
): Promise<
  | { ok: true; result: Awaited<ReturnType<ToolRouter["call"]>> }
  | { ok: false; error: HubToolResult }
> {
  const checked = browserTool.params.safeParse(send);
  if (!checked.success) {
    return {
      ok: false,
      error: toolError(msgs.invalidCode, `${toolName}: ${msgs.invalid}`),
    };
  }
  try {
    return {
      ok: true,
      result: await options.router.call({
        userId: ctx.userId,
        deviceId,
        // INV-12: the run's devices, never the bot's own set widened by a model.
        allowedDevices: ctx.allowedDevices ?? ctx.bot.allowedDevices,
        tool: "browser",
        args: checked.data,
        risk: "exec",
        botId: ctx.bot.id,
        timeoutMs: BROWSER_CALL_TIMEOUT_MS,
        signal: ctx.signal,
        callId,
      }),
    };
  } catch (e) {
    return {
      ok: false,
      error:
        e instanceof ToolRouteError
          ? toolError(e.code, `${toolName}: ${e.message}`)
          : toolError(msgs.failCode, `${toolName}: ${msgs.fail}`),
    };
  }
}

export type ParsedFillOutcome =
  | { ok: true; filled: string[]; origin: string }
  | {
      ok: false;
      error?: { code: string };
      partial?: { filled: string[]; origin: string };
    };

/**
 * Strictly parse a node `fill_login`/`fill_totp`/`fill_card` answer, keeping only
 * `filled` and a Hub-verified origin (never raw node text or unverified origins).
 */
export function parseFillResult<
  T extends z.ZodType<{ filled: string[]; origin: string }>,
>(
  logger: Logger,
  schema: T,
  allowedCodes: ReadonlySet<string>,
  result: { status: string; output: string; error?: { code?: string } },
  verifyOrigin: (origin: string) => string | null,
  values: readonly string[],
): ParsedFillOutcome {
  const codeOf = (): { error?: { code: string } } => {
    const raw = result.error?.code;
    return raw !== undefined && allowedCodes.has(raw)
      ? { error: { code: scrubValues(logger, raw, ...values) } }
      : {};
  };
  let parsed: { filled: string[]; origin: string };
  try {
    parsed = schema.parse(JSON.parse(result.output));
  } catch {
    return { ok: false, ...codeOf() };
  }
  let rawOrigin: string;
  try {
    rawOrigin = new URL(parsed.origin).origin;
  } catch {
    return { ok: false, ...codeOf() };
  }
  const verified = verifyOrigin(rawOrigin);
  if (verified === null) return { ok: false };
  if (result.status === "ok") {
    return { ok: true, filled: parsed.filled, origin: verified };
  }
  return {
    ok: false,
    ...codeOf(),
    partial: { filled: parsed.filled, origin: verified },
  };
}

/** Build the standard ok/error HubToolResult for a parsed fill outcome. */
export function fillToolResult(
  logger: Logger,
  toolName: string,
  handle: string,
  filled: ParsedFillOutcome,
  failMessage: string,
  values: readonly string[] = [],
): HubToolResult {
  if (!filled.ok) {
    return {
      status: "error",
      output:
        filled.partial === undefined
          ? ""
          : JSON.stringify({ item: handle, ...filled.partial }),
      truncated: false,
      error: {
        code: filled.error?.code ?? "fill_failed",
        message: scrubValues(logger, `${toolName}: ${failMessage}`, ...values),
      },
    };
  }
  return {
    status: "ok",
    output: JSON.stringify({
      item: handle,
      filled: filled.filled,
      origin: filled.origin,
    }),
    truncated: false,
  };
}

/** Narrow a resolved VaultUse whose type is already known to have succeeded. */
export type ResolvedUse<T extends VaultItemType> = {
  item: Extract<VaultUse<T>, { values: VaultValuesOf<T> }>["item"];
  values: VaultValuesOf<T>;
};
