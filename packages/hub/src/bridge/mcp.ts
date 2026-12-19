/** External Bot Bridge MCP server (stateless Streamable HTTP, JSON-RPC 2.0). */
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
const MAX_BATCH = 16;
const NO_STORE = { "cache-control": "no-store" };

type JsonRpcId = string | number | null;
interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const rpcErr = (
  id: JsonRpcId,
  code: number,
  message: string,
): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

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
  if (typeof v !== "string" || !v.trim()) {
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
  if (name === "list_bots") return toolResult({ bots: bridge.listBots(app) });
  if (name === "send_message") {
    const target = bot(str(args, "bot"));
    const sent = await bridge.sendMessage(app, target, { text: args.text });
    if (!optBool(args, "wait", true)) {
      return toolResult({
        status: "queued",
        conversationId: sent.conversationId,
        runId: sent.runId,
      });
    }
    const view = await bridge.waitFor(app, sent, clampTimeout(args.timeoutMs));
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
  if (name === "read_messages") {
    const target = bot(str(args, "bot"));
    return toolResult({
      bot: { id: target.id, name: target.name },
      ...bridge.readMessages(app, target, optInt(args, "limit", 20, 1, 200)),
    });
  }
  if (name === "check_inbox") {
    const since = optInt(args, "since", 0, 0, Number.MAX_SAFE_INTEGER);
    const items = bridge.inbox(app, {
      since,
      limit: optInt(args, "limit", 50, 1, 500),
      unackedOnly: true,
    });
    const last = items.at(-1)?.seq;
    const acked =
      optBool(args, "ack", false) && last !== undefined
        ? bridge.ack(app, { ids: items.map((i) => i.id) })
        : 0;
    return toolResult({ items, nextSince: last ?? since, acked });
  }
  if (name === "get_run") {
    const view = bridge.getRun(app, str(args, "runId"));
    if (!view) throw new BridgeError(404, "run_not_found", "no such run");
    return toolResult(view);
  }
  return null;
}

async function handleOne(
  bridge: BridgeService,
  app: AuthedApp,
  message: unknown,
): Promise<JsonRpcResponse | null> {
  const rawId = isObj(message) ? message.id : undefined;
  const id: JsonRpcId =
    typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
  if (
    !isObj(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string"
  ) {
    return rpcErr(id, -32600, "invalid request");
  }
  const isNotification = !("id" in message);
  const params = isObj(message.params) ? message.params : {};
  const reply = (result: unknown) =>
    isNotification ? null : { jsonrpc: "2.0" as const, id, result };
  const fail = (code: number, msg: string) =>
    isNotification ? null : rpcErr(id, code, msg);

  switch (message.method) {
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
        params.arguments === undefined
          ? {}
          : isObj(params.arguments)
            ? params.arguments
            : null;
      if (typeof name !== "string" || args === null) {
        return fail(-32602, "tools/call needs a name and arguments");
      }
      try {
        const result = await callTool(bridge, app, name, args);
        return result === null
          ? fail(-32602, `unknown tool: ${name}`)
          : reply(result);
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
        return fail(-32603, "internal error");
      }
    }
    default:
      return fail(-32601, `method not found: ${message.method}`);
  }
}

export async function mcpHandler(
  bridge: BridgeService,
  c: Context<HubEnv>,
  app: AuthedApp,
): Promise<Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(rpcErr(null, -32700, "parse error"), 400, NO_STORE);
  }
  const headers = { ...NO_STORE, "mcp-protocol-version": MCP_PROTOCOL_VERSION };
  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > MAX_BATCH) {
      return c.json(rpcErr(null, -32600, "invalid batch"), 400, NO_STORE);
    }
    const out: JsonRpcResponse[] = [];
    for (const m of body) {
      bridge.recheck(app);
      const r = await handleOne(bridge, app, m);
      if (r) out.push(r);
    }
    return out.length === 0
      ? c.body(null, 202, headers)
      : c.json(out, 200, headers);
  }
  bridge.recheck(app);
  const r = await handleOne(bridge, app, body);
  return r ? c.json(r, 200, headers) : c.body(null, 202, headers);
}
