import { describe, expect, test } from "bun:test";
import {
  type CronSchedule,
  isTimeZone,
  nextRun,
  parseCron,
  shortestGap,
} from "./cron.ts";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

function schedule(expr: string): CronSchedule {
  const parsed = parseCron(expr);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.schedule;
}

const next = (expr: string, tz: string, after: string) =>
  iso(nextRun(schedule(expr), tz, at(after)));

describe("cron parsing (H-30)", () => {
  test("numbers, ranges, steps, lists and names all read as Vixie cron reads them", () => {
    const s = schedule("*/15 9-17/4 1,15 JAN-mar mon-FRI");
    expect(s.minutes).toEqual([0, 15, 30, 45]);
    expect(s.hours).toEqual([9, 13, 17]);
    expect([...s.days].sort((a, b) => a - b)).toEqual([1, 15]);
    expect([...s.months].sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect([...s.weekdays].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(schedule("5/20 * * * *").minutes).toEqual([5, 25, 45]);
  });

  test("weekday 7 is Sunday, like 0", () => {
    expect([...schedule("0 0 * * 7").weekdays]).toEqual([0]);
  });

  test("a bad field is refused by name, and the error never echoes the input", () => {
    const cases: [string, string][] = [
      ["60 * * * *", "minute"],
      ["* 24 * * *", "hour"],
      ["* * 0 * *", "day of month"],
      ["* * * 13 *", "month"],
      ["* * * * 8", "day of week"],
      ["5-1 * * * *", "minute"],
      ["*/0 * * * *", "minute"],
      ["1,,2 * * * *", "minute"],
      ["* * * FOO *", "month"],
      ["1-2-3 * * * *", "minute"],
      ["*/5/2 * * * *", "minute"],
    ];
    for (const [expr, fieldName] of cases) {
      const parsed = parseCron(expr);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toContain(fieldName);
        expect(parsed.error).not.toContain(expr);
      }
    }
    expect(parseCron("* * * *")).toEqual({
      ok: false,
      error: "cron: expected five fields",
    });
  });

  test("only zones the runtime knows are accepted", () => {
    expect(isTimeZone("Africa/Johannesburg")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Mars/Olympus_Mons")).toBe(false);
  });
});

describe("next run (H-30)", () => {
  test("every weekday at 7 skips the weekend, in the routine's own zone", () => {
    // Friday 2026-10-09 08:00 in Johannesburg (UTC+2): next is Monday 07:00 there.
    expect(
      next("0 7 * * MON-FRI", "Africa/Johannesburg", "2026-10-09T06:00:00Z"),
    ).toBe("2026-10-12T05:00:00.000Z");
    // Before 7 on a weekday: today.
    expect(
      next("0 7 * * MON-FRI", "Africa/Johannesburg", "2026-10-08T04:59:00Z"),
    ).toBe("2026-10-08T05:00:00.000Z");
  });

  test("the next run is strictly after the time given, never the same minute again", () => {
    expect(next("0 7 * * *", "UTC", "2026-10-08T07:00:00Z")).toBe(
      "2026-10-09T07:00:00.000Z",
    );
  });

  test("a time the clocks skip runs as far past the change, so the day's run still happens", () => {
    // Amsterdam springs forward 2026-03-29 02:00 CET → 03:00 CEST: 02:30 becomes 03:30 CEST.
    expect(next("30 2 * * *", "Europe/Amsterdam", "2026-03-28T12:00:00Z")).toBe(
      "2026-03-29T01:30:00.000Z",
    );
    // And the day after is back to 02:30 CEST.
    expect(next("30 2 * * *", "Europe/Amsterdam", "2026-03-29T01:30:00Z")).toBe(
      "2026-03-30T00:30:00.000Z",
    );
  });

  test("a time that happens twice runs once, the first time", () => {
    // Amsterdam falls back 2026-10-25 03:00 CEST → 02:00 CET: 02:30 happens twice.
    const first = next(
      "30 2 * * *",
      "Europe/Amsterdam",
      "2026-10-24T12:00:00Z",
    );
    expect(first).toBe("2026-10-25T00:30:00.000Z");
    expect(next("30 2 * * *", "Europe/Amsterdam", "2026-10-25T00:30:00Z")).toBe(
      "2026-10-26T01:30:00.000Z",
    );
  });

  test("both day fields restricted means either day runs (Vixie's rule)", () => {
    // The 1st, or a Monday: after Thursday 2026-10-01, Monday the 5th comes first.
    expect(next("0 9 1 * MON", "UTC", "2026-10-01T10:00:00Z")).toBe(
      "2026-10-05T09:00:00.000Z",
    );
    // With only the day of month restricted, Mondays don't count.
    expect(next("0 9 1 * *", "UTC", "2026-10-01T10:00:00Z")).toBe(
      "2026-11-01T09:00:00.000Z",
    );
  });

  test("a schedule that only matches a leap day finds it; one that never matches says so", () => {
    expect(next("0 0 29 2 *", "UTC", "2026-10-09T00:00:00Z")).toBe(
      "2028-02-29T00:00:00.000Z",
    );
    expect(next("0 0 31 2 *", "UTC", "2026-10-09T00:00:00Z")).toBeNull();
  });

  test("the shortest gap shows a schedule's real frequency, even one limited to an hour", () => {
    const from = at("2026-10-09T00:00:00Z");
    expect(shortestGap(schedule("* * * * *"), "UTC", from)).toBe(60_000);
    expect(shortestGap(schedule("*/2 9 * * *"), "UTC", from)).toBe(120_000);
    expect(shortestGap(schedule("0 7 * * *"), "UTC", from)).toBe(86_400_000);
    expect(shortestGap(schedule("0 0 31 2 *"), "UTC", from)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  test("a schedule whose next twelve runs look spaced out still shows its tightest gap", () => {
    // From just before the hour the first twelve runs are five minutes apart; the four
    // after them are one minute apart, every hour.
    const dense = "0,5,10,15,20,25,30,35,40,45,50,55,56,57,58,59 * * * *";
    expect(
      shortestGap(schedule(dense), "UTC", at("2026-10-09T07:59:30Z")),
    ).toBe(60_000);
    // Odd days only, so the next runs are hours apart, until the 31st runs at 23:59 and
    // the 1st at 00:00.
    expect(
      shortestGap(
        schedule("0,59 0,23 1-31/2 * *"),
        "UTC",
        at("2026-10-09T00:00:00Z"),
      ),
    ).toBe(60_000);
  });
});
