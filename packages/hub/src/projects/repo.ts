/**
 * Projects and their cards in SQLite (H-60). Every statement is scoped by `user_id` (INV-04):
 * a project or card id alone never finds a row.
 */
import type { Database } from "bun:sqlite";
import {
  Card,
  type CardColumn,
  type CardId,
  type CardReview,
  type DevTeam,
  type DevTier,
  Lesson,
  type LessonId,
  LIMITS,
  type ModelRef,
  type NeedsYou,
  Project,
  type ProjectId,
  type ProjectLimits,
  type ProjectStatus,
  ProjectUpdateSettings,
  type ProjectWorkspace,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { CardRunCheckpoint } from "../agent/loop.ts";
import {
  compact,
  type Input,
  json,
  jsonOrNull,
  parseInput,
  parseStored,
  readJson,
} from "../storage/util.ts";

import type { CardOutcome } from "./card-outcome.ts";
import { type ProjectUsage, parseProjectUsage } from "./scheduler.ts";

interface ProjectRow {
  id: string;
  user_id: string;
  goal: string;
  status: string;
  team: string;
  limits: string;
  workspace: string;
  usage: string | null;
  update_settings: string | null;
  created_at: number;
  updated_at: number;
}

interface CardRow {
  id: string;
  project_id: string;
  user_id: string;
  title: string;
  description: string;
  done_when: string;
  deps: string;
  tier: string;
  tags: string;
  board_column: string;
  assignee: string | null;
  run_id: string | null;
  attempts: number;
  review_notes: string | null;
  review: string | null;
  needs_you: string | null;
  held: number | null;
  created_at: number;
  updated_at: number;
}

interface LessonRow {
  id: string;
  user_id: string;
  project_id: string | null;
  what_happened: string;
  root_cause: string;
  structural_fix: string;
  guard_rule: string | null;
  guard_card_id: string | null;
  status: string;
  created_at: number;
  closed_at: number | null;
}

const PROJECT_COLUMNS =
  "id, user_id, goal, status, team, limits, workspace, usage, update_settings, created_at, updated_at";
const CARD_COLUMNS = `id, project_id, user_id, title, description, done_when, deps, tier, tags,
  board_column, assignee, run_id, attempts, review_notes, review, needs_you, held,
  created_at, updated_at`;

/**
 * H-67: a card run's checkpoint as stored. A card run's messages carry no images, so text
 * is all there is; anything else fails the resume closed.
 */
const StoredCheckpoint = z.object({
  messages: z.array(
    z.discriminatedUnion("role", [
      z.object({ role: z.literal("system"), content: z.string() }),
      z.object({ role: z.literal("user"), content: z.string() }),
      z.object({
        role: z.literal("assistant"),
        content: z.string(),
        toolCalls: z
          .array(
            z.object({
              callId: z.string(),
              name: z.string(),
              args: z.record(z.string(), z.unknown()),
            }),
          )
          .optional(),
      }),
      z.object({
        role: z.literal("tool"),
        callId: z.string(),
        content: z.string(),
      }),
    ]),
  ),
  turns: z.number().int().nonnegative(),
});

/** A card run in flight (H-67): what a restart needs to resume it. */
export interface StoredCardRun {
  runId: RunId;
  cardId: CardId;
  /** Null until the run's first model turn. */
  checkpoint: CardRunCheckpoint | null;
  /** When the run last made progress (H-79's stuck check). */
  updatedAt: number;
}

/** H-80: a card run's outcome, as stored. The tick and the watchdog read these. */
export interface StoredCardOutcome {
  runId: RunId;
  projectId: ProjectId;
  cardId: CardId;
  kind: CardOutcome["kind"];
  /** Only on a `done`: the commit the worker named. */
  sha?: string;
  /** Only on a `failed`: why the run failed. */
  reason?: string;
  /** Only on a `blocked`: what the worker needs the owner to decide. */
  need?: string;
  createdAt: number;
}

export type NewProject = Omit<Input<typeof Project>, "userId" | "updatedAt">;
export type NewCard = Omit<Input<typeof Card>, "userId" | "updatedAt">;

export function projectsRepo(db: Database, now: () => number) {
  const projectFromRow = (r: ProjectRow): Project => {
    const read = (text: string, column: string) =>
      readJson(text, "project", r.id, column);
    const usage =
      r.usage === null ? undefined : parseProjectUsage(read(r.usage, "usage"));
    return parseStored(Project, "project", r.id, {
      id: r.id,
      userId: r.user_id,
      goal: r.goal,
      status: r.status,
      team: read(r.team, "team"),
      limits: read(r.limits, "limits"),
      workspace: read(r.workspace, "workspace"),
      ...(usage
        ? {
            turnsByTier: usage.turnsByTier,
            orchestratorTurns: usage.orchestratorTurns,
          }
        : {}),
      ...(r.update_settings === null
        ? {}
        : { updates: read(r.update_settings, "update_settings") }),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    });
  };

  const cardFromRow = (r: CardRow): Card => {
    const read = (text: string | null, column: string) =>
      readJson(text, "card", r.id, column);
    return parseStored(
      Card,
      "card",
      r.id,
      compact({
        id: r.id,
        projectId: r.project_id,
        userId: r.user_id,
        title: r.title,
        description: r.description,
        doneWhen: r.done_when,
        deps: read(r.deps, "deps"),
        tier: r.tier,
        tags: read(r.tags, "tags"),
        column: r.board_column,
        assignee: read(r.assignee, "assignee"),
        runId: r.run_id,
        attempts: r.attempts,
        reviewNotes: r.review_notes,
        review: read(r.review, "review"),
        needsYou: read(r.needs_you, "needs_you"),
        held: r.held === 1 ? true : null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }),
    );
  };

  const getProject = (userId: UserId, id: ProjectId): Project | null => {
    const row = db
      .query<ProjectRow, [string, string]>(
        `SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? projectFromRow(row) : null;
  };

  const getCard = (userId: UserId, id: CardId): Card | null => {
    const row = db
      .query<CardRow, [string, string]>(
        `SELECT ${CARD_COLUMNS} FROM cards WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? cardFromRow(row) : null;
  };

  /**
   * H-80: a card's outcomes, oldest first. The failed ones after the last `done` are the
   * card's consecutive failures, which is what the one retry and H-71's escalation read.
   */
  const listCardOutcomes = (
    userId: UserId,
    cardId: CardId,
  ): StoredCardOutcome[] =>
    db
      .query<
        {
          run_id: string;
          project_id: string;
          card_id: string;
          kind: string;
          sha: string | null;
          reason: string | null;
          need: string | null;
          created_at: number;
        },
        [string, string]
      >(
        `SELECT run_id, project_id, card_id, kind, sha, reason, need, created_at
         FROM card_outcomes WHERE user_id = ? AND card_id = ? ORDER BY created_at, rowid`,
      )
      .all(userId, cardId)
      .map((r) => ({
        runId: r.run_id as RunId,
        projectId: r.project_id as ProjectId,
        cardId: r.card_id as CardId,
        kind: r.kind as StoredCardOutcome["kind"],
        ...(r.sha === null ? {} : { sha: r.sha }),
        ...(r.reason === null ? {} : { reason: r.reason }),
        ...(r.need === null ? {} : { need: r.need }),
        createdAt: r.created_at,
      }));

  const lessonFromRow = (r: LessonRow): Lesson =>
    parseStored(Lesson, "lesson", r.id, {
      id: r.id,
      userId: r.user_id,
      ...(r.project_id === null ? {} : { projectId: r.project_id }),
      whatHappened: r.what_happened,
      rootCause: r.root_cause,
      structuralFix: r.structural_fix,
      ...(r.guard_rule === null ? {} : { guardRule: r.guard_rule }),
      ...(r.guard_card_id === null ? {} : { guardCardId: r.guard_card_id }),
      status: r.status,
      createdAt: r.created_at,
      ...(r.closed_at === null ? {} : { closedAt: r.closed_at }),
    });

  return {
    createProject(userId: UserId, input: NewProject): Project {
      const p = parseInput(Project, "project", {
        ...input,
        userId,
        updatedAt: input.createdAt,
      });
      db.query(
        `INSERT INTO projects (${PROJECT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        p.id,
        p.userId,
        p.goal,
        p.status,
        json(p.team),
        json(p.limits),
        json(p.workspace),
        p.turnsByTier || p.orchestratorTurns !== undefined
          ? json({
              turns:
                Object.values(p.turnsByTier ?? {}).reduce((a, b) => a + b, 0) +
                (p.orchestratorTurns ?? 0),
              tokens: 0,
              attempts: 0,
              turnsByTier: p.turnsByTier ?? {
                trivial: 0,
                low: 0,
                medium: 0,
                high: 0,
              },
              orchestratorTurns: p.orchestratorTurns ?? 0,
            })
          : null,
        p.updates ? json(p.updates) : null,
        p.createdAt,
        p.updatedAt,
      );
      return getProject(userId, p.id) as Project;
    },

    getProject,

    setUpdates(
      userId: UserId,
      id: ProjectId,
      input: ProjectUpdateSettings,
    ): Project | null {
      const updates = parseInput(
        ProjectUpdateSettings,
        "project updates",
        input,
      );
      db.query(
        "UPDATE projects SET update_settings = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(json(updates), now(), id, userId);
      return getProject(userId, id);
    },

    getUpdateState(userId: UserId, id: ProjectId): unknown {
      const row = db
        .query<{ update_state: string | null }, [string, string]>(
          "SELECT update_state FROM projects WHERE id = ? AND user_id = ?",
        )
        .get(id, userId);
      return row?.update_state
        ? readJson(row.update_state, "project", id, "update_state")
        : null;
    },

    /** H-84: the project whose card a run worked, whether it is in flight or ended. */
    projectForRun(userId: UserId, runId: RunId): ProjectId | null {
      const row = db
        .query<{ project_id: string }, [string, string, string, string]>(
          `SELECT project_id FROM card_runs WHERE run_id = ? AND user_id = ?
           UNION SELECT project_id FROM cards WHERE run_id = ? AND user_id = ?
           LIMIT 1`,
        )
        .get(runId, userId, runId, userId);
      return row ? (row.project_id as ProjectId) : null;
    },

    setUpdateState(userId: UserId, id: ProjectId, state: unknown): void {
      db.query(
        "UPDATE projects SET update_state = ? WHERE id = ? AND user_id = ?",
      ).run(json(state), id, userId);
    },

    getUsage(userId: UserId, id: ProjectId): ProjectUsage | null {
      const row = db
        .query<{ usage: string | null }, [string, string]>(
          "SELECT usage FROM projects WHERE id = ? AND user_id = ?",
        )
        .get(id, userId);
      if (!row || row.usage === null) return null;
      return parseProjectUsage(readJson(row.usage, "project", id, "usage"));
    },

    /**
     * H-78: the commit `main` is at, the one a card's branch starts at and the one a
     * reviewed commit merges into. Null until the project's workspace exists (H-72).
     */
    getMainSha(userId: UserId, id: ProjectId): string | null {
      const row = db
        .query<{ main_sha: string | null }, [string, string]>(
          "SELECT main_sha FROM projects WHERE id = ? AND user_id = ?",
        )
        .get(id, userId);
      return row?.main_sha ?? null;
    },

    /** H-78: `main` moved: the new commit is the one the next card starts at. */
    setMainSha(
      userId: UserId,
      id: ProjectId,
      sha: string | null,
    ): Project | null {
      db.query(
        "UPDATE projects SET main_sha = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(sha, now(), id, userId);
      return getProject(userId, id);
    },

    /**
     * H-85: the tick was here. `last_tick_at` moves every tick; `last_progress_at` only
     * when the tick carried out an action, so a stalled board is visible in the DB.
     */
    markTick(
      userId: UserId,
      id: ProjectId,
      at: number,
      progressed: boolean,
    ): void {
      db.query(
        `UPDATE projects SET last_tick_at = ?,
           last_progress_at = CASE WHEN ? THEN ? ELSE last_progress_at END
         WHERE id = ? AND user_id = ?`,
      ).run(at, progressed ? 1 : 0, at, id, userId);
    },

    setUsage(
      userId: UserId,
      id: ProjectId,
      usage: ProjectUsage,
    ): Project | null {
      const parsed = parseProjectUsage(usage);
      db.query(
        "UPDATE projects SET usage = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(json(parsed), now(), id, userId);
      return getProject(userId, id);
    },

    /** Newest first. */
    listProjects(userId: UserId): Project[] {
      return db
        .query<ProjectRow, [string, number]>(
          `SELECT ${PROJECT_COLUMNS} FROM projects WHERE user_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(userId, LIMITS.list)
        .map(projectFromRow);
    },

    insertCard(userId: UserId, input: NewCard): Card {
      const c = parseInput(Card, "card", {
        ...input,
        userId,
        updatedAt: input.createdAt,
      });
      db.query(
        `INSERT INTO cards (${CARD_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        c.id,
        c.projectId,
        c.userId,
        c.title,
        c.description,
        c.doneWhen,
        json(c.deps),
        c.tier,
        json(c.tags),
        c.column,
        jsonOrNull(c.assignee),
        c.runId ?? null,
        c.attempts,
        c.reviewNotes ?? null,
        jsonOrNull(c.review),
        jsonOrNull(c.needsYou),
        c.held ? 1 : null,
        c.createdAt,
        c.updatedAt,
      );
      return getCard(userId, c.id) as Card;
    },

    getCard,

    /** The project's whole board, oldest card first. */
    listCards(userId: UserId, projectId: ProjectId): Card[] {
      return db
        .query<CardRow, [string, string]>(
          `SELECT ${CARD_COLUMNS} FROM cards WHERE user_id = ? AND project_id = ?
           ORDER BY created_at, rowid`,
        )
        .all(userId, projectId)
        .map(cardFromRow);
    },

    /** Moves a card and sets or clears what it waits for from the owner (H-77). */
    setNeedsYou(
      userId: UserId,
      id: CardId,
      column: CardColumn,
      needsYou: NeedsYou | null,
    ): Card | null {
      db.query(
        `UPDATE cards SET board_column = ?, needs_you = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(column, needsYou ? json(needsYou) : null, now(), id, userId);
      return getCard(userId, id);
    },

    /** H-81: the card's text, with the owner's answer to its question added. */
    setDescription(
      userId: UserId,
      id: CardId,
      description: string,
    ): Card | null {
      db.query(
        `UPDATE cards SET description = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(description, now(), id, userId);
      return getCard(userId, id);
    },

    /** Replaces one project's team (P-12); null if `userId` has no such project. */
    setTeam(userId: UserId, id: ProjectId, team: DevTeam): Project | null {
      db.query(
        `UPDATE projects SET team = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      ).run(json(team), now(), id, userId);
      return getProject(userId, id);
    },

    /**
     * H-76: replaces a project's limits, so the cap the owner set survives a restart. The
     * whole set is replaced: leaving out `tokenCap` removes the cap.
     */
    setLimits(
      userId: UserId,
      id: ProjectId,
      limits: ProjectLimits,
    ): Project | null {
      db.query(
        `UPDATE projects SET limits = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      ).run(json(limits), now(), id, userId);
      return getProject(userId, id);
    },

    /**
     * Replaces one project's workspace (H-89's artifact roots live in it). Null if
     * `userId` has no such project.
     */
    setWorkspace(
      userId: UserId,
      id: ProjectId,
      workspace: ProjectWorkspace,
    ): Project | null {
      db.query(
        `UPDATE projects SET workspace = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      ).run(json(workspace), now(), id, userId);
      return getProject(userId, id);
    },

    /** H-74: the approval places a held card in `column` and clears its hold. */
    release(userId: UserId, id: CardId, column: CardColumn): Card | null {
      db.query(
        `UPDATE cards SET board_column = ?, held = NULL, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(column, now(), id, userId);
      return getCard(userId, id);
    },

    /** H-74: a re-plan drops the cards nothing has started. */
    deleteCard(userId: UserId, id: CardId): void {
      db.query(`DELETE FROM cards WHERE id = ? AND user_id = ?`).run(
        id,
        userId,
      );
    },

    setStatus(
      userId: UserId,
      id: ProjectId,
      status: ProjectStatus,
    ): Project | null {
      db.query(
        `UPDATE projects SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      ).run(status, now(), id, userId);
      return getProject(userId, id);
    },

    setColumn(userId: UserId, id: CardId, column: CardColumn): Card | null {
      db.query(
        `UPDATE cards SET board_column = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(column, now(), id, userId);
      return getCard(userId, id);
    },

    /**
     * H-75: records what a card's review found — the commit the reviewer saw, the card's
     * ref and the reviewer's own line on the done-when.
     */
    setReview(userId: UserId, id: CardId, review: CardReview): Card | null {
      db.query(
        `UPDATE cards SET review = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(json(review), now(), id, userId);
      return getCard(userId, id);
    },

    /** H-75: the latest reviewer's notes on the card. */
    setReviewNotes(
      userId: UserId,
      id: CardId,
      notes: string | null,
    ): Card | null {
      db.query(
        `UPDATE cards SET review_notes = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(notes, now(), id, userId);
      return getCard(userId, id);
    },

    /**
     * H-71: a card's tier, consecutive failed reviews, column and "needs you" in one write, so
     * a tier and its count can't be saved apart.
     */
    setRouting(
      userId: UserId,
      id: CardId,
      fields: {
        tier: DevTier;
        failures: number;
        column: CardColumn;
        needsYou: NeedsYou | null;
      },
    ): Card | null {
      db.query(
        `UPDATE cards SET tier = ?, review_failures = ?, board_column = ?, needs_you = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        fields.tier,
        fields.failures,
        fields.column,
        fields.needsYou ? json(fields.needsYou) : null,
        now(),
        id,
        userId,
      );
      return getCard(userId, id);
    },

    /**
     * H-67: a Ready card starts its run: In Progress, the run's id and model on the card, and
     * one more attempt, in one write. Null unless the card was Ready.
     */
    startCard(
      userId: UserId,
      id: CardId,
      runId: RunId,
      assignee: ModelRef | null,
    ): Card | null {
      const changed = db
        .query(
          `UPDATE cards SET board_column = 'in_progress', run_id = ?, assignee = ?,
             attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND user_id = ? AND board_column = 'ready'`,
        )
        .run(runId, jsonOrNull(assignee ?? undefined), now(), id, userId);
      return changed.changes === 1 ? getCard(userId, id) : null;
    },

    /**
     * H-80: the card's one retry: the same card, worked again. It stays In Progress, with a
     * new run and one more attempt. Null unless the card is being worked.
     */
    restartCard(
      userId: UserId,
      id: CardId,
      runId: RunId,
      assignee: ModelRef | null,
    ): Card | null {
      const changed = db
        .query(
          `UPDATE cards SET board_column = 'in_progress', run_id = ?, assignee = ?,
             attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND user_id = ? AND board_column = 'in_progress'`,
        )
        .run(runId, jsonOrNull(assignee ?? undefined), now(), id, userId);
      return changed.changes === 1 ? getCard(userId, id) : null;
    },

    /** H-67: records a card run in flight, so a restart can resume it. */
    insertCardRun(
      userId: UserId,
      run: { runId: RunId; projectId: ProjectId; cardId: CardId },
    ): void {
      const at = now();
      db.query(
        `INSERT INTO card_runs (run_id, user_id, project_id, card_id, checkpoint, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      ).run(run.runId, userId, run.projectId, run.cardId, at, at);
    },

    /** H-67: a card run's latest checkpoint. */
    checkpointCardRun(
      userId: UserId,
      runId: RunId,
      checkpoint: CardRunCheckpoint,
    ): void {
      db.query(
        `UPDATE card_runs SET checkpoint = ?, updated_at = ? WHERE run_id = ? AND user_id = ?`,
      ).run(json(checkpoint), now(), runId, userId);
    },

    /**
     * H-67: a project's card runs in flight, oldest first. A checkpoint that doesn't parse
     * reads as none, so its run fails rather than resuming from something the Hub didn't write.
     */
    listCardRuns(userId: UserId, projectId: ProjectId): StoredCardRun[] {
      return db
        .query<
          {
            run_id: string;
            card_id: string;
            checkpoint: string | null;
            updated_at: number;
          },
          [string, string]
        >(
          `SELECT run_id, card_id, checkpoint, updated_at FROM card_runs
           WHERE user_id = ? AND project_id = ? ORDER BY created_at, rowid`,
        )
        .all(userId, projectId)
        .map((r) => {
          let checkpoint: CardRunCheckpoint | null = null;
          if (r.checkpoint !== null) {
            try {
              const parsed = StoredCheckpoint.safeParse(
                JSON.parse(r.checkpoint),
              );
              // zod reads an absent `toolCalls` as optional-or-undefined; parsing never
              // writes the key, so the stored shape is the loop's own.
              if (parsed.success) checkpoint = parsed.data as CardRunCheckpoint;
            } catch {
              // Unreadable: no checkpoint, so no resume.
            }
          }
          return {
            runId: r.run_id as RunId,
            cardId: r.card_id as CardId,
            checkpoint,
            updatedAt: r.updated_at,
          };
        });
    },

    /** H-67: a card run ended; nothing is left to resume. */
    deleteCardRun(userId: UserId, runId: RunId): void {
      db.query("DELETE FROM card_runs WHERE run_id = ? AND user_id = ?").run(
        runId,
        userId,
      );
    },

    /**
     * H-80: a card run's outcome. One row per run that ended, so the tick and the watchdog
     * read what happened rather than guessing it from the board.
     */
    insertCardOutcome(
      userId: UserId,
      outcome: {
        runId: RunId;
        projectId: ProjectId;
        cardId: CardId;
        kind: CardOutcome["kind"];
        sha?: string | undefined;
        reason?: string | undefined;
        need?: string | undefined;
      },
    ): void {
      db.query(
        `INSERT INTO card_outcomes (run_id, user_id, project_id, card_id, kind, sha, reason, need, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        outcome.runId,
        userId,
        outcome.projectId,
        outcome.cardId,
        outcome.kind,
        outcome.sha ?? null,
        outcome.reason ?? null,
        outcome.need ?? null,
        now(),
      );
    },

    /**
     * H-80: a card's outcomes, oldest first. The failed ones after the last `done` are the
     * card's consecutive failures, which is what the one retry and H-71's escalation read.
     */
    listCardOutcomes,

    /** H-80: the card's consecutive failed outcomes, since its last `done`. */
    cardFailures(userId: UserId, cardId: CardId): number {
      const outcomes = listCardOutcomes(userId, cardId);
      let failures = 0;
      for (let i = outcomes.length - 1; i >= 0; i--) {
        const outcome = outcomes[i];
        if (outcome?.kind === "done") break;
        if (outcome?.kind === "failed") failures += 1;
      }
      return failures;
    },

    /** A card's consecutive failed reviews (H-71); 0 for a card never reviewed, or not found. */
    reviewFailures(userId: UserId, id: CardId): number {
      const row = db
        .query<{ review_failures: number | null }, [string, string]>(
          `SELECT review_failures FROM cards WHERE id = ? AND user_id = ?`,
        )
        .get(id, userId);
      return row?.review_failures ?? 0;
    },

    /**
     * H-90: the owner's lessons, newest first. `projectId` narrows to one project; no
     * project means every lesson, including the owner-wide seed (the digest's view).
     */
    listLessons(userId: UserId, projectId?: ProjectId): Lesson[] {
      const rows =
        projectId === undefined
          ? db
              .query<LessonRow, [string, number]>(
                `SELECT * FROM project_lessons WHERE user_id = ?
                 ORDER BY created_at DESC, rowid DESC LIMIT ?`,
              )
              .all(userId, LIMITS.list)
          : db
              .query<LessonRow, [string, string, number]>(
                `SELECT * FROM project_lessons WHERE user_id = ? AND project_id = ?
                 ORDER BY created_at DESC, rowid DESC LIMIT ?`,
              )
              .all(userId, projectId, LIMITS.list);
      return rows.map(lessonFromRow);
    },

    /** H-90: records one lesson. Ids and the rest are the caller's. */
    insertLesson(userId: UserId, input: Omit<Lesson, "userId">): Lesson {
      const lesson = parseInput(Lesson, "lesson", { ...input, userId });
      db.query(
        `INSERT INTO project_lessons
           (id, user_id, project_id, what_happened, root_cause, structural_fix,
            guard_rule, guard_card_id, status, created_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        lesson.id,
        userId,
        lesson.projectId ?? null,
        lesson.whatHappened,
        lesson.rootCause,
        lesson.structuralFix,
        lesson.guardRule ?? null,
        lesson.guardCardId ?? null,
        lesson.status,
        lesson.createdAt,
        lesson.closedAt ?? null,
      );
      const row = db
        .query<LessonRow, [string, string]>(
          "SELECT * FROM project_lessons WHERE id = ? AND user_id = ?",
        )
        .get(lesson.id, userId);
      return row ? lessonFromRow(row) : lesson;
    },

    /** H-90: true once the owner has the imported L1-L9 seed. */
    hasSeedLessons(userId: UserId): boolean {
      return (
        db
          .query<{ one: number }, [string]>(
            `SELECT 1 AS one FROM project_lessons
             WHERE user_id = ? AND guard_rule LIKE 'orchestrator:L%' LIMIT 1`,
          )
          .get(userId) !== null
      );
    },

    /** H-90: closes a lesson. Null when `userId` has no such lesson. */
    closeLesson(userId: UserId, lessonId: LessonId, at: number): Lesson | null {
      db.query(
        `UPDATE project_lessons SET status = 'closed', closed_at = ?
         WHERE id = ? AND user_id = ? AND status = 'open'`,
      ).run(at, lessonId, userId);
      const row = db
        .query<LessonRow, [string, string]>(
          "SELECT * FROM project_lessons WHERE id = ? AND user_id = ?",
        )
        .get(lessonId, userId);
      return row ? lessonFromRow(row) : null;
    },
  };
}

export type ProjectsRepo = ReturnType<typeof projectsRepo>;
