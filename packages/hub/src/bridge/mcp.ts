/**
 * External Bot Bridge: the same API as an MCP server (Streamable HTTP, JSON responses), so
 * an MCP-capable agent — Hermes, OpenClaw, Claude Code — can add BokyBot as a tool server
 * with just a URL and its bridge token. Stateless: no session id, no server-initiated
 * stream. The bearer token is checked by the route before this runs, and every tool keeps
 * to the app's allowlist exactly as the REST API does.
 */
import type { Context } from "hono";
import type { HubEnv } from "../http.ts";
import {
  type AuthedApp,
  BridgeError,
  type BridgeService,
  clampTimeout,
} from "./service.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = { name: "bokybot-bridge", version: "1.0.0" };
/** At most this many requests in one JSON-RPC batch. */
const MAX_BATCH = 16;

const NO_STORE = { "cache-control": "no-store" };

type JsonRpcId = string | number | null;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export const MCP_TOOLS = [
  {
    name: "list_bots",
    description:
      "List the BokyBot bots this app may talk to: id, name, description and the dedicated conversation id.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description:
      "Send a message to a BokyBot bot (by id or name). With wait=true (default) returns the bot's reply, or status 'running' if it takes longer than timeoutMs; then use get_run.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string", description: "The bot's id or exact name." },
        text: { type: "string", description: "The message." },
        wait: { type: "boolean", default: true },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
          default: 60000,
        },
      },
      required: ["bot", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "read_messages",
    description:
      "Read the most recent messages of this app's dedicated thread with a bot.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
      },
      required: ["bot"],
      additionalProperties: false,
    },
  },
  {
    name: "check_inbox",
    description:
      "Read replies and bot-initiated messages waiting for this app (unacknowledged, after `since`). With ack=true they are acknowledged once read.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
        ack: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_run",
    description: "The status and reply of a run this app started.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
] as const;

class ToolArgError extends Error {}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new ToolArgError(`${key} must be a non-empty string`);
  }
  return v;
}

function optInt(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const v = args[key];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new ToolArgError(`${key} must be a number`);
  }
  return Math.min(max, Math.max(min, Math.floor(v)));
}

function optBool(
  args: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const v = args[key];
  if (v === undefined) return fallback;
  if (typeof v !== "boolean")
    throw new ToolArgError(`${key} must be a boolean`);
  return v;
}

