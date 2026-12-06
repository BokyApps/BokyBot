import { z } from "zod";
import {
  hasControlChars,
  LIMITS,
  modelText,
  modelTextLine,
  noSpoofing,
  Timestamp,
} from "./common.ts";
import { ModelRef } from "./domain.ts";
import {
  ApprovalId,
  BotId,
  CardId,
  CardNoteId,
  ConversationId,
  DeviceId,
  LessonId,
  NeedsYouBatchId,
  ProjectId,
  ProjectProposalId,
  RunId,
  SecretRequestId,
  UserId,
} from "./ids.ts";
import { TimeZone } from "./routines.ts";

/*
 * Project Mode (P-11, PLAN.md §6). The chat bot proposes a project, the owner starts it,
 * a dev team of models or a team of bots plans it as cards on a board and works through them.
 *
 * Every method that steers a project is client-role only (INV-03) and none is a bot tool
 * (INV-08): a tool name is snake_case (`ToolName`), so `project.create` can't be one. In V1
 * all of them are the Hub owner's (H-60).
 *
 * Titles, descriptions, done-when lines, notes and the proposed goal are model output
 * (INV-15): untrusted, rendered as text, length-capped (INV-23), and refused with any
 * control or format (`Cf`) character, newlines included. A writer flattens line breaks
 * before sending.
 */

/** Longest goal: what the project is for, not its spec (the planner writes that). */
export const PROJECT_GOAL_MAX = 2000;
/** Longest card description, done-when line, review notes and note text. */
export const CARD_TEXT_MAX = 4000;
/**
 * Longest card diff the contract carries (H-72/H-75): the card's work as a unified diff.
 * A diff is source code, not prose, so it keeps its newlines, tabs and carriage returns.
 */
export const CARD_DIFF_MAX = 16_000;
/**
 * Longest card deliverable output in board mode (or handoff summary): allows newlines and
 * tabs like markdown prose, while refusing all other control, bidi and invisible characters.
 */
export const CARD_OUTPUT_MAX = 16_000;
/** Short single-line output preview carried on `project.get` / `card.updated` to stay under frameBytes. */
export const CARD_OUTPUT_PREVIEW_MAX = 280;
/** Most bots explicitly listed on one project's bot team. */
export const PROJECT_BOT_TEAM_MAX = 32;
/** Most persisted notes returned in one `card.notes` page. */
export const CARD_NOTES_PAGE_MAX = 50;
/** Most cards one board holds: `project.get` returns the whole board. */
export const PROJECT_CARDS_MAX = 200;
/** Most dependencies one card names. */
export const CARD_DEPS_MAX = 32;
/** Longest `card.answer`: a short decision, not a document. */
export const CARD_ANSWER_MAX = 1000;
/** Longest lesson field: enough for one incident, not a report (H-90). */
export const LESSON_TEXT_MAX = 2000;

/**
 * Checks whether a multiline string contains disallowed control characters (anything C0/C1,
 * DEL, U+2028/U+2029 except `\n` and `\t`).
 */
export function hasDisallowedMultilineControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x09 || c === 0x0a) continue;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) {
      return true;
    }
  }
  return false;
}

/**
 * Multiline deliverable output from a worker bot: allows `\n` and `\t`, refuses every other
 * control character and every bidi/invisible spoofing character (INV-15, INV-23).
 */
export const CardOutput = z
  .string()
  .max(CARD_OUTPUT_MAX)
  .refine(
    (s) => !hasDisallowedMultilineControlChars(s),
    "output: no disallowed control characters",
  )
  .refine(noSpoofing, "output: no invisible or bidi characters");
export type CardOutput = z.infer<typeof CardOutput>;

export const ProjectMode = z.enum(["devteam", "bots"]);
export type ProjectMode = z.infer<typeof ProjectMode>;

/**
 * Collaborative bot team on a project: a Lead Bot, a Planning Bot, and the Worker Bot roster.
 * When `workerBotIds` is empty, the owner's eligible API-brain bots are considered.
 */
