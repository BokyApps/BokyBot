/**
 * CN-01a: Streamable HTTP MCP client (`initialize`, `tools/list`, `tools/call`).
 * Pinned HTTPS egress, no redirects, capped JSON/SSE responses, fixed-sentence errors.
 */
import { GCP_PROJECT_ID_RE, type McpCatalogueId } from "@bokybot/protocol";
import { z } from "zod";
import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import { MCP_MAX_TOOLS } from "../tools/mcp-schema.ts";
import {
  bareHost,
  cancelBody,
  hasCtrl,
  httpsUrlStrict,
  isRecord,
  pinnedSend,
  RE_CTRL_RANGE,
  readStreamText,
  resolveChecked,
  withTimeout,
} from "./shared.ts";

export const MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];
export const MCP_OFFERED_VERSION: McpProtocolVersion = MCP_PROTOCOL_VERSIONS[0];

export const MAX_MCP_BODY = 4 * 1024 * 1024;
const MAX_TOOL_PAGES = 32;
export const MAX_MCP_RESULT = 512 * 1024;
export const MAX_SSE_EVENTS = 1_000;
export const MAX_CALL_TIMEOUT_MS = 900_000;
const MAX_ERROR_SNIPPET = 4 * 1024;
const MAX_ELICITATIONS_PER_CALL = 4;
const MAX_ELICITATION_PROPERTIES = 32;

export type McpClientErrorKind =
  | "auth"
  | "forbidden"
  | "unreachable"
  | "private"
  | "redirect"
  | "protocol"
  | "invalid"
  | "too_large"
  | "timeout"
  | "rate_limited"
  | "server"
  | "http";

const MESSAGES: Record<McpClientErrorKind, string> = {
  auth: "The MCP server refused the token.",
  forbidden:
    "The MCP server denied access (HTTP 403). Check that the required API is enabled and your account has permission.",
  unreachable: "The MCP server couldn't be reached.",
  private: "That address is on a private or reserved network.",
  redirect: "The MCP server redirected; the Hub doesn't follow redirects.",
  protocol: "The MCP server speaks a revision the Hub doesn't.",
  invalid: "The MCP server answered with something that isn't MCP.",
  too_large: "The MCP server's answer was too large.",
  timeout: "The MCP server didn't answer in time.",
  rate_limited: "The MCP server is rate-limiting requests.",
  server: "The MCP server reported an error.",
  http: "The MCP server answered with an error.",
};

export class McpClientError extends Error {
  constructor(
    readonly kind: McpClientErrorKind,
    readonly status?: number,
    messageOverride?: string,
  ) {
    super(messageOverride ?? MESSAGES[kind]);
    this.name = "McpClientError";
  }
}

/**
 * Maps untrusted HTTP 403 or JSON-RPC auth/permission error payloads to fixed,
 * safe user-facing sentences. Never reflects raw upstream error text verbatim.
 */
export function mapMcpAccessErrorReason(body: string): {
  kind: "auth" | "forbidden";
  message: string;
} | null {
  const sample = body.slice(0, MAX_ERROR_SNIPPET);
  if (
    /SERVICE_DISABLED|API_NOT_ACTIVATED|has not been used in project|API is not enabled/i.test(
      sample,
    )
  ) {
    return {
      kind: "forbidden",
      message:
        "Access denied: the required Google API (such as colaboratory.googleapis.com) is not enabled in your Google Cloud project. Enable it in Google Cloud Console and click Refresh tools.",
    };
  }
  if (
    /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions|insufficient authentication scopes|Request had insufficient authentication scopes/i.test(
      sample,
    )
  ) {
    return {
      kind: "forbidden",
      message:
        "Access denied: your Google sign-in is missing required permissions for this server. Sign in again in Settings → Connectors.",
    };
  }
  if (
    /USER_PROJECT_DENIED|SERVICE_USAGE_CONSUMER|x-goog-user-project|quota project/i.test(
      sample,
    )
  ) {
    return {
      kind: "forbidden",
      message:
        "Access denied: your account lacks permission on the configured Google Cloud Quota Project (needs Service Usage Consumer role), or leave Quota Project blank.",
    };
  }
  if (
    /UNAUTHENTICATED|invalid_token|missing required authentication credential|Invalid Credentials/i.test(
      sample,
    )
  ) {
    return {
      kind: "auth",
      message: MESSAGES.auth,
    };
  }
  if (/PERMISSION_DENIED|forbidden/i.test(sample)) {
    return {
      kind: "forbidden",
      message:
        "Access denied: your Google account or OAuth client doesn't have permission for this MCP server. Check that the API is enabled in your Google Cloud project.",
    };
  }
  return null;
}

