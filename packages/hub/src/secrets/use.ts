/**
 * Using a secret (H-62, SV-05, SV-11): Hub-side tools that dereference `vlt_…` handles
 * without ever exposing secret values to the model, trace, events, or logs.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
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
import {
  DEFAULT_MAX_SCRATCH_DOWNLOAD_BYTES,
  DEFAULT_MAX_SCRATCH_UPLOAD_BYTES,
  readScratchFileBounded,
  validateScratchPath,
} from "../files/scratch.ts";
import type { Logger } from "../log.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import type { Storage } from "../storage/index.ts";
import {
  type HubTool,
  type HubToolContext,
  toolError,
} from "../tools/types.ts";
import type { VaultItems } from "../vault-items/index.ts";
import {
  auditDeniedCall,
  botUseCtx,
  dispatchAuditedDeviceCall,
  encodeBodyValue,
  encodeMultipartFormData,
  Handle,
  invalidArgs,
  type MultipartEncodedPart,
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
  maxDownloadBytes?: number;
  maxUploadBytes?: number;
  scratchDir?: (ctx: Pick<HubToolContext, "userId" | "bot">) => string | null;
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
  "proxy-connection",
  "proxy-authorization",
  "keep-alive",
  "te",
  "trailer",
  "accept-encoding",
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars prevents header injection
const HEADER_CONTROL_RE = /[\x00-\x1f\x7f]/;

type VaultAuth = { header: string; prefix?: string } | { query: string };
const BEARER: VaultAuth = { header: "Authorization", prefix: "Bearer " };
const authOf = (service: string | undefined): VaultAuth =>
  (service === undefined ? undefined : vaultService(service)?.auth) ?? BEARER;

interface KeySnapshot {
  id: string;
  digest: string;
  bots: string;
  hosts: string;
  status: string;
}

const digestOf = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const matchesSnapshot = (item: VaultItem, key: string, snap: KeySnapshot) =>
  item.id === snap.id &&
  item.status === snap.status &&
  JSON.stringify(item.bots) === snap.bots &&
  JSON.stringify(item.hosts ?? []) === snap.hosts &&
  digestOf(key) === snap.digest;

export function createSecretUses(options: SecretUsesOptions) {
  const { secrets, logger } = options;
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy(options.allow);
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxChars = options.maxChars ?? 60_000;
  const maxDownloadBytes =
    options.maxDownloadBytes ?? DEFAULT_MAX_SCRATCH_DOWNLOAD_BYTES;
  const maxUploadBytes =
    options.maxUploadBytes ?? DEFAULT_MAX_SCRATCH_UPLOAD_BYTES;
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

  const multipartPartSchema = z.union([
    z
      .object({
        name: z.string().min(1).max(128),
        value: z.string().max(65_536),
      })
      .strict(),
    z
      .object({
        name: z.string().min(1).max(128),
        scratchPath: z.string().min(1).max(256),
        filename: z.string().min(1).max(128).optional(),
        contentType: z.string().min(1).max(128).optional(),
      })
      .strict(),
  ]);

  const httpParams = z.object({
    handle: Handle,
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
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
    headers: z
      .record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(4096))
      .refine((h) => Object.keys(h).length <= 16, "at most 16 custom headers")
      .optional(),
    body: z.string().max(65_536).optional(),
    contentType: z
      .enum([
        "application/json",
        "application/x-www-form-urlencoded",
        "text/plain",
      ])
      .optional(),
    multipart: z.array(multipartPartSchema).min(1).max(16).optional(),
    saveTo: z.string().min(1).max(256).optional(),
  });

  const httpRequest: HubTool = {
    def: defineTool({
      name: SECRET_HTTP_REQUEST_TOOL,
      description: [
        "Send an authenticated HTTPS API request directly from the Hub using that service's own Vault API key (`vlt_…` handle),",
        "with no device or shell required (works in Sandboxed bots too).",
        "NOT a general web fetcher: use `web_search` to search and `web_fetch` to read public web pages — never attach a Vault key to an unrelated website.",
        "Known-service keys (e.g. Tavily, GitHub, Exa) are strictly locked to their official catalog API host(s).",
        "For custom keys with no approved host yet, name the service's API `host` and the user is asked once before remembering it.",
        "The Hub injects the secret into a header (`header`, with an optional `prefix` such as",
        '"Bearer "), or into `body` / `multipart` text fields (write `{{secret}}` where the value goes).',
        "Leave `header` and `prefix` out to let the Hub send the key the way its service expects",
        "(default `Authorization: Bearer `). `path` is the path and query only.",
        "Supports GET, POST, PUT, PATCH, DELETE, HEAD, optional non-framing `headers`, JSON/form/`multipart` bodies,",
        "and optional `saveTo` (relative path inside the bot's isolated scratch folder, e.g. `report.pdf`)",
        "to download binary or large responses safely for `send_file`.",
        "Redirects are refused; responses are scrubbed of the secret.",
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
        headers: extraHeaders,
        body,
        contentType,
        multipart,
        saveTo,
      } = parsed.data;
      const legacy = secrets.boundUse(ctx.userId, handle);
      if (legacy !== null && legacy.kind !== "http") {
        return toolError(
          "unknown_handle",
          `${SECRET_HTTP_REQUEST_TOOL}: no http secret by that handle`,
        );
      }
      if (
        (method === "GET" || method === "HEAD") &&
        (body !== undefined || multipart !== undefined)
      ) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: a ${method} request takes no body`,
        );
      }
      if (method === "HEAD" && saveTo !== undefined) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: saveTo cannot be used with a HEAD request`,
        );
      }
      if (body !== undefined && multipart !== undefined) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: pass either body or multipart, not both`,
        );
      }
      if (multipart !== undefined && contentType !== undefined) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: contentType cannot be set together with multipart`,
        );
      }
      if (header !== undefined && FRAMING_HEADERS.has(header.toLowerCase())) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: header: not one the request is framed by`,
        );
      }
      const normalizedExtraHeaders: Record<string, string> = {};
      if (extraHeaders !== undefined) {
        for (const [key, val] of Object.entries(extraHeaders)) {
          const lower = key.toLowerCase();
          if (FRAMING_HEADERS.has(lower)) {
            return toolError(
              "invalid_args",
              `${SECRET_HTTP_REQUEST_TOOL}: headers: "${key}" is a framing header and cannot be set`,
            );
          }
          if (HEADER_CONTROL_RE.test(val)) {
            return toolError(
              "invalid_args",
              `${SECRET_HTTP_REQUEST_TOOL}: headers: value contains control characters`,
            );
          }
          if (header !== undefined && lower === header.toLowerCase()) {
            return toolError(
              "invalid_args",
              `${SECRET_HTTP_REQUEST_TOOL}: headers: cannot duplicate the secret header`,
            );
          }
          if (
            lower === "content-type" &&
            (multipart !== undefined || contentType !== undefined)
          ) {
            return toolError(
              "invalid_args",
              `${SECRET_HTTP_REQUEST_TOOL}: headers: cannot override content-type when contentType or multipart is set`,
            );
          }
          normalizedExtraHeaders[lower] = val;
        }
      }

      const multipartHasSecret =
        multipart?.some(
          (part) => "value" in part && part.value.includes("{{secret}}"),
        ) ?? false;
      const legacyUse = legacy?.kind === "http" ? legacy : null;
      if (
        legacyUse !== null &&
        header === undefined &&
        !body?.includes("{{secret}}") &&
        !multipartHasSecret
      ) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: give a header, or a body with {{secret}}`,
        );
      }

      const needsScratch =
        saveTo !== undefined ||
        (multipart?.some((part) => "scratchPath" in part) ?? false);
      const scratchRoot = needsScratch
        ? (options.scratchDir?.(ctx) ?? null)
        : null;
      let validatedSavePath: string | undefined;
      if (saveTo !== undefined) {
        const checked = validateScratchPath(saveTo);
        if (!checked.ok) {
          return toolError(
            checked.code,
            `${SECRET_HTTP_REQUEST_TOOL}: saveTo: ${checked.message}`,
          );
        }
        if (scratchRoot === null) {
          return toolError(
            "no_folders",
            `${SECRET_HTTP_REQUEST_TOOL}: this bot has no isolated scratch folder available for saveTo`,
          );
        }
        validatedSavePath = checked.relPath;
      }
      if (multipart !== undefined) {
        for (const part of multipart) {
          if ("scratchPath" in part) {
            const checked = validateScratchPath(part.scratchPath);
            if (!checked.ok) {
              return toolError(
                checked.code,
                `${SECRET_HTTP_REQUEST_TOOL}: multipart scratchPath: ${checked.message}`,
              );
            }
            if (scratchRoot === null) {
              return toolError(
                "no_folders",
                `${SECRET_HTTP_REQUEST_TOOL}: this bot has no isolated scratch folder available for multipart files`,
              );
            }
          }
        }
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
        const itemService = first.item.service;
        const catalogService =
          itemService !== undefined && itemService !== "custom"
            ? vaultService(itemService)
            : undefined;
        // Hard catalog-host lock: known-service keys with canonical catalog hosts can ONLY
        // ever go to those catalog hosts, refusing unrelated sites immediately with NO approval card.
        if (catalogService && catalogService.hosts.length > 0) {
          const catalogHosts = catalogService.hosts.map(normalizeHost);
          const targetHost =
            (askedHost === undefined ? undefined : normalizeHost(askedHost)) ??
            (catalogHosts.length === 1 ? catalogHosts[0] : undefined);
          if (targetHost === undefined) {
            return toolError(
              "invalid_args",
              `${SECRET_HTTP_REQUEST_TOOL}: host: choose one of ${catalogHosts.join(", ")} for this ${catalogService.name} key`,
            );
          }
          if (!catalogHosts.includes(targetHost)) {
            return toolError(
              "catalog_host_locked",
              `${SECRET_HTTP_REQUEST_TOOL}: this ${catalogService.name} key can only be sent to ${catalogHosts.join(", ")}. Never use a Vault key to read unrelated websites — use web_fetch for public pages.`,
            );
          }
        }
        const allowed = (first.item.hosts ?? []).map(normalizeHost);
        const catalogAllowed =
          catalogService && catalogService.hosts.length > 0
            ? catalogService.hosts.map(normalizeHost)
            : undefined;
        const effectiveAllowed = catalogAllowed
          ? first.item.hosts !== undefined
            ? allowed.filter((h) => catalogAllowed.includes(h))
            : catalogAllowed
          : allowed;
        const chosen =
          (askedHost === undefined ? undefined : normalizeHost(askedHost)) ??
          (effectiveAllowed.length === 1 ? effectiveAllowed[0] : undefined);
        if (chosen === undefined) {
          return toolError(
            "invalid_args",
            `${SECRET_HTTP_REQUEST_TOOL}: host: name the site this key should be sent to`,
          );
        }
        let approvedDigest: string | undefined;
        if (!effectiveAllowed.includes(chosen)) {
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
            hosts: JSON.stringify(first.item.hosts ?? []),
            status: first.item.status,
          };
          const summary =
            allowed.length > 0
              ? `"${first.item.name}" is currently sent only to ${allowed.join(", ")}. Also send it to ${chosen}? Whoever runs ${chosen} will receive this key.`
              : `Let "${first.item.name}" be sent to ${chosen}? Whoever runs ${chosen} will receive this key, and BokyBot will remember this site.`;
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
            ignoreYolo: true,
            summary,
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

      let loadedMultipartParts: MultipartEncodedPart[] | undefined;
      if (multipart !== undefined) {
        loadedMultipartParts = [];
        let totalUploadBytes = 0;
        for (const part of multipart) {
          if ("value" in part) {
            loadedMultipartParts.push({
              kind: "field",
              name: part.name,
              value: part.value,
            });
          } else {
            if (scratchRoot === null) {
              return toolError(
                "no_folders",
                `${SECRET_HTTP_REQUEST_TOOL}: this bot has no isolated scratch folder available for multipart files`,
              );
            }
            const remaining = maxUploadBytes - totalUploadBytes;
            if (remaining <= 0) {
              return toolError(
                "file_too_large",
                `${SECRET_HTTP_REQUEST_TOOL}: multipart files exceed the upload size limit`,
              );
            }
            const read = await readScratchFileBounded({
              rootDir: scratchRoot,
              relPath: part.scratchPath,
              maxBytes: remaining,
            });
            if (!read.ok) {
              return toolError(
                read.code,
                `${SECRET_HTTP_REQUEST_TOOL}: ${read.message}`,
              );
            }
            totalUploadBytes += read.bytes.byteLength;
            loadedMultipartParts.push({
              kind: "file",
              name: part.name,
              filename: part.filename ?? basename(read.relPath),
              contentType: part.contentType ?? "application/octet-stream",
              bytes: read.bytes,
            });
          }
        }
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
        ...(validatedSavePath !== undefined && scratchRoot !== null
          ? {
              saveTo: {
                rootDir: scratchRoot,
                relPath: validatedSavePath,
                maxDownloadBytes,
              },
            }
          : {}),
        buildRequest: () => {
          const value =
            legacyUse !== null
              ? secrets.reveal(ctx.userId, handle, legacyUse)
              : (vaultValue ?? null);
          if (value === null) return null;
          const headers: Record<string, string> = {
            ...normalizedExtraHeaders,
            "user-agent": "BokyBot/0.1 (secret_http_request)",
          };
          const scrubExtra: string[] = [value];
          if (header !== undefined) {
            headers[header] = `${prefix ?? ""}${value}`;
          } else if (!body?.includes("{{secret}}") && !multipartHasSecret) {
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
              // Remove any case-insensitive custom header collision before applying auth header.
              const authLower = auth.header.toLowerCase();
              if (authLower in headers && authLower !== auth.header) {
                delete headers[authLower];
              }
              headers[auth.header] = `${auth.prefix ?? ""}${value}`;
            }
          }
          if (loadedMultipartParts !== undefined) {
            const substituted: MultipartEncodedPart[] =
              loadedMultipartParts.map((part) =>
                part.kind === "field"
                  ? {
                      ...part,
                      value: part.value.replaceAll("{{secret}}", value),
                    }
                  : part,
              );
            const encoded = encodeMultipartFormData(substituted);
            headers["content-type"] = encoded.contentType;
            return {
              headers,
              body: encoded.body,
              scrubExtra,
            };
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
        ignoreYolo: true,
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