export const ProjectBotTeam = z.object({
  leadBotId: BotId.optional(),
  plannerBotId: BotId.optional(),
  workerBotIds: z.array(BotId).max(PROJECT_BOT_TEAM_MAX).default([]),
  autoMatch: z.boolean().default(true),
  peerReview: z.boolean().optional(),
});
export type ProjectBotTeam = z.infer<typeof ProjectBotTeam>;

export const ProjectGoal = modelTextLine(PROJECT_GOAL_MAX);

/**
 * A worker tier a card is routed to (H-71). The orchestrator is not a tier: it routes and
 * plans but doesn't write code.
 */
export const DevTier = z.enum(["trivial", "low", "medium", "high"]);
export type DevTier = z.infer<typeof DevTier>;

/**
 * Most fallback models one tier holds (H-83): the tier's own model first, then these,
 * in order. Longer than the team's tiers (≤4) would serve only to hide which model works.
 */
export const TEAM_FALLBACKS_MAX = 3;

const TierFallbacks = z.array(ModelRef).max(TEAM_FALLBACKS_MAX);

/**
 * Per-tier ordered fallback lists (H-83), set by the owner. Absent for a tier: it falls
 * back to the next tier down by default. An empty list: that tier has no fallback at
 * all. Tried in order after the tier's own model; a model already limited (429) is
 * skipped, and a 🛡 card never uses its tier's list.
 */
export const DevTeamFallbacks = z.object({
  high: TierFallbacks.optional(),
  medium: TierFallbacks.optional(),
  low: TierFallbacks.optional(),
  trivial: TierFallbacks.optional(),
});
export type DevTeamFallbacks = z.infer<typeof DevTeamFallbacks>;

/**
 * The owner's dev team (H-69): three or four worker tiers, each a provider and model the
 * owner can use, plus the orchestrator. The Hub refuses a team whose workers use fewer
 * than two distinct models, since review needs a different one (H-75).
 */
export const DevTeam = z.object({
  tiers: z.object({
    high: ModelRef,
    medium: ModelRef,
    low: ModelRef,
    trivial: ModelRef.optional(),
  }),
  orchestrator: ModelRef,
  fallbacks: DevTeamFallbacks.optional(),
});
export type DevTeam = z.infer<typeof DevTeam>;

/**
 * `project.setTeam`'s team (P-12): a `DevTeam` whose model names are also plain text — the
 * tiers and the fallbacks (H-83) both. A provider that hasn't been tested yet takes any
 * model name (H-16), so the name is checked here: one with a control, bidi or zero-width
 * character never reaches the Hub. (`ModelRef` itself is unchanged, so no stored team
 * stops parsing.)
 *
 * `devTeam.set` takes a plain `DevTeam` (adding the rule to the shared schema would change
 * an existing contract), so `checkTeam`, which both paths run, applies the same plain-name
 * rule there — and the usability rule on top of it.
 */
export const ProjectTeam = DevTeam.refine(
  (t) =>
    [
      ...Object.values(t.tiers),
      t.orchestrator,
      ...(t.fallbacks === undefined
        ? []
        : (Object.values(t.fallbacks).flat() as (ModelRef | undefined)[])),
    ].every((r) => !r || (!hasControlChars(r.model) && noSpoofing(r.model))),
  "model: no control, bidi or invisible characters",
);

/**
 * The model turns a project's runs spent, per worker tier (H-91). A tier that ran
 * nothing reads zero: every key is always present, so a reader never guesses. The
 * object is strict, so an unknown tier name is refused rather than dropped. Absent on
 * a `Project`: nothing was tracked yet.
 */
export const ProjectTurnsByTier = z.strictObject({
  trivial: z.number().int().min(0),
  low: z.number().int().min(0),
  medium: z.number().int().min(0),
  high: z.number().int().min(0),
});
export type ProjectTurnsByTier = z.infer<typeof ProjectTurnsByTier>;

/**
 * Stop conditions, not bills (H-76). Running out of the run budget, or reaching
 * `tokenCap`, pauses the project with a note. `tokenCap` absent: no token cap (Sarel
 * 2026-10-13).
 */
