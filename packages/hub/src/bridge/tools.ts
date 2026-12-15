/**
 * External Bot Bridge: the two tools a bot uses to reach the external apps its owner linked
 * it to. Offered only to a run of the bot's own owner, and only while some enabled app has
 * the bot on its allowlist; each call checks both again (fail closed), so an app disabled or
 * a bot removed from its allowlist mid-run is refused at once.
 */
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
    "List the external apps (other bots and programs your owner connected, such as GrokBot or Hermes) you can message with external_app_send: each app's id, name, slug and whether it has a webhook.",
  params: z.object({}),
  targetable: false,
  risk: "read",
  egress: false,
});

const sendDef = defineTool({
  name: EXTERNAL_APP_SEND_TOOL,
  description:
    "Send a message to a connected external app. The message is shown in your dedicated thread with that app, queued in its inbox, and pushed to its webhook when it has one. Name the app by slug, name or id.",
  params: z.object({
    app: z.string().trim().min(1).max(200),
    text: z.string().min(1).max(BRIDGE_MAX_TEXT_CHARS),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
  targetable: false,
  risk: "write",
  egress: true,
});

function ok(value: unknown): HubToolResult {
  const clipped = clipOutput(
    stripInvisible(JSON.stringify(value, null, 2)),
    LIMITS.toolOutput,
  );
  return { status: "ok", ...clipped };
}

export function bridgeTools(
  bridge: Pick<BridgeService, "appsForBot" | "sendOutbound">,
): HubTool[] {
  const offered = (
    userId: Parameters<NonNullable<HubTool["offeredTo"]>>[0],
    bot?: Parameters<NonNullable<HubTool["offeredTo"]>>[1],
  ): boolean =>
    bot !== undefined &&
    bot.userId === userId &&
    bridge.appsForBot(userId, bot).length > 0;

  return [
    {
      def: listDef,
      // The owner's own configuration: names they typed, read through the Hub.
      source: "hub",
      taints: false,
      offeredTo: offered,
      async run(_args, ctx) {
        if (ctx.bot.userId !== ctx.userId) {
          return toolError("forbidden", "This bot belongs to another user.");
        }
        const apps = bridge.appsForBot(ctx.userId, ctx.bot).map((a) => ({
          id: a.id,
          name: a.name,
          slug: a.slug,
          hasWebhook: a.webhook_url !== null,
        }));
        return ok({ apps });
      },
    },
    {
      def: sendDef,
      source: "hub",
      // The output is the Hub's own delivery report, never the app's response body.
      taints: false,
      offeredTo: offered,
      summarize(args) {
        const app = typeof args.app === "string" ? args.app : "?";
        const text = typeof args.text === "string" ? args.text : "";
        const preview = text.length > 200 ? `${text.slice(0, 200)}…` : text;
        return `Send a message to the external app "${app}": ${preview}`;
      },
      async run(args, ctx) {
        if (ctx.bot.userId !== ctx.userId) {
          return toolError("forbidden", "This bot belongs to another user.");
        }
        try {
          const result = await bridge.sendOutbound(
            { userId: ctx.userId, bot: ctx.bot },
            {
              app: String(args.app),
              text: String(args.text),
              ...(args.metadata !== undefined
                ? { metadata: args.metadata }
                : {}),
            },
          );
          return ok(result);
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
