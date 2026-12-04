import type { Bot, Card, ModelRef, Project } from "@bokybot/protocol";
import type { ResolvedModel } from "../agent/loop.ts";
import type { ModelLimits } from "./fallback.ts";

export type ResolveBotModel = (ref: ModelRef) => ResolvedModel | null;

export type ResolveOwnerBot = (bot: Bot) => ResolvedModel | null;

export function resolveApiBot(
  bot: Bot,
  resolve: ResolveBotModel,
  resolveOwnerBot?: ResolveOwnerBot,
) {
  if (bot.archivedAt !== undefined || (bot.brain && bot.brain.kind !== "api"))
    return null;
  const providerId = bot.brain?.providerId ?? bot.model?.providerId;
  const configuredModel = bot.brain?.model ?? bot.model?.model;
  const model =
    bot.modelPresetId && resolveOwnerBot
      ? resolveOwnerBot(bot)
      : providerId && configuredModel
        ? resolve({ providerId, model: configuredModel })
        : null;
  const resolvedProvider =
    model?.providerId ?? (!bot.modelPresetId ? providerId : undefined);
  if (!model || !resolvedProvider) return null;
  return {
    bot,
    model,
    ref: { providerId: resolvedProvider, model: model.model },
  };
}

type Candidate = NonNullable<ReturnType<typeof resolveApiBot>>;
type MatchCard = Pick<
  Card,
  | "id"
  | "title"
  | "description"
  | "tags"
  | "pinnedBotId"
  | "preferredBotId"
  | "assigneeBotId"
  | "attempts"
  | "authorBotId"
>;
export interface MatchOptions {
  project: Project;
  card: MatchCard;
  bots: readonly Bot[];
  board: readonly Card[];
  activeCards?: ReadonlySet<Card["id"]>;
  resolve: ResolveBotModel;
  resolveOwnerBot?: ResolveOwnerBot | undefined;
  limits?: ModelLimits;
}

const words = (value: string) =>
  new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
const sameModel = (a: ModelRef, b: ModelRef) =>
  a.providerId === b.providerId && a.model === b.model;

function rank(options: MatchOptions, author?: ModelRef) {
  const { project, card, board, bots, resolve, limits } = options;
  const roster = project.botTeam?.workerBotIds ?? [];
  const pin = author ? undefined : card.pinnedBotId;
  const candidates = bots.flatMap((bot) => {
    if (
      bot.userId !== project.userId ||
      (project.workspace.kind !== "board" &&
        project.workspace.deviceId &&
        bot.allowedDevices !== "all" &&
        !bot.allowedDevices.includes(project.workspace.deviceId)) ||
      (roster.length && !roster.includes(bot.id)) ||
      (pin && pin !== bot.id) ||
      (!author &&
        project.botTeam?.autoMatch === false &&
        !pin &&
        card.assigneeBotId !== bot.id)
    )
      return [];
    const candidate = resolveApiBot(bot, resolve, options.resolveOwnerBot);
    if (!candidate || (author && sameModel(author, candidate.ref))) return [];
    return [candidate];
  });
  const task = words(`${card.title} ${card.description}`);
  const eligible = candidates.filter(
    ({ bot, ref }) =>
      !limits?.isLimited(ref) &&
      !board.some(
        (other) =>
          other.id !== card.id &&
          (options.activeCards?.has(other.id) ??
            other.column === "in_progress") &&
          other.assigneeBotId === bot.id &&
          other.runId,
      ),
  );
  return {
    configured: candidates.length > 0,
    eligible: eligible
      .map((candidate) => {
        const { bot } = candidate;
        const tags = card.tags.filter((tag) =>
          bot.specialties?.includes(tag),
        ).length;
        const role =
          bot.projectRole === (author ? "reviewer" : "worker") ? 8 : 0;
        const preferred =
          card.preferredBotId === bot.id || card.assigneeBotId === bot.id
            ? 6
            : 0;
        const keywords = [...words(bot.description ?? "")].filter((word) =>
          task.has(word),
        ).length;
        const load = board.filter(
          (other) => other.id !== card.id && other.authorBotId === bot.id,
        ).length;
        const retry =
          !pin && card.attempts > 0 && card.authorBotId === bot.id ? 20 : 0;
        const score =
          tags * 12 +
          role +
          preferred +
          Math.min(keywords, 8) -
          Math.min(load, 8) -
          retry;
        return {
          ...candidate,
          score,
          reason: pin
            ? "Owner-pinned bot"
            : `Suitability score ${score} with ${tags} matching specialties, ${keywords} matching keywords and ${load} prior assignments`,
        };
      })
      .sort((a, b) => b.score - a.score || (a.bot.id < b.bot.id ? -1 : 1)),
  };
}

export function matchBot(options: MatchOptions) {
  const { configured, eligible } = rank(options);
  const best = eligible[0];
  if (best) return { kind: "matched", ...best } as const;
  return configured
    ? ({
        kind: "cooldown",
        reason: "Eligible bots are busy or rate limited",
      } as const)
    : ({
        kind: "unconfigured",
        reason: "No eligible API bot is configured for this card",
      } as const);
}

export function pickReviewerBot(options: MatchOptions, author: ModelRef) {
  const { configured, eligible } = rank(options, author);
  const best: (Candidate & { reason: string }) | undefined = eligible[0];
  if (best) return { kind: "matched", ...best } as const;
  return configured
    ? ({ kind: "cooldown" } as const)
    : ({
        kind: "owner_review",
        reason:
          "No eligible reviewer uses a different model. Review and accept this card yourself.",
      } as const);
}

/** Workers may fail over only to their configured API backup. Reviewers use one model. */
export function workerModel(
  candidate: Candidate,
  resolve: ResolveBotModel,
  limits?: ModelLimits,
): ResolvedModel {
  const track = (model: ResolvedModel, ref: ModelRef): ResolvedModel => {
    const { fallbacks: _fallbacks, ...base } = model;
    return {
      ...base,
      providerId: ref.providerId,
      llm: {
        async *stream(request) {
          for await (const event of model.llm.stream(request)) {
            if (event.type === "error" && event.code === "rate_limited")
              limits?.markLimited(ref);
            yield event;
          }
        },
      },
    };
  };
  const primary = track(candidate.model, candidate.ref);
  const backup = candidate.bot.backupBrain;
  if (backup?.kind !== "api" || !backup.providerId || !backup.model)
    return primary;
  const ref = { providerId: backup.providerId, model: backup.model };
  return {
    ...primary,
    fallbacks: () => {
      const model = limits?.isLimited(ref) ? null : resolve(ref);
      return model
        ? [
            track(model, {
              providerId: model.providerId ?? ref.providerId,
              model: model.model,
            }),
          ]
        : [];
    },
  };
}
