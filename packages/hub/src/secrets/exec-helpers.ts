/**
 * Shared execution helpers for Hub-side secret-injection tools (`secret_http_request`,
 * `secret_write_file`, `vault_run`, and `secret_request` denial audits).
 *
 * Centralizes INV-12/INV-16 run-scoped `allowedDevices` enforcement, INV-20 denied-call
 * auditing, SB-03/SB-03b sandbox confinement auditing, scrubbed error/output reporting,
 * and pinned-egress HTTP execution.
 */
import { randomBytes } from "node:crypto";
import type { DeviceId } from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization } from "../agent/loop.ts";
import { resolveSandboxMode, type SandboxMode } from "../agent/sandbox.ts";
import { writeScratchFileAtomic } from "../files/scratch.ts";
import { humanSize } from "../files/send.ts";
import type { Logger } from "../log.ts";
import type { EgressPolicy, PinnedFetch, PinnedInit } from "../net/egress.ts";
import {
  type ToolRewrite,
  ToolRouteError,
  type ToolRouter,
} from "../nodes/router.ts";
import { type Lookup, resolveHost } from "../providers/hosts.ts";
import type { AuditRepo } from "../storage/index.ts";
import {
  clipOutput,
  type HubToolContext,
  type HubToolResult,
  stripControls,
  toolError,
} from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import { containsSecretForm, scrubError, scrubValues } from "./redact.ts";

export const Handle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);

export function invalidArgs(tool: string): HubToolResult {
  return toolError("invalid_args", `${tool}: invalid arguments`);
}

export const botUseCtx = (ctx: HubToolContext) => ({
  userId: ctx.userId,
  bot: { id: ctx.bot.id, userId: ctx.bot.userId },
});

/**
 * Canonicalize a host[:port] destination: lowercase, strip default `:443`,
 * strip trailing DNS dots, and reject empty or malformed hosts.
 */
