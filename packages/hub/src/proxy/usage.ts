import type { Database } from "bun:sqlite";
import type { DeviceId, UserId } from "@bokybot/protocol";

export interface DayUsage {
  day: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** The UTC day of a timestamp, as the table keys it. */
export const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/** LLM proxy usage and budgets (H-18). Every statement is scoped by the user. */
export function usageRepo(db: Database) {
  return {
    add(
      userId: UserId,
      deviceId: DeviceId,
      day: string,
      inputTokens: number,
      outputTokens: number,
    ): void {
      db.query(
        `INSERT INTO llm_usage (user_id, day, device_id, requests, input_tokens, output_tokens)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (user_id, day, device_id) DO UPDATE SET
           requests = requests + 1,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens`,
      ).run(userId, day, deviceId, inputTokens, outputTokens);
    },

    /** Tokens the user spent on `day`, across their devices. */
    spent(userId: UserId, day: string): number {
      const row = db
        .query<{ t: number | null }, [string, string]>(
          "SELECT SUM(input_tokens + output_tokens) AS t FROM llm_usage WHERE user_id = ? AND day = ?",
        )
        .get(userId, day);
      return row?.t ?? 0;
    },

    /** The user's last `days` days with any use, newest first. */
    recent(userId: UserId, sinceDay: string): DayUsage[] {
      return db
        .query<
          {
            day: string;
            requests: number;
            input_tokens: number;
            output_tokens: number;
          },
          [string, string]
        >(
          `SELECT day, SUM(requests) AS requests, SUM(input_tokens) AS input_tokens,
                  SUM(output_tokens) AS output_tokens
           FROM llm_usage WHERE user_id = ? AND day >= ?
           GROUP BY day ORDER BY day DESC`,
        )
        .all(userId, sinceDay)
        .map((r) => ({
          day: r.day,
          requests: r.requests,
          inputTokens: r.input_tokens,
          outputTokens: r.output_tokens,
        }));
    },

    budget(userId: UserId): number | null {
      return (
        db
          .query<{ daily_tokens: number }, [string]>(
            "SELECT daily_tokens FROM llm_budgets WHERE user_id = ?",
          )
          .get(userId)?.daily_tokens ?? null
      );
    },

    setBudget(userId: UserId, dailyTokens: number | null): void {
      if (dailyTokens === null) {
        db.query("DELETE FROM llm_budgets WHERE user_id = ?").run(userId);
        return;
      }
      db.query(
        `INSERT INTO llm_budgets (user_id, daily_tokens) VALUES (?, ?)
         ON CONFLICT (user_id) DO UPDATE SET daily_tokens = excluded.daily_tokens`,
      ).run(userId, dailyTokens);
    },
  };
}

export type UsageRepo = ReturnType<typeof usageRepo>;
