/**
 * The Project Mode screen (U-39): the projects, and for the open one its board, progress and
 * notes.
 *
 * A pure view over P-11's types: `App.tsx`'s `ProjectsTab` reads the store and passes the
 * projects, the open project's cards and its notes down. Owner only in V1 (Sarel 2026-10-13):
 * a member gets a short notice and no board, and `App.tsx` does not even offer the tab.
 *
 * Every model-written string — the goal, card titles and the orchestrator's notes — is
 * untrusted text and is rendered as React text children, never as HTML (INV-21). The plan is
 * the board itself (P-11 has no separate plan text); owner notes are not a P-11 field in V1.
 *
 * U-42 adds each tier's share of the cards and, given a client that can save it, the project's
 * own team.
 *
 * U-40 puts the card's own controls on the board card: it opens the card's detail, and its
 * tier is changed there, so the controls panel above does not repeat the board (U-41's
 * review).
 *
 * Bot-collaborative Kanban: a `+ New Project` button (also in the empty state) opens
 * `CreateProjectDialog`, whose default is a workspace-free Bot Board. A `"bots"` mode project
 * shows its Bot Team and Project Lead command bar (`ProjectBotTeamPanel`) instead of the dev
 * team; `project.team` is optional on the wire, so the dev-team panel only shows when there is
 * one. The board itself is `KanbanBoard`: bot badges, park/unpark by drag or button, tags,
 * dependencies, live subagents and deliverable previews.
 *
 * The open project is a split workspace: its status and controls (plan approval, pause, needs
 * you) stay on top, then the Kanban board on the left and the Live Room (`BotCallRoom`, a
 * "Zoom call" with the project's bots) on the right. A narrow screen picks Both, Board or Live
 * Room; a wide one always shows the two side by side. The Project Lead's run is kept here so
 * asking from either the room or the Bot Team panel lights up the Lead's tile.
 */
import type { SubagentActivity } from "@bokybot/client";
import type {
  Bot,
  Card,
  CardNote,
  Device,
  DevTeam,
  DevTier,
  Project,
  ProjectUpdateNote,
  Run,
  TraceStep,
} from "@bokybot/protocol";
import { type ReactNode, useRef, useState } from "react";
import { visible } from "../shared/text.ts";
import { BotCallRoom } from "./BotCallRoom.tsx";
import { assigneeLabel, isBotProject, type ParkColumn } from "./bot-board.ts";
import {
  type CreateProjectClient,
  CreateProjectDialog,
} from "./CreateProjectDialog.tsx";
import { KanbanBoard } from "./KanbanBoard.tsx";
import {
  type ProjectBotTeamClient,
  ProjectBotTeamPanel,
} from "./ProjectBotTeamPanel.tsx";
import {
  type HubStatusView,
  ProjectDigest,
  ProjectStatusStrip,
} from "./ProjectStatus.tsx";
import {
  type ProjectTeamClient,
  ProjectTeamPanel,
  TierUsageBars,
} from "./ProjectTeamPanel.tsx";
import {
  barWidth,
  CARD_FOLDERS_UNTRUSTED,
  type COLUMN_LABEL,
  COLUMNS,
  CONTROL_FAILED,
  columnCounts,
  overallProgress,
  projectFolder,
  STATUS_WORDS,
  withDevTeam,
} from "./projects.ts";

/** Column dot accents for the compact progress counter strip. */
const COLUMN_DOT: Readonly<Record<keyof typeof COLUMN_LABEL, string>> = {
  blocked: "bg-danger",
  ready: "bg-muted",
  in_progress: "bg-accent",
  for_review: "bg-amber-500",
  complete: "bg-ok",
};

/** Text that may be one long word wraps rather than widening the page (390 px). */
const wraps = "min-w-0 wrap-anywhere";

