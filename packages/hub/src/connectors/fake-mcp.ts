/**
 * CN-01a: an in-process fake of a remote MCP server for tests. It speaks the Streamable
 * HTTP transport's shapes (`initialize`, `notifications/initialized`, `ping`, `tools/list`
 * and `tools/call`, JSON or SSE answers, an optional `Mcp-Session-Id`) and records every
 * request, so a test can assert which host the token reached and what the Hub sent. No
 * socket, no real token.
 *
 * `fakeBokydo` is the same server with BokyDo's real tool names, schemas and annotations
 * from its ADR 0009 implementation (`apps/server/src/mcp/tools.ts` and `habit-tools.ts`),
 * even to framing results in `<bokydo_data>` with `<` escaped inside the JSON.
 *
 * CN-01b adds `fakeBokydoOAuth`: the same resource behind BokyDo's ADR 0008 authorization
 * server, so the Hub's discovery, registration, consent, code exchange and refresh can be
 * run end to end without a socket or a real account.
 */
import { createHash } from "node:crypto";
import type { PinnedFetch, PinnedInit } from "../net/egress.ts";

export interface FakeMcpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export interface FakeMcpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FakeMcpCall {
  name: string;
  args: Record<string, unknown>;
}

export interface FakeMcpOptions {
  /** The bearer token the server accepts; absent means no auth is asked for. */
  token?: string;
  tools?: FakeMcpTool[];
  /** Answer `tools/list` and `tools/call` as SSE rather than JSON. */
  sse?: boolean;
  /** Return this session id on `initialize`; every later request must carry it. */
  sessionId?: string;
  /** Page `tools/list` at this size, with a `nextCursor`. */
  pageSize?: number;
  /** The revision `initialize` answers with; default: the one offered. */
  protocolVersion?: string;
  /** Answer every request with this status, for auth/redirect/limit cases. */
  status?: number;
  /** Answer 302 with this Location, for the redirect refusal. */
  redirect?: string;
  /** Return a very large `tools/list` body, for the byte cap. */
  oversized?: boolean;
  /** Wait this long before answering, for the timeout case. */
  slowMs?: number;
  /** A tool call's answer. Default: a small JSON object naming the tool and arguments. */
  call?: (
    name: string,
    args: Record<string, unknown>,
    tool: FakeMcpTool | undefined,
  ) => { text: string; isError?: boolean } | undefined;
}

export interface FakeMcp {
  fetch: PinnedFetch;
  requests: FakeMcpRequest[];
  calls: FakeMcpCall[];
  tools: FakeMcpTool[];
}

const JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json",
};

function answer(
  id: number | string | null,
  result: unknown,
  headers: Record<string, string>,
  sse: boolean,
): Response {
  const message = { jsonrpc: "2.0", id, result };
  if (sse) {
    // A notification and a response for another request come first: the client must pick
    // the one whose id matches its request, not simply the last or first data line.
    const body = [
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}`,
      "",
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: "other", result: { noise: true } })}`,
      "",
      `event: message\ndata: ${JSON.stringify(message)}`,
      "",
      "",
    ].join("\n");
    return new Response(body, {
      status: 200,
      headers: { ...headers, "content-type": "text/event-stream" },
    });
  }
  return new Response(JSON.stringify(message), {
    status: 200,
    headers: { ...headers, "content-type": "application/json" },
  });
}

function rpcError(
  id: number | string | null,
  code: number,
  message: string,
  headers: Record<string, string>,
  sse: boolean,
): Response {
  const body = {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
  if (sse) {
    return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
      status: 200,
      headers: { ...headers, "content-type": "text/event-stream" },
    });
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { ...headers, "content-type": "application/json" },
  });
}

