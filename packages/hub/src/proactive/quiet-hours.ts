import { isTimeZone, wallTime } from "../routines/cron.ts";

function parseMinutes(hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Whether `nowMs` falls inside `[start, end)` in `timeZone` wall-clock time.
 * Supports same-day (`09:00`–`17:00`) and overnight (`22:00`–`07:00`) ranges.
 */
export function isInQuietHours(
  nowMs: number,
  start?: string,
  end?: string,
  timeZone?: string,
): boolean {
  if (!start || !end) return false;
  const startMin = parseMinutes(start);
  const endMin = parseMinutes(end);
  if (startMin === null || endMin === null || startMin === endMin) {
    return false;
  }
  const tz = timeZone && isTimeZone(timeZone) ? timeZone : "UTC";
  const w = wallTime(nowMs, tz);
  const minuteOfDay = w.hour * 60 + w.minute;
  if (startMin < endMin) {
    return minuteOfDay >= startMin && minuteOfDay < endMin;
  }
  return minuteOfDay >= startMin || minuteOfDay < endMin;
}
