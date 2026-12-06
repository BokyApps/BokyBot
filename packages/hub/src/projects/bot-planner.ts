import type { Bot, Card, Project } from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import {
  matchBot,
  type ResolveBotModel,
  type ResolveOwnerBot,
  resolveProjectBot,
} from "./bot-matching.ts";
import { type PlannerStreamEvent, runPlanner } from "./planner.ts";

export function botRoster(bots: readonly Bot[]): string {
  return cleanUntrusted(
    JSON.stringify(
      bots.map(({ id, name, description, specialties, projectRole }) => ({
        id,
        name,
        description,
        specialties,
        projectRole,
      })),
    ),
  ).slice(0, 24_000);
}

export function selectPlannerBot(input: {
  project: Project;
  bots: readonly Bot[];
  resolve: ResolveBotModel;
  resolveOwnerBot?: ResolveOwnerBot | undefined;
  resolveHarnessBot?: ResolveOwnerBot | undefined;
}) {
  const bots = input.bots.filter(
    (bot) =>
      bot.userId === input.project.userId &&
      resolveProjectBot(
        bot,
        input.resolve,
        input.resolveOwnerBot,
        input.resolveHarnessBot,
      ),
  );
  const plannerId = input.project.botTeam?.plannerBotId;
  const planner = plannerId
    ? bots.find((bot) => bot.id === plannerId)
    : (bots.find((bot) => bot.projectRole === "planner") ?? bots[0]);
  const resolved =
    planner &&
    resolveProjectBot(
      planner,
      input.resolve,
      input.resolveOwnerBot,
      input.resolveHarnessBot,
    );
  return resolved ? { bot: resolved.bot, resolved, eligible: bots } : null;
}

export async function planWithBots(input: {
  project: Project;
  board: readonly Card[];
  bots: readonly Bot[];
  resolve: ResolveBotModel;
  resolveOwnerBot?: ResolveOwnerBot | undefined;
  resolveHarnessBot?: ResolveOwnerBot | undefined;
  instruction?: string | undefined;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  onEvent?: ((event: PlannerStreamEvent) => void) | undefined;
}) {
  const { project, board, resolve } = input;
  const picked = selectPlannerBot({
    project,
    bots: input.bots,
    resolve,
    resolveOwnerBot: input.resolveOwnerBot,
    resolveHarnessBot: input.resolveHarnessBot,
  });
  if (!picked) return null;
  const workerIds = project.botTeam?.workerBotIds ?? [];
  const filteredWorkers =
    workerIds.length > 0
      ? picked.eligible.filter((bot) => workerIds.includes(bot.id))
      : picked.eligible;
  const rosterBots =
    filteredWorkers.length > 0 ? filteredWorkers : picked.eligible;
  const answer = await runPlanner(
    picked.resolved.model,
    {
      goal: project.goal,
      board,
      roster: botRoster(rosterBots),
      ...(project.workspace.kind
        ? { workspaceKind: project.workspace.kind }
        : {}),
      ...(input.instruction ? { instruction: input.instruction } : {}),
    },
    {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    },
  );
  const bots = picked.eligible;
  return {
    ...answer,
    cards: answer.cards.map((card) => {
      const found = matchBot({
        project,
        card: { ...card, attempts: 0 },
        bots,
        board,
        resolve,
        resolveOwnerBot: input.resolveOwnerBot,
        resolveHarnessBot: input.resolveHarnessBot,
      });
      return found.kind === "matched"
        ? { ...card, assigneeBotId: found.bot.id }
        : card;
    }),
  };
}
