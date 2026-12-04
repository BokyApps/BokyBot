import {
  BotId,
  type Card,
  CardFields,
  CardId,
  defineTool,
  modelTextLine,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { AgentLoop, CardRunSpec } from "../agent/loop.ts";
import { type HubTool, toolError } from "../tools/types.ts";

export function leadTools(scope: {
  userId: UserId;
  read(): Card[];
  assign(cardId: CardId, botId: BotId): Card;
  stage(fields: z.infer<typeof CardFields>, parent?: CardId): Card;
  ask(cardId: CardId, question: string): Card;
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
  ];
}

export function startLeadAct(
  loop: Pick<AgentLoop, "runCard">,
  userId: UserId,
  spec: Omit<CardRunSpec, "runId" | "cardId">,
) {
  const runId = newId("run");
  loop.runCard(userId, { ...spec, runId, cardId: newId("card") });
  return { runId };
}