export interface ProjectsPanelProps {
  /** V1: only the Hub owner sees a board (Sarel 2026-10-13). */
  owner: boolean;
  /** Every project, newest first. */
  projects: readonly Project[];
  /** The open project, if any. */
  selected: Project | undefined;
  /** The open project's cards, oldest first. */
  cards: readonly Card[];
  /** The open project's orchestrator and reviewer notes, oldest first. */
  notes: readonly CardNote[];
  /** H-82's progress and digest notes, newest first (U-43). */
  updates?: readonly ProjectUpdateNote[] | undefined;
  /** H-85's liveness, for the status strip (U-43). */
  hubStatus?: HubStatusView | undefined;
  /** Injected in tests; defaults to the wall clock. */
  now?: number | undefined;
  /** H-90's lessons, rendered inside the digest view. */
  lessons?: ReactNode;
  onSelect: (projectId: string) => void;
  /** A picked device's display name, so "where it runs" can name it (H-72). */
  deviceName?: ((deviceId: string) => string | undefined) | undefined;
  /** U-41's primary controls (Approve / Pause / Resume / Stop) for the top strip. */
  controls?: ReactNode;
  /** H-81's Needs you approvals/secret requests rendered full-width under the progress bar. */
  needsYou?: ReactNode;
  /** Secondary controls (Token cap, Add card, Export code), tucked inside Settings & details. */
  advancedControls?: ReactNode;
  /**
   * What the project's team is saved with (U-42): `App.tsx` passes the real `HubClient`, whose
   * `project.setTeam` (P-12) overlaps one project's team and leaves the owner's own alone.
   */
  teamClient?: ProjectTeamClient | undefined;
  /** The owner's dev team (`devTeam.get`, U-35), for the team panel's "Your team" badges. */
  devTeam?: DevTeam | undefined;
  /** Tapping a card opens its detail (U-40). */
  onOpenCard?: ((cardId: string) => void) | undefined;
  /**
   * The owner changes a card's tier from the board card itself (U-40, from U-41's review):
   * the card is where the plan is, so its tier belongs there too.
   */
  onSetTier?:
    | ((cardId: string, tier: DevTier) => void | Promise<void>)
    | undefined;
  /** The owner's bots, for badges, the Bot Team and the New Project form. */
  bots?: readonly Bot[] | undefined;
  /** The owner's devices, for a git workspace on a device. */
  devices?: readonly Device[] | undefined;
  /** Starts a project from this screen (`project.create`). Absent: no New Project button. */
  createClient?: CreateProjectClient | undefined;
  /** The Bot Team and Project Lead calls for a `"bots"` mode project. */
  botTeamClient?: ProjectBotTeamClient | undefined;
  /** Parks or unparks a card (`card.move`). Absent: the board offers no move. */
  onMoveCard?:
    | ((cardId: string, column: ParkColumn) => void | Promise<void>)
    | undefined;
  /** A run from the store (card runs, the Lead's run). */
  runOf?: ((runId: string) => Run | undefined) | undefined;
  /** A run's trace from the store (the Lead's live steps). */
  traceOf?: ((runId: string) => readonly TraceStep[]) | undefined;
  /** A card run's subagents, derived from its trace. */
  subagentsOf?: ((runId: string) => readonly SubagentActivity[]) | undefined;
}

