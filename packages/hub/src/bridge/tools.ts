/** External Bot Bridge bot tools (`external_apps_list`, `external_app_send`). */
import { defineTool, LIMITS } from "@bokybot/protocol";
import { z } from "zod";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripInvisible,
  toolError,
} from "../tools/types.ts";
import {
  BRIDGE_MAX_TEXT_CHARS,
  BridgeError,
  type BridgeService,
} from "./service.ts";

export const EXTERNAL_APPS_LIST_TOOL = "external_apps_list";
export const EXTERNAL_APP_SEND_TOOL = "external_app_send";

const listDef = defineTool({
  name: EXTERNAL_APPS_LIST_TOOL,
  description:
    "List connected external apps (id, name, slug, hasWebhook) you can message with external_app_send.",
  params: z.object({}),
  targetable: false,
  risk: "read",
  egress: false,
});

const sendDef = defineTool({
  name: EXTERNAL_APP_SEND_TOOL,
  description:
    "Send a message to a connected external app (by slug, name or id). Queued in its inbox and pushed to its webhook when set.",
  params: z.object({
    app: z.string().trim().min(1).max(200),
    text: z.string().min(1).max(BRIDGE_MAX_TEXT_CHARS),
    metadata: z.record(z.string(), z.unknown()).optional(),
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

export function bridgeTools(
  bridge: Pick<BridgeService, "appsForBot" | "sendOutbound">,
): HubTool[] {
  const offered: NonNullable<HubTool["offeredTo"]> = (userId, bot) =>
    bot !== undefined &&
    bot.userId === userId &&
    bridge.appsForBot(userId, bot).length > 0;
  const base = { source: "hub", taints: false, offeredTo: offered } as const;

  return [
    {
      ...base,
      def: listDef,
      async run(_args, ctx) {
        if (ctx.bot.userId !== ctx.userId) {
          return toolError("forbidden", "This bot belongs to another user.");
        }
        return ok({
          apps: bridge.appsForBot(ctx.userId, ctx.bot).map((a) => ({
            id: a.id,
            name: a.name,
            slug: a.slug,
            hasWebhook: a.webhook_url !== null,
          })),
        });
      },
    },
    {
      ...base,
      def: sendDef,
      summarize(args) {
        const text = typeof args.text === "string" ? args.text : "";
        return `Send a message to the external app "${typeof args.app === "string" ? args.app : "?"}": ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`;
      },
      async run(args, ctx) {
        if (ctx.bot.userId !== ctx.userId) {
          return toolError("forbidden", "This bot belongs to another user.");
        }
        try {
          return ok(
            await bridge.sendOutbound(
              { userId: ctx.userId, bot: ctx.bot },
              {
                app: String(args.app),
                text: String(args.text),
                ...(args.metadata !== undefined
                  ? { metadata: args.metadata }
                  : {}),
              },
            ),
          );
        } catch (e) {
          if (e instanceof BridgeError) {
            return toolError(
              e.status === 404 ? "not_found" : "invalid_input",
              e.message,
            );
          }
          return toolError("failed", "The message could not be sent.");
        }
      },
    },
  ];
}
