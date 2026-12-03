/**
 * The routines screen (U-22): every routine this caller has, when each one runs next, its
 * history and its edit form.
 *
 * A routine is made by a bot — its `routines` tool (H-30) turns "every weekday at 7, check the
 * VM's disk" into a cron — so this screen manages what exists rather than authoring new ones.
 * A routine's title and prompt may be model text, and nothing here renders them as anything
 * but text (INV-21).
 *
 * The panel holds the Hub conversation (`routine.list`, `routine.runs`, `routine.update`) the
 * way `BotsPanel` does, so a test can render a list that is already there and click through
 * the rest; `App.tsx` only decides when the screen is on.
 */
import type { HubClient } from "@bokybot/client";
import {
  CRON_MAX,
  ErrorCode,
  LIMITS,
  ROUTINE_PROMPT_MAX,
  type Routine,
  type RoutineId,
  type Run,
  TIMEZONE_MAX,
} from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { useInlineEditor } from "../shared/inline-editor.ts";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const row =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-2 text-sm";

/** Text that may be one long word: it wraps anywhere rather than widening the page. */
const wraps = "min-w-0 wrap-anywhere";

const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

/** The next run in full words, because "Saturday 12:40" is what a person repeats back. */
const NEXT_AT = { dateStyle: "full", timeStyle: "short" } as const;
/** A past run, or the moment one started: the day matters, the second does not. */
const AT = {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "short",
} as const;

/**
 * A time in the routine's own timezone, in a fixed locale so the output is the same in every
 * browser. `Timestamp` has no upper bound and an IANA name is only checked for shape on the
 * wire, so a value `Date` or `Intl` cannot represent reads as prose instead of throwing.
 */
function formatAt(
  at: number | undefined,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): string {
  if (at === undefined) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "an unreadable time";
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone, ...options }).format(
      date,
    );
  } catch {
    return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
}

/** How long a run took, or nothing for one that has not ended. */
function duration(run: Run): string {
  if (run.finishedAt === undefined) return "";
  const seconds = Math.max(
    0,
    Math.round((run.finishedAt - run.startedAt) / 1000),
  );
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
}

