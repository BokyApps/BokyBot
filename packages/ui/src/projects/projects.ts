/**
 * Project Mode's view model for the UI — the board (U-39) and the per-project team (U-42) —
 * over P-11's protocol types.
 *
 * **The board (U-39).** `Card[]` straight from `@bokybot/protocol`; the pure helpers below
 * (column order, counts, the progress maths and the folder note) keep `ProjectsPanel` about
 * layout. The plan *is* the board: P-11 has no separate plan text, the planner writes cards
 * (H-74).
 *
 * **The team (U-42).** On the wire a project's `team` is a whole `DevTeam`, copied from the
 * owner's when the project is created (P-11): there is no "override" field, and a later
 * `devTeam.set` does not move it. `ProjectTeamPanel` edits that team slot by slot, so the
 * nested `DevTeam` (`tiers.{high,medium,low,trivial},orchestrator`) is flattened into slots
 * here and rebuilt with U-35's `toTeam` before it is saved with P-12's `project.setTeam`.
 *
 * Every string on a card, every note and a project's `goal` is model output or owner input from
 * the Hub, so it is untrusted text (INV-21): the views render it as text children, never as
 * HTML.
 */
import type {
  Card,
  CardColumn,
  CardNote,
  DevTeam,
  DevTier,
  ModelRef,
  Project,
  ProjectStatus,
  ProjectTurnsByTier,
  ProviderView,
  QuietHours,
} from "@bokybot/protocol";

/** The five columns (PLAN.md §6: Blocked → Ready → In Progress → For Review → Complete). */
export const COLUMNS: { id: CardColumn; label: string }[] = [
  { id: "blocked", label: "Blocked" },
  { id: "ready", label: "Ready" },
  { id: "in_progress", label: "In Progress" },
  { id: "for_review", label: "For Review" },
  { id: "complete", label: "Complete" },
];

/** How the column reads in an accessible label. */
export const COLUMN_LABEL: Record<CardColumn, string> = Object.fromEntries(
  COLUMNS.map((c) => [c.id, c.label]),
) as Record<CardColumn, string>;

/** A project's status in words, so the screen never shows a protocol enum. */
export const STATUS_WORDS: Record<ProjectStatus, string> = {
  planning: "planning",
  awaiting_approval: "waiting for you to approve the plan",
  running: "running",
  paused: "paused",
  stopped: "stopped",
  complete: "complete",
};

/**
 * What a failed control says. A fixed sentence, never the Hub's own error text: it may name
 * a field or a rule, but it can carry a value the owner would rather keep (AGENTS.md §4).
 */
export const CONTROL_FAILED = "That didn't go through. Try again.";

/** A count per column, in the columns' own order. */
export function columnCounts(
  cards: readonly Card[],
): Record<CardColumn, number> {
  const counts: Record<CardColumn, number> = {
    blocked: 0,
    ready: 0,
    in_progress: 0,
    for_review: 0,
    complete: 0,
  };
  for (const card of cards) counts[card.column] += 1;
  return counts;
}

export interface Progress {
  done: number;
  total: number;
  /** 0–100, rounded. 0 for an empty board rather than a division by zero. */
  percent: number;
}

/** The overall bar: cards Complete out of all cards. */
export function overallProgress(cards: readonly Card[]): Progress {
  const total = cards.length;
  const done = cards.filter((c) => c.column === "complete").length;
  return { done, total, percent: percent(done, total) };
}

/**
 * One column's bar, relative to the whole board so the five bars are comparable. A column
 * count over a board of `total` cards.
 */
export function columnProgress(
  count: number,
  total: number,
): Progress & { count: number } {
  return { count, done: count, total, percent: percent(count, total) };
}

function percent(n: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((n / total) * 100);
}

/**
 * The note that must appear wherever the screen names a project folder (H-72): a card folder
 * can hold a hook, `core.fsmonitor` or a filter that runs when git or an IDE opens it, so the
 * owner must export rather than copy or open one. U-41 owns the Export control itself.
 */
export const CARD_FOLDERS_UNTRUSTED =
  "Card folders are untrusted — don't copy or open one. The code comes out through Export.";

/** A project id is a bare path segment; the Hub mints it, so it never carries a separator (H-72). */
const PROJECT_ID = /^[A-Za-z0-9_]+$/;

