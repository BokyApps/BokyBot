/** Optional Hub tools for bot-initiated messaging to allowlisted gateway chats. */
import {
  BotGatewayId,
  defineTool,
  ErrorCode,
  GatewayExternalId,
  LIMITS,
  RpcError,
} from "@bokybot/protocol";
import { z } from "zod";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import type { GatewayManager } from "./manager.ts";
import { MAX_GATEWAY_TEXT_CHARS } from "./types.ts";

export const BOT_GATEWAYS_LIST_TOOL = "bot_gateways_list";
export const BOT_GATEWAY_SEND_TOOL = "bot_gateway_send";

const listDef = defineTool({
  name: BOT_GATEWAYS_LIST_TOOL,
  description:
    "List your connected messaging gateways and their allowlisted chat targets you can message with bot_gateway_send.",
  params: z.object({}),
  targetable: false,
  risk: "read",
  egress: false,
});

const sendDef = defineTool({
  name: BOT_GATEWAY_SEND_TOOL,
  description:
    "Send a message to an allowlisted chat on one of your connected messaging gateways.",
  params: z.object({
    gatewayId: BotGatewayId,
    chatId: GatewayExternalId,
    threadId: z.string().trim().max(256).optional(),
    text: z.string().trim().min(1).max(MAX_GATEWAY_TEXT_CHARS),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

const ok = (value: unknown): HubToolResult => ({
  status: "ok",
  ...clipOutput(
    stripInvisible(JSON.stringify(value, null, 2)),
    LIMITS.toolOutput,
  ),
});

export function gatewayTools(
  gateways: Pick<GatewayManager, "listForBot" | "sendProactive">,
): HubTool[] {
  const offered: NonNullable<HubTool["offeredTo"]> = (userId, bot) =>
    bot !== undefined &&
    bot.userId === userId &&
    gateways.listForBot(userId, bot.id).some((g) => g.enabled);

  const base = { source: "hub", taints: false, offeredTo: offered } as const;

  return [
    {
      ...base,
      def: listDef,
      async run(_args, ctx) {
        if (ctx.bot.userId !== ctx.userId) {
          return toolError("forbidden", "This bot belongs to another user.");
        }
        const list = gateways.listForBot(ctx.userId, ctx.bot.id);
        return ok({
          gateways: list.map((g) => ({
            id: g.id,
            platform: g.platform,
            label: g.label,
            enabled: g.enabled,
            status: g.status,
            chatMode: g.chatMode,
            allowedGroups: g.allowedGroups.map((gr) => ({
              chatId: gr.chatId,
              ...(gr.label ? { label: gr.label } : {}),
            })),
          })),
        });
      },
    },
    {
      ...base,
      def: sendDef,
      summarize(args) {
        const text = typeof args.text === "string" ? args.text : "";
        const preview = text.length > 200 ? `${text.slice(0, 200)}…` : text;
        return `Send a gateway message via ${typeof args.gatewayId === "string" ? args.gatewayId : "?"} to ${typeof args.chatId === "string" ? args.chatId : "?"}: ${preview}`;
      },
      async run(args, ctx) {
        if (ctx.bot.userId !== ctx.userId) {
          return toolError("forbidden", "This bot belongs to another user.");
        }
        try {
          const res = await gateways.sendProactive({
            userId: ctx.userId,
            bot: ctx.bot,
            gatewayId: BotGatewayId.parse(args.gatewayId),
            chatId: String(args.chatId),
            ...(typeof args.threadId === "string"
              ? { threadId: args.threadId }
              : {}),
            text: String(args.text),
          });
          return ok(res);
        } catch (err) {
          if (err instanceof RpcError) {
            const code =
              err.code === ErrorCode.NotFound
                ? "not_found"
                : err.code === ErrorCode.Forbidden
                  ? "forbidden"
                  : "invalid_input";
            return toolError(code, err.message);
          }
          return toolError("failed", "The gateway message could not be sent.");
        }
      },
    },
  ];
}
