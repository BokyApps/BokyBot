import type { Bot, Card, ModelRef, Project, RunId } from "@bokybot/protocol";
import { harnessOf } from "../agent/harness/helpers.ts";
import type { ResolvedModel } from "../agent/loop.ts";
import type { ModelLimits } from "./fallback.ts";

export type ResolveBotModel = (ref: ModelRef) => ResolvedModel | null;

export type ResolveOwnerBot = (bot: Bot) => ResolvedModel | null;

export type BotBrainIdentity =
  | { kind: "api"; ref: ModelRef }
  | { kind: "harness"; runtimeId: string; model: string };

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

export function resolveProjectBot(
  bot: Bot,
  resolve: ResolveBotModel,
  resolveOwnerBot?: ResolveOwnerBot,
  resolveHarnessBot?: ResolveOwnerBot,
):
  | {
      brainKind: "api";
      bot: Bot;
      model: ResolvedModel;
      ref: ModelRef;
      identity: BotBrainIdentity;
    }
  | {
      brainKind: "harness";
      bot: Bot;
      model: ResolvedModel;
      ref: null;
      identity: BotBrainIdentity;
    }
  | null {
  if (bot.archivedAt !== undefined) return null;
  const api = resolveApiBot(bot, resolve, resolveOwnerBot);
  if (api) {
    return {
      brainKind: "api",
      bot: api.bot,
      model: api.model,
      ref: api.ref,
      identity: { kind: "api", ref: api.ref },
    };
  }
  const harness = harnessOf(bot);
  if (!harness || !resolveHarnessBot) return null;
  const model = resolveHarnessBot(bot);
  if (!model) return null;
  return {
    brainKind: "harness",
    bot,
    model,
    ref: null,
    identity: {
      kind: "harness",
      runtimeId: harness.runtimeId,
      model: harness.model ?? "",
    },
  };
}

export function cardAuthorIdentity(input: {
  card: Pick<Card, "runId" | "assignee" | "authorBotId">;
  bots: readonly Bot[];
  userId: Bot["userId"];
  runModel?: ((runId: RunId) => ModelRef | undefined) | undefined;
}): BotBrainIdentity | undefined {
  const ref =
    (input.card.runId && input.runModel?.(input.card.runId)) ??
    input.card.assignee;
  if (ref) return { kind: "api", ref };
  if (input.card.authorBotId) {
    const authorBot = input.bots.find(
      (b) => b.id === input.card.authorBotId && b.userId === input.userId,
    );
    const harness = authorBot && harnessOf(authorBot);
    if (harness) {
      return {
        kind: "harness",
        runtimeId: harness.runtimeId,
        model: harness.model ?? "",
      };
    }
    const apiRef =
      authorBot?.brain?.kind === "api" &&
      authorBot.brain.providerId &&
      authorBot.brain.model
        ? {
            providerId: authorBot.brain.providerId,
            model: authorBot.brain.model,
          }
        : authorBot?.model;
    if (apiRef) return { kind: "api", ref: apiRef };
  }
  return undefined;
}

type Candidate = NonNullable<ReturnType<typeof resolveProjectBot>>;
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
  resolveHarnessBot?: ResolveOwnerBot | undefined;
  limits?: ModelLimits;
}

const words = (value: string) =>
  new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
const sameModel = (a: ModelRef, b: ModelRef) =>
  a.providerId === b.providerId && a.model === b.model;
const sameIdentity = (a: BotBrainIdentity, b: BotBrainIdentity): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "api" && b.kind === "api") return sameModel(a.ref, b.ref);
  if (a.kind === "harness" && b.kind === "harness")
    return a.runtimeId === b.runtimeId && a.model === b.model;
  return false;
};

function rank(options: MatchOptions, author?: ModelRef | BotBrainIdentity) {
  const { project, card, board, bots, resolve, limits } = options;
  const roster = project.botTeam?.workerBotIds ?? [];
  const pin = author ? undefined : card.pinnedBotId;
  const authorIdentity: BotBrainIdentity | undefined = author
    ? "kind" in author
      ? author
      : { kind: "api", ref: author }
    : undefined;
  const candidates = bots.flatMap((bot) => {
    if (
      bot.userId !== project.userId ||
      (project.workspace.kind !== "board" &&
        project.workspace.deviceId &&
        bot.allowedDevices !== "all" &&
        !bot.allowedDevices.includes(project.workspace.deviceId)) ||
      (roster.length && !roster.includes(bot.id)) ||
      (pin && pin !== bot.id) ||
      (!authorIdentity &&
        project.botTeam?.autoMatch === false &&
        !pin &&
        card.assigneeBotId !== bot.id)
    )
      return [];
    const candidate = resolveProjectBot(
      bot,
      resolve,
      options.resolveOwnerBot,
      options.resolveHarnessBot,
    );
    if (
      !candidate ||
      (authorIdentity && sameIdentity(authorIdentity, candidate.identity))
    )
      return [];
    return [candidate];
  });
  const task = words(`${card.title} ${card.description}`);
  const isBusy = (bot: Bot) =>
    board.some(
      (other) =>
        other.id !== card.id &&
        (options.activeCards?.has(other.id) ??
          other.column === "in_progress") &&
        other.assigneeBotId === bot.id &&
        other.runId,
    );
  const eligible = candidates.filter(
    ({ bot, ref }) => (!ref || !limits?.isLimited(ref)) && !isBusy(bot),
  );
  const preferredBusy =
    !authorIdentity &&
    !pin &&
    card.attempts === 0 &&
    card.preferredBotId !== undefined &&
    candidates.some(
      ({ bot, ref }) =>
        bot.id === card.preferredBotId &&
        (!ref || !limits?.isLimited(ref)) &&
        isBusy(bot),
    );
  return {
    configured: candidates.length > 0,
    preferredBusy,
    eligible: eligible
      .map((candidate) => {
        const { bot } = candidate;
        const tags = card.tags.filter((tag) =>
          bot.specialties?.includes(tag),
        ).length;
        const role =
          bot.projectRole === (authorIdentity ? "reviewer" : "worker") ? 8 : 0;
        const preferred =
          card.preferredBotId === bot.id || card.assigneeBotId === bot.id
            ? 24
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
  const { configured, preferredBusy, eligible } = rank(options);
  if (preferredBusy) {
    return {
      kind: "cooldown",
      reason: "Preferred worker bot is busy on another card",
    } as const;
  }
  const best = eligible[0];
  if (best) return { kind: "matched", ...best } as const;
  return configured
    ? ({
        kind: "cooldown",
        reason: "Eligible bots are busy or rate limited",
      } as const)
    : ({
        kind: "unconfigured",
        reason: "No eligible bot is configured for this card",
      } as const);
}

export function pickReviewerBot(
  options: MatchOptions,
  author: ModelRef | BotBrainIdentity,
) {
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
  candidate: Candidate | NonNullable<ReturnType<typeof resolveApiBot>>,
  resolve: ResolveBotModel,
  limits?: ModelLimits,
): ResolvedModel {
  if (!candidate.ref) return candidate.model;
  const candidateRef = candidate.ref;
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
  const primary = track(candidate.model, candidateRef);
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
