import type { Database } from "bun:sqlite";
import {
  type RunId,
  TraceStep,
  type TraceStepId,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  type Bind,
  compact,
  type DistributiveOmit,
  type Input,
  json,
  jsonOrNull,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

interface StepRow {
  id: string;
  user_id: string;
  run_id: string;
  conversation_id: string;
  step_index: number;
  kind: string;
  started_at: number;
  ended_at: number | null;
  usage: string | null;
  data: string;
}

export type NewTraceStep = DistributiveOmit<
  Input<typeof TraceStep>,
  "id" | "userId"
> & { id: TraceStepId };

export function traceStepsRepo(db: Database) {
  const fromRow = (r: StepRow): TraceStep =>
    parseStored(TraceStep, "trace step", r.id, {
      ...(readJson(r.data, "trace step", r.id, "data") as object),
      ...compact({
        id: r.id,
        userId: r.user_id,
        runId: r.run_id,
        conversationId: r.conversation_id,
        index: r.step_index,
        kind: r.kind,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        usage: readJson(r.usage, "trace step", r.id, "usage"),
      }),
    });

  const qGet = db.query<StepRow, [string, string]>(
    `SELECT id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data FROM trace_steps WHERE id = ? AND user_id = ?`,
  );
  const qPut = db.query<void, Bind[]>(
    `INSERT INTO trace_steps (id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       ended_at = excluded.ended_at, usage = excluded.usage, data = excluded.data
     WHERE trace_steps.user_id = excluded.user_id
       AND trace_steps.run_id = excluded.run_id
       AND trace_steps.conversation_id = excluded.conversation_id
       AND trace_steps.step_index = excluded.step_index
       AND trace_steps.kind = excluded.kind
       AND trace_steps.started_at = excluded.started_at`,
  );
  const qListForRun = db.query<StepRow, [string, string]>(
    `SELECT id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data FROM trace_steps WHERE user_id = ? AND run_id = ?
     ORDER BY step_index, started_at, rowid`,
  );
  const qListToolStepsForRuns = db.query<StepRow, [string, string]>(
    `SELECT id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data
     FROM trace_steps
     WHERE user_id = ?
       AND run_id IN (SELECT value FROM json_each(?))
       AND kind IN ('tool_call', 'tool_result')
     ORDER BY run_id, step_index, started_at, rowid`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM trace_steps WHERE id = ? AND user_id = ?",
  );

  return {
    put(userId: UserId, input: NewTraceStep): TraceStep {
      const step = parseInput(TraceStep, "trace step", { ...input, userId });
      const {
        id,
        userId: owner,
        runId,
        conversationId,
        index,
        kind,
        startedAt,
        endedAt,
        usage,
        ...rest
      } = step;
      const result = qPut.run(
        id,
        owner,
        runId,
        conversationId,
        index,
        kind,
        startedAt,
        endedAt ?? null,
        jsonOrNull(usage),
        json(rest),
      );
      if (result.changes === 0) {
        throw new StorageError(
          "invariant",
          `trace step ${id} already exists as a different step`,
        );
      }
      return step;
    },

    get(userId: UserId, id: TraceStepId): TraceStep | null {
      const row = qGet.get(id, userId);
      return row ? fromRow(row) : null;
    },

    listForRun(userId: UserId, runId: RunId): TraceStep[] {
      return qListForRun.all(userId, runId).map(fromRow);
    },

    listToolStepsForRuns(
      userId: UserId,
      runIds: readonly RunId[],
    ): Map<RunId, TraceStep[]> {
      const grouped = new Map<RunId, TraceStep[]>();
      if (runIds.length === 0) return grouped;
      for (const row of qListToolStepsForRuns.all(userId, json(runIds))) {
        const step = fromRow(row);
        const list = grouped.get(step.runId);
        if (list) list.push(step);
        else grouped.set(step.runId, [step]);
      }
      return grouped;
    },

    delete(userId: UserId, id: TraceStepId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },
  };
}

export type TraceStepsRepo = ReturnType<typeof traceStepsRepo>;
