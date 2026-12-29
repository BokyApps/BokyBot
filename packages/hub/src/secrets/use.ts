/**
 * Using a secret (H-62, SV-05, SV-11): Hub-side tools that dereference `vlt_…` handles
 * without ever exposing secret values to the model, trace, events, or logs.
 */
import { createHash } from "node:crypto";
import {
  type DeviceId,
  defineTool,
  hashArgs,
  RpcError,
  SECRET_WRITE_FILE_TOOL,
  SecretHost,
  type UserId,
  type VaultItem,
  vaultService,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import { insideFolder, type SandboxMode } from "../agent/sandbox.ts";
import type { Logger } from "../log.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import type { Storage } from "../storage/index.ts";
import { type HubTool, toolError } from "../tools/types.ts";
import type { VaultItems } from "../vault-items/index.ts";
import {
  auditDeniedCall,
  botUseCtx,
  dispatchAuditedDeviceCall,
  encodeBodyValue,
  Handle,
  invalidArgs,
  normalizeHost,
  runPinnedSecretHttp,
} from "./exec-helpers.ts";
import { scrubValues } from "./redact.ts";
import type { Secrets } from "./service.ts";

export const SECRET_ADD_PROVIDER_TOOL = "secret_add_provider";
export const SECRET_HTTP_REQUEST_TOOL = "secret_http_request";
export { SECRET_WRITE_FILE_TOOL };

export interface ProviderFromSecret {
  name: string;
  kind: "openai-compatible" | "anthropic";
  baseUrl: string;
  apiKey: string;
}

export interface SecretUsesOptions {
  secrets: Pick<Secrets, "boundUse" | "reveal">;
  vaultItems: Pick<VaultItems, "resolveForBot" | "bindHost">;
  addProvider(
    userId: UserId,
    input: ProviderFromSecret,
  ): Promise<{ name: string }>;
  alwaysAsk(call: CallToAuthorize): Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<Storage["audit"], "open" | "close">;
  sandboxCeiling?: (deviceId: DeviceId) => SandboxMode | undefined;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  allow?: readonly string[];
  maxBytes?: number;
  maxChars?: number;
  timeoutMs?: number;
  now?: () => number;
  serviceAuth?: (service: string | undefined) => VaultAuth | undefined;
  logger: Logger;
}

const FRAMING_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
]);

type VaultAuth = { header: string; prefix?: string } | { query: string };
const BEARER: VaultAuth = { header: "Authorization", prefix: "Bearer " };
const authOf = (service: string | undefined): VaultAuth =>
  (service === undefined ? undefined : vaultService(service)?.auth) ?? BEARER;

interface KeySnapshot {
  id: string;
  digest: string;
  bots: string;
  status: string;
}

const digestOf = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const matchesSnapshot = (item: VaultItem, key: string, snap: KeySnapshot) =>
  item.id === snap.id &&
  item.status === snap.status &&
  JSON.stringify(item.bots) === snap.bots &&
  digestOf(key) === snap.digest;

