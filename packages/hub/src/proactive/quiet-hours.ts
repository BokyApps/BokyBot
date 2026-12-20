import { isTimeZone, wallTime } from "../routines/cron.ts";

const parseMinutes = (hhmm: string): number | null => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Whether `nowMs` falls inside `[start, end)` in `timeZone` (supports overnight wrap). */
export function isInQuietHours(
  nowMs: number,
  start?: string,
  end?: string,
  timeZone?: string,
): boolean {
  if (!start || !end) return false;
  const s = parseMinutes(start);
  const e = parseMinutes(end);
  if (s === null || e === null || s === e) return false;
  const w = wallTime(
    nowMs,
    timeZone && isTimeZone(timeZone) ? timeZone : "UTC",
  );
  const min = w.hour * 60 + w.minute;
  return s < e ? min >= s && min < e : min >= s || min < e;
}