export interface McpRemoteTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

export interface McpCallResult {
  isError: boolean;
  text: string;
}

export interface McpSession {
  url: string;
  protocolVersion: McpProtocolVersion;
  serverName: string;
  instructions: string;
  tools: McpRemoteTool[];
  call(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

export interface McpClientOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
  authHeader?: string;
}

export interface McpAuthProbe {
  status: "ok" | "auth";
  resourceMetadata: string | null;
}

export interface McpElicitationFieldSchema {
  type?: "string" | "number" | "integer" | "boolean";
  title?: string;
  description?: string;
  enum?: readonly (string | number | boolean)[];
  enumNames?: readonly string[];
  oneOf?: readonly { const: string | number | boolean; title?: string }[];
  default?: string | number | boolean;
  format?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

export interface McpElicitationRequest {
  id: string | number;
  mode: "form";
  message: string;
  requestedSchema: {
    type: "object";
    properties: Record<string, McpElicitationFieldSchema>;
    required?: readonly string[];
  };
}

export type McpElicitationResponse =
  | { action: "accept"; content: Record<string, string | number | boolean> }
  | { action: "decline" }
  | { action: "cancel" };

export type McpElicitationHandler = (
  request: McpElicitationRequest,
  signal: AbortSignal,
) => Promise<McpElicitationResponse>;

export interface McpRequestOptions {
  /** Validated Google Cloud Project ID sent via the `x-goog-user-project` header. */
  quotaProject?: string;
  /** Optional interactive handler for MCP form elicitation (`elicitation/create`) requests. */
  onElicitation?: McpElicitationHandler;
  /** Optional caller abort signal (for example, the active run's AbortSignal). */
  signal?: AbortSignal;
  /** Optional per-call timeout override in milliseconds for `tools/call` (clamped to 1s..15m). */
  timeoutMs?: number;
}

export interface McpClient {
  connect(
    url: string,
    token?: string,
    opts?: McpRequestOptions,
  ): Promise<McpSession>;
  probeAuth(url: string): Promise<McpAuthProbe>;
  callTool(
    url: string,
    token: string | undefined,
    name: string,
    args: Record<string, unknown>,
    opts?: McpRequestOptions,
  ): Promise<McpCallResult>;
}

/**
 * Strictly validates a Google Cloud Quota Project ID before emitting it as the
 * `x-goog-user-project` HTTP header (zero whitespace, control chars, or CRLF injection).
 */
export function validateQuotaProject(value: string): string {
  if (!GCP_PROJECT_ID_RE.test(value)) {
    throw new McpClientError("invalid");
  }
  return value;
}

const RE_RESOURCE_METADATA =
  /(?:^|[\s,])resource_metadata\s*=\s*("([^"]*)"|([^\s,]+))/i;
const RE_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const RE_AUTH_HEADER = /^[a-z0-9-]{1,64}$/;
const RE_LINE_SPLIT = /\r?\n/;

export function resourceMetadataOf(header: string | null): string | null {
  if (header === null || header.length > 4096) return null;
  const match = RE_RESOURCE_METADATA.exec(header);
  const value = match?.[2] ?? match?.[3];
  if (!value) return null;
  return httpsUrlStrict(value, { maxLen: 2048 })?.href ?? null;
}

export function normalizeMcpUrl(
  raw: string,
  _catalogue: McpCatalogueId,
): { url: string; host: string; origin: string } | { error: string } {
  let text = raw.trim();
  if (text === "" || text.length > 2048) {
    return { error: "that address is empty or too long" };
  }
  if (!RE_SCHEME.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: "that doesn't look like a web address" };
  }
  if (url.protocol !== "https:") {
    return { error: "an MCP server address must start with https://" };
  }
  if (url.username || url.password) {
    return { error: "an address with a user or password is refused" };
  }
  if (url.search !== "" || url.hash !== "") {
    return { error: "an address with a query or fragment is refused" };
  }
  if (!url.hostname || url.hostname.length > 253) {
    return { error: "that address has no server" };
  }
  if (url.pathname === "" || url.pathname === "/") url.pathname = "/mcp";
  else if (url.pathname.length > 2000) {
    return { error: "that address is too long" };
  }
  return { url: url.href, host: bareHost(url.hostname), origin: url.origin };
}