/** A run's state in words, never a raw enum for a reader to decode. */
const RUN_STATUS: Record<Run["status"], string> = {
  queued: "queued",
  running: "running",
  awaiting_approval: "waiting for approval",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

/** A routine's latest outcome in words, including the two reasons it did not run. */
const LAST_STATUS: Record<NonNullable<Routine["lastStatus"]>, string> = {
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "was cancelled",
  skipped: "was skipped (the previous run was still going)",
  missed: "was missed (the Hub was down)",
};

/**
 * When this routine last ran and how that went. The Hub sets `lastRunAt` when a run starts
 * and `lastStatus` only when it ends, so no status means the outcome is not recorded — a run
 * still going, or one the Hub died in the middle of — and never a guess at "succeeded".
 */
function lastOutcome(routine: Routine): string {
  if (routine.lastRunAt === undefined) return "Never run yet.";
  const at = formatAt(routine.lastRunAt, routine.timezone, AT);
  if (routine.lastStatus === undefined)
    return `Last run started at ${at}, outcome not recorded.`;
  return `Last run ${LAST_STATUS[routine.lastStatus]} at ${at}.`;
}

export interface RoutinesPanelProps {
  client: Pick<HubClient, "routineList" | "routineRuns" | "routineUpdate">;
  /** The list to start with, so a static render (a test, the proof) already has rows. */
  initialRoutines?: readonly Routine[] | undefined;
  /** A routine whose edit form starts open, like `initialRoutines`. */
  initialEditing?: RoutineId;
  /** A routine whose history starts open, like `initialRoutines`. */
  initialHistory?: RoutineId;
  /** The runs `initialHistory` shows, so a static render (a test, the proof) already has them. */
  initialRuns?: readonly Run[];
}

export function RoutinesPanel({
  client,
  initialRoutines,
  initialEditing,
  initialHistory,
  initialRuns,
}: RoutinesPanelProps) {
  const [routines, setRoutines] = useState<readonly Routine[] | undefined>(
    initialRoutines,
  );
  const editor = useInlineEditor<RoutineId>(initialEditing);
  const editing = editor.editing;
  /**
   * Whose history is on screen, and what it holds: `runs` is undefined while the Hub is
   * answering. Keyed by routine, because clicking History on a second row while the first is
   * still answering would otherwise show the first row's runs under the second one.
   */
  const [history, setHistory] = useState<
    { id: RoutineId; runs: readonly Run[] | undefined } | undefined
  >(
    initialHistory === undefined
      ? undefined
      : { id: initialHistory, runs: initialRuns ?? [] },
  );
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState<string>();

  useEffect(() => {
    let live = true;
    client
      .routineList()
      .then((r) => {
        if (live) setRoutines(r.routines);
      })
      .catch(() => {
        if (live) setMessage("Your routines couldn't be read.");
      });
    return () => {
      live = false;
    };
  }, [client]);

  /**
   * A routine's history, from the Hub rather than the local event cache: those events belong to
   * the routine's own conversation, and a run that never posted anything (it was skipped) is
   * only in the Hub's answer.
   */
  const showHistory = async (routine: Routine) => {
    if (history?.id === routine.id) {
      setHistory(undefined);
      return;
    }
    setHistory({ id: routine.id, runs: undefined });
    try {
      const r = await client.routineRuns(routine.id);
      setHistory((current) =>
        current?.id === routine.id ? { id: routine.id, runs: r.runs } : current,
      );
    } catch {
      setHistory((current) =>
        current?.id === routine.id ? { id: routine.id, runs: [] } : current,
      );
      setMessage("That routine's history couldn't be read.");
    }
  };

  /**
   * Writes a change and puts the routine the Hub answered with in its place, so the row shows
   * what was saved — including the next run the Hub recomputed — without a second read that
   * could fail and make a saved change look like a lost one.
   *
   * Only the fields that differ are sent: `routine.update` keeps what is omitted, so resending
   * the snapshot this form opened on would quietly revert a change the bot made since.
   */
  const save = async (routine: Routine, change: RoutineEdit) => {
    const title = change.title.trim();
    const prompt = change.prompt.trim();
    const cron = change.cron.trim();
    const timezone = change.timezone.trim();
    // `required` accepts whitespace, and the Hub reads a blank prompt as a bad cron.
    if (!title || !prompt || !cron || !timezone) {
      setMessage(BLANK);
      return;
    }
    setBusy(`edit:${routine.id}`);
    setMessage(undefined);
    try {
      const { routine: saved } = await client.routineUpdate({
        routineId: routine.id,
        ...(title === routine.title ? {} : { title }),
        ...(prompt === routine.prompt ? {} : { prompt }),
        ...(cron === routine.cron ? {} : { cron }),
        ...(timezone === routine.timezone ? {} : { timezone }),
        ...(change.enabled === routine.enabled
          ? {}
          : { enabled: change.enabled }),
      });
      editor.close();
      setRoutines((current) =>
        (current ?? []).map((r) => (r.id === saved.id ? saved : r)),
      );
    } catch (e) {
      setMessage(why(e));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h1 className="text-xl font-semibold">Routines</h1>
        <p className="mt-1 text-sm text-muted">
          Prompts a bot runs by itself on a schedule, posting each answer to its
          own conversation. Ask a bot to schedule something and it appears here.
        </p>
      </div>

      {routines === undefined ? (
        <p className="text-sm text-muted">Reading routines…</p>
      ) : routines.length === 0 ? (
        <p className="text-sm text-muted">No routines yet.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {routines.map((routine) => (
            <li key={routine.id} className={row}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className={`font-medium ${wraps}`} dir="auto">
                  {routine.title}
                </h2>
                {routine.enabled ? null : (
                  <span className="rounded-card bg-surface-2 px-2 py-0.5 text-xs text-muted">
                    Paused
                  </span>
                )}
              </div>

              <p className={`text-xs text-muted ${wraps}`} dir="auto">
                {routine.cron} · {routine.timezone}
              </p>

              <p className="text-sm">
                {routine.enabled && routine.nextRunAt !== undefined ? (
                  <>
                    Next run:{" "}
                    <time dateTime={isoOrEmpty(routine.nextRunAt)}>
                      {formatAt(routine.nextRunAt, routine.timezone, NEXT_AT)}
                    </time>
                  </>
                ) : (
                  <>
                    <span className="font-medium">Paused.</span>{" "}
                    <span className="text-muted">
                      It will not run until you resume it.
                    </span>
                  </>
                )}
              </p>

              <p className="text-xs text-muted">{lastOutcome(routine)}</p>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={secondary}
                  onClick={() => void showHistory(routine)}
                >
                  {history?.id === routine.id ? "Hide history" : "History"}
                </button>
                <button
                  type="button"
                  className={secondary}
                  disabled={busy !== undefined || editing !== undefined}
                  onClick={(e) => editor.open(routine.id, e.currentTarget)}
                >
                  Edit
                </button>
              </div>

              {history?.id === routine.id ? (
                <History runs={history.runs} timeZone={routine.timezone} />
              ) : null}

              {/* Right under the button that asked, not at the bottom of the list. */}
              {editing === routine.id ? (
                <div ref={editor.ref} tabIndex={-1}>
                  <RoutineForm
                    routine={routine}
                    busy={busy === `edit:${routine.id}`}
                    onSave={(change) => void save(routine, change)}
                    onCancel={editor.close}
                  />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}

/** One routine's past runs, newest first, from `routine.runs`. */
export function History({
  runs,
  timeZone,
}: {
  runs: readonly Run[] | undefined;
  timeZone: string;
}) {
  if (runs === undefined)
    return <p className="text-sm text-muted">Reading history…</p>;
  if (runs.length === 0)
    return <p className="text-sm text-muted">This routine has not run yet.</p>;
  return (
    <ol
      aria-label="Past runs"
      className="flex flex-col gap-1 border-t border-border pt-2 text-xs text-muted"
    >
      {runs.map((run) => {
        const took = duration(run);
        return (
          <li key={run.id} className="flex flex-wrap gap-x-2">
            <span className="text-fg">{RUN_STATUS[run.status]}</span>
            <span>{formatAt(run.startedAt, timeZone, AT)}</span>
            {took ? <span>took {took}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

interface RoutineEdit {
  title: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
}

/** A field left blank, said once: the Hub would read it as a bad schedule. */
const BLANK =
  "Fill in the name, what it does at each run, the cron and the timezone first.";

/** Edit: the prompt, the schedule and the pause. The Hub checks the cron and the timezone. */
function RoutineForm({
  routine,
  busy,
  onSave,
  onCancel,
}: {
  routine: Routine;
  busy: boolean;
  onSave: (change: RoutineEdit) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(routine.title);
  const [prompt, setPrompt] = useState(routine.prompt);
  const [cron, setCron] = useState(routine.cron);
  const [timezone, setTimezone] = useState(routine.timezone);
  const [enabled, setEnabled] = useState(routine.enabled);

  return (
    <form
      className="flex flex-col gap-3 rounded-card border border-border bg-surface-2 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ title, prompt, cron, timezone, enabled });
      }}
    >
      <h3 className={`font-medium ${wraps}`} dir="auto">
        Edit "{routine.title}"
      </h3>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Name</span>
        <input
          className={input}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={LIMITS.name}
          required
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">What it does at each run</span>
        <textarea
          className="min-h-24 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          maxLength={ROUTINE_PROMPT_MAX}
          required
        />
      </label>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Schedule (cron)</span>
          <input
            className={input}
            value={cron}
            onChange={(e) => setCron(e.target.value)}
            maxLength={CRON_MAX}
            placeholder="0 7 * * MON-FRI"
            required
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Timezone</span>
          <input
            className={input}
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            maxLength={TIMEZONE_MAX}
            placeholder="Africa/Johannesburg"
            required
          />
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        Running on its schedule
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className={secondary} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The `dateTime` attribute, or nothing for a value `Date` cannot hold. */
function isoOrEmpty(at: number | undefined): string {
  const date = at === undefined ? undefined : new Date(at);
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : "";
}

/**
 * A refused change, in one sentence that never quotes the Hub: its wording is untrusted text
 * and may describe its own internals (INV-21).
 */
function why(e: unknown): string {
  const code = codeOf(e);
  if (code === ErrorCode.InvalidParams)
    return "The Hub refused that: check the name, what it does, the cron (five fields, e.g. 0 7 * * MON-FRI) and the timezone (e.g. Africa/Johannesburg).";
  if (code === ErrorCode.NotFound) return "That routine is gone. Refresh.";
  return "That didn't work. Try again.";
}