export function fakeMcpServer(options: FakeMcpOptions = {}): FakeMcp {
  const requests: FakeMcpRequest[] = [];
  const calls: FakeMcpCall[] = [];
  const tools = options.tools ?? [];
  const sse = options.sse === true;
  const headers: Record<string, string> = {
    ...JSON_HEADERS,
    ...(options.sessionId !== undefined
      ? { "mcp-session-id": options.sessionId }
      : {}),
  };

  const fetch: PinnedFetch = async (
    url: string,
    init: PinnedInit,
  ): Promise<Response> => {
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body:
        init.body === undefined
          ? undefined
          : JSON.parse(
              typeof init.body === "string"
                ? init.body
                : new TextDecoder().decode(init.body),
            ),
    });
    if (options.slowMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.slowMs));
    }
    if (options.status !== undefined) {
      return new Response("no", { status: options.status });
    }
    if (options.redirect !== undefined) {
      return new Response(null, {
        status: 302,
        headers: { location: options.redirect },
      });
    }
    if (init.method !== "POST") return new Response("no", { status: 405 });
    const auth = init.headers.authorization;
    if (options.token !== undefined && auth !== `Bearer ${options.token}`) {
      return new Response("no", { status: 401 });
    }
    let message: {
      jsonrpc?: unknown;
      id?: number | string | null;
      method?: unknown;
      params?: Record<string, unknown>;
    };
    try {
      message = JSON.parse(
        typeof init.body === "string"
          ? init.body
          : new TextDecoder().decode(init.body),
      ) as typeof message;
    } catch {
      return new Response("no", { status: 400 });
    }
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return new Response("no", { status: 400 });
    }
    const session = init.headers["mcp-session-id"];
    if (
      options.sessionId !== undefined &&
      message.method !== "initialize" &&
      session !== options.sessionId
    ) {
      return new Response("no", { status: 400 });
    }
    const id = message.id ?? null;
    if (options.oversized === true && message.method === "tools/list") {
      return new Response(
        `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"tools":[${"0".repeat(5 * 1024 * 1024)}]}}`,
        {
          status: 200,
          headers: { ...headers, "content-type": "application/json" },
        },
      );
    }
    switch (message.method) {
      case "initialize": {
        const asked = message.params?.protocolVersion;
        const version =
          options.protocolVersion ??
          (typeof asked === "string" ? asked : "2025-03-26");
        return answer(
          id,
          {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "Fake MCP", version: "0.0.1" },
            instructions: "Fake instructions.",
          },
          headers,
          false,
        );
      }
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "ping":
        return answer(id, {}, headers, sse);
      case "tools/list": {
        const cursor = Number(message.params?.cursor ?? "0");
        const size = options.pageSize ?? tools.length;
        const page = tools.slice(cursor, cursor + size);
        const next =
          cursor + size < tools.length ? String(cursor + size) : null;
        return answer(
          id,
          {
            tools: page.map((tool) => ({
              name: tool.name,
              title: tool.title ?? tool.name,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema ?? { type: "object" },
              annotations: {
                readOnlyHint: tool.readOnlyHint ?? false,
                destructiveHint: tool.destructiveHint ?? false,
              },
            })),
            nextCursor: next,
          },
          headers,
          sse,
        );
      }
      case "tools/call": {
        const name = String(message.params?.name ?? "");
        const args =
          message.params?.arguments &&
          typeof message.params.arguments === "object"
            ? (message.params.arguments as Record<string, unknown>)
            : {};
        const tool = tools.find((t) => t.name === name);
        if (!tool) return rpcError(id, -32602, "Unknown tool", headers, sse);
        calls.push({ name, args });
        const custom = options.call?.(name, args, tool);
        const text =
          custom?.text ?? JSON.stringify({ ok: true, tool: name, args });
        return answer(
          id,
          {
            content: [{ type: "text", text }],
            ...(custom?.isError === true ? { isError: true } : {}),
          },
          headers,
          sse,
        );
      }
      default:
        return rpcError(id, -32601, "Method not found", headers, sse);
    }
  };

  return { fetch, requests, calls, tools };
}