const toolResult = (value: unknown, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

async function callTool(
  bridge: BridgeService,
  app: AuthedApp,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const bot = (ref: string) => {
    const found = bridge.resolveBot(app, ref);
    if (!found) throw new BridgeError(404, "bot_not_found", "no such bot");
    return found;
  };
  switch (name) {
    case "list_bots":
      return toolResult({ bots: bridge.listBots(app) });
    case "send_message": {
      const target = bot(str(args, "bot"));
      const wait = optBool(args, "wait", true);
      const timeoutMs = clampTimeout(args.timeoutMs);
      const sent = await bridge.sendMessage(app, target, { text: args.text });
      if (!wait) {
        return toolResult({
          status: "queued",
          conversationId: sent.conversationId,
          runId: sent.runId,
        });
      }
      const view = await bridge.waitFor(app, sent, timeoutMs);
      return toolResult(
        {
          status: view.status,
          conversationId: view.conversationId,
          runId: view.runId,
          messageId: view.replyMessageId ?? sent.messageId,
          reply: view.reply,
          ...(view.error !== undefined ? { error: view.error } : {}),
        },
        view.status === "failed",
      );
    }
    case "read_messages": {
      const target = bot(str(args, "bot"));
      const limit = optInt(args, "limit", 20, 1, 200);
      return toolResult({
        bot: { id: target.id, name: target.name },
        ...bridge.readMessages(app, target, limit),
      });
    }
    case "check_inbox": {
      const since = optInt(args, "since", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = optInt(args, "limit", 50, 1, 500);
      const ack = optBool(args, "ack", false);
      const items = bridge.inbox(app, { since, limit, unackedOnly: true });
      const last = items.at(-1)?.seq;
      const acked =
        ack && last !== undefined
          ? bridge.ack(app, { ids: items.map((i) => i.id) })
          : 0;
      return toolResult({ items, nextSince: last ?? since, acked });
    }
    case "get_run": {
      const view = bridge.getRun(app, str(args, "runId"));
      if (!view) throw new BridgeError(404, "run_not_found", "no such run");
      return toolResult(view);
    }
    default:
      return null;
  }
}

async function handleOne(
  bridge: BridgeService,
  app: AuthedApp,
  message: unknown,
): Promise<JsonRpcResponse | null> {
  if (
    typeof message !== "object" ||
    message === null ||
    Array.isArray(message) ||
    (message as { jsonrpc?: unknown }).jsonrpc !== "2.0" ||
    typeof (message as { method?: unknown }).method !== "string"
  ) {
    const rawId = (message as { id?: unknown } | null)?.id;
    const id =
      typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: INVALID_REQUEST, message: "invalid request" },
    };
  }
  const req = message as {
    id?: unknown;
    method: string;
    params?: unknown;
  };
  // A notification (no id) gets no response.
  const isNotification = !("id" in req);
  const id: JsonRpcId =
    typeof req.id === "string" || typeof req.id === "number" ? req.id : null;
  const params =
    typeof req.params === "object" &&
    req.params !== null &&
    !Array.isArray(req.params)
      ? (req.params as Record<string, unknown>)
      : {};
  const reply = (result: unknown): JsonRpcResponse | null =>
    isNotification ? null : { jsonrpc: "2.0", id, result };
  const fail = (code: number, msg: string): JsonRpcResponse | null =>
    isNotification
      ? null
      : { jsonrpc: "2.0", id, error: { code, message: msg } };

  switch (req.method) {
    case "initialize":
      return reply({
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          "Talk to BokyBot bots: list_bots, send_message, read_messages, check_inbox, get_run.",
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: MCP_TOOLS });
    case "tools/call": {
      const name = params.name;
      const args =
        typeof params.arguments === "object" &&
        params.arguments !== null &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : params.arguments === undefined
            ? {}
            : null;
      if (typeof name !== "string" || args === null) {
        return fail(INVALID_PARAMS, "tools/call needs a name and arguments");
      }
      try {
        const result = await callTool(bridge, app, name, args);
        if (result === null)
          return fail(INVALID_PARAMS, `unknown tool: ${name}`);
        return reply(result);
      } catch (e) {
        if (e instanceof ToolArgError) {
          return reply(toolResult({ error: e.message }, true));
        }
        if (e instanceof BridgeError) {
          return reply(
            toolResult(
              { error: { code: e.code, message: e.message }, ...e.extra },
              true,
            ),
          );
        }
        return fail(INTERNAL_ERROR, "internal error");
      }
    }
    default:
      return fail(METHOD_NOT_FOUND, `method not found: ${req.method}`);
  }
}

/** Answers one POST to `/api/bridge/v1/mcp`, already authenticated as `app`. */
export async function mcpHandler(
  bridge: BridgeService,
  c: Context<HubEnv>,
  app: AuthedApp,
): Promise<Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: PARSE_ERROR, message: "parse error" },
      },
      400,
      NO_STORE,
    );
  }
  const headers = {
    ...NO_STORE,
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > MAX_BATCH) {
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: INVALID_REQUEST, message: "invalid batch" },
        },
        400,
        NO_STORE,
      );
    }
    const out: JsonRpcResponse[] = [];
    for (const m of body) {
      // B4: each item runs only while the app's access stands; a change mid-batch ends it
      // (the route answers 401/403 for the whole request).
      bridge.recheck(app);
      const r = await handleOne(bridge, app, m);
      if (r) out.push(r);
    }
    if (out.length === 0) return c.body(null, 202, headers);
    return c.json(out, 200, headers);
  }
  // B4: the body took time to arrive; the token may have been rotated meanwhile.
  bridge.recheck(app);
  const r = await handleOne(bridge, app, body);
  if (!r) return c.body(null, 202, headers);
  return c.json(r, 200, headers);
}
