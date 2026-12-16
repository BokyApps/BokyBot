/**
 * CN-01a: the Hub's MCP client over Streamable HTTP (the "left" item of H-45).
 *
 * The Hub talks to a remote MCP server the way the spec's Streamable HTTP transport
 * describes: `POST` one JSON-RPC message, accept `application/json` or `text/event-stream`,
 * keep an `Mcp-Session-Id` when the server hands one out, and send `MCP-Protocol-Version`
 * once both ends agree. No SDK: the four methods this needs (`initialize`, `ping`,
 * `tools/list`, `tools/call`) are a few hundred lines, and the official package would be a
 * dependency paid for by the Hub, the node binary and the UI (AGENTS §4).
 *
 * Everything about the far end is hostile:
 *
 * - **HTTPS only**, no user or password in the URL, no query or fragment. An address that
 *   resolves privately, to link-local, metadata or multicast is refused by the egress
 *   policy before a socket opens, and the socket connects to the address that was checked
 *   (DNS rebinding, `net/egress.ts`). A redirect is never followed: the token must not
 *   reach another host because the server said so.
 * - **The token** is a bearer header on exactly that one host, held in the vault and
 *   passed in here for one call. It is never put in an error, a log line or a result; a
 *   failure is one of the fixed sentences below.
 * - **Answers are capped** by bytes and time, and the SSE reader takes only the response
 *   matching the request id. Unknown protocol revisions and malformed JSON-RPC are refused
 *   rather than guessed at.
 */
import type { McpCatalogueId } from "@bokybot/protocol";
import { z } from "zod";
import type { PinnedFetch } from "../net/egress.ts";
import { egressPolicy, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { MCP_MAX_TOOLS } from "../tools/mcp-schema.ts";

/** Revisions this client offers and accepts, newest first. */
export const MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];
/** What `initialize` offers. */
export const MCP_OFFERED_VERSION: McpProtocolVersion = MCP_PROTOCOL_VERSIONS[0];

/** The most of one response the client will read. */
export const MAX_MCP_BODY = 4 * 1024 * 1024;
/** The most pages `tools/list` is followed through. */
const MAX_TOOL_PAGES = 32;
/** The most text one `tools/call` answer may carry before the service clips it. */
export const MAX_MCP_RESULT = 512 * 1024;

export type McpClientErrorKind =
  | "auth"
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

/** A remote failure as one fixed sentence. The kind, never a body, is the detail. */
export class McpClientError extends Error {
  constructor(
    readonly kind: McpClientErrorKind,
    readonly status?: number,
  ) {
    super(MESSAGES[kind]);
    this.name = "McpClientError";
  }
}