/**
 * Where a project's folder lives, id-derived so a model name can never move it (H-72). Fail
 * closed: an id with a separator or `..` is not a Hub-minted id, so never build a path that
 * reads as somewhere else on the machine. The value is display-only (`H-72` owns the real one).
 */
export function projectFolder(projectId: string): string {
  return PROJECT_ID.test(projectId)
    ? `~/bokybot-projects/${projectId}`
    : "~/bokybot-projects/<unknown>";
}

/** The worker tiers, highest first: the order the Settings form and the usage rows read in. */
export const TIERS_HIGH_FIRST = [
  "high",
  "medium",
  "low",
  "trivial",
] as const satisfies readonly DevTier[];

/** What the screens call each tier (U-35's Settings form and U-42's rows). */
export const TIER_LABEL: Record<DevTier, string> = {
  high: "High",
  medium: "Medium",
  low: "Low",
  trivial: "Trivial",
};

/**
 * The worker tiers a card is routed to, then the orchestrator: it plans and reviews but
 * writes no code (P-11's `DevTier` plus `orchestrator`).
 */
export const TEAM_SLOTS = [...TIERS_HIGH_FIRST, "orchestrator"] as const;
export type TeamSlot = (typeof TEAM_SLOTS)[number];

export const SLOT_LABEL: Record<TeamSlot, string> = {
  ...TIER_LABEL,
  orchestrator: "Orchestrator",
};

/** A team being edited, slot by slot. Absent: nothing picked there (yet). */
export type TeamSlots = Partial<Record<TeamSlot, ModelRef | undefined>>;

/** A wire team as slots, so a row can read and replace its own. */
export function teamSlots(team: DevTeam): TeamSlots {
  return { ...team.tiers, orchestrator: team.orchestrator };
}

/**
 * Whether two slots name the same model on the same provider: how a row knows it still
 * matches the owner's team (U-35) or is this project's own choice.
 */
export function sameModel(
  a: ModelRef | undefined,
  b: ModelRef | undefined,
): boolean {
  return a?.providerId === b?.providerId && a?.model === b?.model;
}

/** What the project screen knows about one project. `goal` is model text: text, never markup. */
/**
 * A dev-team project's id, goal and team. `Project.team` is optional on the wire (a `"bots"`
 * mode project has a Bot Team instead), so the team panel only takes a project that has one.
 */
export type ProjectTeam = Pick<Project, "id" | "goal"> & { team: DevTeam };

/** Narrows a project to one with a `DevTeam` (absent on a `"bots"` mode Bot Board). */
export function withDevTeam(project: Project): ProjectTeam | undefined {
  return project.team === undefined
    ? undefined
    : { id: project.id, goal: project.goal, team: project.team };
}

/**
 * "OpenRouter · claude-opus": a model only means something on the provider it came from, so a
 * row that names one without the other can send the owner to the wrong place. A provider the
 * list no longer holds is dropped rather than guessed at.
 */
export function modelLabel(
  providers: readonly ProviderView[] | undefined,
  model: ModelRef | undefined,
): string {
  if (model === undefined) return "not set";
  const name = providers?.find((p) => p.id === model.providerId)?.name;
  return name === undefined ? model.model : `${name} · ${model.model}`;
}

/**
 * One tier's share of the project's cards. A tier, not a slot: the orchestrator plans and
 * reviews but is never routed a card.
 */
export type TierUsage = { tier: DevTier; cards: number };

/**
 * How many of the project's cards each tier was routed (`Card.tier`), highest first, leaving
 * out a tier with none. Counted from the board itself, so the bars cannot disagree with it.
 */
export function tierCards(cards: readonly Card[]): TierUsage[] {
  return TIERS_HIGH_FIRST.map((tier) => ({
    tier,
    cards: cards.filter((c) => c.tier === tier).length,
  })).filter((u) => u.cards > 0);
}
export type TierShare = TierUsage & { cardShare: number };

/**
 * Each tier's share as a whole percentage of the project's cards. A project with no cards yet
 * has no shares to show: zero, never a division by zero. Each share is rounded on its own (no
 * largest-remainder correction), so the rows may add up to 99 or 101%, not exactly 100; the
 * counts beside each bar remain exact.
 */
export function tierShares(usage: readonly TierUsage[]): TierShare[] {
  const cards = usage.reduce((total, u) => total + u.cards, 0);
  return usage.map((u) => ({
    ...u,
    cardShare: cards === 0 ? 0 : Math.round((u.cards / cards) * 100),
  }));
}