export const ProjectLimits = z.object({
  /** Card runs at once. */
  concurrency: z.number().int().min(1).max(16),
  /** Model turns across all of the project's runs. */
  maxTurns: z.number().int().min(1).max(1_000_000),
  /** Card attempts across the project. */
  maxAttempts: z.number().int().min(1).max(10_000),
  tokenCap: z.number().int().positive().max(1_000_000_000_000).optional(),
});
export type ProjectLimits = z.infer<typeof ProjectLimits>;

/**
 * H-89: where a project's artifacts live on the Hub host: the worktrees its card runs
 * use, the caches they fill and the build outputs they leave. The janitor cleans these
 * roots and nothing else.
 *
 * The paths are the owner's own declaration, so the Hub checks them (an absolute path
 * with no `..`) before it saves them; the schema only keeps them short and printable.
 */
export const ArtifactRoots = z.object({
  /** Directories holding one git worktree per card. */
  worktrees: z.array(z.string().min(1).max(1024)).max(16).default([]),
  /** Directories whose entries older than the janitor's age are removed. */
  caches: z.array(z.string().min(1).max(1024)).max(16).default([]),
  /** The same, for build outputs. */
  builds: z.array(z.string().min(1).max(1024)).max(16).default([]),
});
export type ArtifactRoots = z.infer<typeof ArtifactRoots>;

/** Where the project's workspace lives (H-72, H-73, or workspace-free Bot Board). */
export const ProjectWorkspace = z.object({
  /**
   * The device the workspace lives on: the owner's own device whose *sandbox* runs it
   * (H-72), or — with `kind: "device-folder"` — the device that holds the folder (H-73).
   * Absent: the Hub's own host (or no device for `kind: "board"`).
   */
  deviceId: DeviceId.optional(),
  /**
   * Where the workspace lives: H-72's sandbox (the default), H-73's plain folder on the
   * device, or `board` (workspace-free collaborative Kanban producing structured card
   * deliverables with no Docker or git repo required).
   */
  kind: z.enum(["sandbox", "device-folder", "board"]).optional(),
  /** H-89: the artifact roots the janitor cleans. Absent: the Hub's own defaults. */
  roots: ArtifactRoots.optional(),
});
export type ProjectWorkspace = z.infer<typeof ProjectWorkspace>;

/**
 * `planning` until the plan is written, `awaiting_approval` until the owner approves it
 * (H-74), then `running` until `paused` (by the owner or a limit), `stopped` or
 * `complete` (every card Complete).
 */
export const ProjectStatus = z.enum([
  "planning",
  "awaiting_approval",
  "running",
  "paused",
  "stopped",
  "complete",
]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/**
 * H-79's watchdog thresholds, per project. Any field left out keeps the default Sarel
 * approved (no-progress 60 min, idle 10 min, stuck 15 min). Milliseconds, positive.
 */
export const WatchdogThresholds = z.object({
  noProgressMs: z
    .number()
    .int()
    .positive()
    .max(7 * 24 * 60 * 60_000)
    .optional(),
  idleMs: z
    .number()
    .int()
    .positive()
    .max(7 * 24 * 60 * 60_000)
    .optional(),
  stuckMs: z
    .number()
    .int()
    .positive()
    .max(7 * 24 * 60 * 60_000)
    .optional(),
});
export type WatchdogThresholds = z.infer<typeof WatchdogThresholds>;

const LocalTime = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);

/**
 * H-84: a daily window in the settings' timezone, `start` inclusive and `end` exclusive;
 * `end` before `start` crosses midnight. Inside it runs continue but no report is sent.
 */
export const QuietHours = z
  .object({ start: LocalTime, end: LocalTime })
  .refine((q) => q.start !== q.end, "quietHours: start and end must differ");
export type QuietHours = z.infer<typeof QuietHours>;

/** H-82: interval 0 disables periodic updates; urgent news and digests still arrive. */
export const ProjectUpdateSettings = z.object({
  intervalMs: z
    .number()
    .int()
    .min(0)
    .max(7 * 24 * 60 * 60_000),
  digestTime: LocalTime,
  timezone: TimeZone,
  quietHours: QuietHours.optional(),
});
export type ProjectUpdateSettings = z.infer<typeof ProjectUpdateSettings>;