/** One tool as the server listed it. Every field is untrusted text. */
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
  /** The endpoint as it was checked and called. */
  url: string;
  protocolVersion: McpProtocolVersion;
  serverName: string;
  instructions: string;
  tools: McpRemoteTool[];
  /** Calls one of `tools` on this session; the name is the server's own. */
  call(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

export interface McpClientOptions {
  fetch?: PinnedFetch;
  lookup?: Lookup;
  /** One request's budget. `connect` makes two, so its total is about double. */
  timeoutMs?: number;
  /**
   * HTTP header that carries the credential. Defaults to `authorization` (`Bearer <token>`);
   * any other header name (for example `x-consumer-api-key`) sends the token verbatim.
   */
  authHeader?: string;
}

export interface McpClient {
  /** `initialize` + `tools/list`, for adding or refreshing a server. */
  connect(url: string, token?: string): Promise<McpSession>;
  /**
   * CN-01b: one unauthenticated `initialize`, to ask whether a server wants a sign-in and
   * which protected-resource document says how. Throws the same fixed-sentence errors as
   * `connect`; `auth` is the answer a sign-in can start from.
   */
  probeAuth(url: string): Promise<McpAuthProbe>;
  /** `initialize` + one `tools/call`, for running a saved tool. */
  callTool(
    url: string,
    token: string | undefined,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult>;
}

/** What an unauthenticated probe found. */
export interface McpAuthProbe {
  /** `ok` when the server answered without a token, `auth` when it wants one. */
  status: "ok" | "auth";
  /** The `resource_metadata` URL a 401 named, when it named one (https only). */
  resourceMetadata: string | null;
}

/**
 * The URL a `WWW-Authenticate` header names for its resource metadata, or null. The header
 * is the server's text: only a quoted https URL without a query, fragment or credentials is
 * read, so a hostile value can't point the Hub at `file:` or a lookalike with a userinfo.
 */
export function resourceMetadataOf(header: string | null): string | null {
  if (header === null || header.length > 4096) return null;
  const match =
    /(?:^|[\s,])resource_metadata\s*=\s*("([^"]*)"|([^\s,]+))/i.exec(header);
  const value = match?.[2] ?? match?.[3];
  if (!value || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  return url.href;
}

/** A server address as the Hub will call it: `https:` only, no credentials or query. */
export function normalizeMcpUrl(
  raw: string,
  _catalogue: McpCatalogueId,
): { url: string; host: string; origin: string } | { error: string } {
  let text = raw.trim();
  if (text === "" || text.length > 2048) {
    return { error: "that address is empty or too long" };
  }
  // People type "todo.example.com"; the Hub knows it means https.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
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
  let path = url.pathname;
  if (path === "" || path === "/") path = "/mcp";
  else if (path.length > 2000) {
    return { error: "that address is too long" };
  }
  url.pathname = path;
  // Node keeps an IPv6 literal's brackets; the vault host and DNS both want it bare.
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return { url: url.href, host, origin: url.origin };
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

/** Reads a response body up to the cap; a larger one is refused, not buffered whole. */
async function readCapped(
  response: Response,
  max: number,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) throw new McpClientError("timeout");
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new McpClientError("too_large");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof McpClientError) throw error;
    throw new McpClientError("unreachable");
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

interface JsonRpcAnswer {
  id: number | string | null;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

/** One JSON-RPC answer object, or null if the value isn't one. */
function asAnswer(value: unknown): JsonRpcAnswer | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const v = value as Record<string, unknown>;
  if (v.jsonrpc !== "2.0") return null;
  const id =
    typeof v.id === "number" || typeof v.id === "string" || v.id === null
      ? v.id
      : null;
  const error =
    typeof v.error === "object" && v.error !== null
      ? (v.error as { code?: unknown; message?: unknown })
      : undefined;
  return {
    id,
    ...(v.result !== undefined ? { result: v.result } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * The answer for `id` in an SSE body: `data:` lines of each event are joined, blank lines
 * end an event, and an answer for another request (or a notification) is skipped.
 */
/** The JSON-RPC answer with `id` in one SSE event's data, or undefined. */
function answerIn(event: string, id: number): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(event) as unknown;
  } catch {
    return undefined;
  }
  for (const candidate of Array.isArray(parsed) ? parsed : [parsed]) {
    const answer = asAnswer(candidate);
    if (answer !== null && answer.id === id) return candidate;
  }
  return undefined;
}

/** SSE events read before a stream that never answers is given up on. */
export const MAX_SSE_EVENTS = 1_000;

/**
 * CN-01a (Sol's review of #504): reads an SSE answer as it arrives and returns at the first
 * complete event carrying the answer to `id`, cancelling the rest of the stream. A server may
 * keep the stream open after answering (or send notifications first), so waiting for the end
 * would time out on a working server. The byte cap, an event cap and the caller's timeout
 * still bound a stream that never answers.
 */
async function readSseAnswer(
  response: Response,
  max: number,
  signal: AbortSignal,
  id: number,
): Promise<unknown> {
  if (!response.body) throw new McpClientError("invalid");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let events = 0;
  let pending = "";
  let data: string[] = [];
  const finishEvent = (): unknown => {
    if (data.length === 0) return undefined;
    const event = data.join("\n");
    data = [];
    events += 1;
    if (events > MAX_SSE_EVENTS) throw new McpClientError("too_large");
    return answerIn(event, id);
  };
  const takeLines = (final: boolean): unknown => {
    const lines = pending.split(/\r?\n/);
    pending = final ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (line === "") {
        const answer = finishEvent();
        if (answer !== undefined) return answer;
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
    return final ? finishEvent() : undefined;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new McpClientError("timeout");
      if (done) {
        pending += decoder.decode();
        const answer = takeLines(true);
        if (answer !== undefined) return answer;
        throw new McpClientError("invalid");
      }
      total += value.byteLength;
      if (total > max) throw new McpClientError("too_large");
      pending += decoder.decode(value, { stream: true });
      const answer = takeLines(false);
      if (answer !== undefined) return answer;
    }
  } catch (error) {
    if (error instanceof McpClientError) throw error;
    if (signal.aborted) throw new McpClientError("timeout");
    throw new McpClientError("unreachable");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function sseAnswer(text: string, id: number): unknown {
  let data: string[] = [];
  const events: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === "") {
      if (data.length > 0) events.push(data.join("\n"));
      data = [];
      continue;
    }
    if (rawLine.startsWith("data:")) {
      data.push(rawLine.slice(5).replace(/^ /, ""));
    }
  }
  if (data.length > 0) events.push(data.join("\n"));
  for (const event of events) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(event) as unknown;
    } catch {
      continue;
    }
    for (const candidate of Array.isArray(parsed) ? parsed : [parsed]) {
      const answer = asAnswer(candidate);
      if (answer !== null && answer.id === id) return candidate;
    }
  }
  throw new McpClientError("invalid");
}

interface State {
  url: string;
  host: string;
  token: string | undefined;
  sessionId: string | undefined;
  protocolVersion: McpProtocolVersion | undefined;
  nextId: number;
}

export function createMcpClient(options: McpClientOptions = {}): McpClient {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const rawAuthHeader = options.authHeader?.trim().toLowerCase();
  if (rawAuthHeader !== undefined && !/^[a-z0-9-]{1,64}$/.test(rawAuthHeader)) {
    throw new Error("mcp-client: invalid authHeader");
  }
  const authHeader = rawAuthHeader ?? "authorization";

  /** The checked addresses to connect to, or the fixed sentence that refuses the call. */
  async function reachable(url: string, host: string): Promise<string[]> {
    const target = new URL(url);
    const targetHost = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (target.protocol !== "https:" || targetHost !== host) {
      throw new McpClientError("invalid");
    }
    let addresses: string[] | null;
    try {
      addresses = await resolveHost(host, lookup);
    } catch {
      addresses = null;
    }
    if (addresses === null) throw new McpClientError("unreachable");
    if (egressPolicy().check(addresses) !== "ok") {
      throw new McpClientError("private");
    }
    return addresses;
  }

  /** CN-01b: one tokenless `initialize`; a 401's header is the sign-in entry point. */
  async function probeAuth(url: string): Promise<McpAuthProbe> {
    const target = new URL(url);
    const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const addresses = await reachable(target.href, host);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchFn(
          target.href,
          {
            method: "POST",
            headers: {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "user-agent": "BokyBot/0.1 (mcp)",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: MCP_OFFERED_VERSION,
                capabilities: {},
                clientInfo: { name: "BokyBot", version: "0.1" },
              },
            }),
            redirect: "manual",
            signal: controller.signal,
          },
          addresses,
        );
      } catch {
        if (controller.signal.aborted) throw new McpClientError("timeout");
        throw new McpClientError("unreachable");
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("redirect");
      }
      if (response.status === 401 || response.status === 403) {
        const header = response.headers.get("www-authenticate");
        void response.body?.cancel().catch(() => {});
        return { status: "auth", resourceMetadata: resourceMetadataOf(header) };
      }
      if (response.status === 429) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("rate_limited");
      }
      if (response.status >= 500) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("server");
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("http");
      }
      void response.body?.cancel().catch(() => {});
      return { status: "ok", resourceMetadata: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /** One JSON-RPC request; the answer's `result`, or a fixed-sentence failure. */
  async function request<T>(
    state: State,
    method: string,
    params: Record<string, unknown>,
    parse: (result: unknown) => T,
  ): Promise<T> {
    const id = state.nextId;
    state.nextId += 1;
    return send(state, id, method, params, parse, true);
  }

  /** A notification: no id, and the server may answer 202 with no body. */
  async function notify(
    state: State,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    await send(state, null, method, params, () => undefined, false).catch(
      () => {
        // The spec lets a server ignore notifications, and BokyDo answers 202; a failed
        // `initialized` doesn't make an otherwise working session unusable.
      },
    );
  }

  async function send<T>(
    state: State,
    id: number | null,
    method: string,
    params: Record<string, unknown>,
    parse: (result: unknown) => T,
    expectsAnswer: boolean,
  ): Promise<T> {
    const addresses = await reachable(state.url, state.host);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "user-agent": "BokyBot/0.1 (mcp)",
        ...(state.token !== undefined
          ? authHeader === "authorization"
            ? { authorization: `Bearer ${state.token}` }
            : { [authHeader]: state.token }
          : {}),
        ...(state.sessionId !== undefined
          ? { "mcp-session-id": state.sessionId }
          : {}),
        ...(state.protocolVersion !== undefined
          ? { "mcp-protocol-version": state.protocolVersion }
          : {}),
      };
      let response: Response;
      try {
        response = await fetchFn(
          state.url,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              jsonrpc: "2.0",
              ...(id !== null ? { id } : {}),
              method,
              params,
            }),
            redirect: "manual",
            signal: controller.signal,
          },
          addresses,
        );
      } catch {
        if (controller.signal.aborted) throw new McpClientError("timeout");
        throw new McpClientError("unreachable");
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("redirect", response.status);
      }
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("auth", response.status);
      }
      if (response.status === 429) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("rate_limited", response.status);
      }
      if (response.status >= 500) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("server", response.status);
      }
      if (response.status === 202 && !expectsAnswer) return parse(undefined);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new McpClientError("http", response.status);
      }
      const returnedSession = response.headers.get("mcp-session-id");
      if (returnedSession !== null && returnedSession !== "") {
        state.sessionId = returnedSession.slice(0, 200);
      }
      if (!expectsAnswer) {
        void response.body?.cancel().catch(() => {});
        return parse(undefined);
      }
      const type = (response.headers.get("content-type") ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      const cap = method === "tools/call" ? MAX_MCP_RESULT : MAX_MCP_BODY;
      let answer: unknown;
      if (type === "text/event-stream") {
        answer = await readSseAnswer(
          response,
          cap,
          controller.signal,
          id as number,
        );
      } else {
        const text = await readCapped(response, cap, controller.signal);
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
      if (message.error !== undefined) throw new McpClientError("server");
      return parse(message.result);
    } finally {
      clearTimeout(timer);
    }
  }

  async function initialize(
    state: State,
  ): Promise<{ serverName: string; instructions: string }> {
    const result = await request(
      state,
      "initialize",
      {
        protocolVersion: MCP_OFFERED_VERSION,
        capabilities: {},
        clientInfo: { name: "BokyBot", version: "0.1" },
      },
      (value) => {
        const parsed = InitializeResult.safeParse(value);
        if (!parsed.success) throw new McpClientError("invalid");
        return parsed.data;
      },
    );
    const chosen = MCP_PROTOCOL_VERSIONS.find(
      (version) => version === result.protocolVersion,
    );
    if (chosen === undefined) throw new McpClientError("protocol");
    state.protocolVersion = chosen;
    await notify(state, "notifications/initialized", {});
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
        // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character in a tool name is refused.
        if (/[\u0000-\u001f\u007f]/.test(tool.name)) continue;
        if (seen.has(tool.name)) continue;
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
      const next = result.nextCursor;
      if (out.length >= MCP_MAX_TOOLS || next === null || next === undefined) {
        break;
      }
      cursor = next;
    }
    return out;
  }

  const open = async (
    normalized: { url: string; host: string },
    token: string | undefined,
  ): Promise<State> => {
    const state: State = {
      url: normalized.url,
      host: normalized.host,
      token,
      sessionId: undefined,
      protocolVersion: undefined,
      nextId: 1,
    };
    if (new URL(state.url).protocol !== "https:") {
      throw new McpClientError("invalid");
    }
    return state;
  };

  async function callOn(
    state: State,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpCallResult> {
    if (
      name === "" ||
      name.length > 128 ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character in a tool name is refused.
      /[\u0000-\u001f\u007f]/.test(name)
    ) {
      throw new McpClientError("invalid");
    }
    const answer = await send<z.infer<typeof CallResult>>(
      state,
      state.nextId++,
      "tools/call",
      { name, arguments: args },
      (value) => {
        const parsed = CallResult.safeParse(value);
        if (!parsed.success) throw new McpClientError("invalid");
        return parsed.data;
      },
      true,
    );
    const parts: string[] = [];
    for (const raw of answer.content ?? []) {
      const part = TextPart.safeParse(raw);
      if (part.success) parts.push(part.data.text);
      if (parts.join("\n").length >= MAX_MCP_RESULT) break;
    }
    if (parts.length === 0 && answer.structuredContent !== undefined) {
      try {
        parts.push(JSON.stringify(answer.structuredContent));
      } catch {
        // A value JSON can't hold has no text form; the empty answer says so below.
      }
    }
    const text = parts.join("\n").slice(0, MAX_MCP_RESULT);
    return { isError: answer.isError === true, text };
  }

  return {
    probeAuth,
    async connect(url, token) {
      const normalized = new URL(url);
      if (normalized.protocol !== "https:") {
        throw new McpClientError("invalid");
      }
      const state = await open(
        {
          url: normalized.href,
          host: normalized.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
        },
        token,
      );
      const initialized = await initialize(state);
      const tools = await listTools(state);
      return {
        url: state.url,
        protocolVersion: state.protocolVersion ?? MCP_OFFERED_VERSION,
        serverName: initialized.serverName,
        instructions: initialized.instructions,
        tools,
        async call(name, args) {
          return callOn(state, name, args);
        },
      };
    },

    async callTool(url, token, name, args) {
      const normalized = new URL(url);
      const state = await open(
        {
          url: normalized.href,
          host: normalized.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
        },
        token,
      );
      await initialize(state);
      return callOn(state, name, args);
    },
  };
}
