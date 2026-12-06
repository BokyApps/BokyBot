/**
 * Bot-collaborative Kanban's view model: pure helpers the Bot Board pieces (`KanbanBoard`,
 * `CardDetail`, `ProjectBotTeamPanel`, `CreateProjectDialog`) share, so the components stay
 * about layout and these rules are tested directly.
 *
 * The Hub decides every rule for real (park/unpark, edit, delete, accept); these only keep a
 * control from being offered when the Hub would refuse it. Every card string and every bot
 * description is untrusted text and is rendered as text, never HTML.
 */
import type {
  Bot,
  BotId,
  Card,
  CardColumn,
  CardNote,
  Project,
  ProjectBoardExport,
  ProjectBotTeam,
  Run,
} from "@bokybot/protocol";
import { TERMINAL_RUN_STATUSES } from "@bokybot/protocol";

/** The two columns an owner may drag a card between: park (`blocked`) and unpark (`ready`). */
export type ParkColumn = "blocked" | "ready";

export function isParkColumn(column: CardColumn): column is ParkColumn {
  return column === "blocked" || column === "ready";
}

/** A Bot Board (`mode: "bots"`) rather than a dev-team project. */
export function isBotProject(project: Pick<Project, "mode">): boolean {
  return project.mode === "bots";
}

/** One bot by id, or undefined when the roster has no such bot (deleted, not loaded yet). */
export function botById(
  bots: readonly Bot[],
  id: BotId | string | undefined,
): Bot | undefined {
  if (id === undefined) return undefined;
  return bots.find((b) => b.id === id);
}

/** A bot runs on an API brain: the Hub's own loop over a provider, a model or a named preset. */
export function hasApiBrain(bot: Bot): boolean {
  if (bot.brain !== undefined) return bot.brain.kind === "api";
  return bot.model !== undefined || bot.modelPresetId !== undefined;
}

/** A bot runs on a subscription harness (Claude Code, Codex, Antigravity…). */
export function hasHarnessBrain(bot: Bot): boolean {
  return bot.brain?.kind === "harness" || bot.brain?.kind === "runtime";
}

/** The managed harnesses by runtime id, as the owner knows them. */
const RUNTIME_LABEL: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
  commandcode: "Command Code",
  "command-code": "Command Code",
};

/** The harness a runtime id names: `acp:opencode` and `opencode` are both OpenCode. */
function runtimeName(runtimeId: string): string {
  const [head, tail] = runtimeId.split(":");
  return head === "acp" && tail !== undefined ? tail : (head ?? runtimeId);
}

/** A bot's brain in a word or two: "Claude Code", "Antigravity", "API"… Undefined: no brain. */
export function botBrainLabel(bot: Bot): string | undefined {
  const brain = bot.brain;
  if (brain !== undefined && brain.kind !== "api") {
    return RUNTIME_LABEL[runtimeName(brain.runtimeId)] ?? "Subscription";
  }
  if (brain !== undefined || hasApiBrain(bot)) return "API";
  return undefined;
}

/** A bot shared with anyone else (H-20). */
export function isSharedBot(bot: Bot): boolean {
  return bot.visibility === "shared" || (bot.sharedWith?.length ?? 0) > 0;
}

/**
 * Why a bot can't work on a project, in a few words, or undefined when it can. API and
 * subscription (harness) brains both work cards; Antigravity is owner-only (OB-99), so a shared
 * Antigravity bot has to be unshared first.
 */
export function botIneligibleReason(bot: Bot): string | undefined {
  if (hasHarnessBrain(bot)) {
    return botBrainLabel(bot) === "Antigravity" && isSharedBot(bot)
      ? "unshare to use Antigravity"
      : undefined;
  }
  if (hasApiBrain(bot)) return undefined;
  return "needs a brain in Settings";
}

/** A bot the owner can put on a project: not archived, and a brain that can work cards. */
export function isEligibleProjectBot(bot: Bot): boolean {
  return bot.archivedAt === undefined && botIneligibleReason(bot) === undefined;
}

/** Bots the owner can put on a project: not archived, with an API or subscription brain. */
export function eligibleBots(bots: readonly Bot[]): Bot[] {
  return bots.filter(isEligibleProjectBot);
}

/**
 * New Project's preselected team, so typing a goal and tapping Start just works: the first
 * eligible Planner (else Lead, else any eligible bot) plans, and the first eligible Lead leads.
 */
export function defaultBotTeam(bots: readonly Bot[]): {
  plannerBotId: string;
  leadBotId: string;
} {
  const eligible = eligibleBots(bots);
  const byRole = (role: Bot["projectRole"]) =>
    eligible.find((b) => b.projectRole === role);
  const planner = byRole("planner") ?? byRole("lead") ?? eligible[0];
  return {
    plannerBotId: planner?.id ?? "",
    leadBotId: byRole("lead")?.id ?? "",
  };
}

