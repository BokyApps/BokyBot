import type { Bot, Card, Project } from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import {
  matchBot,
  type ResolveBotModel,
  type ResolveOwnerBot,
  resolveProjectBot,
} from "./bot-matching.ts";
import { runPlanner } from "./planner.ts";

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
}) {
  const { project, board, resolve } = input;
  const bots = input.bots.filter(
    (bot) =>
      bot.userId === project.userId &&
      resolveProjectBot(
        bot,
        resolve,
        input.resolveOwnerBot,
        input.resolveHarnessBot,
      ),
  );
  const plannerId = project.botTeam?.plannerBotId;
  const planner = plannerId
    ? bots.find((bot) => bot.id === plannerId)
    : (bots.find((bot) => bot.projectRole === "planner") ?? bots[0]);
  const resolved =
    planner &&
    resolveProjectBot(
      planner,
      resolve,
      input.resolveOwnerBot,
      input.resolveHarnessBot,
    );
  if (!resolved) return null;
  const answer = await runPlanner(
    resolved.model,
    {
      goal: project.goal,
      board,
      roster: botRoster(bots),
      ...(input.instruction ? { instruction: input.instruction } : {}),
    },
    {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    },
  );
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
