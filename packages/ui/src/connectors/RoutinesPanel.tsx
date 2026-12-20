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
  type Bot,
  type BotId,
  CRON_MAX,
  ErrorCode,
  LIMITS,
  ROUTINE_PROMPT_MAX,
  type Routine,
  type RoutineId,
  type Run,
} from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { useInlineEditor } from "../shared/inline-editor.ts";
import { localTimezone, timezoneOptions } from "../shared/timezone.ts";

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
function lastOutcome(routine: Routine, runningNow = false): string {
  if (runningNow && routine.lastStatus === undefined) {
    return "Running now…";
  }
  if (routine.lastRunAt === undefined) return "Never run yet.";
  const at = formatAt(routine.lastRunAt, routine.timezone, AT);
  if (routine.lastStatus === undefined)
    return `Last run started at ${at}, outcome not recorded.`;
  return `Last run ${LAST_STATUS[routine.lastStatus]} at ${at}.`;
}

export interface RoutinesPanelProps {
  client: Pick<HubClient, "routineList" | "routineRuns" | "routineUpdate"> &
    Partial<
      Pick<
        HubClient,
        "routineCreate" | "routineDelete" | "routineRunNow" | "botList"
      >
    >;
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
  const [bots, setBots] = useState<readonly Bot[]>([]);
  const [creating, setCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<RoutineId>();
  const [activeRuns, setActiveRuns] = useState<ReadonlySet<RoutineId>>(
    () => new Set(),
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
    client.botList?.().then(
      (r) => {
        if (live) setBots(r.bots);
      },
      () => {},
    );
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

  const create = async (change: RoutineEdit & { botId?: BotId }) => {
    if (!client.routineCreate) return;
    const title = change.title.trim();
    const prompt = change.prompt.trim();
    const cron = change.cron.trim();
    const timezone = change.timezone.trim();
    const botId = change.botId ?? bots[0]?.id;
    if (!title || !prompt || !cron || !timezone || !botId) {
      setMessage(BLANK);
      return;
    }
    setBusy("create");
    setMessage(undefined);
    try {
      const { routine: created } = await client.routineCreate({
        botId,
        title,
        prompt,
        cron,
        timezone,
        enabled: change.enabled,
      });
      setCreating(false);
      setRoutines((current) => [created, ...(current ?? [])]);
      setMessage("Routine created.");
    } catch (e) {
      setMessage(why(e));
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async (routine: Routine) => {
    if (!client.routineDelete) return;
    setBusy(`delete:${routine.id}`);
    setMessage(undefined);
    try {
      await client.routineDelete(routine.id);
      setConfirmDelete(undefined);
      if (editing === routine.id) editor.close();
      if (history?.id === routine.id) setHistory(undefined);
      setRoutines((current) =>
        (current ?? []).filter((r) => r.id !== routine.id),
      );
      setMessage("Routine deleted.");
    } catch (e) {
      setMessage(why(e));
    } finally {
      setBusy(undefined);
    }
  };

  const runNow = async (routine: Routine) => {
    if (!client.routineRunNow) {
      setMessage(
        "Running a routine on demand isn't available on this Hub version yet.",
      );
      return;
    }
    setBusy(`run:${routine.id}`);
    setMessage(undefined);
    try {
      await client.routineRunNow(routine.id);
      setActiveRuns((prev) => new Set(prev).add(routine.id));
      setMessage(`Started "${routine.title}". Check its chat for the answer.`);
      const refreshed = await client.routineList().catch(() => undefined);
      if (refreshed) {
        setRoutines(refreshed.routines);
        const latest = refreshed.routines.find((r) => r.id === routine.id);
        if (latest?.lastStatus !== undefined) {
          setActiveRuns((prev) => {
            if (!prev.has(routine.id)) return prev;
            const next = new Set(prev);
            next.delete(routine.id);
            return next;
          });
        }
      }
    } catch (e) {
      const code = codeOf(e);
      if (code === ErrorCode.Conflict || code === ErrorCode.RateLimited) {
        setMessage("This routine is already running. Try again in a moment.");
      } else {
        setMessage(
          "Couldn't start this routine right now. Check your connection and try again.",
        );
      }
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Routines</h1>
          <p className="mt-1 text-sm text-muted">
            Prompts a bot runs by itself on a schedule, posting each answer to
            its own conversation.
          </p>
        </div>
        {client.routineCreate ? (
          <button
            type="button"
            className={primary}
            disabled={creating || editing !== undefined || busy !== undefined}
            onClick={() => {
              setMessage(undefined);
              setCreating(true);
            }}
          >
            + New routine
          </button>
        ) : null}
      </div>

      {creating ? (
        <RoutineForm
          mode="create"
          bots={bots}
          busy={busy === "create"}
          onSave={(change) => void create(change)}
          onCancel={() => setCreating(false)}
        />
      ) : null}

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
                  <span className="shrink-0 whitespace-nowrap rounded-card bg-surface-2 px-2 py-0.5 text-xs text-muted">
                    Paused
                  </span>
                )}
              </div>

              <p className={`text-xs text-muted ${wraps}`} dir="auto">
                {describeSchedule(routine.cron)} · {routine.timezone}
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

              <p className="text-xs text-muted">
                {lastOutcome(
                  routine,
                  busy === `run:${routine.id}` || activeRuns.has(routine.id),
                )}
              </p>

              <div className="flex flex-wrap gap-2">
                {client.routineRunNow ? (
                  <button
                    type="button"
                    className={primary}
                    disabled={busy !== undefined}
                    onClick={() => void runNow(routine)}
                  >
                    {busy === `run:${routine.id}` ? "Starting…" : "Run now"}
                  </button>
                ) : null}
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
                {client.routineDelete ? (
                  confirmDelete === routine.id ? (
                    <>
                      <button
                        type="button"
                        className="min-h-11 rounded-card bg-danger px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
                        disabled={busy !== undefined}
                        onClick={() => void remove(routine)}
                      >
                        {busy === `delete:${routine.id}`
                          ? "Deleting…"
                          : "Confirm delete"}
                      </button>
                      <button
                        type="button"
                        className={secondary}
                        disabled={busy !== undefined}
                        onClick={() => setConfirmDelete(undefined)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={secondary}
                      disabled={busy !== undefined}
                      onClick={() => setConfirmDelete(routine.id)}
                    >
                      Delete
                    </button>
                  )
                ) : null}
              </div>

              {history?.id === routine.id ? (
                <History runs={history.runs} timeZone={routine.timezone} />
              ) : null}

              {/* Right under the button that asked, not at the bottom of the list. */}
              {editing === routine.id ? (
                <div ref={editor.ref} tabIndex={-1}>
                  <RoutineForm
                    mode="edit"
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
            <span className="whitespace-nowrap text-fg">
              {RUN_STATUS[run.status]}
            </span>
            <span className="whitespace-nowrap">
              {formatAt(run.startedAt, timeZone, AT)}
            </span>
            {took ? (
              <span className="whitespace-nowrap">took {took}</span>
            ) : null}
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

type SchedulePreset =
  | { kind: "hourly" }
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; time: string; days: readonly string[] }
  | { kind: "monthly"; time: string; dayOfMonth: number }
  | { kind: "custom" };

const WEEKDAYS = [
  { value: "MON", short: "Mon", label: "Monday" },
  { value: "TUE", short: "Tue", label: "Tuesday" },
  { value: "WED", short: "Wed", label: "Wednesday" },
  { value: "THU", short: "Thu", label: "Thursday" },
  { value: "FRI", short: "Fri", label: "Friday" },
  { value: "SAT", short: "Sat", label: "Saturday" },
  { value: "SUN", short: "Sun", label: "Sunday" },
] as const;

const WEEKDAY_ORDER = new Map<string, number>(
  WEEKDAYS.map((d, i) => [d.value, i]),
);

const DOW_MAP: Record<string, string> = {
  "0": "SUN",
  "1": "MON",
  "2": "TUE",
  "3": "WED",
  "4": "THU",
  "5": "FRI",
  "6": "SAT",
  "7": "SUN",
  MON: "MON",
  TUE: "TUE",
  WED: "WED",
  THU: "THU",
  FRI: "FRI",
  SAT: "SAT",
  SUN: "SUN",
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function sortDays(days: readonly string[]): string[] {
  return [...new Set(days)].sort(
    (a, b) => (WEEKDAY_ORDER.get(a) ?? 99) - (WEEKDAY_ORDER.get(b) ?? 99),
  );
}

export function parseSchedule(cron: string): SchedulePreset {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return { kind: "custom" };
  const [minS, hourS, dom, mon, dowRaw] = parts;
  if (!minS || !hourS || !dom || !mon || !dowRaw) return { kind: "custom" };
  if (
    minS === "0" &&
    hourS === "*" &&
    dom === "*" &&
    mon === "*" &&
    dowRaw === "*"
  ) {
    return { kind: "hourly" };
  }
  if (!/^\d{1,2}$/.test(minS) || !/^\d{1,2}$/.test(hourS)) {
    return { kind: "custom" };
  }
  const min = Number(minS);
  const hour = Number(hourS);
  if (min < 0 || min > 59 || hour < 0 || hour > 23 || mon !== "*") {
    return { kind: "custom" };
  }
  const time = `${pad2(hour)}:${pad2(min)}`;
  if (/^\d{1,2}$/.test(dom) && dowRaw === "*") {
    const dayOfMonth = Number(dom);
    if (dayOfMonth >= 1 && dayOfMonth <= 28) {
      return { kind: "monthly", time, dayOfMonth };
    }
    return { kind: "custom" };
  }
  if (dom !== "*") return { kind: "custom" };
  const dow = dowRaw.toUpperCase();
  if (dow === "*") return { kind: "daily", time };
  if (dow === "MON-FRI" || dow === "1-5") return { kind: "weekdays", time };
  const dowTokens = dow.split(",").filter(Boolean);
  if (
    dowTokens.length > 0 &&
    dowTokens.every((t) => DOW_MAP[t] !== undefined)
  ) {
    const days = sortDays(dowTokens.map((t) => DOW_MAP[t] as string));
    return { kind: "weekly", time, days };
  }
  return { kind: "custom" };
}

export function buildSchedule(
  preset: SchedulePreset,
  currentCron: string,
): string {
  if (preset.kind === "hourly") return "0 * * * *";
  if (preset.kind === "custom") return currentCron;
  const [hStr, mStr] = preset.time.split(":");
  const hour = Number(hStr);
  const min = Number(mStr);
  const validTime =
    Number.isInteger(hour) &&
    Number.isInteger(min) &&
    hour >= 0 &&
    hour <= 23 &&
    min >= 0 &&
    min <= 59;
  const h = validTime ? hour : 9;
  const m = validTime ? min : 0;
  if (preset.kind === "daily") return `${m} ${h} * * *`;
  if (preset.kind === "weekdays") return `${m} ${h} * * MON-FRI`;
  if (preset.kind === "monthly") {
    const d = Math.min(28, Math.max(1, Math.trunc(preset.dayOfMonth) || 1));
    return `${m} ${h} ${d} * *`;
  }
  const days = preset.days.length > 0 ? sortDays(preset.days) : ["MON"];
  return `${m} ${h} * * ${days.join(",")}`;
}

/** Plain-English summary of a routine schedule so non-tech users never have to decode cron. */
export function describeSchedule(cron: string): string {
  const p = parseSchedule(cron);
  switch (p.kind) {
    case "hourly":
      return "Every hour";
    case "daily":
      return `Every day at ${p.time}`;
    case "weekdays":
      return `Weekdays (Mon–Fri) at ${p.time}`;
    case "weekly": {
      const names = p.days.map(
        (d) => WEEKDAYS.find((w) => w.value === d)?.label ?? d,
      );
      return `Every ${names.join(", ")} at ${p.time}`;
    }
    case "monthly":
      return `Monthly on day ${p.dayOfMonth} at ${p.time}`;
    case "custom":
      return `Custom schedule (${cron})`;
  }
}

/** A field left blank, said once: the Hub would read it as a bad schedule. */
const BLANK =
  "Fill in the name, what it does at each run, the schedule and the timezone first.";

/** Create or edit a routine: plain-English schedule picker synced with cron. */
function RoutineForm({
  mode,
  routine,
  bots,
  busy,
  onSave,
  onCancel,
}: {
  mode: "create" | "edit";
  routine?: Routine;
  bots?: readonly Bot[];
  busy: boolean;
  onSave: (change: RoutineEdit & { botId?: BotId }) => void;
  onCancel: () => void;
}) {
  const initialCron = routine?.cron ?? "0 9 * * *";
  const detectedTz = localTimezone();
  const initialTz = routine?.timezone ?? detectedTz;
  const [botId, setBotId] = useState<BotId | undefined>(
    routine?.botId ?? bots?.[0]?.id,
  );
  const [title, setTitle] = useState(routine?.title ?? "");
  const [prompt, setPrompt] = useState(routine?.prompt ?? "");
  const [cron, setCron] = useState(initialCron);
  const [preset, setPreset] = useState<SchedulePreset>(() =>
    parseSchedule(initialCron),
  );
  const [timezone, setTimezone] = useState(initialTz);
  const [enabled, setEnabled] = useState(routine?.enabled ?? true);

  const timezones = timezoneOptions(initialTz);

  const switchPresetKind = (kind: SchedulePreset["kind"]) => {
    const time = "time" in preset ? preset.time : "09:00";
    const days = "days" in preset ? preset.days : ["MON"];
    const dayOfMonth = "dayOfMonth" in preset ? preset.dayOfMonth : 1;
    const next: SchedulePreset =
      kind === "hourly"
        ? { kind: "hourly" }
        : kind === "daily"
          ? { kind: "daily", time }
          : kind === "weekdays"
            ? { kind: "weekdays", time }
            : kind === "weekly"
              ? { kind: "weekly", time, days }
              : kind === "monthly"
                ? { kind: "monthly", time, dayOfMonth }
                : { kind: "custom" };
    setPreset(next);
    if (next.kind !== "custom") {
      setCron(buildSchedule(next, cron));
    }
  };

  const updatePreset = (next: SchedulePreset) => {
    setPreset(next);
    setCron(buildSchedule(next, cron));
  };

  return (
    <form
      className="flex flex-col gap-3 rounded-card border border-border bg-surface-2 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({
          title,
          prompt,
          cron,
          timezone,
          enabled,
          ...(botId ? { botId } : {}),
        });
      }}
    >
      <h3 className={`font-medium ${wraps}`} dir="auto">
        {mode === "create"
          ? "New routine"
          : `Edit "${routine?.title ?? "routine"}"`}
      </h3>
      {mode === "create" && bots && bots.length > 0 ? (
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Assistant</span>
          <select
            className={input}
            value={botId ?? bots[0]?.id ?? ""}
            onChange={(e) => setBotId(e.target.value as BotId)}
          >
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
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
          <span className="text-muted">How often</span>
          <select
            aria-label="Schedule"
            className={input}
            value={preset.kind}
            onChange={(e) =>
              switchPresetKind(e.target.value as SchedulePreset["kind"])
            }
          >
            <option value="daily">Every day</option>
            <option value="weekdays">Weekdays (Mon–Fri)</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
            <option value="hourly">Every hour</option>
            <option value="custom">Custom (advanced)</option>
          </select>
        </label>
        {preset.kind === "daily" ||
        preset.kind === "weekdays" ||
        preset.kind === "weekly" ||
        preset.kind === "monthly" ? (
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Time</span>
            <input
              type="time"
              className={input}
              value={preset.time}
              onChange={(e) =>
                updatePreset({ ...preset, time: e.target.value || "09:00" })
              }
            />
          </label>
        ) : null}
        {preset.kind === "weekly" ? (
          <fieldset className="flex flex-col gap-1.5 text-sm md:col-span-2">
            <legend className="text-muted">Days of the week</legend>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAYS.map((d) => {
                const checked = preset.days.includes(d.value);
                return (
                  <label
                    key={d.value}
                    className={`flex min-h-11 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-card border px-2.5 py-1 text-xs font-medium md:min-h-10 ${
                      checked
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-border bg-bg text-fg"
                    }`}
                  >
                    <input
                      type="checkbox"
                      aria-label={d.label}
                      checked={checked}
                      onChange={() => {
                        const nextDays = checked
                          ? preset.days.filter((x) => x !== d.value)
                          : [...preset.days, d.value];
                        if (nextDays.length === 0) return;
                        updatePreset({ ...preset, days: sortDays(nextDays) });
                      }}
                    />
                    <span>{d.short}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : null}
        {preset.kind === "monthly" ? (
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Day of month</span>
            <select
              aria-label="Day of month"
              className={input}
              value={preset.dayOfMonth}
              onChange={(e) =>
                updatePreset({
                  ...preset,
                  dayOfMonth: Number(e.target.value) || 1,
                })
              }
            >
              {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                <option key={day} value={day}>
                  Day {day}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {preset.kind === "custom" ? (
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
        ) : null}
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Timezone</span>
          <select
            className={input}
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
          >
            {timezones.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="text-xs text-muted">
        Runs:{" "}
        <span className="font-medium text-fg">{describeSchedule(cron)}</span> (
        {timezone})
      </p>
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
          {busy ? "Saving…" : mode === "create" ? "Create routine" : "Save"}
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
