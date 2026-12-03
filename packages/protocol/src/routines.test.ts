import { describe, expect, test } from "bun:test";
import { fixtures as f } from "../testing/index.ts";
import {
  CronExpression,
  ROUTINE_PROMPT_MAX,
  Routine,
  RoutineFields,
  TimeZone,
} from "./index.ts";

describe("routines (H-30)", () => {
  test("a cron expression has exactly five fields of cron characters", () => {
    for (const ok of ["0 7 * * MON-FRI", "*/15 9-17 * * 1-5", "0 0 1,15 * *"]) {
      expect(CronExpression.safeParse(ok).success).toBe(true);
    }
    for (const bad of [
      "",
      "0 7 * *",
      "0 7 * * * *",
      "@reboot",
      "0 7 * * 1; rm -rf /",
      "0 7 * * $(id)",
      "0\t7 * * *",
      `0 7 * * ${"1,".repeat(60)}1`,
    ]) {
      expect(CronExpression.safeParse(bad).success).toBe(false);
    }
  });

  test("a timezone is a name, never a path or an offset with spaces", () => {
    for (const ok of [
      "UTC",
      "Africa/Johannesburg",
      "America/Port-au-Prince",
      "Etc/GMT+2",
    ]) {
      expect(TimeZone.safeParse(ok).success).toBe(true);
    }
    for (const bad of [
      "",
      "../etc/passwd",
      "/etc/localtime",
      "Europe/Amsterdam\n",
      "UTC +2",
    ]) {
      expect(TimeZone.safeParse(bad).success).toBe(false);
    }
  });

  test("a title can't smuggle control characters, and a prompt has a cap", () => {
    const base = {
      botId: f.ids.boss,
      title: "Morning",
      prompt: "check",
      cron: "0 7 * * *",
      timezone: "UTC",
    };
    expect(RoutineFields.safeParse(base).success).toBe(true);
    expect(
      RoutineFields.safeParse({ ...base, title: "a\u001b[31mred" }).success,
    ).toBe(false);
    expect(RoutineFields.safeParse({ ...base, title: "   " }).success).toBe(
      false,
    );
    expect(
      RoutineFields.safeParse({
        ...base,
        prompt: "x".repeat(ROUTINE_PROMPT_MAX + 1),
      }).success,
    ).toBe(false);
  });

  test("a client can't set who owns a routine or which run made it", () => {
    const parsed = RoutineFields.parse({
      botId: f.ids.boss,
      title: "t",
      prompt: "p",
      cron: "0 7 * * *",
      timezone: "UTC",
      userId: f.ids.member,
      createdInRunId: f.ids.run,
    });
    expect(parsed).not.toHaveProperty("userId");
    expect(parsed).not.toHaveProperty("createdInRunId");
  });

  test("the fixture is a valid routine, and only a rtn_ id names one", () => {
    expect(Routine.parse(f.routine)).toEqual(f.routine);
    expect(
      Routine.safeParse({ ...f.routine, id: "run_morning01" }).success,
    ).toBe(false);
  });
});
