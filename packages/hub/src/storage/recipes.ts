/**
 * OB-78c: Boss's own capability recipes, per user, versioned.
 *
 * A row is one recipe with a stable id (`rcp_…`), so a selection that points at it keeps
 * working when Boss fixes it. The published document of its current version lives in
 * `recipe_versions` (the history keeps every earlier save), and `draft_json` holds the one
 * unpublished document Boss is working on. That split is what makes "saving a new version
 * keeps the previous one" true while the previous version is still being offered: an edit
 * never overwrites a document a bot might use this second.
 *
 * Everything read back is parsed with the protocol's own schemas. Every query is scoped by
 * `user_id` from the authenticated connection (INV-03/INV-04): an id that belongs to
 * another user reads exactly like a missing one (PR-29). A built-in recipe is a file with
 * its own id and never lives here, so nothing in this table can shadow one.
 */
import type { Database } from "bun:sqlite";
import {
  newId,
  Recipe,
  type RecipeErrorClass,
  type RecipeId,
  RecipeView,
  type UserId,
} from "@bokybot/protocol";
import { StorageError } from "./errors.ts";
import {
  atomically,
  bit,
  type Clock,
  compact,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

/** One recipe as the Hub keeps it: the view plus the documents behind it. */
export interface StoredRecipe {
  view: RecipeView;
  /** The published document when `view.version >= 1`. */
  published?: Recipe;
  /** The unpublished draft document, when Boss has one in progress. */
  draft?: Recipe;
  /**
   * The draft exactly as stored (Sol's review of #496): a test result is recorded only
   * against this text, so a draft replaced while a test ran never inherits its result.
   */
  draftJson?: string;
  /** Consecutive real-use `shape`/`not_found` failures; 0 when none. */
  failStreak: number;
}

/** A saved version, oldest first, for the history a screen may show. */
export interface RecipeVersion {
  version: number;
  recipe: Recipe;
  savedAt: number;
}

interface Row {
  id: string;
  user_id: string;
  name: string;
  slot: string;
  service: string;
  draft_json: string | null;
  version: number;
  status: string;
  pending: number;
  last_test_at: number | null;
  last_test_ok: number | null;
  last_test_error: string | null;
  fail_streak: number;
  created_at: number;
  updated_at: number;
  published_json?: string | null;
}

export function recipesRepo(db: Database, now: Clock = Date.now) {
  /** A document column, validated by the same schema that accepted it at save time. */
  const recipeOf = (
    text: string | null,
    id: string,
    column: string,
  ): Recipe | undefined =>
    text === null
      ? undefined
      : parseStored(Recipe, "recipe", id, readJson(text, "recipe", id, column));

  const fromRow = (row: Row): StoredRecipe => {
    const draft = recipeOf(row.draft_json, row.id, "draft_json");
    const published = recipeOf(
      row.published_json ?? null,
      row.id,
      "published_json",
    );
    const document = published ?? draft;
    if (document === undefined) {
      // Every row is created with a draft and keeps a published version after its first
      // save, so this is a hand-edited row; fail closed with the repository's own error.
      parseStored(Recipe, "recipe", row.id, {});
      throw new StorageError(
        "invalid_data",
        `stored recipe ${row.id} is empty`,
      );
    }
    const view = parseStored(
      RecipeView,
      "recipe",
      row.id,
      compact({
        id: row.id,
        userId: row.user_id,
        name: row.name,
        service: row.service,
        slot: row.slot,
        hosts: document.hosts,
        version: row.version,
        status: row.status,
        draft: draft !== undefined,
        pending: row.pending === 1 ? true : undefined,
        lastTest:
          row.last_test_at === null || row.last_test_ok === null
            ? undefined
            : {
                at: row.last_test_at,
                ok: row.last_test_ok === 1,
                error: row.last_test_error ?? undefined,
              },
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    );
    return {
      view,
      ...(published === undefined ? {} : { published }),
      ...(draft === undefined || row.draft_json === null
        ? {}
        : { draft, draftJson: row.draft_json }),
      failStreak: row.fail_streak,
    };
  };

  const get = (userId: UserId, id: RecipeId): StoredRecipe | null => {
    const row = db
      .query<Row, [string, string]>(
        `SELECT r.id, r.user_id, r.name, r.slot, r.service, r.draft_json, r.version,
           r.status, r.pending, r.last_test_at, r.last_test_ok, r.last_test_error,
           r.fail_streak, r.created_at, r.updated_at, v.json AS published_json
         FROM recipes r
         LEFT JOIN recipe_versions v ON v.recipe_id = r.id AND v.version = r.version
         WHERE r.id = ? AND r.user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    get,

    list(userId: UserId): StoredRecipe[] {
      return db
        .query<Row, [string]>(
          `SELECT r.id, r.user_id, r.name, r.slot, r.service, r.draft_json, r.version,
             r.status, r.pending, r.last_test_at, r.last_test_ok, r.last_test_error,
             r.fail_streak, r.created_at, r.updated_at, v.json AS published_json
           FROM recipes r
           LEFT JOIN recipe_versions v ON v.recipe_id = r.id AND v.version = r.version
           WHERE r.user_id = ?
           ORDER BY r.updated_at DESC, r.id`,
        )
        .all(userId)
        .map(fromRow);
    },

    /** A new recipe, unpublished: the draft document is the whole row for now. */
    create(userId: UserId, recipe: Recipe, at = now()): StoredRecipe {
      const parsed = parseInput(Recipe, "recipe", recipe);
      const id = newId("recipe");
      db.query(
        `INSERT INTO recipes
           (id, user_id, name, slot, service, draft_json, version, status, pending,
            last_test_at, last_test_ok, last_test_error, fail_streak, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'draft', 0, NULL, NULL, NULL, 0, ?, ?)`,
      ).run(
        id,
        userId,
        parsed.name,
        parsed.slot,
        parsed.service,
        JSON.stringify(parsed),
        at,
        at,
      );
      return get(userId, id) as StoredRecipe;
    },

    /**
     * Replaces the unpublished draft of a recipe the user owns, or returns null. The
     * published version, if any, is untouched: it keeps being offered until the new one is
     * saved. A replacement document has never been tested, so the last test is cleared.
     */
    draft(
      userId: UserId,
      id: RecipeId,
      recipe: Recipe,
      at = now(),
    ): StoredRecipe | null {
      if (!get(userId, id)) return null;
      const parsed = parseInput(Recipe, "recipe", recipe);
      db.query(
        `UPDATE recipes SET name = ?, slot = ?, service = ?, draft_json = ?,
           pending = 0, last_test_at = NULL, last_test_ok = NULL, last_test_error = NULL,
           updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        parsed.name,
        parsed.slot,
        parsed.service,
        JSON.stringify(parsed),
        at,
        id,
        userId,
      );
      return get(userId, id);
    },

    /**
     * Records one test of the draft that was tested, given as its stored text. Sol's review
     * of #496: a test is slow (an approval card, a model list, the far end), and the draft
     * can be replaced meanwhile; the result lands only if that exact draft is still the
     * current one. Null when it doesn't (or for another user's id).
     */
    recordTest(
      userId: UserId,
      id: RecipeId,
      testedDraftJson: string,
      at: number,
      ok: boolean,
      errorClass?: RecipeErrorClass,
    ): StoredRecipe | null {
      const result = db
        .query(
          `UPDATE recipes SET last_test_at = ?, last_test_ok = ?, last_test_error = ?,
             updated_at = ?
           WHERE id = ? AND user_id = ? AND draft_json = ?`,
        )
        .run(
          at,
          bit(ok),
          ok ? null : (errorClass ?? null),
          at,
          id,
          userId,
          testedDraftJson,
        );
      return result.changes === 0 ? null : get(userId, id);
    },

    /** Marks the draft as waiting for the owner (an unattended save, OB-64). */
    stageSave(userId: UserId, id: RecipeId, at = now()): StoredRecipe | null {
      const stored = get(userId, id);
      if (!stored?.draft) return null;
      db.query(
        "UPDATE recipes SET pending = 1, updated_at = ? WHERE id = ? AND user_id = ?",
      ).run(at, id, userId);
      return get(userId, id);
    },

    /**
     * Publishes the draft as the next version. The previous published document is already
     * in `recipe_versions`, so nothing is lost. Null when the user has no such recipe or
     * there is no draft to publish.
     */
    publish(userId: UserId, id: RecipeId, at = now()): StoredRecipe | null {
      const stored = get(userId, id);
      if (!stored?.draft) return null;
      const draft = stored.draft;
      let published = false;
      atomically(db, () => {
        const row = db
          .query<
            {
              version: number;
              draft_json: string | null;
              last_test_ok: number | null;
            },
            [string, string]
          >(
            "SELECT version, draft_json, last_test_ok FROM recipes WHERE id = ? AND user_id = ?",
          )
          .get(id, userId);
        // Only the draft read above, and only once its own test passed (Sol's review of #496).
        if (
          !row ||
          row.draft_json !== stored.draftJson ||
          row.last_test_ok !== 1
        )
          return;
        published = true;
        const version = row.version + 1;
        db.query(
          `INSERT INTO recipe_versions (recipe_id, user_id, version, json, saved_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(id, userId, version, JSON.stringify(draft), at);
        db.query(
          `UPDATE recipes SET draft_json = NULL, version = ?, status = 'active',
             pending = 0, fail_streak = 0,
             last_test_at = COALESCE(last_test_at, ?), updated_at = ?
           WHERE id = ? AND user_id = ?`,
        ).run(version, at, at, id, userId);
      });
      return published ? get(userId, id) : null;
    },

    /**
     * Real use of the published recipe: a success clears the streak; a `shape` or
     * `not_found` failure adds to it, and the third in a row marks the recipe broken. Any
     * other class (`auth`, `quota`, …) is not the recipe's fault and clears it. Returns
     * `justBroke` true only on the transition, so the owner is told once.
     */
    recordUse(
      userId: UserId,
      id: RecipeId,
      ok: boolean,
      errorClass: RecipeErrorClass | undefined,
      at = now(),
    ): { recipe: StoredRecipe; justBroke: boolean } | null {
      const stored = get(userId, id);
      if (!stored) return null;
      if (stored.view.status !== "active") {
        return { recipe: stored, justBroke: false };
      }
      const counts =
        !ok && (errorClass === "shape" || errorClass === "not_found");
      const streak = counts ? stored.failStreak + 1 : 0;
      const broke = streak >= 3;
      db.query(
        `UPDATE recipes SET fail_streak = ?, status = ?, updated_at = ?
         WHERE id = ? AND user_id = ?`,
      ).run(broke ? 0 : streak, broke ? "broken" : "active", at, id, userId);
      return {
        recipe: (get(userId, id) as StoredRecipe) ?? stored,
        justBroke: broke,
      };
    },

    remove(userId: UserId, id: RecipeId): boolean {
      return (
        db
          .query("DELETE FROM recipes WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    versions(userId: UserId, id: RecipeId): RecipeVersion[] {
      return db
        .query<
          { version: number; json: string; saved_at: number },
          [string, string]
        >(
          `SELECT version, json, saved_at FROM recipe_versions
           WHERE recipe_id = ? AND user_id = ? ORDER BY version`,
        )
        .all(id, userId)
        .flatMap((row) => {
          const recipe = recipeOf(row.json, id, "json");
          return recipe === undefined
            ? []
            : [{ version: row.version, recipe, savedAt: row.saved_at }];
        });
    },
  };
}

export type RecipesRepo = ReturnType<typeof recipesRepo>;
