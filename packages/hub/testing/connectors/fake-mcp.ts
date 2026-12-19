/**
 * In-process fakes for remote MCP servers (`fakeMcpServer`, `fakeBokydo`, `fakeBokydoOAuth`).
 */
import { createHash } from "node:crypto";
import type { PinnedFetch, PinnedInit } from "../../src/net/egress.ts";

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
  token?: string;
  tools?: FakeMcpTool[];
  sse?: boolean;
  sessionId?: string;
  pageSize?: number;
  protocolVersion?: string;
  status?: number;
  redirect?: string;
  oversized?: boolean;
  slowMs?: number;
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

function respond(
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  sse: boolean,
): Response {
  const body = sse
    ? payload.error !== undefined
      ? `event: message\ndata: ${JSON.stringify(payload)}\n\n`
      : [
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}`,
          "",
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: "other", result: { noise: true } })}`,
          "",
          `event: message\ndata: ${JSON.stringify(payload)}`,
          "",
          "",
        ].join("\n")
    : JSON.stringify(payload);
  return new Response(body, {
    status: 200,
    headers: {
      ...headers,
      "content-type": sse ? "text/event-stream" : "application/json",
    },
  });
}

const bodyText = (
  body: string | Uint8Array<ArrayBuffer> | undefined,
): string =>
  body === undefined
    ? ""
    : typeof body === "string"
      ? body
      : new TextDecoder().decode(body);

export function fakeMcpServer(options: FakeMcpOptions = {}): FakeMcp {
  const requests: FakeMcpRequest[] = [];
  const calls: FakeMcpCall[] = [];
  const tools = options.tools ?? [];
  const sse = options.sse === true;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.sessionId !== undefined
      ? { "mcp-session-id": options.sessionId }
      : {}),
  };

  const fetch: PinnedFetch = async (url: string, init: PinnedInit) => {
    const raw = bodyText(init.body);
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(raw),
    });
    if (options.slowMs !== undefined) {
      await new Promise((r) => setTimeout(r, options.slowMs));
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
    if (
      options.token !== undefined &&
      init.headers.authorization !== `Bearer ${options.token}`
    ) {
      return new Response("no", { status: 401 });
    }
    let msg: {
      jsonrpc?: unknown;
      id?: number | string | null;
      method?: unknown;
      params?: Record<string, unknown>;
    };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return new Response("no", { status: 400 });
    }
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return new Response("no", { status: 400 });
    }
    if (
      options.sessionId !== undefined &&
      msg.method !== "initialize" &&
      init.headers["mcp-session-id"] !== options.sessionId
    ) {
      return new Response("no", { status: 400 });
    }
    const id = msg.id ?? null;
    if (options.oversized && msg.method === "tools/list") {
      return new Response(
        `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"tools":[${"0".repeat(5 * 1024 * 1024)}]}}`,
        {
          status: 200,
          headers: { ...headers, "content-type": "application/json" },
        },
      );
    }
    switch (msg.method) {
      case "initialize":
        return respond(
          {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion:
                options.protocolVersion ??
                (typeof msg.params?.protocolVersion === "string"
                  ? msg.params.protocolVersion
                  : "2025-03-26"),
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: "Fake MCP", version: "0.0.1" },
              instructions: "Fake instructions.",
            },
          },
          headers,
          false,
        );
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "ping":
        return respond({ jsonrpc: "2.0", id, result: {} }, headers, sse);
      case "tools/list": {
        const cursor = Number(msg.params?.cursor ?? "0");
        const size = options.pageSize ?? tools.length;
        return respond(
          {
            jsonrpc: "2.0",
            id,
            result: {
              tools: tools.slice(cursor, cursor + size).map((t) => ({
                name: t.name,
                title: t.title ?? t.name,
                description: t.description ?? "",
                inputSchema: t.inputSchema ?? { type: "object" },
                annotations: {
                  readOnlyHint: t.readOnlyHint ?? false,
                  destructiveHint: t.destructiveHint ?? false,
                },
              })),
              nextCursor:
                cursor + size < tools.length ? String(cursor + size) : null,
            },
          },
          headers,
          sse,
        );
      }
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const args =
          msg.params?.arguments && typeof msg.params.arguments === "object"
            ? (msg.params.arguments as Record<string, unknown>)
            : {};
        const tool = tools.find((t) => t.name === name);
        if (!tool) {
          return respond(
            {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Unknown tool" },
            },
            headers,
            sse,
          );
        }
        calls.push({ name, args });
        const custom = options.call?.(name, args, tool);
        return respond(
          {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    custom?.text ??
                    JSON.stringify({ ok: true, tool: name, args }),
                },
              ],
              ...(custom?.isError ? { isError: true } : {}),
            },
          },
          headers,
          sse,
        );
      }
      default:
        return respond(
          {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Method not found" },
          },
          headers,
          sse,
        );
    }
  };

  return { fetch, requests, calls, tools };
}

