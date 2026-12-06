/**
 * H-78: what a project needs to run its cards — the card run's dispatch (H-67), the
 * review of a finished card (H-75) and the merge of a reviewed commit (H-72).
 *
 * The tick (H-78) asks for these once per project and hands them to H-76's scheduler:
 * the scheduler starts a Ready card's run, and the tick reviews what comes back. Nothing
 * here decides a transition: the dispatch runs a card, the reviewer reads a diff and
 * answers a fixed shape, and the merge is the only thing that moves `main`.
 */
import type {
  ApprovalId,
  Bot,
  DeviceId,
  DevTeam,
  DevTier,
  ModelRef,
  Project,
  UserId,
} from "@bokybot/protocol";
import {
  CARD_DIFF_MAX,
  type Card,
  type CardId,
  type RunId,
} from "@bokybot/protocol";
import type {
  AgentLoop,
  Authorization,
  CallToAuthorize,
  ResolvedModel,
} from "../agent/loop.ts";
import type { Logger } from "../log.ts";
import type { ToolRouter } from "../nodes/router.ts";
import type { AuditRepo } from "../storage/audit.ts";
import type { BotsRepo } from "../storage/bots.ts";
import type { HubTool } from "../tools/types.ts";
import {
  cardAuthorIdentity,
  matchBot,
  pickReviewerBot,
  type ResolveOwnerBot,
} from "./bot-matching.ts";
import { createCardDispatch } from "./card-dispatch.ts";
import type { CardRunRef } from "./card-run.ts";
import { effectiveTeam, projectBot } from "./card-session.ts";
import { workspaceKind } from "./device-folder.ts";
import { chainAvailable, fallbackChain, type ModelLimits } from "./fallback.ts";
import { cardRef, createReviewer, selectReviewer } from "./review.ts";
import type { ProjectService } from "./service.ts";
import type { MergeOutcome, ProjectRunners, TickReviewer } from "./tick.ts";
import {
  type ProjectRef,
  ProjectWorkspace,
  type SandboxExec,
} from "./workspace.ts";

export interface ProjectRunnersOptions {
  tools?: readonly HubTool[];
  resolveOwnerBot?: ResolveOwnerBot;
  resolveHarnessBot?: ResolveOwnerBot;
  deviceReachable?: () => boolean;
  runModel?: (runId: RunId) => ModelRef | undefined;
  /** The board (H-60). */
  projects: ProjectService;
  /** The Hub owner: the projects are theirs alone in V1. */
  owner: UserId;
  /** The owner's own team, for a project with none of its own (P-12). */
  ownerTeam: () => DevTeam | null;
  /** Resolves a model the owner may use, or null. */
  resolveModel: (ref: ModelRef) => ResolvedModel | null;
  /** The loop a card run runs on (H-67). */
  loop: Pick<AgentLoop, "runCard">;
  /** Runs one pinned sandbox call on the project's device (H-72). */
  exec: SandboxExec;
  /** The device the project's workspace lives on (H-72). */
  deviceId: DeviceId;
  /** The bots the card run's carrier bot comes from. */
  bots: Pick<BotsRepo, "list" | "create">;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  /** The card run's rule (H-67, H-77). */
  authorize: (
    call: CallToAuthorize,
    ref: CardRunRef,
    onAsk: (approvalId: ApprovalId) => void,
  ) => Promise<Authorization>;
  logger: Logger;
  now?: () => number;
  /** H-83's limit tracker, shared across the Hub's projects (one provider, one limit). */
  limits?: ModelLimits;
  /** DF-65: the owner's Projects switch also gates retries within a worker. */
  active?: () => boolean;
}

/**
 * The runners for one project, or null when the project cannot run cards yet (no
 * workspace device, or no `main` to branch from).
 */
