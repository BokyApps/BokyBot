/**
 * Cron schedules read in an IANA timezone (H-30), with no dependency: the Hub ships as a
 * container and every dependency is paid for three times (AGENTS.md §4).
 *
 * Five fields, `minute hour day-of-month month day-of-week`, as Vixie cron reads them:
 * numbers, `*`, ranges `a-b`, steps `*\/n`, `a-b/n` and `a/n`, lists, and three-letter month
 * and weekday names. Day-of-week 7 is Sunday too. When both day fields are restricted a day
 * matching either runs (Vixie's rule), so `0 9 1 * MON` is "the 1st, and every Monday".
 *
 * Wall-clock time in the zone decides, across daylight-saving changes:
 *  - a time the clocks skip (02:30 on a spring-forward night) runs at the same distance
 *    past the change (03:30), so a daily routine still runs that day;
 *  - a time that happens twice (01:30 on a fall-back night) runs once, the first time.
 */

export interface CronSchedule {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly daysRestricted: boolean;
  readonly weekdaysRestricted: boolean;
}

export type CronParse =
  | { ok: true; schedule: CronSchedule }
  | { ok: false; error: string };

const MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  /** Where names start counting: JAN is 1, SUN is 0. */
  nameBase?: number;
}

const FIELDS: readonly FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { name: "day of week", min: 0, max: 7, names: WEEKDAYS, nameBase: 0 },
];

function value(text: string, spec: FieldSpec): number | null {
  if (/^[0-9]{1,2}$/.test(text)) {
    const n = Number(text);
    return n >= spec.min && n <= spec.max ? n : null;
  }
  const i = spec.names?.indexOf(text.toUpperCase()) ?? -1;
  return i >= 0 ? i + (spec.nameBase ?? 0) : null;
}