/** BokyDo's real tools, as `apps/server/src/mcp/tools.ts` and `habit-tools.ts` list them. */
export const BOKYDO_TOOLS: readonly FakeMcpTool[] = [
  {
    name: "search_tasks",
    title: "Search tasks",
    description: "Full-text search over the tasks the user can see.",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "run_filter",
    title: "Run a filter",
    description:
      'List open tasks matching a BokyDo filter, e.g. "today | overdue".',
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_task",
    title: "Get a task",
    description: "One task with its sub-tasks and latest comments.",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", format: "uuid" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_projects",
    title: "List projects",
    description: "Projects the user can see, with their role.",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "list_filters",
    title: "List saved filters",
    description: "The user's saved filters.",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_report",
    title: "Overview",
    description:
      "Overdue, today and next-7-days tasks, and recent completions.",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "add_task",
    title: "Add a task",
    description:
      'Add a task from natural language, like the app\'s quick add: "Call Ana tomorrow 3pm #Work p1 @phone".',
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        description: { type: "string" },
        projectId: { type: "string", format: "uuid" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "update_task",
    title: "Update a task",
    description:
      "Change a task's title, description, due date, priority or labels.",
    readOnlyHint: false,
    destructiveHint: true,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        content: { type: "string" },
        description: { type: "string" },
        due: { type: ["string", "null"] },
        priority: { type: "string", enum: ["p1", "p2", "p3", "p4"] },
        labels: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "complete_task",
    title: "Complete a task",
    description: "Mark a task done.",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", format: "uuid" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "add_comment",
    title: "Comment on a task",
    description: "Add a comment (Markdown) to a task.",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", format: "uuid" },
        content: { type: "string" },
      },
      required: ["taskId", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "list_habits",
    title: "List habits",
    description: "List your personal habits with progress and streaks.",
    readOnlyHint: true,
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_habit",
    title: "Get a habit",
    description: "Get one of your personal habits.",
    readOnlyHint: true,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", format: "uuid" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "add_habit",
    title: "Add a habit",
    description: "Create a personal habit.",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        name: { type: "string" },
        period: { type: "string", enum: ["day", "week"] },
        target: { type: "integer", minimum: 1, maximum: 7 },
      },
      required: ["name", "period", "target"],
      additionalProperties: false,
    },
  },
  {
    name: "update_habit",
    title: "Update a habit",
    description: "Change a personal habit name, period or target.",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        name: { type: "string" },
        period: { type: "string", enum: ["day", "week"] },
        target: { type: "integer", minimum: 1, maximum: 7 },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_habit",
    title: "Delete a habit",
    description: "Delete a personal habit and its check-in history.",
    readOnlyHint: false,
    destructiveHint: true,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", format: "uuid" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "set_habit_check_in",
    title: "Set a habit check-in",
    description: "Mark a personal habit complete or incomplete on a date.",
    readOnlyHint: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        date: { type: "string", format: "date" },
        completed: { type: "boolean" },
      },
      required: ["id", "date", "completed"],
      additionalProperties: false,
    },
  },
];

const TASK = {
  id: "6f1c2f7e-3f4a-4b5c-8d9e-0123456789ab",
  content: "Call Ana",
  project: { id: "1a2b3c4d-0000-4000-8000-000000000001", name: "Work" },
  due: null,
  priority: "p1",
  labels: ["phone"],
  completed: false,
  url: "https://todo.example.com/task/6f1c2f7e-3f4a-4b5c-8d9e-0123456789ab",
};

/** ADR 0009's framing: the JSON's `<` is escaped, so a task can't close the block. */
export function bokydoFrame(data: unknown): string {
  const json = JSON.stringify(data, null, 2).replace(/</g, "\\u003c");
  return `<bokydo_data>\n${json}\n</bokydo_data>`;
}

export interface FakeBokydoOptions {
  token: string;
  /** Answer `tools/list` and `tools/call` as SSE, for the transport cases. */
  sse?: boolean;
  /** A task title that carries a prompt injection, for the fencing abuse case. */
  hostileTitle?: string;
}

