import type { Database } from "bun:sqlite";
import {
  type RunId,
  TraceStep,
  type TraceStepId,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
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

/**
 * Trace steps (reasoning, tool call, tool result, note). The run and conversation must
 * belong to the same user (composite foreign key). The identity of a step is in columns;
 * its kind-specific part (text, tool, args, output, trust, ...) is one JSON `data` column,
 * so additive protocol fields need no migration. Tool-result defaults (`trust:
 * "untrusted"`, `truncated: false`) come from the protocol schema.
 *
 * Steps follow the event stream's rule: `put` is an upsert keyed by id (a step is written
 * again when it ends). It may only change `endedAt`, `usage` and the kind-specific data:
 * re-using an id for a different user, run, kind, index or start is refused.
 */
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

  const get = (userId: UserId, id: TraceStepId): TraceStep | null => {
    const row = db
      .query<StepRow, [string, string]>(
        `SELECT id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data
         FROM trace_steps WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    /** Inserts the step, or updates it if the same step (same id and identity) exists. */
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
      const result = db
        .query(
          `INSERT INTO trace_steps
             (id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             ended_at = excluded.ended_at, usage = excluded.usage, data = excluded.data
           WHERE trace_steps.user_id = excluded.user_id
             AND trace_steps.run_id = excluded.run_id
             AND trace_steps.conversation_id = excluded.conversation_id
             AND trace_steps.step_index = excluded.step_index
             AND trace_steps.kind = excluded.kind
             AND trace_steps.started_at = excluded.started_at`,
        )
        .run(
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
      return get(userId, id) as TraceStep;
    },

    get,

    /** A run's steps in order. */
    listForRun(userId: UserId, runId: RunId): TraceStep[] {
      return db
        .query<StepRow, [string, string]>(
          `SELECT id, user_id, run_id, conversation_id, step_index, kind, started_at, ended_at, usage, data
           FROM trace_steps WHERE user_id = ? AND run_id = ?
           ORDER BY step_index, started_at, rowid`,
        )
        .all(userId, runId)
        .map(fromRow);
    },

    delete(userId: UserId, id: TraceStepId): boolean {
      return (
        db
          .query("DELETE FROM trace_steps WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },
  };
}

export type TraceStepsRepo = ReturnType<typeof traceStepsRepo>;