export function canonicalHost(host: string): string | null {
  if (
    typeof host !== "string" ||
    host.length === 0 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in hostnames
    /[\s\x00-\x1f\x7f/?#@\\]/.test(host)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    return null;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (bareHost === "" || bareHost.startsWith(".") || bareHost.includes("..")) {
    return null;
  }
  const port = parsed.port;
  return port && port !== "443" ? `${bareHost}:${port}` : bareHost;
}

/** Strip default `:443`, trailing dots, and lowercase a host for canonical destination comparison. */
export function normalizeHost(host: string): string {
  return (
    canonicalHost(host) ??
    host.toLowerCase().replace(/:443$/, "").replace(/\.+$/, "")
  );
}

/** Encode a secret value for JSON string or form-urlencoded body substitution. */
export function encodeBodyValue(
  value: string,
  contentType: string | undefined,
): string {
  if (contentType === "application/json") {
    return JSON.stringify(value).slice(1, -1);
  }
  if (contentType === "application/x-www-form-urlencoded") {
    return encodeURIComponent(value);
  }
  return value;
}

/** Open and immediately close an INV-20 `tool.denied` audit row. */
export function auditDeniedCall(
  audit: Pick<AuditRepo, "open" | "close">,
  now: () => number,
  params: {
    userId: HubToolContext["userId"];
    botId: HubToolContext["bot"]["id"];
    runId: NonNullable<HubToolContext["runId"]>;
    callId: NonNullable<HubToolContext["callId"]>;
    deviceId?: DeviceId | undefined;
    tool: string;
    argsHash: string;
    approvalId?: string | undefined;
  },
): void {
  const at = now();
  const id = audit.open({
    userId: params.userId,
    botId: params.botId,
    runId: params.runId,
    callId: params.callId,
    ...(params.deviceId !== undefined ? { deviceId: params.deviceId } : {}),
    tool: params.tool,
    argsHash: params.argsHash,
    decision: "deny",
    ...(params.approvalId ? { approvalId: params.approvalId } : {}),
    ts: at,
    kind: "tool.denied",
  });
  audit.close(params.userId, id, { status: "denied", closedAt: at });
}

/** Shared `router.call` wrapper with INV-12/INV-16 scoping, sandbox audit, and scrubbing. */
export async function dispatchAuditedDeviceCall(params: {
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  logger: Logger;
  now: () => number;
  sandboxCeiling?:
    | ((deviceId: DeviceId) => SandboxMode | undefined)
    | undefined;
  ctx: HubToolContext;
  runId: NonNullable<HubToolContext["runId"]>;
  callId: NonNullable<HubToolContext["callId"]>;
  deviceId: DeviceId;
  hubTool: string;
  nodeTool: "shell" | "files_write";
  nodeArgs: Record<string, unknown>;
  risk: "write" | "exec";
  botId?: HubToolContext["bot"]["id"] | undefined;
  timeoutMs?: number | undefined;
  argsHash: string;
  decision: Authorization;
  auditKind: string;
  auditDetail?: Record<string, unknown> | undefined;
  secretValue: string;
  failCode: string;
  failMessage: string;
  confine: (info: {
    mode: SandboxMode;
    deviceId: DeviceId;
  }) => ToolRewrite | undefined;
}): Promise<HubToolResult> {
  const { ctx, audit, logger, now, secretValue } = params;
  let auditId: number | undefined;
  try {
    const result = await params.router.call({
      userId: ctx.userId,
      deviceId: params.deviceId,
      // INV-12 / INV-16: always enforce run-scoped allowedDevices over bot defaults.
      allowedDevices: ctx.allowedDevices ?? ctx.bot.allowedDevices,
      tool: params.nodeTool,
      args: params.nodeArgs,
      risk: params.risk,
      ...(params.botId !== undefined ? { botId: params.botId } : {}),
      ...(params.timeoutMs !== undefined
        ? { timeoutMs: params.timeoutMs }
        : {}),
      signal: ctx.signal,
      callId: params.callId,
      beforeDispatch: (info) => {
        const sandbox = resolveSandboxMode({
          bot: ctx.bot,
          userId: ctx.userId,
          deviceOwnerId: info.ownerId,
          ceiling: params.sandboxCeiling?.(info.deviceId),
        });
        auditId = audit.open({
          userId: ctx.userId,
          botId: ctx.bot.id,
          runId: params.runId,
          callId: info.callId,
          tool: params.hubTool,
          deviceId: info.deviceId,
          argsHash: params.argsHash,
          decision: "approved",
          ...(params.decision.approvalId
            ? { approvalId: params.decision.approvalId }
            : {}),
          ts: now(),
          kind: params.auditKind,
          detail: { ...params.auditDetail, sandboxMode: sandbox.mode },
        });
        if (sandbox.mode === "host") return undefined;
        return params.confine({ mode: sandbox.mode, deviceId: info.deviceId });
      },
    });
    if (auditId !== undefined) {
      audit.close(ctx.userId, auditId, {
        status: result.status,
        closedAt: now(),
      });
    }
    return {
      status: result.status === "ok" ? "ok" : "error",
      output: scrubValues(logger, result.output, secretValue),
      truncated: result.truncated,
      ...(result.error
        ? { error: scrubError(logger, result.error, secretValue) }
        : {}),
    };
  } catch (e) {
    if (auditId !== undefined) {
      audit.close(ctx.userId, auditId, {
        status: e instanceof ToolRouteError ? e.code : "error",
        closedAt: now(),
      });
    }
    return e instanceof ToolRouteError
      ? toolError(e.code, `${params.hubTool}: ${e.message}`)
      : toolError(params.failCode, `${params.hubTool}: ${params.failMessage}`);
  }
}

export type MultipartEncodedPart =
  | { kind: "field"; name: string; value: string }
  | {
      kind: "file";
      name: string;
      filename: string;
      contentType: string;
      bytes: Uint8Array;
    };

function sanitizeDispositionValue(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars prevents header injection
  return raw.replace(/[\x00-\x1f\x7f"\\]/g, "_").slice(0, 128);
}

/** Encodes RFC 7578 `multipart/form-data` into a contiguous `Uint8Array<ArrayBuffer>`. */
export function encodeMultipartFormData(
  parts: readonly MultipartEncodedPart[],
): { contentType: string; body: Uint8Array<ArrayBuffer> } {
  const boundary = `----BokyBotBoundary${randomBytes(16).toString("hex")}`;
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];

  for (const part of parts) {
    const safeName = sanitizeDispositionValue(part.name);
    if (part.kind === "field") {
      chunks.push(
        encoder.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${part.value}\r\n`,
        ),
      );
    } else {
      const safeFile = sanitizeDispositionValue(part.filename || "file");
      const safeType =
        // biome-ignore lint/suspicious/noControlCharactersInRegex: reject CR/LF header injection
        part.contentType.replace(/[\x00-\x1f\x7f]/g, "").trim() ||
        "application/octet-stream";
      chunks.push(
        encoder.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFile}"\r\nContent-Type: ${safeType}\r\n\r\n`,
        ),
      );
      chunks.push(part.bytes);
      chunks.push(encoder.encode("\r\n"));
    }
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));

  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const body = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body,
  };
}

