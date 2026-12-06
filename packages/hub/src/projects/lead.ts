import {
  BotId,
  type Card,
  CardFields,
  CardId,
  type ConversationId,
  defineTool,
  modelTextLine,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AgentLoop, CardRunSpec, CardRunStarted } from "../agent/loop.ts";
import { type HubTool, toolError } from "../tools/types.ts";

export function projectMessageBotTool(scope: {
  userId: UserId;
  messageBot: (botId: BotId, message: string) => Promise<string>;
}): HubTool {
  const params = z.object({
    botId: BotId,
    message: modelTextLine(2000),
  });
  return {
    def: defineTool({
      name: "project_message_bot",
      description:
        "Send a direct question or handoff message to another bot in this project room and wait for its reply",
      params,
      targetable: false,
      risk: "write",
    }),
    source: "model",
    async run(args, ctx) {
      if (ctx.userId !== scope.userId || ctx.signal.aborted)
        return toolError("forbidden", "Bot messaging is outside project scope");
      try {
        const parsed = params.parse(args);
        const output = await scope.messageBot(parsed.botId, parsed.message);
        return { status: "ok", output, truncated: false };
      } catch (err) {
        return toolError(
          "conflict",
          err instanceof Error && err.message.startsWith("bot_msg:")
            ? err.message.slice("bot_msg:".length)
            : "The requested bot message could not be delivered",
        );
      }
    },
  };
}

export function leadTools(scope: {
  userId: UserId;
  read(): Card[];
  assign(cardId: CardId, botId: BotId): Card;
  stage(fields: z.infer<typeof CardFields>, parent?: CardId): Card;
  ask(cardId: CardId, question: string): Card;
  comment(cardId: CardId, comment: string): unknown;
  update(
    cardId: CardId,
    fields: {
      title?: string | undefined;
      description?: string | undefined;
      doneWhen?: string | undefined;
    },
  ): Card;
  park(cardId: CardId, column: "blocked" | "ready"): Card;
  messageBot?: (botId: BotId, message: string) => Promise<string>;
}): HubTool[] {
  function tool<S extends z.ZodObject>(
    name: string,
    description: string,
    params: S,
    action: (args: z.infer<S>) => unknown,
  ): HubTool {
    return {
      def: defineTool({
        name,
        description,
        params,
        targetable: false,
        risk: name === "project_board_read" ? "read" : "write",
      }),
      source: "model",
      async run(args, ctx) {
        if (ctx.userId !== scope.userId || ctx.signal.aborted)
          return toolError("forbidden", "Lead run is outside its scope");
        try {
          return {
            status: "ok",
            output: JSON.stringify(action(params.parse(args))),
            truncated: false,
          };
        } catch {
          return toolError(
            "conflict",
            "The requested board action was refused",
          );
        }
      },
    };
  }
  return [
    tool(
      "project_board_read",
      "Read the current project board",
      z.object({}),
      () => scope.read(),
    ),
    tool(
      "project_assign_card",
      "Assign an eligible worker to a card",
      z.object({ cardId: CardId, botId: BotId }),
      ({ cardId, botId }) => scope.assign(cardId, botId),
    ),
    tool(
      "project_comment_card",
      "Add a steering comment or redirect note on a card for the next worker run",
      z.object({ cardId: CardId, comment: modelTextLine(1000) }),
      ({ cardId, comment }) => scope.comment(cardId, comment),
    ),
    tool(
      "project_update_card",
      "Update title, description, or doneWhen on an unstarted idle card (preserves held state)",
      z.object({
        cardId: CardId,
        title: CardFields.shape.title.optional(),
        description: CardFields.shape.description.optional(),
        doneWhen: CardFields.shape.doneWhen.optional(),
      }),
      ({ cardId, title, description, doneWhen }) =>
        scope.update(cardId, { title, description, doneWhen }),
    ),
    tool(
      "project_park_card",
      "Park a card in blocked or unpark a parked card back to ready",
      z.object({ cardId: CardId, column: z.enum(["blocked", "ready"]) }),
      ({ cardId, column }) => scope.park(cardId, column),
    ),
    tool(
      "project_create_card",
      "Stage a card for owner approval",
      CardFields,
      (fields) => scope.stage(fields),
    ),
    tool(
      "project_split_card",
      "Stage a child card for owner approval",
      CardFields.extend({ parentCardId: CardId }),
      ({ parentCardId, ...fields }) => scope.stage(fields, parentCardId),
    ),
    tool(
      "project_ask_owner",
      "Raise a decision for the owner on a card",
      z.object({ cardId: CardId, question: modelTextLine(1000) }),
      ({ cardId, question }) => scope.ask(cardId, question),
    ),
    ...(scope.messageBot
      ? [
          projectMessageBotTool({
            userId: scope.userId,
            messageBot: scope.messageBot,
          }),
        ]
      : []),
  ];
}

export type LeadRunResult = Awaited<CardRunStarted["done"]>;

export function startLeadAct(
  loop: Pick<AgentLoop, "runCard">,
  userId: UserId,
  spec: Omit<CardRunSpec, "runId" | "cardId">,
  onDone?: (ended: LeadRunResult, conversationId: ConversationId) => void,
) {
  const runId = newId("run");
  const started = loop.runCard(userId, {
    ...spec,
    runId,
    cardId: newId("card"),
  });
  if (onDone) {
    void started.done.then(
      (ended) => {
        try {
          onDone(ended, started.conversationId);
        } catch {
          /* Completion hooks must not surface as unhandled rejections. */
        }
      },
      () => {},
    );
  }
  return { runId };
}