export const ProjectUpdateNote = z.object({
  kind: z.enum(["progress", "urgent", "digest"]),
  createdAt: Timestamp,
  text: modelTextLine(CARD_TEXT_MAX),
  counts: z.object({
    blocked: z.number().int().nonnegative(),
    ready: z.number().int().nonnegative(),
    in_progress: z.number().int().nonnegative(),
    for_review: z.number().int().nonnegative(),
    complete: z.number().int().nonnegative(),
  }),
  moved: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  waitingOnYou: z.number().int().nonnegative(),
  limits: z.number().int().nonnegative(),
  stuck: z
    .array(
      z.object({
        cardId: CardId,
        reason: z.enum([
          "no-progress",
          "idle",
          "stuck",
          "zero-result",
          "limit",
        ]),
      }),
    )
    .max(PROJECT_CARDS_MAX),
});
export type ProjectUpdateNote = z.infer<typeof ProjectUpdateNote>;

export const Project = z.object({
  id: ProjectId,
  /** The owner: the only user whose calls touch it, and who gets its events (INV-04). */
  userId: UserId,
  /** Model text when a bot proposed it: render as text. */
  goal: ProjectGoal,
  status: ProjectStatus,
  /**
   * Execution mode: absent or `"devteam"` uses tier-based `DevTeam`; `"bots"` uses
   * `botTeam` (Planning Bot, Project Lead Bot, and suitability-matched Worker Bots).
   */
  mode: ProjectMode.optional(),
  /**
   * The DevTeam when the project started; `devTeam.set` changes later ones, and
   * `project.setTeam` overrides this one's (P-12). Optional for `"bots"` mode projects.
   */
  team: DevTeam.optional(),
  /** Collaborative Bot Team configuration for `"bots"` mode projects. */
  botTeam: ProjectBotTeam.optional(),
  /** Active or most recent planning run, so Live Room streams the Planning Bot's live thoughts. */
  planRunId: RunId.optional(),
  limits: ProjectLimits,
  workspace: ProjectWorkspace,
  /**
   * The project's model turns per worker tier (H-91), counted by H-76's scheduler as
   * each card run settles. A tier that ran nothing reads zero; absent until tracked.
   */
  turnsByTier: ProjectTurnsByTier.optional(),
  /** Routing calls are separate from worker tiers (H-91). */
  orchestratorTurns: z.number().int().min(0).optional(),
  /** H-79's watchdog thresholds; absent keeps the defaults. */
  watchdog: WatchdogThresholds.optional(),
  updates: ProjectUpdateSettings.optional(),
  /** H-84: the owner's quiet hours in the project's local time; absent: none. */
  quietHours: QuietHours.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Project = z.infer<typeof Project>;

/** The board's five columns (H-60). */
export const CardColumn = z.enum([
  "blocked",
  "ready",
  "in_progress",
  "for_review",
  "complete",
]);
export type CardColumn = z.infer<typeof CardColumn>;

/** A lowercase slug (`security`, `ui`): nothing a model can dress up as something else. */
export const CardTag = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

/**
 * What a "needs you" card waits for (H-77), each on its own path: a short decision
 * (`card.answer`), a secret (P-08's secure input card, the run gets a handle, INV-07),
 * or a tool-call approval (`approval.respond`, bound to its `argsHash`). H-81 adds a
 * planning pass's clarifying question, answered like a decision: `recommended` is the
 * model's suggested answer, shown as text and never obeyed (INV-15), and `batchId`
 * groups the questions one pass asked.
 */
export const NeedsYou = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("decision"),
    question: modelTextLine(CARD_TEXT_MAX),
  }),
  z.object({ kind: z.literal("secret"), requestId: SecretRequestId }),
  z.object({ kind: z.literal("approval"), approvalId: ApprovalId }),
  z.object({
    kind: z.literal("question"),
    question: modelTextLine(CARD_TEXT_MAX),
    recommended: modelTextLine(CARD_TEXT_MAX).optional(),
    batchId: NeedsYouBatchId,
  }),
]);
export type NeedsYou = z.infer<typeof NeedsYou>;

/**
 * The order the owner's asks are shown in (H-81): security first (a key or account a run is
 * blocked on), then an approval, then a decision, then a clarifying question.
 */
export const NEEDS_YOU_ORDER = [
  "secret",
  "approval",
  "decision",
  "question",
] as const satisfies readonly NeedsYou["kind"][];