const Annotations = z
  .object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
  })
  .passthrough();
const RemoteTool = z.object({
  name: z.string().min(1).max(128),
  title: z.string().max(2_000).optional(),
  description: z.string().max(200_000).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: Annotations.optional(),
});
const ListResult = z.object({
  tools: z.array(z.unknown()).max(1000),
  nextCursor: z.string().max(2000).nullish(),
});
const InitializeResult = z.object({
  protocolVersion: z.string().max(32),
  serverInfo: z
    .object({
      name: z.string().max(200).optional(),
      version: z.string().max(100).optional(),
    })
    .passthrough()
    .optional(),
  instructions: z.string().max(20_000).optional(),
});
const CallResult = z.object({
  content: z.array(z.unknown()).max(500).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
const TextPart = z.object({
  type: z.literal("text"),
  text: z.string().max(MAX_MCP_RESULT),
});
const ElicitationPrimitive = z.union([z.string(), z.number(), z.boolean()]);
const ElicitationField = z
  .object({
    type: z.enum(["string", "number", "integer", "boolean"]).optional(),
    title: z.string().max(256).optional(),
    description: z.string().max(1000).optional(),
    enum: z.array(ElicitationPrimitive).max(64).optional(),
    enumNames: z.array(z.string().max(256)).max(64).optional(),
    oneOf: z
      .array(
        z.object({
          const: ElicitationPrimitive,
          title: z.string().max(256).optional(),
        }),
      )
      .max(64)
      .optional(),
    default: ElicitationPrimitive.optional(),
    format: z.string().max(64).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    minLength: z.number().int().optional(),
    maxLength: z.number().int().optional(),
  })
  .passthrough();
const ElicitationParams = z.object({
  mode: z.string().max(32).optional(),
  message: z.string().max(4000).default(""),
  requestedSchema: z
    .object({
      type: z.literal("object"),
      properties: z.record(z.string().max(128), ElicitationField).default({}),
      required: z.array(z.string().max(128)).max(64).optional(),
    })
    .optional(),
});

const STREAM_ERRORS = {
  timeout: () => new McpClientError("timeout"),
  tooLarge: () => new McpClientError("too_large"),
  unreachable: () => new McpClientError("unreachable"),
};

interface JsonRpcAnswer {
  id: number | string | null;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

interface JsonRpcServerRequest {
  id: string | number;
  method: string;
  params: unknown;
}

function asAnswer(value: unknown): JsonRpcAnswer | null {
  if (!isRecord(value) || value.jsonrpc !== "2.0") return null;
  // A JSON-RPC message with a `method` is a server-initiated request or notification, not an answer.
  if (typeof value.method === "string") return null;
  const id =
    typeof value.id === "number" ||
    typeof value.id === "string" ||
    value.id === null
      ? value.id
      : null;
  const error = isRecord(value.error)
    ? (value.error as { code?: unknown; message?: unknown })
    : undefined;
  return {
    id,
    ...(value.result !== undefined ? { result: value.result } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function asServerRequest(value: unknown): JsonRpcServerRequest | null {
  if (!isRecord(value) || value.jsonrpc !== "2.0") return null;
  if (typeof value.method !== "string" || value.method === "") return null;
  if (typeof value.id !== "number" && typeof value.id !== "string") return null;
  return {
    id: value.id,
    method: value.method,
    params: value.params,
  };
}

function parseSseMessages(event: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(event) as unknown;
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed : [parsed];
}

function answerIn(event: string, id: number): unknown {
  for (const candidate of parseSseMessages(event)) {
    const answer = asAnswer(candidate);
    if (answer !== null && answer.id === id) return candidate;
  }
  return undefined;
}

function parseElicitationRequest(
  req: JsonRpcServerRequest,
):
  | { ok: true; request: McpElicitationRequest }
  | { ok: false; reason: string } {
  const parsed = ElicitationParams.safeParse(req.params ?? {});
  if (!parsed.success) {
    return { ok: false, reason: "Invalid elicitation parameters." };
  }
  const mode = parsed.data.mode ?? "form";
  if (mode !== "form") {
    return {
      ok: false,
      reason: `Unsupported elicitation mode: ${mode}.`,
    };
  }
  const schema = parsed.data.requestedSchema ?? {
    type: "object" as const,
    properties: {},
  };
  const keys = Object.keys(schema.properties);
  if (keys.length > MAX_ELICITATION_PROPERTIES) {
    return { ok: false, reason: "Too many elicitation fields." };
  }
  const cleanProps: Record<string, McpElicitationFieldSchema> = {};
  for (const key of keys) {
    const raw = schema.properties[key];
    if (!raw) continue;
    cleanProps[key] = {
      ...(raw.type !== undefined ? { type: raw.type } : {}),
      ...(raw.title !== undefined ? { title: raw.title } : {}),
      ...(raw.description !== undefined
        ? { description: raw.description }
        : {}),
      ...(raw.enum !== undefined ? { enum: raw.enum } : {}),
      ...(raw.enumNames !== undefined ? { enumNames: raw.enumNames } : {}),
      ...(raw.oneOf !== undefined
        ? {
            oneOf: raw.oneOf.map((option) => ({
              const: option.const,
              ...(option.title !== undefined ? { title: option.title } : {}),
            })),
          }
        : {}),
      ...(raw.default !== undefined ? { default: raw.default } : {}),
      ...(raw.format !== undefined ? { format: raw.format } : {}),
      ...(raw.minimum !== undefined ? { minimum: raw.minimum } : {}),
      ...(raw.maximum !== undefined ? { maximum: raw.maximum } : {}),
      ...(raw.minLength !== undefined ? { minLength: raw.minLength } : {}),
      ...(raw.maxLength !== undefined ? { maxLength: raw.maxLength } : {}),
    };
  }
  return {
    ok: true,
    request: {
      id: req.id,
      mode: "form",
      message: parsed.data.message,
      requestedSchema: {
        type: "object",
        properties: cleanProps,
        ...(schema.required !== undefined ? { required: schema.required } : {}),
      },
    },
  };
}

/**
 * Streams an SSE answer, dispatching any interleaved server->client JSON-RPC requests
 * (such as `elicitation/create`) before returning the response matching `id`.
 * Enforces one shared total budget across chunks, pausing the budget clock while
 * `onServerRequest` is awaiting human approval so interactive confirmations are governed
 * by `outerSignal` while keepalive chunks cannot extend the call indefinitely.
 */
async function readSseAnswer(
  response: Response,
  max: number,
  totalBudgetMs: number,
  id: number,
  outerSignal?: AbortSignal,
  onServerRequest?: (req: JsonRpcServerRequest) => Promise<void>,
): Promise<unknown> {
  if (!response.body) throw new McpClientError("invalid");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let events = 0;
  let pending = "";
  let data: string[] = [];
  let remainingMs = Math.max(1, totalBudgetMs);

  const handleEvent = async (event: string): Promise<unknown> => {
    for (const candidate of parseSseMessages(event)) {
      const answer = asAnswer(candidate);
      if (answer !== null && answer.id === id) return candidate;
      const serverReq = asServerRequest(candidate);
      if (serverReq !== null && onServerRequest) {
        await onServerRequest(serverReq);
      }
    }
    return undefined;
  };

  const finishEvent = async (): Promise<unknown> => {
    if (data.length === 0) return undefined;
    const event = data.join("\n");
    data = [];
    if (++events > MAX_SSE_EVENTS) throw new McpClientError("too_large");
    return handleEvent(event);
  };

  const takeLines = async (final: boolean): Promise<unknown> => {
    const lines = pending.split(RE_LINE_SPLIT);
    pending = final ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (line === "") {
        const answer = await finishEvent();
        if (answer !== undefined) return answer;
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
    return final ? finishEvent() : undefined;
  };

  const readChunkWithTimeout = async () => {
    if (outerSignal?.aborted || remainingMs <= 0) {
      throw new McpClientError("timeout");
    }
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onOuterAbort: (() => void) | undefined;
    try {
      return await new Promise<Awaited<ReturnType<typeof reader.read>>>(
        (resolve, reject) => {
          timer = setTimeout(() => {
            reject(new McpClientError("timeout"));
          }, remainingMs);
          if (outerSignal) {
            onOuterAbort = () => reject(new McpClientError("timeout"));
            outerSignal.addEventListener("abort", onOuterAbort, { once: true });
          }
          reader.read().then(resolve, reject);
        },
      );
    } finally {
      remainingMs = Math.max(0, remainingMs - (Date.now() - started));
      if (timer !== undefined) clearTimeout(timer);
      if (outerSignal && onOuterAbort) {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    }
  };

  try {
    for (;;) {
      const { done, value } = await readChunkWithTimeout();
      if (outerSignal?.aborted) throw new McpClientError("timeout");
      if (done) {
        pending += decoder.decode();
        const answer = await takeLines(true);
        if (answer !== undefined) return answer;
        throw new McpClientError("invalid");
      }
      total += value.byteLength;
      if (total > max) throw new McpClientError("too_large");
      pending += decoder.decode(value, { stream: true });
      const answer = await takeLines(false);
      if (answer !== undefined) return answer;
    }
  } catch (error) {
    if (error instanceof McpClientError) throw error;
    throw new McpClientError(outerSignal?.aborted ? "timeout" : "unreachable");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function sseAnswer(text: string, id: number): unknown {
  let data: string[] = [];
  const finish = (): unknown => {
    if (data.length === 0) return undefined;
    const event = data.join("\n");
    data = [];
    return answerIn(event, id);
  };
  for (const line of text.split(RE_LINE_SPLIT)) {
    if (line === "") {
      const answer = finish();
      if (answer !== undefined) return answer;
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  const answer = finish();
  if (answer !== undefined) return answer;
  throw new McpClientError("invalid");
}

interface State {
  url: string;
  host: string;
  token: string | undefined;
  quotaProject: string | undefined;
  onElicitation: McpElicitationHandler | undefined;
  outerSignal: AbortSignal | undefined;
  callTimeoutMs: number | undefined;
  sessionId: string | undefined;
  protocolVersion: McpProtocolVersion | undefined;
  nextId: number;
}

const INIT_PARAMS = {
  protocolVersion: MCP_OFFERED_VERSION,
  capabilities: {
    elicitation: {
      form: {},
    },
  },
  clientInfo: { name: "BokyBot", version: "0.1" },
};

function throwHttpStatus(status: number, bodySnippet?: string): never {
  if (status >= 300 && status < 400) {
    throw new McpClientError("redirect", status);
  }
  if (status === 401) {
    throw new McpClientError("auth", status);
  }
  if (status === 403) {
    const mapped =
      bodySnippet !== undefined ? mapMcpAccessErrorReason(bodySnippet) : null;
    if (mapped !== null) {
      throw new McpClientError(mapped.kind, status, mapped.message);
    }
    throw new McpClientError("forbidden", status);
  }
  if (status === 429) throw new McpClientError("rate_limited", status);
  if (status >= 500) throw new McpClientError("server", status);
  throw new McpClientError("http", status);
}

async function readErrorSnippet(
  response: Response,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_ERROR_SNIPPET - total;
      if (remaining <= 0) break;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      text += decoder.decode(slice, { stream: true });
      total += slice.byteLength;
      if (total >= MAX_ERROR_SNIPPET) break;
    }
    text += decoder.decode();
    return text || undefined;
  } catch {
    return text || undefined;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function createMcpClient(options: McpClientOptions = {}): McpClient {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const rawAuthHeader = options.authHeader?.trim().toLowerCase();
  if (rawAuthHeader !== undefined && !RE_AUTH_HEADER.test(rawAuthHeader)) {
    throw new Error("mcp-client: invalid authHeader");
  }
  const authHeader = rawAuthHeader ?? "authorization";

  async function reachable(url: string, host: string): Promise<string[]> {
    const target = new URL(url);
    if (target.protocol !== "https:" || bareHost(target.hostname) !== host) {
      throw new McpClientError("invalid");
    }
    const resolved = await resolveChecked(host, lookup);
    if (resolved.status !== "ok") throw new McpClientError(resolved.status);
    return resolved.addresses;
  }

  async function postRpc(
    url: string,
    host: string,
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Response> {
    const addresses = await reachable(url, host);
    if (signal.aborted) throw new McpClientError("timeout");
    try {
      const response = await new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(new McpClientError("timeout"));
        signal.addEventListener("abort", onAbort, { once: true });
        pinnedSend(
          url,
          {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "user-agent": "BokyBot/0.1 (mcp)",
              ...headers,
            },
            body: JSON.stringify(body),
            signal,
          },
          addresses,
          fetchFn,
        ).then(
          (res) => {
            signal.removeEventListener("abort", onAbort);
            if (signal.aborted) {
              cancelBody(res);
              reject(new McpClientError("timeout"));
              return;
            }
            resolve(res);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
      return response;
    } catch (error) {
      if (error instanceof McpClientError) throw error;
      throw new McpClientError(signal.aborted ? "timeout" : "unreachable");
    }
  }

  async function probeAuth(url: string): Promise<McpAuthProbe> {
    const target = new URL(url);
    const host = bareHost(target.hostname);
    return withTimeout(timeoutMs, async (signal) => {
      const response = await postRpc(
        target.href,
        host,
        {},
        { jsonrpc: "2.0", id: 1, method: "initialize", params: INIT_PARAMS },
        signal,
      );
      if (response.status === 401 || response.status === 403) {
        const header = response.headers.get("www-authenticate");
        cancelBody(response);
        return { status: "auth", resourceMetadata: resourceMetadataOf(header) };
      }
      if (!response.ok || (response.status >= 300 && response.status < 400)) {
        cancelBody(response);
        throwHttpStatus(response.status);
      }
      cancelBody(response);
      return { status: "ok", resourceMetadata: null };
    });
  }

  function requestHeaders(state: State): Record<string, string> {
    return {
      ...(state.token !== undefined
        ? authHeader === "authorization"
          ? { authorization: `Bearer ${state.token}` }
          : { [authHeader]: state.token }
        : {}),
      ...(state.quotaProject !== undefined
        ? { "x-goog-user-project": state.quotaProject }
        : {}),
      ...(state.sessionId !== undefined
        ? { "mcp-session-id": state.sessionId }
        : {}),
      ...(state.protocolVersion !== undefined
        ? { "mcp-protocol-version": state.protocolVersion }
        : {}),
    };
  }

  async function withLinkedTimeout<T>(
    outerSignal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<T>,
    limitMs = timeoutMs,
  ): Promise<T> {
    if (outerSignal?.aborted) throw new McpClientError("timeout");
    return withTimeout(limitMs, async (timeoutSignal) => {
      if (!outerSignal) return fn(timeoutSignal);
      const controller = new AbortController();
      const abort = () => controller.abort();
      timeoutSignal.addEventListener("abort", abort, { once: true });
      outerSignal.addEventListener("abort", abort, { once: true });
      try {
        return await fn(controller.signal);
      } finally {
        timeoutSignal.removeEventListener("abort", abort);
        outerSignal.removeEventListener("abort", abort);
      }
    });
  }

  async function postClientReply(
    state: State,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await withLinkedTimeout(state.outerSignal, async (signal) => {
      const reply = await postRpc(
        state.url,
        state.host,
        requestHeaders(state),
        payload,
        signal,
      );
      cancelBody(reply);
      if (reply.status === 202 || reply.ok) return;
      throwHttpStatus(reply.status);
    });
  }

  async function handleServerRequest(
    state: State,
    req: JsonRpcServerRequest,
    elicitationsUsed: { count: number },
  ): Promise<void> {
    if (req.method !== "elicitation/create") {
      await postClientReply(state, {
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32601,
          message: `Unsupported client request method: ${req.method}`,
        },
      });
      return;
    }
    if (elicitationsUsed.count >= MAX_ELICITATIONS_PER_CALL) {
      await postClientReply(state, {
        jsonrpc: "2.0",
        id: req.id,
        result: { action: "decline" },
      });
      return;
    }
    elicitationsUsed.count += 1;
    const parsed = parseElicitationRequest(req);
    if (!parsed.ok) {
      await postClientReply(state, {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32602, message: parsed.reason },
      });
      return;
    }
    let response: McpElicitationResponse;
    if (!state.onElicitation) {
      response = { action: "decline" };
    } else {
      const signal = state.outerSignal ?? new AbortController().signal;
      try {
        response = await state.onElicitation(parsed.request, signal);
      } catch {
        response = { action: "cancel" };
      }
    }
    const result =
      response.action === "accept"
        ? { action: "accept", content: response.content }
        : { action: response.action };
    await postClientReply(state, {
      jsonrpc: "2.0",
      id: req.id,
      result,
    });
  }

  async function send<T>(
    state: State,
    id: number | null,
    method: string,
    params: Record<string, unknown>,
    parse: (result: unknown) => T,
    expectsAnswer: boolean,
  ): Promise<T> {
    const activeTimeoutMs =
      method === "tools/call" && state.callTimeoutMs !== undefined
        ? state.callTimeoutMs
        : timeoutMs;
    const callStartedAt = Date.now();
    const response = await withLinkedTimeout(
      state.outerSignal,
      (signal) =>
        postRpc(
          state.url,
          state.host,
          requestHeaders(state),
          { jsonrpc: "2.0", ...(id !== null ? { id } : {}), method, params },
          signal,
        ),
      activeTimeoutMs,
    );
    if (response.status === 202 && !expectsAnswer) {
      cancelBody(response);
      return parse(undefined);
    }
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      let snippet: string | undefined;
      if (response.status === 403) {
        snippet = await withLinkedTimeout(
          state.outerSignal,
          (signal) => readErrorSnippet(response, signal),
          Math.min(timeoutMs, 3_000),
        ).catch(() => undefined);
      } else {
        cancelBody(response);
      }
      throwHttpStatus(response.status, snippet);
    }
    const returnedSession = response.headers.get("mcp-session-id");
    if (returnedSession && !hasCtrl(returnedSession)) {
      state.sessionId = returnedSession.slice(0, 200);
    }
    if (!expectsAnswer) {
      cancelBody(response);
      return parse(undefined);
    }
    const remainingBudgetMs = activeTimeoutMs - (Date.now() - callStartedAt);
    if (remainingBudgetMs <= 0) {
      cancelBody(response);
      throw new McpClientError("timeout");
    }
    const type = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    const cap = method === "tools/call" ? MAX_MCP_RESULT : MAX_MCP_BODY;
    let answer: unknown;
    if (type === "text/event-stream") {
      const elicitationsUsed = { count: 0 };
      answer = await readSseAnswer(
        response,
        cap,
        remainingBudgetMs,
        id as number,
        state.outerSignal,
        method === "tools/call"
          ? (req) => handleServerRequest(state, req, elicitationsUsed)
          : undefined,
      );
    } else {
      const text = await withLinkedTimeout(
        state.outerSignal,
        (signal) => readStreamText(response, cap, signal, STREAM_ERRORS),
        remainingBudgetMs,
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new McpClientError("invalid");
      }
      const candidates = Array.isArray(parsed) ? parsed : [parsed];
      answer = candidates.find((c) => asAnswer(c)?.id === id);
      if (answer === undefined) throw new McpClientError("invalid");
    }
    const message = asAnswer(answer);
    if (message === null) throw new McpClientError("invalid");
    if (message.error !== undefined) {
      const errMsg =
        typeof message.error.message === "string" ? message.error.message : "";
      const mapped = errMsg !== "" ? mapMcpAccessErrorReason(errMsg) : null;
      if (mapped !== null) {
        throw new McpClientError(mapped.kind, 200, mapped.message);
      }
      throw new McpClientError("server");
    }
    return parse(message.result);
  }

  const request = <T>(
    state: State,
    method: string,
    params: Record<string, unknown>,
    parse: (result: unknown) => T,
  ) => send(state, state.nextId++, method, params, parse, true);

  async function initialize(
    state: State,
  ): Promise<{ serverName: string; instructions: string }> {
    const result = await request(state, "initialize", INIT_PARAMS, (value) => {
      const parsed = InitializeResult.safeParse(value);
      if (!parsed.success) throw new McpClientError("invalid");
      return parsed.data;
    });
    const chosen = MCP_PROTOCOL_VERSIONS.find(
      (v) => v === result.protocolVersion,
    );
    if (!chosen) throw new McpClientError("protocol");
    state.protocolVersion = chosen;
    await send(
      state,
      null,
      "notifications/initialized",
      {},
      () => undefined,
      false,
    ).catch(() => {});
    return {
      serverName: result.serverInfo?.name ?? new URL(state.url).hostname,
      instructions: result.instructions ?? "",
    };
  }

  async function listTools(state: State): Promise<McpRemoteTool[]> {
    const out: McpRemoteTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await request(
        state,
        "tools/list",
        cursor === undefined ? {} : { cursor },
        (value) => {
          const parsed = ListResult.safeParse(value);
          if (!parsed.success) throw new McpClientError("invalid");
          return parsed.data;
        },
      );
      for (const raw of result.tools) {
        if (out.length >= MCP_MAX_TOOLS) break;
        const parsed = RemoteTool.safeParse(raw);
        if (!parsed.success) continue;
        const tool = parsed.data;
        if (RE_CTRL_RANGE.test(tool.name) || seen.has(tool.name)) continue;
        seen.add(tool.name);
        out.push({
          name: tool.name,
          title: (tool.title ?? tool.name).slice(0, 512),
          description: (tool.description ?? "").slice(0, 4000),
          inputSchema: tool.inputSchema ?? {},
          annotations: {
            ...(tool.annotations?.readOnlyHint !== undefined
              ? { readOnlyHint: tool.annotations.readOnlyHint }
              : {}),
            ...(tool.annotations?.destructiveHint !== undefined
              ? { destructiveHint: tool.annotations.destructiveHint }
              : {}),
            ...(tool.annotations?.idempotentHint !== undefined
              ? { idempotentHint: tool.annotations.idempotentHint }
              : {}),
          },
        });
      }
      if (out.length >= MCP_MAX_TOOLS || !result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return out;
  }

  function openState(
    url: string,
    token: string | undefined,
    opts?: McpRequestOptions,
  ): State {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new McpClientError("invalid");
    const quotaProject =
      opts?.quotaProject !== undefined
        ? validateQuotaProject(opts.quotaProject)
        : undefined;
    const callTimeoutMs =
      opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
        ? Math.max(
            1_000,
            Math.min(MAX_CALL_TIMEOUT_MS, Math.floor(opts.timeoutMs)),
          )
        : undefined;
    return {
      url: parsed.href,
      host: bareHost(parsed.hostname),
      token,
      quotaProject,
      onElicitation: opts?.onElicitation,
      outerSignal: opts?.signal,
      callTimeoutMs,
      sessionId: undefined,
      protocolVersion: undefined,
      nextId: 1,
    };
  }

  async function callOn(
    state: State,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult> {
    if (name === "" || name.length > 128 || RE_CTRL_RANGE.test(name)) {
      throw new McpClientError("invalid");
    }
    const answer = await request(
      state,
      "tools/call",
      { name, arguments: args },
      (value) => {
        const parsed = CallResult.safeParse(value);
        if (!parsed.success) throw new McpClientError("invalid");
        return parsed.data;
      },
    );
    const parts: string[] = [];
    let totalLen = 0;
    for (const raw of answer.content ?? []) {
      const part = TextPart.safeParse(raw);
      if (!part.success) continue;
      parts.push(part.data.text);
      totalLen += part.data.text.length + (parts.length > 1 ? 1 : 0);
      if (totalLen >= MAX_MCP_RESULT) break;
    }
    if (parts.length === 0 && answer.structuredContent !== undefined) {
      try {
        parts.push(JSON.stringify(answer.structuredContent));
      } catch {
        // Unserializable structuredContent falls back to empty text.
      }
    }
    return {
      isError: answer.isError === true,
      text: parts.join("\n").slice(0, MAX_MCP_RESULT),
    };
  }

  return {
    probeAuth,
    async connect(url, token, opts) {
      const state = openState(url, token, opts);
      const initialized = await initialize(state);
      const tools = await listTools(state);
      return {
        url: state.url,
        protocolVersion: state.protocolVersion ?? MCP_OFFERED_VERSION,
        serverName: initialized.serverName,
        instructions: initialized.instructions,
        tools,
        call: (name, args) => callOn(state, name, args),
      };
    },
    async callTool(url, token, name, args, opts) {
      const state = openState(url, token, opts);
      await initialize(state);
      return callOn(state, name, args);
    },
  };
}