/** A BokyDo test double: the ADR 0009 contract with a bearer PAT and the real tools. */
/** BokyDo's own answers, shared by the PAT double and the OAuth one. */
function bokydoCall(
  name: string,
  args: Record<string, unknown>,
  title = TASK.content,
): { text: string; isError?: boolean } {
  switch (name) {
    case "search_tasks":
      return {
        text: bokydoFrame({
          tasks: [{ ...TASK, content: title }],
        }),
      };
    case "get_task":
      return { text: bokydoFrame({ task: { ...TASK, content: title } }) };
    case "add_task":
      return {
        text: bokydoFrame({
          task: {
            ...TASK,
            id: "7a2d3e8f-4a5b-4c6d-9e0f-123456789abc",
            content: String(args.text ?? ""),
            url: "https://todo.example.com/task/7a2d3e8f-4a5b-4c6d-9e0f-123456789abc",
          },
        }),
      };
    case "list_projects":
      return {
        text: bokydoFrame({
          projects: [
            {
              id: "1a2b3c4d-0000-4000-8000-000000000001",
              name: "Work",
              inbox: false,
              role: "owner",
            },
          ],
        }),
      };
    case "list_habits":
      return {
        text: bokydoFrame({
          habits: [{ id: "h1", name: "Stretch", period: "day", target: 1 }],
        }),
      };
    case "get_report":
      return {
        text: bokydoFrame({
          overdue: [],
          today: [],
          next7Days: [],
          completedLast7Days: 3,
        }),
      };
    case "run_filter":
      return {
        text: bokydoFrame({
          lists: [{ query: String(args.query ?? ""), tasks: [TASK] }],
          warnings: [],
        }),
      };
    default:
      return { text: bokydoFrame({ ok: true, tool: name }) };
  }
}

export function fakeBokydo(options: FakeBokydoOptions): FakeMcp {
  return fakeMcpServer({
    token: options.token,
    tools: BOKYDO_TOOLS.map((tool) => ({ ...tool })),
    ...(options.sse === true ? { sse: true } : {}),
    call(name, args) {
      return bokydoCall(name, args, options.hostileTitle ?? TASK.content);
    },
  });
}

/**
 * CN-01b: BokyDo's other side, ADR 0008: an OAuth 2.1 authorization server (metadata, open
 * dynamic registration, authorize + PKCE S256, token and refresh with single-use rotation)
 * in front of the ADR 0009 MCP resource. The MCP endpoint answers 401 with
 * `resource_metadata` until a token it issued is presented.
 *
 * Nothing here is a real credential. `consent` plays the browser: it reads the URL the Hub
 * produced, checks it like BokyDo's consent page would, and answers the callback URL. A
 * test then hands that to `remote.callback()`.
 */
export interface FakeBokydoOAuthOptions {
  /** The MCP server's origin; the authorization server too unless overridden. */
  origin?: string;
  /** ADR 0008 allows the authorization server to be another host. */
  authorizationServer?: string;
  tools?: FakeMcpTool[];
  /** What the protected-resource document says this resource may ask for. */
  scopes?: string[];
  /** Whether dynamic registration exists (`false` for the client-id case). */
  registration?: boolean;
  /** Refuse registration with this status (for the refusal sentence). */
  registrationStatus?: number;
  /** A client id the server accepts without registration. */
  clientId?: string;
  /** The one redirect this server accepts; default `https://hub.example.com/oauth/callback`. */
  redirectUri?: string;
  /** Advertise no PKCE S256 (the refusal case). */
  noS256?: boolean;
  /** The `authorization_servers` the protected-resource document names. */
  authorizationServers?: string[];
  /** The document's `resource`; default `${origin}/mcp`. */
  resource?: string;
  /** The metadata's `issuer`; default the authorization server. */
  issuer?: string;
  /** The metadata's `token_endpoint`, to test a host nobody named. */
  tokenEndpoint?: string;
  /** Seconds an access token lasts; default 3600. */
  accessTtlSeconds?: number;
  /** Answer `tools/list` and `tools/call` as SSE. */
  sse?: boolean;
  /** A tool call's answer, as `fakeMcpServer` takes one. */
  call?: FakeMcpOptions["call"];
}

export interface FakeBokydoOAuth {
  fetch: PinnedFetch;
  /** Every request the Hub made, MCP and authorization server alike. */
  requests: FakeMcpRequest[];
  calls: FakeMcpCall[];
  /** The authorize URLs the Hub produced, one per started sign-in. */
  authorizeUrls: URL[];
  counts: { register: number; token: number; refresh: number };
  /** Plays the consent page: reads the Hub's URL and returns the callback URL. */
  consent(authorizeUrl: string): string;
  /** A code without consent, for a forged-state or cross-user case. */
  code(authorizeUrl: string): string;
  /** Ends every access token at once, as if an hour had passed. */
  expireAccessTokens(): void;
  /** Revokes every refresh token (a sign-out or a dead grant). */
  revokeRefreshTokens(): void;
}

interface FakeAuthCode {
  code: string;
  challenge: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  used: boolean;
}