export function createSecretUses(options: SecretUsesOptions) {
  const { secrets, logger } = options;
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy(options.allow);
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxChars = options.maxChars ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const now = options.now ?? Date.now;

  const addProviderParams = z.object({
    handle: Handle,
    name: z.string().min(1).max(100),
    kind: z.enum(["openai-compatible", "anthropic"]),
    baseUrl: z.url({ protocol: /^https$/ }).max(2048),
  });

  const addProvider: HubTool = {
    def: defineTool({
      name: SECRET_ADD_PROVIDER_TOOL,
      description: [
        "Add an LLM provider using an API key the user stored (a `vlt_…` handle).",
        "`baseUrl` must be https on the host the handle was made for; any other host is refused.",
        "Only the Hub owner can add providers.",
      ].join(" "),
      params: addProviderParams,
      targetable: false,
      risk: "write",
      egress: true,
    }),
    source: "hub",
    taints: false,
    async run(raw, ctx) {
      const parsed = addProviderParams.safeParse(raw);
      if (!parsed.success) return invalidArgs(SECRET_ADD_PROVIDER_TOOL);
      const { handle, name, kind, baseUrl } = parsed.data;
      if (secrets.boundUse(ctx.userId, handle)?.kind !== "provider") {
        return toolError(
          "unknown_handle",
          `${SECRET_ADD_PROVIDER_TOOL}: no provider key by that handle`,
        );
      }
      const host = new URL(baseUrl).host;
      const value = secrets.reveal(ctx.userId, handle, {
        kind: "provider",
        host,
      });
      if (value === null) {
        return toolError(
          "bound_elsewhere",
          `${SECRET_ADD_PROVIDER_TOOL}: that handle is for another host`,
        );
      }
      try {
        const created = await options.addProvider(ctx.userId, {
          name,
          kind,
          baseUrl,
          apiKey: value,
        });
        return {
          status: "ok",
          output: `Added the provider "${created.name}" with the stored key.`,
          truncated: false,
        };
      } catch (e) {
        const why =
          e instanceof RpcError
            ? scrubValues(logger, e.message, value)
            : "the provider could not be added";
        return toolError("add_failed", `${SECRET_ADD_PROVIDER_TOOL}: ${why}`);
      }
    },
  };

  const httpParams = z.object({
    handle: Handle,
    method: z.enum(["GET", "POST"]),
    path: z.string().startsWith("/").max(2048),
    host: SecretHost.optional(),
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .optional(),
    prefix: z
      .string()
      .regex(/^[A-Za-z0-9 _-]{1,32}$/)
      .optional(),
    body: z.string().max(65_536).optional(),
    contentType: z
      .enum([
        "application/json",
        "application/x-www-form-urlencoded",
        "text/plain",
      ])
      .optional(),
  });

  const httpRequest: HubTool = {
    def: defineTool({
      name: SECRET_HTTP_REQUEST_TOOL,
      description: [
        "Send an https request that carries the secret behind a `vlt_…` handle, to the host the",
        "handle was made for: in a header (`header`, with an optional `prefix` such as",
        '"Bearer "), or in the body (write `{{secret}}` where the value goes). `header` and',
        "`prefix` may be left out: the Hub then sends the key the way its service expects",
        "(for an unknown key, `Authorization: Bearer `). `path` is the path and query only.",
        "A Secret Vault API key has no sites until one is approved: name the site with `host`,",
        "and the user is asked to let that key go there the first time, and only that site is",
        "remembered. A key from before the vault may only be sent to its one bound host.",
        "Redirects are refused; the response is scrubbed of the secret.",
      ].join(" "),
      params: httpParams,
      targetable: false,
      risk: "write",
      egress: true,
    }),
    source: "web",
    async run(raw, ctx) {
      const parsed = httpParams.safeParse(raw);
      if (!parsed.success) return invalidArgs(SECRET_HTTP_REQUEST_TOOL);
      const {
        handle,
        method,
        path,
        host: askedHost,
        header,
        prefix,
        body,
        contentType,
      } = parsed.data;
      const legacy = secrets.boundUse(ctx.userId, handle);
      if (legacy !== null && legacy.kind !== "http") {
        return toolError(
          "unknown_handle",
          `${SECRET_HTTP_REQUEST_TOOL}: no http secret by that handle`,
        );
      }
      if (method === "GET" && body !== undefined) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: a GET request takes no body`,
        );
      }
      if (header !== undefined && FRAMING_HEADERS.has(header.toLowerCase())) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: header: not one the request is framed by`,
        );
      }
      const legacyUse = legacy?.kind === "http" ? legacy : null;
      if (
        legacyUse !== null &&
        header === undefined &&
        !body?.includes("{{secret}}")
      ) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: give a header, or a body with {{secret}}`,
        );
      }

      let host: string;
      let vaultValue: string | undefined;
      let vaultServiceId: string | undefined;
      if (legacyUse !== null) {
        host = normalizeHost(legacyUse.host);
        if (askedHost !== undefined && normalizeHost(askedHost) !== host) {
          return toolError(
            "bound_elsewhere",
            `${SECRET_HTTP_REQUEST_TOOL}: that handle is for another host`,
          );
        }
      } else {
        const first = options.vaultItems.resolveForBot(botUseCtx(ctx), handle, {
          type: "api_key",
          tool: SECRET_HTTP_REQUEST_TOOL,
          record: false,
        });
        if ("error" in first) {
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: ${first.error}`,
          );
        }
        const allowed = (first.item.hosts ?? []).map(normalizeHost);
        const chosen =
          (askedHost === undefined ? undefined : normalizeHost(askedHost)) ??
          (allowed.length === 1 ? allowed[0] : undefined);
        if (chosen === undefined) {
          return toolError(
            "invalid_args",
            `${SECRET_HTTP_REQUEST_TOOL}: host: name the site this key should be sent to`,
          );
        }
        let approvedDigest: string | undefined;
        if (!allowed.includes(chosen)) {
          if (ctx.unattended) {
            return toolError(
              "refused_unattended",
              `${SECRET_HTTP_REQUEST_TOOL}: a routine can't ask for approval; ask the user in a conversation first`,
            );
          }
          if (!ctx.runId || !ctx.callId) {
            return toolError(
              "needs_person",
              `${SECRET_HTTP_REQUEST_TOOL}: there is no one to ask here; ask the user in a conversation whether the key may go to that site`,
            );
          }
          const { runId, callId } = ctx;
          const args = { handle, host: chosen, path };
          const argsHash = await hashArgs(args);
          const snapshot: KeySnapshot = {
            id: first.item.id,
            digest: digestOf(first.values.key),
            bots: JSON.stringify(first.item.bots),
            status: first.item.status,
          };
          const decision = await options.alwaysAsk({
            userId: ctx.userId,
            bot: ctx.bot,
            runId,
            tool: httpRequest.def.spec,
            args,
            deviceId: undefined,
            risk: "write",
            tainted: ctx.tainted,
            ...(ctx.emailRun ? { emailRun: true } : {}),
            ...(ctx.externalApp ? { externalApp: true } : {}),
            callId,
            signal: ctx.signal,
            summary: `Let "${first.item.name}" be sent to ${chosen}? BokyBot will remember this site for this key.`,
          });
          if (decision.decision === "deny") {
            auditDeniedCall(options.audit, now, {
              userId: ctx.userId,
              botId: ctx.bot.id,
              runId,
              callId,
              tool: SECRET_HTTP_REQUEST_TOOL,
              argsHash,
              approvalId: decision.approvalId,
            });
            return toolError(
              "denied",
              `${SECRET_HTTP_REQUEST_TOOL}: the user did not approve sending this key to that site`,
            );
          }
          const after = options.vaultItems.resolveForBot(
            botUseCtx(ctx),
            handle,
            { type: "api_key", tool: SECRET_HTTP_REQUEST_TOOL, record: false },
          );
          if (
            "error" in after ||
            !matchesSnapshot(after.item, after.values.key, snapshot)
          ) {
            return toolError(
              "unknown_handle",
              `${SECRET_HTTP_REQUEST_TOOL}: the key changed while the card was waiting; ask again`,
            );
          }
          approvedDigest = snapshot.digest;
          if (!options.vaultItems.bindHost(ctx.userId, handle, chosen, now())) {
            return toolError(
              "unknown_handle",
              `${SECRET_HTTP_REQUEST_TOOL}: the item changed while you were asking`,
            );
          }
        }
        const resolved = options.vaultItems.resolveForBot(
          botUseCtx(ctx),
          handle,
          { type: "api_key", tool: SECRET_HTTP_REQUEST_TOOL },
        );
        if ("error" in resolved) {
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: ${resolved.error}`,
          );
        }
        if (
          approvedDigest !== undefined &&
          digestOf(resolved.values.key) !== approvedDigest
        ) {
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: the key changed while the card was waiting; ask again`,
          );
        }
        host = chosen;
        vaultValue = resolved.values.key;
        vaultServiceId = resolved.item.service;
      }

      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point.
      const smuggled = /[\0-\x1f\x7f]/.test(path);
      let url: URL | null = null;
      try {
        url = new URL(`https://${host}${path}`);
      } catch {
        // Refused below.
      }
      if (smuggled || url?.host !== host) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: path: must be a path on the bound host`,
        );
      }

      return runPinnedSecretHttp({
        toolName: SECRET_HTTP_REQUEST_TOOL,
        url,
        method,
        policy,
        lookup,
        fetchFn,
        logger,
        signal: ctx.signal,
        timeoutMs,
        maxBytes,
        maxChars,
        buildRequest: () => {
          const value =
            legacyUse !== null
              ? secrets.reveal(ctx.userId, handle, legacyUse)
              : (vaultValue ?? null);
          if (value === null) return null;
          const headers: Record<string, string> = {
            "user-agent": "BokyBot/0.1 (secret_http_request)",
          };
          const scrubExtra: string[] = [value];
          if (header !== undefined) {
            headers[header] = `${prefix ?? ""}${value}`;
          } else if (!body?.includes("{{secret}}")) {
            const auth =
              options.serviceAuth?.(vaultServiceId) ?? authOf(vaultServiceId);
            if ("query" in auth) {
              url.searchParams.set(auth.query, value);
              scrubExtra.push(encodeURIComponent(value));
              const queryEncoded = new URLSearchParams([[auth.query, value]])
                .toString()
                .slice(auth.query.length + 1);
              if (queryEncoded && !scrubExtra.includes(queryEncoded)) {
                scrubExtra.push(queryEncoded);
              }
            } else {
              headers[auth.header] = `${auth.prefix ?? ""}${value}`;
            }
          }
          const inBody = encodeBodyValue(value, contentType);
          const sendBody = body?.replaceAll("{{secret}}", inBody);
          if (sendBody !== undefined) {
            headers["content-type"] =
              `${contentType ?? "text/plain"}; charset=utf-8`;
            scrubExtra.push(inBody);
          }
          return {
            headers,
            body: sendBody,
            scrubExtra,
          };
        },
      });
    },
  };

  const fileParams = z.object({ handle: Handle, path: z.string().max(4096) });

  const writeFile: HubTool = {
    def: defineTool({
      name: SECRET_WRITE_FILE_TOOL,
      description: [
        "Write a secret the user stored (a `vlt_…` handle) into the file on the device the",
        "handle was made for. `path` must be that path. The user is always asked first.",
      ].join(" "),
      params: fileParams,
      targetable: false,
      risk: "write",
      egress: true,
    }),
    source: "file",
    async run(raw, ctx) {
      const parsed = fileParams.safeParse(raw);
      if (!parsed.success) return invalidArgs(SECRET_WRITE_FILE_TOOL);
      const { handle, path } = parsed.data;
      const use = secrets.boundUse(ctx.userId, handle);
      if (use?.kind !== "file") {
        return toolError(
          "unknown_handle",
          `${SECRET_WRITE_FILE_TOOL}: no file secret by that handle`,
        );
      }
      if (path !== use.path) {
        return toolError(
          "bound_elsewhere",
          `${SECRET_WRITE_FILE_TOOL}: that handle is for another path`,
        );
      }
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${SECRET_WRITE_FILE_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) return invalidArgs(SECRET_WRITE_FILE_TOOL);
      const { runId, callId } = ctx;
      const deviceId: DeviceId = use.deviceId;
      const argsHash = await hashArgs({ handle, path });
      const decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId,
        tool: writeFile.def.spec,
        args: { handle, path },
        deviceId,
        risk: "write",
        tainted: ctx.tainted,
        ...(ctx.emailRun ? { emailRun: true } : {}),
        ...(ctx.externalApp ? { externalApp: true } : {}),
        callId,
        signal: ctx.signal,
      });
      if (decision.decision === "deny") {
        auditDeniedCall(options.audit, now, {
          userId: ctx.userId,
          botId: ctx.bot.id,
          runId,
          callId,
          deviceId,
          tool: SECRET_WRITE_FILE_TOOL,
          argsHash,
          approvalId: decision.approvalId,
        });
        return toolError(
          "denied",
          `${SECRET_WRITE_FILE_TOOL}: ${decision.reason}`,
        );
      }
      const value = secrets.reveal(ctx.userId, handle, use);
      if (value === null) {
        return toolError(
          "unknown_handle",
          `${SECRET_WRITE_FILE_TOOL}: the secret was deleted`,
        );
      }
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
        hubTool: SECRET_WRITE_FILE_TOOL,
        nodeTool: "files_write",
        nodeArgs: { path, content: value },
        risk: "write",
        argsHash,
        decision,
        auditKind: "secret.write",
        secretValue: value,
        failCode: "write_failed",
        failMessage: "the device write failed",
        confine: ({ mode, deviceId: targetId }) => {
          const roots =
            mode === "scoped" && ctx.bot.sandbox.mode === "scoped"
              ? ctx.bot.sandbox.paths
                  .filter((p) => p.device === targetId)
                  .map(({ path: p, ro }) => ({ path: p, ro }))
              : [];
          const under = roots.filter((r) => insideFolder(r.path, path));
          if (under.length === 0 || under.some((r) => r.ro)) {
            throw new ToolRouteError(
              "sandbox_confined",
              undefined,
              "this bot runs in a sandbox, and that path is not in one of the folders it may write in",
            );
          }
          return {
            tool: "files_write",
            args: { path, content: value },
            sandbox: { bot: ctx.bot.id, roots },
          };
        },
      });
    },
  };

  return { tools: [addProvider, httpRequest, writeFile] };
}

export type SecretUses = ReturnType<typeof createSecretUses>;