export function ProjectsPanel({
  owner,
  projects,
  selected,
  cards,
  notes,
  updates = [],
  hubStatus,
  now = Date.now(),
  lessons,
  onSelect,
  deviceName,
  controls,
  needsYou,
  advancedControls,
  teamClient,
  devTeam,
  onOpenCard,
  onSetTier,
  bots,
  devices,
  createClient,
  botTeamClient,
  onMoveCard,
  runOf,
  traceOf,
  subagentsOf,
}: ProjectsPanelProps) {
  const [creating, setCreating] = useState(false);
  // One tier change at a time (U-41): a second tap while the first is in flight would
  // send a second call the Hub would refuse. The guard is a ref, not the state: two
  // changes in one render would both read the old state.
  const inFlight = useRef(false);
  const [changing, setChanging] = useState(false);
  const [tierError, setTierError] = useState<string | undefined>(undefined);
  const setTier = async (cardId: string, tier: DevTier) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setChanging(true);
    setTierError(undefined);
    try {
      await onSetTier?.(cardId, tier);
    } catch {
      // A fixed sentence, never the Hub's error text (AGENTS.md §4).
      setTierError(CONTROL_FAILED);
    } finally {
      inFlight.current = false;
      setChanging(false);
    }
  };

  if (!owner) {
    return (
      <section className="flex flex-col gap-3">
        <h1 className="text-xl font-semibold">Projects</h1>
        <p className="text-sm text-muted">
          Project Mode is the Hub owner's. A member has no projects to see,
          start or steer.
        </p>
      </section>
    );
  }

  return (
    <section className="flex min-w-0 flex-col gap-3">
      {creating && createClient ? (
        <CreateProjectDialog
          client={createClient}
          bots={bots ?? []}
          devices={devices}
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            onSelect(id);
          }}
        />
      ) : null}

      {projects.length === 0 ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h1 className="text-xl font-semibold">Projects</h1>
              <p className="mt-1 text-sm text-muted">
                Projects your bots (or a dev team of models) are building for
                you. Start one here or from a chat.
              </p>
            </div>
            {createClient ? (
              <button
                type="button"
                className="min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg"
                onClick={() => setCreating(true)}
              >
                + New Project
              </button>
            ) : null}
          </div>
          <div className="flex flex-col items-start gap-2 rounded-card border border-dashed border-border p-4 text-sm text-muted">
            <p>No projects yet.</p>
            {createClient ? (
              <>
                <p>
                  Start a Bot Board: your bots plan the goal into cards and work
                  them. No workspace needed.
                </p>
                <button
                  type="button"
                  className="min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg"
                  onClick={() => setCreating(true)}
                >
                  + New Project
                </button>
              </>
            ) : null}
          </div>
        </>
      ) : selected ? (
        <ProjectBoard
          projects={projects}
          project={selected}
          cards={cards}
          notes={notes}
          updates={updates}
          hubStatus={hubStatus}
          now={now}
          lessons={lessons}
          onSelect={onSelect}
          onOpenCreate={createClient ? () => setCreating(true) : undefined}
          deviceName={deviceName}
          controls={controls}
          needsYou={needsYou}
          advancedControls={advancedControls}
          teamClient={teamClient}
          devTeam={devTeam}
          onOpenCard={onOpenCard}
          onSetTier={onSetTier ? setTier : undefined}
          changing={changing}
          tierError={tierError}
          bots={bots ?? []}
          devices={devices ?? []}
          botTeamClient={botTeamClient}
          onMoveCard={onMoveCard}
          runOf={runOf}
          traceOf={traceOf}
          subagentsOf={subagentsOf}
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface px-3 py-2">
          <ProjectList
            projects={projects}
            selectedId={undefined}
            onSelect={onSelect}
          />
          {createClient ? (
            <button
              type="button"
              className="min-h-8 shrink-0 rounded-card bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg"
              onClick={() => setCreating(true)}
            >
              + New Project
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** Compact project selector pills; the open project is marked for screen readers. */
function ProjectList({
  projects,
  selectedId,
  onSelect,
}: {
  projects: readonly Project[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
}) {
  return (
    <ul
      aria-label="Projects"
      className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
    >
      {projects.map((project) => {
        const current = project.id === selectedId;
        const goal = visible(project.goal);
        return (
          <li key={project.id} className="min-w-0 max-w-full">
            <button
              type="button"
              title={goal}
              onClick={() => onSelect(project.id)}
              aria-current={current ? "true" : undefined}
              className={`inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-card border px-2.5 py-1 text-left text-xs transition-colors ${
                current
                  ? "border-accent bg-surface-2 font-medium text-fg"
                  : "border-border text-muted hover:text-fg"
              }`}
            >
              <span className={`max-w-56 truncate ${wraps}`} dir="auto">
                {goal}
              </span>
              <span
                className={`shrink-0 rounded-full border px-1.5 py-px text-[10px] leading-4 ${
                  project.status === "running"
                    ? "border-ok/40 bg-ok/10 text-ok"
                    : project.status === "awaiting_approval"
                      ? "border-accent/40 bg-accent/10 text-accent"
                      : "border-border text-muted"
                }`}
              >
                {STATUS_WORDS[project.status]}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Three focused sections: Progress Strip, Kanban Board, and Live Room. */
function ProjectBoard({
  projects,
  project,
  cards,
  notes,
  updates,
  hubStatus,
  now,
  lessons,
  onSelect,
  onOpenCreate,
  deviceName,
  controls,
  needsYou,
  advancedControls,
  teamClient,
  devTeam,
  onOpenCard,
  onSetTier,
  changing,
  tierError,
  bots,
  devices,
  botTeamClient,
  onMoveCard,
  runOf,
  traceOf,
  subagentsOf,
}: {
  projects: readonly Project[];
  bots: readonly Bot[];
  devices: readonly Device[];
  botTeamClient: ProjectBotTeamClient | undefined;
  onMoveCard:
    | ((cardId: string, column: ParkColumn) => void | Promise<void>)
    | undefined;
  runOf: ((runId: string) => Run | undefined) | undefined;
  traceOf: ((runId: string) => readonly TraceStep[]) | undefined;
  subagentsOf: ((runId: string) => readonly SubagentActivity[]) | undefined;
  project: Project;
  cards: readonly Card[];
  notes: readonly CardNote[];
  updates: readonly ProjectUpdateNote[];
  hubStatus: HubStatusView | undefined;
  now: number;
  lessons: ReactNode;
  onSelect: (id: string) => void;
  onOpenCreate: (() => void) | undefined;
  deviceName: ((deviceId: string) => string | undefined) | undefined;
  controls: ReactNode;
  needsYou: ReactNode;
  advancedControls: ReactNode;
  teamClient: ProjectTeamClient | undefined;
  devTeam: DevTeam | undefined;
  onOpenCard: ((cardId: string) => void) | undefined;
  onSetTier: ((cardId: string, tier: DevTier) => void) | undefined;
  changing: boolean;
  tierError: string | undefined;
}) {
  const overall = overallProgress(cards);
  const counts = columnCounts(cards);
  const device = project.workspace.deviceId;
  const where = device
    ? (deviceName?.(device) ?? "a device you picked")
    : "the Hub's own host";
  const botsMode = isBotProject(project);
  const devTeamProject = withDevTeam(project);
  const heldCards = cards.filter((c) => c.held === true);
  const planCards = project.status === "awaiting_approval" ? cards : heldCards;
  const showPlan =
    (project.status === "awaiting_approval" || heldCards.length > 0) &&
    planCards.length > 0;
  const [view, setView] = useState<WorkspaceView>("both");
  // The Lead's run, per project: a run asked on one project never lights another's room.
  const [leadRun, setLeadRun] = useState<
    { projectId: string; runId: string } | undefined
  >(undefined);
  const leadRunId =
    leadRun?.projectId === project.id ? leadRun.runId : undefined;
  const onLeadRun = (runId: string) =>
    setLeadRun({ projectId: project.id, runId });

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Section 1: Compact Project Selector, Primary Controls & Progress Strip */}
      <div className="flex flex-col gap-2 rounded-card border border-border bg-surface px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ProjectList
            projects={projects}
            selectedId={project.id}
            onSelect={onSelect}
          />
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {controls}
            {onOpenCreate ? (
              <button
                type="button"
                className="min-h-8 rounded-card bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg"
                onClick={onOpenCreate}
              >
                + New Project
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <div className="flex items-baseline gap-2">
              <span className="font-medium text-fg">Overall progress</span>
              <span className="tabular-nums">
                {overall.done} of {overall.total} ({overall.percent}%)
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              {COLUMNS.map((c) => (
                <span key={c.id} className="inline-flex items-center gap-1">
                  <span
                    aria-hidden="true"
                    className={`size-1.5 rounded-full ${COLUMN_DOT[c.id]}`}
                  />
                  <span>{c.label}</span>
                  <span className="font-medium tabular-nums text-fg">
                    {counts[c.id]}
                  </span>
                </span>
              ))}
            </div>
          </div>
          <div
            role="progressbar"
            aria-label="Overall progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={overall.percent}
            className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
          >
            <div
              className={`h-full rounded-full bg-accent ${barWidth(overall.percent)}`}
            />
          </div>
        </div>
        {showPlan ? (
          <PlanReview
            cards={planCards}
            bots={bots}
            additions={project.status !== "awaiting_approval"}
            onOpenCard={onOpenCard}
          />
        ) : null}
        {needsYou}
      </div>

      <fieldset className="flex rounded-card border border-border p-0.5 text-xs lg:hidden">
        <legend className="sr-only">Workspace view</legend>
        {WORKSPACE_VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            aria-pressed={view === v.id}
            onClick={() => setView(v.id)}
            className={`min-h-9 flex-1 rounded-[10px] px-2 ${
              view === v.id ? "bg-surface-2 font-medium text-fg" : "text-muted"
            }`}
          >
            {v.label}
          </button>
        ))}
      </fieldset>

      {/* Sections 2 & 3: Kanban Board (Left) + Live Zoom Bot Call Room (Right) */}
      <div className="grid min-w-0 gap-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(350px,1fr)] lg:items-start">
        <div
          data-workspace-pane="board"
          className={`${view === "room" ? "hidden lg:flex" : "flex"} min-w-0 flex-col gap-2`}
        >
          {tierError ? (
            <p role="alert" className="text-sm text-danger">
              {tierError}
            </p>
          ) : null}
          <KanbanBoard
            cards={cards}
            bots={bots}
            onOpenCard={onOpenCard}
            onSetTier={onSetTier}
            changing={changing}
            onMove={onMoveCard}
            runOf={runOf}
            subagentsOf={subagentsOf}
          />
        </div>
        <div
          data-workspace-pane="room"
          className={`${view === "board" ? "hidden lg:flex" : "flex"} min-w-0 flex-col gap-4 lg:sticky lg:top-0`}
        >
          <BotCallRoom
            key={`room:${project.id}`}
            project={project}
            cards={cards}
            notes={notes}
            updates={updates}
            bots={bots}
            runOf={runOf}
            traceOf={traceOf}
            subagentsOf={subagentsOf}
            leadRunId={leadRunId}
            onLeadRun={onLeadRun}
            client={botsMode ? botTeamClient : undefined}
            onOpenCard={onOpenCard}
            now={now}
          />
        </div>
      </div>

      {/* Secondary details, team configuration & logs tucked neatly behind one quiet toggle */}
      <details className="min-w-0 rounded-card border border-border/60 bg-surface/50 px-3 py-1.5">
        <summary className="cursor-pointer select-none text-xs text-muted hover:text-fg">
          Project settings & details
        </summary>
        <div className="mt-3 flex flex-col gap-3">
          {advancedControls}

          {botsMode && botTeamClient ? (
            <ProjectBotTeamPanel
              key={`bots:${project.id}`}
              client={botTeamClient}
              project={project}
              bots={bots}
              devices={devices}
              runOf={runOf}
              traceOf={traceOf}
              leadRunId={leadRunId}
              onLeadRun={onLeadRun}
            />
          ) : null}

          {/* Keyed on the project: the panel's draft is initialized once from `project.team`, so
              without a new key switching projects would show the last project's rows. A Bot Board
              has no dev team, so the panel only shows when the project carries one. */}
          {teamClient && devTeamProject ? (
            <ProjectTeamPanel
              key={project.id}
              client={teamClient}
              project={devTeamProject}
              team={devTeam}
            />
          ) : null}

          <ProjectStatusStrip
            project={project}
            cards={cards}
            notes={notes}
            hubStatus={hubStatus}
            now={now}
          />

          <ProjectNotes project={project} notes={notes} where={where} />

          <ProjectDigest updates={updates} notes={notes} lessons={lessons} />

          <TierUsageBars cards={cards} turnsByTier={project.turnsByTier} />
        </div>
      </details>
    </div>
  );
}

/** Compact pre-approval overview of the planned steps, assignments, and done-when criteria. */
function PlanReview({
  cards,
  bots,
  additions,
  onOpenCard,
}: {
  cards: readonly Card[];
  bots: readonly Bot[];
  additions: boolean;
  onOpenCard: ((cardId: string) => void) | undefined;
}) {
  const indexById = new Map(cards.map((c, i) => [c.id, i + 1]));
  return (
    <section
      aria-label="Proposed plan"
      className="flex min-w-0 flex-col gap-2 rounded-card border border-accent/40 bg-bg p-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h3 className="font-medium">
            {additions ? "Proposed additions" : "Proposed plan"}
          </h3>
          <span className="text-xs tabular-nums text-muted">
            {cards.length} {cards.length === 1 ? "step" : "steps"}
          </span>
        </div>
        <p className="text-xs text-muted">
          {onOpenCard
            ? "Review the steps below, click any step to edit or reassign, then click Approve plan above."
            : "Review the steps below, then click Approve plan above."}
        </p>
      </div>
      <ol className="flex flex-col gap-2">
        {cards.map((c, i) => {
          const stepDeps = c.deps
            .map((d) => indexById.get(d))
            .filter((n): n is number => n !== undefined);
          const depLabel =
            c.deps.length > 0
              ? stepDeps.length === c.deps.length
                ? `after ${stepDeps.map((n) => `#${n}`).join(", ")}`
                : `${c.deps.length} dep${c.deps.length === 1 ? "" : "s"}`
              : undefined;
          const title = visible(c.title);
          return (
            <li
              key={c.id}
              className="flex min-w-0 flex-col gap-1 rounded-card border border-border bg-surface px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-semibold tabular-nums text-muted">
                  {i + 1}.
                </span>
                {onOpenCard ? (
                  <button
                    type="button"
                    onClick={() => onOpenCard(c.id)}
                    className={`text-left font-medium hover:underline ${wraps}`}
                    dir="auto"
                  >
                    {title}
                  </button>
                ) : (
                  <span className={`font-medium ${wraps}`} dir="auto">
                    {title}
                  </span>
                )}
                <span className="rounded-full border border-border px-1.5 py-px text-[11px] text-muted">
                  {visible(assigneeLabel(c, bots))}
                </span>
                <span className="rounded-card bg-surface-2 px-1.5 py-px text-[11px] text-muted">
                  {c.tier}
                </span>
                {depLabel ? (
                  <span className="rounded-card bg-surface-2 px-1.5 py-px text-[11px] text-muted">
                    {depLabel}
                  </span>
                ) : null}
                {c.needsYou?.kind === "question" ? (
                  <span className="rounded-card bg-danger/15 px-1.5 py-px text-[11px] font-medium text-danger">
                    Needs answer
                  </span>
                ) : null}
              </div>
              {c.description !== "" ? (
                <p className={`text-xs text-fg/90 ${wraps}`} dir="auto">
                  {visible(c.description)}
                </p>
              ) : null}
              {c.doneWhen !== "" ? (
                <p className={`text-xs text-muted ${wraps}`} dir="auto">
                  <span className="font-medium text-fg/80">Done when:</span>{" "}
                  {visible(c.doneWhen)}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

type WorkspaceView = "both" | "board" | "room";

/** A narrow screen's choice; a wide one always shows both side by side. */
const WORKSPACE_VIEWS: readonly { id: WorkspaceView; label: string }[] = [
  { id: "both", label: "Both" },
  { id: "board", label: "Board" },
  { id: "room", label: "Live Room" },
];

/** The goal, the orchestrator's decisions (with why) and where the sandbox runs. */
function ProjectNotes({
  project,
  notes,
  where,
}: {
  project: Project;
  notes: readonly CardNote[];
  where: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3 text-sm">
      <h3 className="font-medium">Notes</h3>

      <Note title="Goal">
        <p className={wraps} dir="auto">
          {visible(project.goal)}
        </p>
      </Note>

      {notes.length > 0 ? (
        <Note
          title={
            isBotProject(project)
              ? "Planner, Lead and reviewer decisions"
              : "Orchestrator's decisions"
          }
        >
          <ul className="flex flex-col gap-1">
            {notes.map((note) => (
              <li key={note.id} className="flex flex-col gap-0.5">
                <span className={wraps} dir="auto">
                  {visible(note.text)}
                </span>
                <span className={`text-xs text-muted ${wraps}`} dir="auto">
                  Because: {visible(note.reason)}
                </span>
              </li>
            ))}
          </ul>
        </Note>
      ) : null}

      {project.workspace.kind === "board" ? (
        <Note title="Where it runs">
          <p className={wraps}>
            A Bot Board: no workspace. Each card's deliverable is written text
            you can read, accept and export.
          </p>
        </Note>
      ) : (
        <Note title="Where it runs">
          <p className={wraps}>
            The sandbox runs on {where}. The project's folder is{" "}
            <code className="break-all">{projectFolder(project.id)}</code>.
          </p>
          <p className={`text-xs text-muted ${wraps}`}>
            {CARD_FOLDERS_UNTRUSTED}
          </p>
        </Note>
      )}
    </div>
  );
}

function Note({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="text-xs font-medium text-muted">{title}</h4>
      {children}
    </div>
  );
}