/** One field's values, or the reason it can't be read (naming the field, never echoing it). */
function field(text: string, spec: FieldSpec): Set<number> | string {
  const out = new Set<number>();
  const bad = `cron: the ${spec.name} field isn't valid`;
  for (const item of text.split(",")) {
    const [range, stepText, extra] = item.split("/");
    if (range === undefined || extra !== undefined || range === "") return bad;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^[0-9]{1,2}$/.test(stepText)) return bad;
      step = Number(stepText);
      if (step < 1 || step > spec.max) return bad;
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = spec.min;
      hi = spec.max;
    } else {
      const [a, b, more] = range.split("-");
      if (a === undefined || more !== undefined) return bad;
      const from = value(a, spec);
      if (from === null) return bad;
      lo = from;
      if (b !== undefined) {
        const to = value(b, spec);
        if (to === null || to < from) return bad;
        hi = to;
      } else {
        // `a/n` runs from a to the end of the range, as Vixie cron reads it.
        hi = stepText !== undefined ? spec.max : from;
      }
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronParse {
  const parts = expr.trim().split(/ +/);
  if (parts.length !== 5) {
    return { ok: false, error: "cron: expected five fields" };
  }
  const sets: Set<number>[] = [];
  for (const [i, spec] of FIELDS.entries()) {
    const set = field(parts[i] ?? "", spec);
    if (typeof set === "string") return { ok: false, error: set };
    sets.push(set);
  }
  const [minutes, hours, days, months, weekdays] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (weekdays.delete(7)) weekdays.add(0);
  return {
    ok: true,
    schedule: {
      minutes: [...minutes].sort((a, b) => a - b),
      hours: [...hours].sort((a, b) => a - b),
      days,
      months,
      weekdays,
      daysRestricted: !(parts[2] ?? "").startsWith("*"),
      weekdaysRestricted: !(parts[4] ?? "").startsWith("*"),
    },
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Whether the runtime knows this IANA zone. */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The wall-clock time in `timeZone` at instant `ms`. */
export function wallTime(ms: number, timeZone: string): WallTime {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(ms)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year ?? 0,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
  };
}

/** How far the zone's wall clock is ahead of UTC at `ms`, to the minute. */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallTime(ms, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  return asUtc - Math.floor(ms / 60_000) * 60_000;
}

const HOUR = 3_600_000;

/** The instant a wall-clock time happens in the zone (the rules in this file's header). */
function instantOf(w: WallTime, timeZone: string): number {
  const naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  // The offsets either side of any change near this time; zones change at most once a day.
  const before = naive - offsetAt(naive - 12 * HOUR, timeZone);
  const after = naive - offsetAt(naive + 12 * HOUR, timeZone);
  const real = [before, after].filter((t) => {
    const back = wallTime(t, timeZone);
    return back.hour === w.hour && back.minute === w.minute;
  });
  if (real.length > 0) return Math.min(...real);
  // Skipped by the clocks: read with the offset from before the change, it lands as far past
  // the change as it was meant to be past the hour.
  return before;
}

/** How far ahead `nextRun` looks: enough for any Feb 29 on a weekday-restricted schedule. */
const SEARCH_DAYS = 366 * 8;

/** The first time the schedule runs strictly after `after`, or null if it never does. */
export function nextRun(
  schedule: CronSchedule,
  timeZone: string,
  after: number,
): number | null {
  const start = wallTime(after, timeZone);
  const startMinute = start.hour * 60 + start.minute;
  for (let d = 0; d < SEARCH_DAYS; d++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + d));
    const day = date.getUTCDate();
    const month = date.getUTCMonth() + 1;
    if (!schedule.months.has(month)) continue;
    const dayHit = schedule.days.has(day);
    const weekdayHit = schedule.weekdays.has(date.getUTCDay());
    const matches =
      schedule.daysRestricted && schedule.weekdaysRestricted
        ? dayHit || weekdayHit
        : (!schedule.daysRestricted || dayHit) &&
          (!schedule.weekdaysRestricted || weekdayHit);
    if (!matches) continue;
    for (const hour of schedule.hours) {
      for (const minute of schedule.minutes) {
        // On the first day, times well before now can't be next; the slack covers a
        // daylight-saving change between them.
        if (d === 0 && hour * 60 + minute < startMinute - 180) continue;
        const t = instantOf(
          {
            year: date.getUTCFullYear(),
            month,
            day,
            hour,
            minute,
          },
          timeZone,
        );
        if (t > after) return t;
      }
    }
  }
  return null;
}

/**
 * The shortest gap between runs: how often a schedule really runs, so one that would run
 * every minute can be refused before it costs anything. Infinite when it never runs.
 *
 * Every day that runs repeats the same hours × minutes, so the tightest pair within a day is
 * computed exactly, and the pair across midnight is counted as if the next day runs too. A
 * sample of the next `count` runs alone could be dodged: from just before the hour,
 * `0,5,…,55,56,57,58,59` shows twelve runs five minutes apart (H-30 review). The sample
 * still runs, for what daylight-saving changes add.
 */
export function shortestGap(
  schedule: CronSchedule,
  timeZone: string,
  from: number,
  count = 12,
): number {
  let gap = Number.POSITIVE_INFINITY;
  let prev = nextRun(schedule, timeZone, from);
  if (prev === null) return gap;
  const times = schedule.hours.flatMap((h) =>
    schedule.minutes.map((m) => h * 60 + m),
  );
  const first = times[0];
  const last = times[times.length - 1];
  if (first !== undefined && last !== undefined) {
    gap = (24 * 60 - last + first) * 60_000;
  }
  for (let i = 1; i < times.length; i++) {
    gap = Math.min(gap, ((times[i] ?? 0) - (times[i - 1] ?? 0)) * 60_000);
  }
  for (let i = 1; i < count && prev !== null; i++) {
    const next = nextRun(schedule, timeZone, prev);
    if (next === null) break;
    gap = Math.min(gap, next - prev);
    prev = next;
  }
  return gap;
}