export function fakeBokydoOAuth(
  options: FakeBokydoOAuthOptions = {},
): FakeBokydoOAuth {
  const origin = options.origin ?? "https://todo.example.com";
  const authServer = options.authorizationServer ?? origin;
  const mcpUrl = `${origin}/mcp`;
  const authorizationEndpoint = `${authServer}/oauth/authorize`;
  const tokenEndpoint = options.tokenEndpoint ?? `${authServer}/oauth/token`;
  const registrationEndpoint = `${authServer}/oauth/register`;
  const redirectUri =
    options.redirectUri ?? "https://hub.example.com/oauth/callback";
  const scopes = options.scopes ?? [
    "tasks:read",
    "tasks:write",
    "projects:read",
    "comments:read",
    "comments:write",
    "habits:read",
    "habits:write",
  ];
  const requests: FakeMcpRequest[] = [];
  const codes = new Map<string, FakeAuthCode>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, { used: boolean }>();
  const clients = new Set<string>();
  const authorizeUrls: URL[] = [];
  const counts = { register: 0, token: 0, refresh: 0 };
  let serial = 0;
  const mcp = fakeMcpServer({
    tools: options.tools ?? BOKYDO_TOOLS.map((tool) => ({ ...tool })),
    ...(options.sse === true ? { sse: true } : {}),
    call: options.call ?? ((name, args) => bokydoCall(name, args)),
  });

  const mint = (prefix: string): string => {
    serial += 1;
    return `${prefix}${serial}_${"x".repeat(20)}`;
  };

  const issue = (): Record<string, unknown> => {
    const access = mint("bkd_at_");
    const refresh = mint("bkd_rt_");
    accessTokens.add(access);
    refreshTokens.set(refresh, { used: false });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: options.accessTtlSeconds ?? 3600,
      refresh_token: refresh,
      scope: scopes.join(" "),
    };
  };

  const revokeAll = (): void => {
    accessTokens.clear();
    for (const record of refreshTokens.values()) record.used = true;
  };

  const json = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  /** Reads a request body as a string, whatever `PinnedFetch` handed over. */
  const bodyText = (
    body: string | Uint8Array<ArrayBuffer> | undefined,
  ): string =>
    body === undefined
      ? ""
      : typeof body === "string"
        ? body
        : new TextDecoder().decode(body);

  const fetch: PinnedFetch = async (url, init) => {
    const target = new URL(url);
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body:
        init.body === undefined
          ? undefined
          : (() => {
              try {
                return JSON.parse(bodyText(init.body));
              } catch {
                return bodyText(init.body);
              }
            })(),
    });

    // ---- the MCP resource (ADR 0009) ----
    if (`${target.origin}${target.pathname}` === mcpUrl) {
      const auth = init.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!accessTokens.has(token)) {
        return new Response("no", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      return mcp.fetch(url, init, []);
    }

    // ---- RFC 9728 protected-resource metadata ----
    if (
      target.origin === origin &&
      (target.pathname === "/.well-known/oauth-protected-resource/mcp" ||
        target.pathname === "/.well-known/oauth-protected-resource")
    ) {
      return json({
        resource: options.resource ?? mcpUrl,
        authorization_servers: options.authorizationServers ?? [authServer],
        scopes_supported: scopes,
        bearer_methods_supported: ["header"],
      });
    }

    // ---- RFC 8414 authorization-server metadata ----
    if (
      target.origin === authServer &&
      target.pathname === "/.well-known/oauth-authorization-server"
    ) {
      return json({
        issuer: options.issuer ?? authServer,
        authorization_endpoint: authorizationEndpoint,
        token_endpoint: tokenEndpoint,
        ...(options.registration === false
          ? {}
          : { registration_endpoint: registrationEndpoint }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        ...(options.noS256 === true
          ? {}
          : { code_challenge_methods_supported: ["S256"] }),
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: scopes,
      });
    }

    // ---- RFC 7591 dynamic registration ----
    if (
      target.origin === authServer &&
      target.pathname === "/oauth/register" &&
      init.method === "POST"
    ) {
      counts.register += 1;
      if (options.registration === false) {
        return json({ error: "access_denied" }, 403);
      }
      if (options.registrationStatus !== undefined) {
        return json(
          { error: "invalid_client_metadata" },
          options.registrationStatus,
        );
      }
      const parsed = (() => {
        try {
          return JSON.parse(bodyText(init.body)) as {
            redirect_uris?: unknown;
          };
        } catch {
          return null;
        }
      })();
      const uris = Array.isArray(parsed?.redirect_uris)
        ? parsed.redirect_uris
        : [];
      if (!uris.includes(redirectUri)) {
        return json({ error: "invalid_redirect_uri" }, 400);
      }
      const clientId = mint("bkdc_");
      clients.add(clientId);
      return json(
        {
          client_id: clientId,
          client_id_issued_at: 1_791_000_000,
          client_name: "BokyBot",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        201,
      );
    }

    // ---- RFC 6749 token endpoint ----
    if (
      target.origin === authServer &&
      target.pathname === "/oauth/token" &&
      init.method === "POST"
    ) {
      counts.token += 1;
      const form = new URLSearchParams(bodyText(init.body));
      const clientId = form.get("client_id") ?? "";
      const known = clients.has(clientId) || clientId === options.clientId;
      if (!known) return json({ error: "invalid_client" }, 401);
      if (form.get("grant_type") === "authorization_code") {
        const code = form.get("code") ?? "";
        const record = codes.get(code);
        if (!record || record.used) {
          // ADR 0008: a code presented twice was intercepted; end the grant.
          revokeAll();
          return json({ error: "invalid_grant" }, 400);
        }
        record.used = true;
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        if (
          record.challenge !== challenge ||
          record.clientId !== clientId ||
          record.redirectUri !== form.get("redirect_uri")
        ) {
          revokeAll();
          return json({ error: "invalid_grant" }, 400);
        }
        const resource = form.get("resource");
        if (resource !== undefined && resource !== record.resource) {
          return json({ error: "invalid_target" }, 400);
        }
        return json(issue());
      }
      if (form.get("grant_type") === "refresh_token") {
        counts.refresh += 1;
        const raw = form.get("refresh_token") ?? "";
        const record = refreshTokens.get(raw);
        if (!record) return json({ error: "invalid_grant" }, 400);
        if (record.used) {
          // Rotation reuse: the whole grant ends, like BokyDo's token families.
          revokeAll();
          return json({ error: "invalid_grant" }, 400);
        }
        record.used = true;
        return json(issue());
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }

    return new Response("not found", { status: 404 });
  };

  const readConsent = (authorizeUrl: string): FakeAuthCode => {
    const url = new URL(authorizeUrl);
    if (`${url.origin}${url.pathname}` !== authorizationEndpoint) {
      throw new Error("not this server's authorize URL");
    }
    const q = url.searchParams;
    if (q.get("response_type") !== "code") {
      throw new Error("response_type must be code");
    }
    if (q.get("code_challenge_method") !== "S256") {
      throw new Error("PKCE S256 is required");
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(q.get("code_challenge") ?? "")) {
      throw new Error("bad code_challenge");
    }
    const clientId = q.get("client_id") ?? "";
    if (!clients.has(clientId) && clientId !== options.clientId) {
      throw new Error("unknown client");
    }
    if (q.get("redirect_uri") !== redirectUri) {
      throw new Error("redirect_uri is not registered");
    }
    if (q.get("resource") !== mcpUrl) {
      throw new Error("resource must be this MCP endpoint");
    }
    authorizeUrls.push(url);
    const record: FakeAuthCode = {
      code: mint("bkac_"),
      challenge: q.get("code_challenge") ?? "",
      clientId,
      redirectUri,
      resource: mcpUrl,
      used: false,
    };
    codes.set(record.code, record);
    return record;
  };

  return {
    fetch,
    requests,
    calls: mcp.calls,
    authorizeUrls,
    counts,
    consent(authorizeUrl) {
      const record = readConsent(authorizeUrl);
      const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
      const back = new URL(record.redirectUri);
      back.searchParams.set("code", record.code);
      back.searchParams.set("state", state);
      return back.href;
    },
    code(authorizeUrl) {
      return readConsent(authorizeUrl).code;
    },
    expireAccessTokens() {
      accessTokens.clear();
    },
    revokeRefreshTokens() {
      revokeAll();
    },
  };
}
