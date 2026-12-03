/**
 * Starting a project from chat (H-68, PLAN.md §6): the chat bot's propose-only
 * `project_propose` tool and the `/project <goal>` command. Both only emit
 * `project.proposed`, the Start project card. Nothing exists, runs or spends a token on the
 * project until the owner taps Start, which sends `project.create` from their own session
 * (INV-03). Neither can create a project, approve a plan, or touch the team or the limits:
 * those are client-role methods, and no tool (INV-08).
 *
 * Owner-only in V1 (Sarel 2026-10-13): the tool is offered only in the Hub owner's runs, and
 * a member's `/project` gets a short "owner only" reply.
 */
import {
  type ConversationId,
  defineTool,
  newId,
  PROJECT_GOAL_MAX,
  ProjectGoal,
  type ProjectProposal,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { EventStream } from "../stream/event-stream.ts";
import { type HubTool, toolError } from "../tools/types.ts";

export const PROJECT_PROPOSE_TOOL = "project_propose";

export const OWNER_ONLY_REPLY = "Project Mode is the Hub owner's only.";

const projectProposeDef = defineTool({
  name: PROJECT_PROPOSE_TOOL,
  description:
    "Propose a project when the user wants something built that takes many steps (an app, a site, a feature with several parts). The user sees a Start project card with your `goal` and decides; nothing starts until they tap Start. `goal` is one or two sentences: what the project is for, not its plan.",
  // Line breaks are flattened before the goal is checked, so the cap is the only limit a
  // model has to meet here; hidden characters are refused below.
  params: z.object({ goal: z.string().min(1).max(PROJECT_GOAL_MAX) }),
  targetable: false,
  // Nothing happens until the owner taps Start: the card is the consent.
  risk: "read",
});

export interface ProjectProposals {
  /** `project_propose`, offered only in the owner's runs. */
  tool: HubTool;
  /** The agent loop's `command`: answers `/project …`, null for any other message. */
  command: (
    userId: UserId,
    conversationId: ConversationId,
    text: string,
  ) => string | null;
}

export function createProjectProposals(options: {
  stream: Pick<EventStream, "commit">;
  isOwner: (userId: UserId) => boolean;
  now?: () => number;
}): ProjectProposals {
  const { stream, isOwner } = options;
  const now = options.now ?? Date.now;

  /** The proposal, or the rule the goal broke (never the goal itself). */
  function propose(
    userId: UserId,
    conversationId: ConversationId,
    text: string,
    runId?: RunId,
  ): ProjectProposal | string {
    // P-11: the writer flattens line breaks; control and hidden characters are refused. Only
    // whitespace is flattened, so a BOM or other invisible character fails `ProjectGoal`.
    const goal = ProjectGoal.safeParse(text.replace(/[\r\n\t ]+/g, " "));
    if (!goal.success) {
      return `goal: ${goal.error.issues[0]?.message ?? "invalid"}`;
    }
    const proposal: ProjectProposal = {
      id: newId("projectProposal"),
      userId,
      conversationId,
      ...(runId ? { runId } : {}),
      goal: goal.data,
      createdAt: now(),
    };
    stream.commit((emit) =>
      emit(userId, { type: "project.proposed", data: { proposal } }),
    );
    return proposal;
  }

  const tool: HubTool = {
    def: projectProposeDef,
    source: "hub",
    // The output is the Hub's own text.
    taints: false,
    offeredTo: isOwner,
    async run(args, ctx) {
      // The loop never offers it to a member; this holds even if a caller forgets.
      if (!isOwner(ctx.userId)) {
        return toolError("forbidden", `${PROJECT_PROPOSE_TOOL}: owner only`);
      }
      // A routine (unattended) or a run that has read untrusted content could raise a card
      // whose goal the attacker wrote; the owner's tap is still required, but don't show it
      // at all (INV-10, H-68 review).
      if (ctx.unattended || ctx.tainted) {
        return toolError(
          "forbidden",
          `${PROJECT_PROPOSE_TOOL}: not an unattended or tainted run`,
        );
      }
      // The loop validated the arguments against `def.spec.params` (tools/types.ts).
      if (!ctx.conversationId) {
        return toolError(
          "invalid_args",
          `${PROJECT_PROPOSE_TOOL}: invalid arguments`,
        );
      }
      const made = propose(
        ctx.userId,
        ctx.conversationId,
        args.goal as string,
        ctx.runId,
      );
      if (typeof made === "string") {
        return toolError("invalid_args", `${PROJECT_PROPOSE_TOOL}: ${made}`);
      }
      return {
        status: "ok",
        output:
          "The user now sees a Start project card for this goal. Nothing starts until they tap Start; tell them so, and don't start the work yourself.",
        truncated: false,
      };
    },
  };

  const command: ProjectProposals["command"] = (
    userId,
    conversationId,
    text,
  ) => {
    const match = /^\/project(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return null;
    if (!isOwner(userId)) return OWNER_ONLY_REPLY;
    const goal = match[1]?.trim();
    if (!goal) return "Usage: /project <goal>";
    const made = propose(userId, conversationId, goal);
    return typeof made === "string"
      ? `That goal can't be used (${made}).`
      : "Here is the project as I understood it. Tap Start to begin.";
  };

  return { tool, command };
}
