/** H-82: summaries of stored facts; no model call or model prose enters a report. */
import {
  CardColumn,
  type Event,
  type Project,
  type ProjectId,
  type ProjectUpdateNote,
  type ProjectUpdateSettings,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import { nextRun, parseCron } from "../routines/cron.ts";
import { parseStored } from "../storage/util.ts";
import type { EventStream } from "../stream/event-stream.ts";
import type { ProjectsRepo } from "./repo.ts";

export const DEFAULT_UPDATE_SETTINGS: ProjectUpdateSettings = {
  intervalMs: 2 * 60 * 60_000,
  digestTime: "08:00",
  timezone: "UTC",
};

const Condition = z.enum([
  "no-progress",
  "idle",
  "stuck",
  "zero-result",
  "limit",
]);
const REASONS: Record<z.infer<typeof Condition>, string> = {
  "no-progress": "no-progress: the board has not moved while work remains",
  idle: "idle: ready work is waiting despite free capacity",
  stuck: "stuck: a run has no recent output, tool calls or token changes",
  "zero-result": "zero-result: a run finished without usable work",
  limit: "limit: the provider is refusing model calls",
};
const State = z.object({
  seq: z.number().int().nonnegative(),
  lastUpdateAt: z.number(),
  nextDigestAt: z.number(),
  columns: z.record(z.string(), CardColumn),
  needs: z.record(z.string(), z.string()),
  alerts: z.record(z.string(), Condition),
  moved: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  limits: z.number().int().nonnegative(),
  budgetLimited: z.boolean(),
  dirty: z.boolean(),
  /** H-84: the quiet window whose backlog top-up already ran, by its start. */
  topUpFor: z.number().optional(),
});
type State = z.infer<typeof State>;

/** The first time strictly after `after` that the wall clock in `timezone` reads `time`. */
function nextLocal(time: string, timezone: string, after: number): number {
  const [hour, minute] = time.split(":");
  const cron = parseCron(`${Number(minute)} ${Number(hour)} * * *`);
  const next = cron.ok ? nextRun(cron.schedule, timezone, after) : null;
  if (next === null) throw new Error("project: invalid local time");
  return next;
}

function nextDigest(settings: ProjectUpdateSettings, after: number): number {
  return nextLocal(settings.digestTime, settings.timezone, after);
}

/** H-84: inside the window, the next end comes before the next start. */
function isQuiet(settings: ProjectUpdateSettings, at: number): boolean {
  const quiet = settings.quietHours;
  if (!quiet) return false;
  return (
    nextLocal(quiet.end, settings.timezone, at) <
    nextLocal(quiet.start, settings.timezone, at)
  );
}

/** H-84: how long before quiet hours the tick checks the backlog. */
const TOP_UP_LEAD_MS = 60 * 60_000;
/**
 * H-84: what one Ready card is assumed to fill of one slot. Nothing estimates a card's run
 * yet, so the backlog check counts an hour each.
 */
const CARD_RUN_ESTIMATE_MS = 60 * 60_000;

export function createProjectUpdates(options: {
  repo: ProjectsRepo;
  stream: Pick<EventStream, "commit">;
  isOwner: (userId: UserId) => boolean;
  now: () => number;
}) {
  const { repo, stream, now } = options;

  function read(project: Project): State {
    const stored = repo.getUpdateState(project.userId, project.id);
    return stored === null
      ? {
          seq: 0,
          lastUpdateAt: project.createdAt,
          nextDigestAt: nextDigest(
            project.updates ?? DEFAULT_UPDATE_SETTINGS,
            project.createdAt,
          ),
          columns: {},
          needs: {},
          alerts: {},
          moved: 0,
          merged: 0,
          limits: 0,
          budgetLimited: false,
          dirty: false,
        }
      : parseStored(State, "project updates", project.id, stored);
  }

  function check(
    userId: UserId,
    projectId: ProjectId,
    events: readonly Event[] = [],
  ): void {
    if (!options.isOwner(userId)) return;
    const project = repo.getProject(userId, projectId);
    if (!project) return;
    const state = read(project);
    let urgent = false;
    for (const event of events) {
      if (event.seq <= state.seq) continue;
      state.seq = event.seq;
      if (event.type === "card.updated") {
        const card = event.data.card;
        const previous = state.columns[card.id];
        if (previous !== card.column) {
          if (previous !== undefined) state.moved++;
          state.dirty = true;
          delete state.alerts[card.id];
        }
        state.columns[card.id] = card.column;
        const need = card.needsYou ? JSON.stringify(card.needsYou) : "";
        if (need !== (state.needs[card.id] ?? "")) {
          urgent ||= need !== "";
          state.dirty = true;
        }
        state.needs[card.id] = need;
      } else if (event.type === "card.note") {
        const note = event.data.note;
        const condition = Condition.safeParse(
          note.text.replace(/^watchdog: /, ""),
        );
        if (
          note.cardId &&
          note.author === "orchestrator" &&
          note.text.startsWith("watchdog: ") &&
          condition.success
        ) {
          state.alerts[note.cardId] = condition.data;
          state.dirty = true;
          if (condition.data === "limit") {
            state.limits++;
            urgent = true;
          }
        } else if (
          note.author === "orchestrator" &&
          note.reason === "the model is rate limited"
        ) {
          state.limits++;
          state.dirty = true;
          urgent = true;
        }
      }
    }
    const usage = repo.getUsage(userId, projectId);
    const limited =
      usage !== null &&
      (usage.turns >= project.limits.maxTurns ||
        usage.attempts >= project.limits.maxAttempts ||
        (project.limits.tokenCap !== undefined &&
          usage.tokens >= project.limits.tokenCap));
    if (limited && !state.budgetLimited) {
      state.limits++;
      state.dirty = true;
      urgent = true;
    }
    state.budgetLimited = limited;

    const at = now();
    const settings = project.updates ?? DEFAULT_UPDATE_SETTINGS;
    const live = project.status !== "stopped" && project.status !== "complete";
    const digest = live && at >= state.nextDigestAt;
    const periodic =
      project.status === "running" &&
      settings.intervalMs > 0 &&
      at - state.lastUpdateAt >= settings.intervalMs &&
      state.dirty;
    // H-84: quiet hours hold every report, urgent ones too. The facts stay in the state
    // (urgent news never resets the window), so the next report after it carries them.
    const kind = isQuiet(settings, at)
      ? null
      : urgent
        ? "urgent"
        : digest
          ? "digest"
          : periodic
            ? "progress"
            : null;
    const cards = kind ? repo.listCards(userId, projectId) : [];
    stream.commit((emit) => {
      if (kind) {
        const counts = {
          blocked: 0,
          ready: 0,
          in_progress: 0,
          for_review: 0,
          complete: 0,
        };
        let waitingOnYou = 0;
        for (const card of cards) {
          counts[card.column]++;
          if (card.needsYou) waitingOnYou++;
        }
        const stuck = cards.flatMap((card) => {
          const reason = state.alerts[card.id];
          return reason ? [{ cardId: card.id, reason }] : [];
        });
        const text = `${kind === "digest" ? "Morning digest" : "Project update"}: ${state.moved} card moves, ${state.merged} merges; ${counts.complete}/${cards.length} complete, ${counts.ready} ready, ${counts.in_progress} in progress, ${counts.for_review} for review, ${counts.blocked} blocked; ${waitingOnYou} waiting on you, ${state.limits} limit items; ${stuck.length} watchdog alerts${stuck.length ? ` (${[...new Set(stuck.map((s) => REASONS[s.reason]))].join(", ")})` : ""}.`;
        const note: ProjectUpdateNote = {
          kind,
          createdAt: at,
          text,
          counts,
          moved: state.moved,
          merged: state.merged,
          waitingOnYou,
          limits: state.limits,
          stuck,
        };
        // Urgent news must not consume the interval or hide overnight changes from a digest.
        if (kind !== "urgent") {
          state.lastUpdateAt = at;
          state.moved = 0;
          state.merged = 0;
          state.limits = 0;
          state.dirty = false;
        }
        if (kind === "digest") state.nextDigestAt = nextDigest(settings, at);
        // Save before fan-out: our own project.updated cannot cause a second report.
        repo.setUpdateState(userId, projectId, state);
        emit(userId, { type: "project.updated", data: { project, note } });
      } else {
        repo.setUpdateState(userId, projectId, state);
      }
    });
  }

  /** The project a card run belongs to, when that project is in its quiet hours. */
  function quietRun(userId: UserId, runId: RunId): boolean {
    const projectId = repo.projectForRun(userId, runId);
    const project = projectId ? repo.getProject(userId, projectId) : null;
    return project
      ? isQuiet(project.updates ?? DEFAULT_UPDATE_SETTINGS, now())
      : false;
  }

  return {
    check,
    /**
     * H-84: a card run's wake-up (its result, or an approval it waits on) is held during
     * its project's quiet hours. The run goes on; the approval waits on the card as a
     * needs-you item, and the next report counts it.
     */
    holdsPush(event: Event): boolean {
      if (event.type === "run.finished") {
        return quietRun(event.data.run.userId, event.data.run.id);
      }
      if (event.type === "approval.requested") {
        return quietRun(event.data.approval.userId, event.data.approval.runId);
      }
      return false;
    },
    /**
     * H-84: true once per quiet window, in the hour before it, when the work the loop can
     * start without the owner does not fill the window at the concurrency cap. The caller
     * asks the planner; marking first means a failed top-up is not retried every tick.
     */
    topUpDue(userId: UserId, projectId: ProjectId): boolean {
      if (!options.isOwner(userId)) return false;
      const project = repo.getProject(userId, projectId);
      const settings = project?.updates;
      if (project?.status !== "running" || !settings?.quietHours) {
        return false;
      }
      const at = now();
      if (isQuiet(settings, at)) return false;
      const start = nextLocal(settings.quietHours.start, settings.timezone, at);
      if (start - at > TOP_UP_LEAD_MS) return false;
      const state = read(project);
      if (state.topUpFor === start) return false;
      const end = nextLocal(settings.quietHours.end, settings.timezone, start);
      const queued = repo
        .listCards(userId, projectId)
        .filter(
          (c) =>
            (c.column === "ready" || c.column === "blocked") &&
            !c.held &&
            !c.parked &&
            c.needsYou === undefined,
        ).length;
      if (
        queued * CARD_RUN_ESTIMATE_MS >=
        project.limits.concurrency * (end - start)
      ) {
        return false;
      }
      state.topUpFor = start;
      repo.setUpdateState(userId, projectId, state);
      return true;
    },
    observe(userId: UserId, events: readonly Event[]): void {
      const byProject = new Map<ProjectId, Event[]>();
      for (const event of events) {
        const id =
          event.type === "card.updated"
            ? event.data.card.projectId
            : event.type === "card.note"
              ? event.data.note.projectId
              : event.type === "project.updated" && !event.data.note
                ? event.data.project.id
                : null;
        if (!id) continue;
        const group = byProject.get(id) ?? [];
        group.push(event);
        byProject.set(id, group);
      }
      for (const [id, group] of byProject) check(userId, id, group);
    },
    reschedule(project: Project): void {
      const state = read(project);
      state.nextDigestAt = nextDigest(
        project.updates ?? DEFAULT_UPDATE_SETTINGS,
        now(),
      );
      repo.setUpdateState(project.userId, project.id, state);
    },
    merged(userId: UserId, projectId: ProjectId): void {
      const project = repo.getProject(userId, projectId);
      if (!project || !options.isOwner(userId)) return;
      const state = read(project);
      state.merged++;
      state.dirty = true;
      repo.setUpdateState(userId, projectId, state);
    },
  };
}
export type ProjectUpdates = ReturnType<typeof createProjectUpdates>;