const bt = (
  name: string,
  title: string,
  description: string,
  readOnlyHint: boolean,
  properties: Record<string, unknown> = {},
  required: string[] = [],
  destructiveHint?: boolean,
): FakeMcpTool => ({
  name,
  title,
  description,
  readOnlyHint,
  ...(destructiveHint ? { destructiveHint } : {}),
  inputSchema: {
    type: "object",
    properties,
    required,
    ...(Object.keys(properties).length > 0
      ? { additionalProperties: false }
      : {}),
  },
});

const UUID = { type: "string", format: "uuid" };
const LIMIT = { type: "integer", minimum: 1, maximum: 100 };
const STR = { type: "string" };
const HABIT_TARGET = { type: "integer", minimum: 1, maximum: 7 };
const HABIT_PERIOD = { type: "string", enum: ["day", "week"] };

export const BOKYDO_TOOLS: readonly FakeMcpTool[] = [
  bt(
    "search_tasks",
    "Search tasks",
    "Full-text search over the tasks the user can see.",
    true,
    { query: STR, limit: LIMIT },
    ["query"],
  ),
  bt(
    "run_filter",
    "Run a filter",
    'List open tasks matching a BokyDo filter, e.g. "today | overdue".',
    true,
    { query: STR, limit: LIMIT },
    ["query"],
  ),
  bt(
    "get_task",
    "Get a task",
    "One task with its sub-tasks and latest comments.",
    true,
    { id: UUID },
    ["id"],
  ),
  bt(
    "list_projects",
    "List projects",
    "Projects the user can see, with their role.",
    true,
  ),
  bt("list_filters", "List saved filters", "The user's saved filters.", true),
  bt(
    "get_report",
    "Overview",
    "Overdue, today and next-7-days tasks, and recent completions.",
    true,
  ),
  bt(
    "add_task",
    "Add a task",
    'Add a task from natural language, like the app\'s quick add: "Call Ana tomorrow 3pm #Work p1 @phone".',
    false,
    { text: STR, description: STR, projectId: UUID },
    ["text"],
  ),
  bt(
    "update_task",
    "Update a task",
    "Change a task's title, description, due date, priority or labels.",
    false,
    {
      id: UUID,
      content: STR,
      description: STR,
      due: { type: ["string", "null"] },
      priority: { type: "string", enum: ["p1", "p2", "p3", "p4"] },
      labels: { type: "array", items: STR },
    },
    ["id"],
    true,
  ),
  bt(
    "complete_task",
    "Complete a task",
    "Mark a task done.",
    false,
    { id: UUID },
    ["id"],
  ),
  bt(
    "add_comment",
    "Comment on a task",
    "Add a comment (Markdown) to a task.",
    false,
    { taskId: UUID, content: STR },
    ["taskId", "content"],
  ),
  bt(
    "list_habits",
    "List habits",
    "List your personal habits with progress and streaks.",
    true,
  ),
  bt(
    "get_habit",
    "Get a habit",
    "Get one of your personal habits.",
    true,
    { id: UUID },
    ["id"],
  ),
  bt(
    "add_habit",
    "Add a habit",
    "Create a personal habit.",
    false,
    { id: UUID, name: STR, period: HABIT_PERIOD, target: HABIT_TARGET },
    ["name", "period", "target"],
  ),
  bt(
    "update_habit",
    "Update a habit",
    "Change a personal habit name, period or target.",
    false,
    { id: UUID, name: STR, period: HABIT_PERIOD, target: HABIT_TARGET },
    ["id"],
  ),
  bt(
    "delete_habit",
    "Delete a habit",
    "Delete a personal habit and its check-in history.",
    false,
    { id: UUID },
    ["id"],
    true,
  ),
  bt(
    "set_habit_check_in",
    "Set a habit check-in",
    "Mark a personal habit complete or incomplete on a date.",
    false,
    {
      id: UUID,
      date: { type: "string", format: "date" },
      completed: { type: "boolean" },
    },
    ["id", "date", "completed"],
  ),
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

export const bokydoFrame = (data: unknown) =>
  `<bokydo_data>\n${JSON.stringify(data, null, 2).replace(/</g, "\\u003c")}\n</bokydo_data>`;

export interface FakeBokydoOptions {
  token: string;
  sse?: boolean;
  hostileTitle?: string;
}

function bokydoCall(
  name: string,
  args: Record<string, unknown>,
  title = TASK.content,
) {
  switch (name) {
    case "search_tasks":
      return { text: bokydoFrame({ tasks: [{ ...TASK, content: title }] }) };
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
    tools: BOKYDO_TOOLS.map((t) => ({ ...t })),
    ...(options.sse ? { sse: true } : {}),
    call: (name, args) =>
      bokydoCall(name, args, options.hostileTitle ?? TASK.content),
  });
}