/**
 * The cards waiting on the owner, in {@link NEEDS_YOU_ORDER}. Stable: cards of one kind keep
 * the board's order, so a batch stays together.
 */
export function needsYouQueue(cards: readonly Card[]): Card[] {
  const rank = (card: Card) =>
    NEEDS_YOU_ORDER.indexOf(card.needsYou?.kind ?? "question");
  return cards
    .filter((card) => card.needsYou !== undefined)
    .sort((a, b) => rank(a) - rank(b));
}

/** What a planner, a model or the owner writes on a card (TASKS.md's shape). */
export const CardFields = z.object({
  title: modelTextLine(LIMITS.name),
  description: modelText(CARD_TEXT_MAX),
  doneWhen: modelTextLine(CARD_TEXT_MAX),
  deps: z.array(CardId).max(CARD_DEPS_MAX),
  tier: DevTier,
  tags: z.array(CardTag).max(16),
});
export type CardFields = z.infer<typeof CardFields>;

/**
 * What a card's review is about (H-75). `sha` and `ref` are the Hub's own: the commit the
 * reviewer saw and the card's ref in `main.git`. Only that commit merges (H-72). `doneWhen`
 * is the reviewer's own line on how the card's done-when now holds: model text, and only
 * there after a review passed.
 */
export const CardReview = z.object({
  /** The commit the reviewer saw: a full SHA-1 or SHA-256 id. */
  sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  /** The card's ref in `main.git` (`refs/cards/<card id>`). */
  ref: z.string().min(1).max(200),
  /** How the card's done-when now holds, in the reviewer's own words. */
  doneWhen: modelTextLine(CARD_TEXT_MAX).optional(),
});
export type CardReview = z.infer<typeof CardReview>;

/** Board-mode review attestation bound to the exact SHA-256 digest of `Card.output`. */
export const CardBoardReview = z.object({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  doneWhen: modelTextLine(CARD_TEXT_MAX).optional(),
});
export type CardBoardReview = z.infer<typeof CardBoardReview>;

