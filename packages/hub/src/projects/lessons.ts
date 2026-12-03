/**
 * H-90: the incident lessons log's seed and its watchdog mapping.
 *
 * The orchestrator's `LESSONS.md` is not part of this repository, so the imported L1-L9
 * seed here names the cards that encoded each lesson in this build: the lesson text is
 * the memory, the rule (or card) is the guard that keeps it from being relearned by hand.
 */
import type { Lesson, ProjectId } from "@bokybot/protocol";
import type { WatchdogCondition, WatchdogEvent } from "./watchdog.ts";

type Seed = Omit<Lesson, "id" | "userId" | "createdAt" | "status">;

export const LESSON_SEED: readonly Seed[] = [
  {
    whatHappened: "Lessons were written down by hand and never encoded.",
    rootCause:
      "A prose file had no link to the code or card that would enforce it.",
    structuralFix:
      "Every lesson now names a rule or card and cannot close without one.",
    guardRule: "orchestrator:L1 -> H-90",
  },
  {
    whatHappened: "Twelve parallel lanes thrashed the host's memory.",
    rootCause: "Nothing checked free memory before starting another worker.",
    structuralFix:
      "Admission starts at two workers and checks memory before each one.",
    guardRule: "orchestrator:L2 -> H-88",
  },
  {
    whatHappened: "The number of workers was edited by hand in scripts.",
    rootCause: "The limit lived in code instead of one configuration value.",
    structuralFix:
      "The worker count is a configured maximum the admission loop respects.",
    guardRule: "orchestrator:L3 -> H-88",
  },
  {
    whatHappened: "Old worker worktrees and build outputs filled the disk.",
    rootCause: "Nothing owned cleanup of a project's artifact roots.",
    structuralFix:
      "A project declares its roots and a janitor cleans only those.",
    guardRule: "orchestrator:L4 -> H-89",
  },
  {
    whatHappened: "A host reached 99% disk use before anyone noticed.",
    rootCause: "There was no disk check between the daily cleanups.",
    structuralFix: "An hourly janitor pass runs over 85% and alerts at 90%.",
    guardRule: "orchestrator:L5 -> H-89",
  },
  {
    whatHappened: "A Hub restart lost track of the project that was running.",
    rootCause: "Run and project state lived only in the process.",
    structuralFix:
      "Tick state is stored and the Hub resumes active projects on boot.",
    guardRule: "orchestrator:L6 -> H-85",
  },
  {
    whatHappened: "A restarted Hub adopted the same run twice.",
    rootCause:
      "There was no durable record of which run was already in flight.",
    structuralFix:
      "Orphaned runs are adopted or cancelled by identity, never duplicated.",
    guardRule: "orchestrator:L7 -> H-85",
  },
  {
    whatHappened: "A stuck card sat for hours with no alert.",
    rootCause: "The board's columns were the only progress signal.",
    structuralFix: "A watchdog bounds each incident with one alert or heal.",
    guardRule: "orchestrator:L8 -> H-79",
  },
  {
    whatHappened: "The owner had no digest of what the project did overnight.",
    rootCause: "Updates and decisions were spread across the chat.",
    structuralFix:
      "The morning digest and needs-you view carry the project's record.",
    guardRule: "orchestrator:L9 -> H-82",
  },
];

/** One structural rule per watchdog condition: the guard an incident lesson names. */
const GUARD: Record<
  WatchdogCondition,
  { rootCause: string; structuralFix: string; guardRule: string }
> = {
  "no-progress": {
    rootCause: "the board stopped moving and nothing said why",
    structuralFix: "the tick alerts once when the board stalls",
    guardRule: "H-79",
  },
  idle: {
    rootCause: "a runnable card waited while a scheduler slot was free",
    structuralFix: "the tick schedules a runnable Ready card within the cap",
    guardRule: "H-76/H-79",
  },
  stuck: {
    rootCause: "a run made no checkpoint change past the stuck threshold",
    structuralFix: "one bounded restart, then the owner decides",
    guardRule: "H-79",
  },
  "zero-result": {
    rootCause: "a run finished without attempting work or with an empty diff",
    structuralFix: "the run is FAILED, never DONE, and requeued once",
    guardRule: "H-79/H-80",
  },
  limit: {
    rootCause: "a provider limited the tier's model",
    structuralFix: "the card uses its tier's fallback model",
    guardRule: "H-79/H-83",
  },
};

/** The lesson a resolved watchdog incident appends. */
export function lessonForIncident(
  event: WatchdogEvent,
  projectId: ProjectId,
  at: number,
): Omit<Lesson, "id" | "userId"> {
  const guard = GUARD[event.condition];
  return {
    projectId,
    whatHappened: event.reason,
    rootCause: guard.rootCause,
    structuralFix: guard.structuralFix,
    guardRule: guard.guardRule,
    status: "open",
    createdAt: at,
  };
}
