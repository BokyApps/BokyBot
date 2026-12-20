import type { Database } from "bun:sqlite";
import type { DeviceId, UserId } from "@bokybot/protocol";

export interface DayUsage {
  day: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/** User-scoped LLM proxy usage and daily budgets (H-18). */
export function usageRepo(db: Database) {
  const qAdd = db.query<void, [string, string, string, number, number]>(
    `INSERT INTO llm_usage (user_id, day, device_id, requests, input_tokens, output_tokens)
     VALUES (?, ?, ?, 1, ?, ?)
     ON CONFLICT (user_id, day, device_id) DO UPDATE SET
       requests = requests + 1,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens`,
  );
  const qSpent = db.query<{ t: number | null }, [string, string]>(
    "SELECT SUM(input_tokens + output_tokens) AS t FROM llm_usage WHERE user_id = ? AND day = ?",
  );
  const qRecent = db.query<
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
  );
  const qBudget = db.query<{ daily_tokens: number }, [string]>(
    "SELECT daily_tokens FROM llm_budgets WHERE user_id = ?",
  );
  const qSetBudget = db.query<void, [string, number]>(
    `INSERT INTO llm_budgets (user_id, daily_tokens) VALUES (?, ?)
     ON CONFLICT (user_id) DO UPDATE SET daily_tokens = excluded.daily_tokens`,
  );
  const qDelBudget = db.query<void, [string]>(
    "DELETE FROM llm_budgets WHERE user_id = ?",
  );
  return {
    add: (
      userId: UserId,
      deviceId: DeviceId,
      day: string,
      inputTokens: number,
      outputTokens: number,
    ) => void qAdd.run(userId, day, deviceId, inputTokens, outputTokens),
    spent: (userId: UserId, day: string) => qSpent.get(userId, day)?.t ?? 0,
    recent: (userId: UserId, sinceDay: string): DayUsage[] =>
      qRecent.all(userId, sinceDay).map((r) => ({
        day: r.day,
        requests: r.requests,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
      })),
    budget: (userId: UserId) => qBudget.get(userId)?.daily_tokens ?? null,
    setBudget(userId: UserId, dailyTokens: number | null) {
      if (dailyTokens === null) qDelBudget.run(userId);
      else qSetBudget.run(userId, dailyTokens);
    },
  };
}

export type UsageRepo = ReturnType<typeof usageRepo>;