/**
 * Each tier's model turns (H-91) and its share of the project's worker turns. A tier that ran
 * nothing reads zero and has no row; absent `turnsByTier` means nothing was tracked yet, so
 * the screen shows the cards alone rather than a guess.
 */
export type TierTurnShare = { tier: DevTier; turns: number; turnShare: number };

export function tierTurnShares(
  turns: ProjectTurnsByTier | undefined,
): TierTurnShare[] {
  if (turns === undefined) return [];
  const total = TIERS_HIGH_FIRST.reduce((sum, tier) => sum + turns[tier], 0);
  return TIERS_HIGH_FIRST.map((tier) => ({
    tier,
    turns: turns[tier],
    turnShare: total === 0 ? 0 : Math.round((turns[tier] / total) * 100),
  })).filter((r) => r.turns > 0);
}

/**
 * Progress-bar widths as a fixed set of Tailwind classes. A percentage has to reach the pixels
 * without an inline `style` attribute: the Hub's CSP is `style-src 'self'`, so an inline style
 * is dropped by the browser and the bar would draw empty. Snap to the nearest 10%; the count
 * beside the bar keeps the exact number.
 */
export const BAR_WIDTH = [
  "w-[0%]",
  "w-[10%]",
  "w-[20%]",
  "w-[30%]",
  "w-[40%]",
  "w-[50%]",
  "w-[60%]",
  "w-[70%]",
  "w-[80%]",
  "w-[90%]",
  "w-[100%]",
] as const;

export function barWidth(percent: number): string {
  const bucket = Math.max(0, Math.min(10, Math.round(percent / 10)));
  return BAR_WIDTH[bucket] ?? "w-[0%]";
}

/** H-82/U-43: how an update note's kind reads on the digest history. */
export const UPDATE_KIND_LABEL: Record<
  "progress" | "urgent" | "digest",
  string
> = {
  progress: "Update",
  urgent: "Needs you",
  digest: "Morning digest",
};

/** A card note the watchdog wrote (H-79): its text starts with `watchdog: ` (U-43). */
export function watchdogNotes(notes: readonly CardNote[]): readonly CardNote[] {
  return notes.filter(
    (n) => n.author === "orchestrator" && n.text.startsWith("watchdog: "),
  );
}

/** H-83's newest limit note, so the strip can say when a model is limited again. */
export function limitNote(notes: readonly CardNote[]): CardNote | undefined {
  let latest: CardNote | undefined;
  for (const note of notes) {
    if (note.reason !== "the model is rate limited") continue;
    if (latest === undefined || note.createdAt > latest.createdAt)
      latest = note;
  }
  return latest;
}

/** Whether `now` falls in a quiet-hours window, overnight windows included (H-84). */
export function inQuietHours(
  quiet: QuietHours | undefined,
  now: number,
  timezone: string | undefined,
): boolean {
  if (quiet === undefined) return false;
  const minutes = minutesOfDay(now, timezone);
  const start = clockMinutes(quiet.start);
  const end = clockMinutes(quiet.end);
  if (start === undefined || end === undefined || start === end) return false;
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

function clockMinutes(value: string): number | undefined {
  const [h, m] = value.split(":").map(Number);
  if (h === undefined || m === undefined) return undefined;
  return h * 60 + m;
}

/** The local minute of the day, with the project's own timezone when it has one. */
function minutesOfDay(now: number, timezone: string | undefined): number {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(now));
    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
    return hour * 60 + minute;
  } catch {
    const d = new Date(now);
    return d.getHours() * 60 + d.getMinutes();
  }
}

/**
 * U-43's status strip: the project's own status, or "idle" while it is running with
 * nothing actually in progress.
 */
export function activityWord(project: Project, cards: readonly Card[]): string {
  if (project.status !== "running") return STATUS_WORDS[project.status];
  return cards.some((c) => c.column === "in_progress") ? "running" : "idle";
}

/** "00:00–08:00, active" / "00:00–08:00, outside", or "not set". */
export function quietHoursWord(project: Project, now: number): string {
  const quiet = project.quietHours;
  if (quiet === undefined) return "not set";
  const active = inQuietHours(quiet, now, project.updates?.timezone);
  return `${quiet.start}–${quiet.end}, ${active ? "active" : "outside"}`;
}