export const Card = CardFields.extend({
  id: CardId,
  projectId: ProjectId,
  /** The project's owner, so the event log can check whose card it carries (INV-05). */
  userId: UserId,
  column: CardColumn,
  /** The model working on it or reviewing it, if any. */
  assignee: ModelRef.optional(),
  /** The Bot currently assigned to work on this card (Bot Kanban mode). */
  assigneeBotId: BotId.optional(),
  /** Owner-pinned bot preference (kept distinct from active assigneeBotId). */
  pinnedBotId: BotId.optional(),
  /** Planning Bot's recommended bot hint for this chunk. */
  preferredBotId: BotId.optional(),
  /** Immutable bot that produced the latest submitted work (for non-self-review & history). */
  authorBotId: BotId.optional(),
  /** Bot that reviewed or is reviewing this card. */
  reviewerBotId: BotId.optional(),
  /** Owner explicitly parked this card in Blocked; tick/freeDependents will not auto-ready it. */
  parked: z.literal(true).optional(),
  /** The card's current or latest run; its trace streams as ordinary run events. */
  runId: RunId.optional(),
  attempts: z.number().int().nonnegative(),
  /** The latest reviewer's notes. Model text: render as text. */
  reviewNotes: modelText(CARD_TEXT_MAX).optional(),
  /** What the card's review was about, and what it found (H-75). */
  review: CardReview.optional(),
  /** Board-mode review attestation bound to `outputDigest`. */
  boardReview: CardBoardReview.optional(),
  /** Short single-line deliverable preview carried on board summaries (`project.get`/`card.updated`). */
  outputPreview: modelText(CARD_OUTPUT_PREVIEW_MAX).optional(),
  /** Full deliverable text returned by `card.get` (omitted from `project.get` to stay under frameBytes). */
  output: CardOutput.optional(),
  /** SHA-256 hex digest of `output`, binding review & acceptance to the exact deliverable. */
  outputDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Parent card id when this card was created by splitting a larger card. */
  parentCardId: CardId.optional(),
  /**
   * The card's work as a unified diff, when the Hub has one (H-72/H-75). Untrusted text:
   * it is source code, so it keeps its newlines, tabs and carriage returns instead of the
   * rules prose follows, and a reader shows its hidden characters as escapes (INV-21).
   * Absent until a run's work is reviewed; a diff that does not fit is left out rather
   * than cut, since half a diff is not a diff.
   */
  diff: z.string().max(CARD_DIFF_MAX).optional(),
  needsYou: NeedsYou.optional(),
  /**
   * A card a planner or a model wrote, waiting for the owner's `project.approvePlan` (H-74).
   * Its `column` reads `blocked`, but nothing moves or runs it until the approval places it
   * in Blocked or Ready. Absent: on the board.
   */
  held: z.literal(true).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Card = z.infer<typeof Card>;

/** Structured export of a workspace-free Bot Board project's deliverables. */
export const ProjectBoardExport = z.object({
  kind: z.literal("board"),
  projectId: ProjectId,
  goal: ProjectGoal,
  exportedAt: Timestamp,
  completedCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  cards: z
    .array(
      z.object({
        id: CardId,
        title: modelTextLine(LIMITS.name),
        column: CardColumn,
        assigneeBotId: BotId.optional(),
        doneWhen: modelTextLine(CARD_TEXT_MAX),
        output: CardOutput.optional(),
        outputDigest: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      }),
    )
    .max(PROJECT_CARDS_MAX),
});
export type ProjectBoardExport = z.infer<typeof ProjectBoardExport>;

/** An orchestrator's, planner's, lead's, reviewer's or owner's decision or room note, with its reason. */
export const CardNote = z.object({
  id: CardNoteId,
  projectId: ProjectId,
  cardId: CardId.optional(),
  userId: UserId,
  author: z.enum(["orchestrator", "reviewer", "owner", "planner", "lead"]),
  /** The bot that wrote it, when authored by a bot. */
  botId: BotId.optional(),
  /** The model that wrote it: the owner's own answer has none (H-80). */
  model: ModelRef.optional(),
  /** Model text: render as text. */
  text: modelTextLine(CARD_TEXT_MAX),
  reason: modelTextLine(CARD_TEXT_MAX),
  createdAt: Timestamp,
});
export type CardNote = z.infer<typeof CardNote>;

/**
 * The Start project card (H-68): the goal the chat bot understood. Nothing exists or runs
 * until the owner taps Start, which sends `project.create` from their own session.
 */
export const ProjectProposal = z.object({
  id: ProjectProposalId,
  userId: UserId,
  conversationId: ConversationId,
  /** The run whose `project_propose` call made it. Absent for `/project <goal>`. */
  runId: RunId.optional(),
  /** Model text: render as text. */
  goal: ProjectGoal,
  createdAt: Timestamp,
});
export type ProjectProposal = z.infer<typeof ProjectProposal>;

/**
 * H-90: a lesson an incident taught, tied to the rule or card that stops it happening
 * again. A watchdog incident that resolves writes one; the owner may add one by hand.
 * `guardRule` and `guardCardId` are both optional on the schema because an imported or
 * draft lesson may not have one yet — `lesson.close` refuses to close it until it does.
 */
export const LessonStatus = z.enum(["open", "closed"]);
export type LessonStatus = z.infer<typeof LessonStatus>;

export const Lesson = z.object({
  id: LessonId,
  userId: UserId,
  /** The project the incident happened in; absent for an owner-wide lesson. */
  projectId: ProjectId.optional(),
  /** What happened, in plain words. */
  whatHappened: modelTextLine(LESSON_TEXT_MAX),
  /** Why it happened, not what the symptom looked like. */
  rootCause: modelTextLine(LESSON_TEXT_MAX),
  /** The change that makes the class of incident impossible or bounded. */
  structuralFix: modelTextLine(LESSON_TEXT_MAX),
  /** The rule (a task or guard id) that enforces the fix, when there is one. */
  guardRule: modelTextLine(LESSON_TEXT_MAX).optional(),
  /** Or the card that carries it. */
  guardCardId: CardId.optional(),
  status: LessonStatus,
  createdAt: Timestamp,
  closedAt: Timestamp.optional(),
});
export type Lesson = z.infer<typeof Lesson>;