export function createProjectRunners(
  project: Project,
  options: ProjectRunnersOptions,
): ProjectRunners | null {
  const { projects, logger } = options;
  if (workspaceKind(project.workspace) === "board") return null;
  const userId = project.userId;
  const ref: ProjectRef = {
    id: project.id,
    ownerId: userId,
    deviceId: options.deviceId,
    // H-73: a device folder's card runs send plain `shell` calls, not sandbox ones.
    kind: workspaceKind(project.workspace),
  };
  const workspace = new ProjectWorkspace({ exec: options.exec });
  // `main` is where a card's branch starts and where a reviewed commit merges into, so
  // without it no card may run (H-72).
  const mainSha = (): string => {
    const sha = projects.repo.getMainSha(userId, project.id);
    if (!sha) throw new Error("project: it has no main commit yet");
    return sha;
  };
  const bot: Bot = projectBot(
    options.bots,
    userId,
    options.now ? options.now() : Date.now(),
  );
  const matchOptions = (card: Card) => ({
    project: projects.repo.getProject(userId, project.id) ?? project,
    card,
    bots: options.bots.list(userId),
    board: projects.repo.listCards(userId, project.id),
    activeCards: new Set(
      projects.repo.listCardRuns(userId, project.id).map((run) => run.cardId),
    ),
    resolve: options.resolveModel,
    resolveOwnerBot: options.resolveOwnerBot,
    ...(options.resolveHarnessBot
      ? { resolveHarnessBot: options.resolveHarnessBot }
      : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const cards = createCardDispatch({
    ...(project.mode === "bots" ? { matchOptions } : {}),
    project: ref,
    projects,
    ownerTeam: options.ownerTeam,
    resolveModel: options.resolveModel,
    bot,
    loop: options.loop,
    workspace,
    mainSha,
    authorize: options.authorize,
    router: options.router,
    audit: options.audit,
    logger,
    ...(options.now ? { now: options.now } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    // H-78: the tick reviews what comes back (below) and merges it; the dispatch must not
    // review it too.
    review: false,
    ...(options.active ? { active: options.active } : {}),
  });

  /** H-83: a card waits while every model in its chain is limited until its reset. */
  const limits = options.limits;
  const isRunnable = limits
    ? (card: {
        readonly tier: DevTier;
        readonly shield?: boolean;
      }): boolean => {
        const team = effectiveTeam(project, options.ownerTeam());
        if (!team) return true;
        const chain = fallbackChain(team, card.tier, {
          shield: card.shield === true,
        });
        return chainAvailable(chain, limits);
      }
    : undefined;

  /** The team's worker tiers, as the reviewer picker wants them (H-75). */
  const workers = (
    Object.entries(project.team?.tiers ?? {}) as [
      DevTier,
      ModelRef | undefined,
    ][]
  )
    .filter((entry): entry is [DevTier, ModelRef] => entry[1] !== undefined)
    .map(([tier, model]) => ({ tier, model: model.model }));

  /** H-75's review of a finished card, on the diff of its work. */
  const review: TickReviewer = async (card) => {
    const author =
      project.mode === "bots"
        ? cardAuthorIdentity({
            card,
            bots: options.bots.list(userId),
            userId,
            runModel: options.runModel,
          })
        : undefined;
    const match =
      project.mode === "bots" && author
        ? pickReviewerBot(matchOptions(card), author)
        : undefined;
    if (match?.kind === "cooldown") return null;
    const choice =
      project.mode === "bots"
        ? undefined
        : selectReviewer({
            authorModel: card.assignee?.model ?? "",
            tags: card.tags,
            workers,
          });
    const matchedReviewer = match?.kind === "matched" ? match : undefined;
    const teamReviewerRef =
      !matchedReviewer && choice?.reviewer
        ? project.team?.tiers[choice.reviewer.tier]
        : undefined;
    const hasReviewer = !!matchedReviewer || !!teamReviewerRef;
    const recordedSha = projects.repo.getMainSha(userId, project.id);
    if (!recordedSha) return null;
    const diff = await workspace.cardDiff({
      project: ref,
      cardId: card.id,
      recordedSha,
    });
    if (!diff.ok || !diff.sha) {
      if (!hasReviewer && project.mode === "bots") {
        projects.ownerReview(
          card,
          "No alternate reviewer is available, and the card diff could not be loaded.",
        );
      }
      return null;
    }
    if (diff.output.length <= CARD_DIFF_MAX)
      projects.repo.setDiff(userId, card.id, diff.output);
    if (!hasReviewer) {
      if (project.mode === "bots") {
        projects.repo.setReview(userId, card.id, {
          sha: diff.sha,
          ref: cardRef(card.id),
        });
        projects.ownerReview(
          card,
          match?.kind === "owner_review"
            ? match.reason
            : "Review and accept this commit yourself.",
        );
      }
      return null;
    }
    const reviewer = createReviewer({
      provider: () =>
        matchedReviewer
          ? matchedReviewer.model
          : options.resolveModel(teamReviewerRef as ModelRef),
    });
    const verdict = await reviewer.review({
      title: card.title,
      description: card.description,
      doneWhen: card.doneWhen,
      diff: diff.output,
      reviewedSha: diff.sha,
      ref: cardRef(card.id),
    });
    if (matchedReviewer)
      projects.repo.setReviewerBot(userId, card.id, matchedReviewer.bot.id);
    if (verdict.passed)
      projects.repo.setReview(userId, card.id, {
        sha: diff.sha,
        ref: cardRef(card.id),
        ...(verdict.doneWhenResult ? { doneWhen: verdict.doneWhenResult } : {}),
      });
    const reviewerRef = matchedReviewer ? matchedReviewer.ref : teamReviewerRef;
    return {
      passed: verdict.passed,
      ...(reviewerRef ? { reviewer: reviewerRef } : {}),
      notes: verdict.notes,
      reviewedSha: diff.sha,
    };
  };

  /** H-72's merge: only the commit the reviewer saw reaches `main`. */
  const merge = async (
    card: Parameters<TickReviewer>[0],
    reviewedSha: string,
  ): Promise<MergeOutcome> => {
    const recordedSha = projects.repo.getMainSha(userId, project.id);
    if (!recordedSha) return "bounced";
    const merged = await workspace.merge({
      project: ref,
      cardId: card.id,
      recordedSha,
      reviewedSha,
    });
    if (merged.error?.code === "main_changed") return "main_changed";
    if (!merged.ok || !merged.sha) return "bounced";
    projects.repo.setMainSha(userId, project.id, merged.sha);
    return "merged";
  };

  projects.registerGitAccept(
    project.id,
    async (card) =>
      !!card.review && (await merge(card, card.review.sha)) === "merged",
  );
  return {
    dispatch: cards.dispatch,
    resume: cards.resume,
    review,
    merge,
    ...(isRunnable ? { isRunnable } : {}),
    ...(project.mode === "bots"
      ? {
          assignmentIssue: (card: Card) => {
            const matched = matchBot(matchOptions(card));
            return matched.kind === "unconfigured" ? matched.reason : undefined;
          },
          isRunnable: ({ id }: { id: string }) => {
            const card = projects.repo.getCard(userId, id as CardId);
            return (
              !!card &&
              options.deviceReachable?.() !== false &&
              card.column === "ready" &&
              !card.held &&
              !card.parked &&
              !card.needsYou &&
              matchBot(matchOptions(card)).kind === "matched"
            );
          },
        }
      : {}),
  };
}