/** True while the card's run is going (or the card sits in `in_progress` with no run read yet). */
export function cardActive(card: Card, run: Run | undefined): boolean {
  if (run !== undefined) return !TERMINAL_RUN_STATUSES.includes(run.status);
  return card.column === "in_progress";
}

/** Cards that name `cardId` as a dependency. */
export function dependents(cards: readonly Card[], cardId: string): Card[] {
  return cards.filter((c) => c.deps.includes(cardId as Card["id"]));
}

/** Park (`blocked`) / unpark (`ready`) is offered for an idle, approved card in either column. */
export function canMove(
  card: Card,
  to: ParkColumn,
  run?: Run | undefined,
): boolean {
  if (!isParkColumn(card.column) || card.column === to) return false;
  if (card.held === true || cardActive(card, run)) return false;
  // Unparking only makes sense for a card the owner parked; a card blocked on its deps
  // stays where the scheduler put it.
  if (to === "ready" && card.parked !== true) return false;
  return true;
}

/** Edit is offered for a never-started, idle card. */
export function canEdit(card: Card, run?: Run | undefined): boolean {
  return (
    card.attempts === 0 && !cardActive(card, run) && card.column !== "complete"
  );
}

/** Delete is offered for a never-started, idle card no other card depends on. */
export function canDelete(
  card: Card,
  cards: readonly Card[],
  run?: Run | undefined,
): boolean {
  return canEdit(card, run) && dependents(cards, card.id).length === 0;
}

/** Accept is offered for an idle card waiting in `for_review`. */
export function canAccept(card: Card, run?: Run | undefined): boolean {
  return card.column === "for_review" && !cardActive(card, run);
}

/** Assign/pin is offered for any card that is not complete and has no live run. */
export function canAssign(card: Card, run?: Run | undefined): boolean {
  return card.column !== "complete" && !cardActive(card, run);
}

/** What the board says about who works the card. */
export function assigneeLabel(card: Card, bots: readonly Bot[]): string {
  const assigned = botById(bots, card.assigneeBotId ?? card.pinnedBotId);
  if (assigned) return assigned.name;
  if (card.assigneeBotId ?? card.pinnedBotId) return "A bot";
  const preferred = botById(bots, card.preferredBotId);
  if (preferred) return `Unassigned · suggested ${preferred.name}`;
  return "Unassigned";
}

/** The bot behind a note, or its author kind in words. */
export const NOTE_AUTHOR_LABEL: Readonly<Record<CardNote["author"], string>> = {
  orchestrator: "Orchestrator",
  reviewer: "Reviewer",
  owner: "You",
  planner: "Planner",
  lead: "Lead",
};

/** Newest first, then by id; a `card.notes` page and live events merge into one list. */
export function notesNewestFirst(notes: readonly CardNote[]): CardNote[] {
  return [...notes].sort(
    (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1),
  );
}

/** A Bot Team with no explicit workers means "every eligible bot". */
export function workerRosterLabel(
  team: ProjectBotTeam | undefined,
  bots: readonly Bot[],
): string {
  const ids = team?.workerBotIds ?? [];
  if (ids.length === 0) return "All eligible bots";
  return ids.map((id) => botById(bots, id)?.name ?? "A bot").join(", ");
}

/** Cuts a preview to `max` characters, with an ellipsis when it was longer. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * A board export as Markdown for the owner to copy or download. The deliverables are model
 * output: they go in fenced blocks so nothing in them can become a heading of the export.
 */
export function boardExportMarkdown(
  exported: ProjectBoardExport,
  bots: readonly Bot[] = [],
): string {
  const fence = (text: string) => {
    let ticks = "```";
    while (text.includes(ticks)) ticks += "`";
    return `${ticks}text\n${text}\n${ticks}`;
  };
  const lines = [
    `# ${exported.goal}`,
    "",
    `${exported.completedCount} of ${exported.totalCount} cards complete. Exported ${new Date(exported.exportedAt).toISOString()}.`,
  ];
  for (const card of exported.cards) {
    const who = botById(bots, card.assigneeBotId)?.name;
    lines.push(
      "",
      `## ${card.title}`,
      "",
      `- Column: ${card.column}`,
      ...(who ? [`- Bot: ${who}`] : []),
      `- Done when: ${card.doneWhen}`,
      ...(card.outputDigest ? [`- SHA-256: ${card.outputDigest}`] : []),
      "",
      card.output ? fence(card.output) : "_No deliverable._",
    );
  }
  return `${lines.join("\n")}\n`;
}