export interface FakeBokydoOAuthOptions {
  origin?: string;
  authorizationServer?: string;
  tools?: FakeMcpTool[];
  scopes?: string[];
  registration?: boolean;
  registrationStatus?: number;
  clientId?: string;
  redirectUri?: string;
  noS256?: boolean;
  authorizationServers?: string[];
  resource?: string;
  issuer?: string;
  tokenEndpoint?: string;
  accessTtlSeconds?: number;
  sse?: boolean;
  call?: FakeMcpOptions["call"];
}
export interface FakeBokydoOAuth {
  fetch: PinnedFetch;
  requests: FakeMcpRequest[];
  calls: FakeMcpCall[];
  authorizeUrls: URL[];
  counts: { register: number; token: number; refresh: number };
  consent(authorizeUrl: string): string;
  code(authorizeUrl: string): string;
  expireAccessTokens(): void;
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
    tools: options.tools ?? BOKYDO_TOOLS.map((t) => ({ ...t })),
    ...(options.sse ? { sse: true } : {}),
    call: options.call ?? ((name, args) => bokydoCall(name, args)),
  });

  const mint = (prefix: string) => `${prefix}${++serial}_${"x".repeat(20)}`;
  const issue = () => {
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
  const revokeAll = () => {
    accessTokens.clear();
    for (const r of refreshTokens.values()) r.used = true;
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  const fetch: PinnedFetch = async (url, init) => {
    const target = new URL(url);
    const raw = bodyText(init.body);
    let parsedBody: unknown;
    if (init.body !== undefined) {
      try {
        parsedBody = JSON.parse(raw);
      } catch {
        parsedBody = raw;
      }
    }
    requests.push({
      url,
      method: init.method,
      headers: { ...init.headers },
      body: parsedBody,
    });

    if (`${target.origin}${target.pathname}` === mcpUrl) {
      const auth = init.headers.authorization ?? "";
      if (!accessTokens.has(auth.startsWith("Bearer ") ? auth.slice(7) : "")) {
        return new Response("no", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      }
      return mcp.fetch(url, init, []);
    }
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
        ...(options.noS256
          ? {}
          : { code_challenge_methods_supported: ["S256"] }),
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: scopes,
      });
    }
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
      const uris = (parsedBody as { redirect_uris?: unknown } | null)
        ?.redirect_uris;
      if (!Array.isArray(uris) || !uris.includes(redirectUri)) {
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
    if (
      target.origin === authServer &&
      target.pathname === "/oauth/token" &&
      init.method === "POST"
    ) {
      counts.token += 1;
      const form = new URLSearchParams(raw);
      const clientId = form.get("client_id") ?? "";
      if (!clients.has(clientId) && clientId !== options.clientId) {
        return json({ error: "invalid_client" }, 401);
      }
      if (form.get("grant_type") === "authorization_code") {
        const record = codes.get(form.get("code") ?? "");
        if (!record || record.used) {
          revokeAll();
          return json({ error: "invalid_grant" }, 400);
        }
        record.used = true;
        const challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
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
        const record = refreshTokens.get(form.get("refresh_token") ?? "");
        if (!record || record.used) {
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
    const clientId = q.get("client_id") ?? "";
    if (q.get("response_type") !== "code") {
      throw new Error("response_type must be code");
    }
    if (q.get("code_challenge_method") !== "S256") {
      throw new Error("PKCE S256 is required");
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(q.get("code_challenge") ?? "")) {
      throw new Error("bad code_challenge");
    }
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
      const back = new URL(record.redirectUri);
      back.searchParams.set("code", record.code);
      back.searchParams.set(
        "state",
        new URL(authorizeUrl).searchParams.get("state") ?? "",
      );
      return back.href;
    },
    code: (authorizeUrl) => readConsent(authorizeUrl).code,
    expireAccessTokens: () => accessTokens.clear(),
    revokeRefreshTokens: revokeAll,
  };
}