/** Shared pinned-egress HTTP execution helper for `secret_http_request`. */
export async function runPinnedSecretHttp(params: {
  toolName: string;
  url: URL;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  buildRequest: () => {
    headers: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer> | undefined;
    scrubExtra?: readonly string[];
  } | null;
  policy: EgressPolicy;
  lookup: Lookup;
  fetchFn: PinnedFetch;
  logger: Logger;
  signal: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  maxChars: number;
  saveTo?: {
    rootDir: string;
    relPath: string;
    maxDownloadBytes: number;
  };
}): Promise<HubToolResult> {
  const { toolName, url, signal } = params;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  try {
    let addresses: string[] | null;
    try {
      addresses = await withAbort(
        resolveHost(url.hostname, params.lookup),
        controller.signal,
      );
    } catch {
      addresses = null;
    }
    if (addresses === null || params.policy.check(addresses) !== "ok") {
      return toolError(
        "blocked_address",
        `${toolName}: that host is private, reserved or doesn't resolve`,
      );
    }
    const built = params.buildRequest();
    if (built === null) {
      return toolError(
        "unknown_handle",
        `${toolName}: no http secret by that handle`,
      );
    }
    const init: PinnedInit = {
      method: params.method,
      headers: built.headers,
      ...(built.body !== undefined ? { body: built.body } : {}),
      redirect: "manual",
      signal: controller.signal,
    };
    let response: Response;
    try {
      response = await params.fetchFn(url.href, init, addresses);
    } catch {
      return controller.signal.aborted
        ? toolError(
            signal.aborted ? "cancelled" : "timeout",
            `${toolName}: no answer in time`,
          )
        : toolError(
            "unreachable",
            `${toolName}: the host could not be reached`,
          );
    }
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      return toolError(
        "redirect",
        `${toolName}: the host answered with a redirect, which is refused`,
      );
    }

    if (params.saveTo !== undefined) {
      if (!response.ok) {
        const errRead = await readUpTo(
          response,
          params.maxBytes,
          controller.signal,
        );
        const errText = stripControls(new TextDecoder().decode(errRead.bytes));
        const scrubbedErr = scrubValues(
          params.logger,
          errText,
          ...(built.scrubExtra ?? []),
        );
        const clippedErr = clipOutput(
          `HTTP ${response.status} (not saved to scratch)\n\n${scrubbedErr}`,
          params.maxChars,
        );
        return {
          status: "error",
          output: clippedErr.output,
          truncated: clippedErr.truncated || errRead.cut,
          error: {
            code: "http_error",
            message: `${toolName}: the host answered HTTP ${response.status}; nothing was saved`,
          },
        };
      }
      const downloaded = await readUpTo(
        response,
        params.saveTo.maxDownloadBytes,
        controller.signal,
      );
      if (controller.signal.aborted) {
        return toolError(
          signal.aborted ? "cancelled" : "timeout",
          `${toolName}: no answer in time`,
        );
      }
      if (downloaded.cut) {
        return toolError(
          "response_too_large",
          `${toolName}: the response exceeded the ${humanSize(params.saveTo.maxDownloadBytes)} scratch download limit`,
        );
      }
      if (
        containsSecretForm(
          downloaded.bytes,
          params.logger,
          ...(built.scrubExtra ?? []),
        )
      ) {
        return toolError(
          "secret_in_response",
          `${toolName}: the response echoed a secret, so it was not saved to scratch`,
        );
      }
      const saved = await writeScratchFileAtomic({
        rootDir: params.saveTo.rootDir,
        relPath: params.saveTo.relPath,
        bytes: downloaded.bytes,
        maxBytes: params.saveTo.maxDownloadBytes,
      });
      if (!saved.ok) {
        return toolError(saved.code, `${toolName}: ${saved.message}`);
      }
      const rawContentType = response.headers.get("content-type") ?? "";
      const cleanContentType = stripControls(
        (rawContentType.split(";")[0] ?? "").trim(),
      );
      const meta = [
        cleanContentType ? `Content-Type: ${cleanContentType}` : undefined,
        humanSize(saved.size),
      ]
        .filter((part): part is string => part !== undefined)
        .join(", ");
      return {
        status: "ok",
        output: [
          `HTTP ${response.status} (${meta})`,
          `Saved to scratch: ${saved.relPath}`,
          `Use send_file with ${JSON.stringify([saved.relPath])} to share it with the user.`,
        ].join("\n"),
        truncated: false,
      };
    }

    const read = await readUpTo(response, params.maxBytes, controller.signal);
    const text = stripControls(new TextDecoder().decode(read.bytes));
    const scrubbed = scrubValues(
      params.logger,
      text,
      ...(built.scrubExtra ?? []),
    );
    const clipped = clipOutput(
      `HTTP ${response.status}\n\n${scrubbed}`,
      params.maxChars,
    );
    return {
      status: "ok",
      output: clipped.output,
      truncated: clipped.truncated || read.cut,
    };
  } catch {
    return toolError(
      signal.aborted ? "cancelled" : "unreachable",
      `${toolName}: the response could not be read`,
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
