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
  type Bind,
  bit,
  type Clock,
  compact,
  parseInput,
  parseStored,
  readJson,
} from "./util.ts";

export interface StoredRecipe {
  view: RecipeView;
  published?: Recipe;
  draft?: Recipe;
  draftJson?: string;
  failStreak: number;
}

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

  const qGet = db.query<Row, [string, string]>(
    `SELECT r.id, r.user_id, r.name, r.slot, r.service, r.draft_json, r.version, r.status, r.pending, r.last_test_at, r.last_test_ok, r.last_test_error, r.fail_streak, r.created_at, r.updated_at, v.json AS published_json FROM recipes r
     LEFT JOIN recipe_versions v ON v.recipe_id = r.id AND v.version = r.version
     WHERE r.id = ? AND r.user_id = ?`,
  );
  const qList = db.query<Row, [string]>(
    `SELECT r.id, r.user_id, r.name, r.slot, r.service, r.draft_json, r.version, r.status, r.pending, r.last_test_at, r.last_test_ok, r.last_test_error, r.fail_streak, r.created_at, r.updated_at, v.json AS published_json FROM recipes r
     LEFT JOIN recipe_versions v ON v.recipe_id = r.id AND v.version = r.version
     WHERE r.user_id = ? ORDER BY r.updated_at DESC, r.id`,
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO recipes
       (id, user_id, name, slot, service, draft_json, version, status, pending,
        last_test_at, last_test_ok, last_test_error, fail_streak, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'draft', 0, NULL, NULL, NULL, 0, ?, ?)`,
  );
  const qUpdateDraft = db.query<void, Bind[]>(
    `UPDATE recipes SET name = ?, slot = ?, service = ?, draft_json = ?,
       pending = 0, last_test_at = NULL, last_test_ok = NULL, last_test_error = NULL, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qRecordTest = db.query<void, Bind[]>(
    `UPDATE recipes SET last_test_at = ?, last_test_ok = ?, last_test_error = ?, updated_at = ?
     WHERE id = ? AND user_id = ? AND draft_json = ?`,
  );
  const qStageSave = db.query<void, [number, string, string]>(
    "UPDATE recipes SET pending = 1, updated_at = ? WHERE id = ? AND user_id = ?",
  );
  const qPublishCheck = db.query<
    { version: number; draft_json: string | null; last_test_ok: number | null },
    [string, string]
  >(
    "SELECT version, draft_json, last_test_ok FROM recipes WHERE id = ? AND user_id = ?",
  );
  const qInsertVersion = db.query<void, Bind[]>(
    "INSERT INTO recipe_versions (recipe_id, user_id, version, json, saved_at) VALUES (?, ?, ?, ?, ?)",
  );
  const qPublishUpdate = db.query<void, Bind[]>(
    `UPDATE recipes SET draft_json = NULL, version = ?, status = 'active',
       pending = 0, fail_streak = 0, last_test_at = COALESCE(last_test_at, ?), updated_at = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qRecordUse = db.query<void, [number, string, number, string, string]>(
    "UPDATE recipes SET fail_streak = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?",
  );
  const qRemove = db.query<void, [string, string]>(
    "DELETE FROM recipes WHERE id = ? AND user_id = ?",
  );
  const qVersions = db.query<
    { version: number; json: string; saved_at: number },
    [string, string]
  >(
    "SELECT version, json, saved_at FROM recipe_versions WHERE recipe_id = ? AND user_id = ? ORDER BY version",
  );

  const get = (userId: UserId, id: RecipeId): StoredRecipe | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    get,

    list(userId: UserId): StoredRecipe[] {
      return qList.all(userId).map(fromRow);
    },

    create(userId: UserId, recipe: Recipe, at = now()): StoredRecipe {
      const parsed = parseInput(Recipe, "recipe", recipe);
      const id = newId("recipe");
      const draftJson = JSON.stringify(parsed);
      qInsert.run(
        id,
        userId,
        parsed.name,
        parsed.slot,
        parsed.service,
        draftJson,
        at,
        at,
      );
      return {
        view: parseStored(RecipeView, "recipe", id, {
          id,
          userId,
          name: parsed.name,
          service: parsed.service,
          slot: parsed.slot,
          hosts: parsed.hosts,
          version: 0,
          status: "draft",
          draft: true,
          createdAt: at,
          updatedAt: at,
        }),
        draft: parsed,
        draftJson,
        failStreak: 0,
      };
    },

    draft(
      userId: UserId,
      id: RecipeId,
      recipe: Recipe,
      at = now(),
    ): StoredRecipe | null {
      if (!get(userId, id)) return null;
      const parsed = parseInput(Recipe, "recipe", recipe);
      qUpdateDraft.run(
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

    recordTest(
      userId: UserId,
      id: RecipeId,
      testedDraftJson: string,
      at: number,
      ok: boolean,
      errorClass?: RecipeErrorClass,
    ): StoredRecipe | null {
      const res = qRecordTest.run(
        at,
        bit(ok),
        ok ? null : (errorClass ?? null),
        at,
        id,
        userId,
        testedDraftJson,
      );
      return res.changes === 0 ? null : get(userId, id);
    },

    stageSave(userId: UserId, id: RecipeId, at = now()): StoredRecipe | null {
      const stored = get(userId, id);
      if (!stored?.draft) return null;
      qStageSave.run(at, id, userId);
      return {
        ...stored,
        view: { ...stored.view, pending: true, updatedAt: at },
      };
    },

    publish(userId: UserId, id: RecipeId, at = now()): StoredRecipe | null {
      const stored = get(userId, id);
      if (!stored?.draft) return null;
      const draft = stored.draft;
      let published = false;
      atomically(db, () => {
        const row = qPublishCheck.get(id, userId);
        if (
          !row ||
          row.draft_json !== stored.draftJson ||
          row.last_test_ok !== 1
        )
          return;
        published = true;
        const version = row.version + 1;
        qInsertVersion.run(id, userId, version, JSON.stringify(draft), at);
        qPublishUpdate.run(version, at, at, id, userId);
      });
      return published ? get(userId, id) : null;
    },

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
      const nextStatus = broke ? "broken" : "active";
      const nextStreak = broke ? 0 : streak;
      qRecordUse.run(nextStreak, nextStatus, at, id, userId);
      return {
        recipe: {
          ...stored,
          view: { ...stored.view, status: nextStatus, updatedAt: at },
          failStreak: nextStreak,
        },
        justBroke: broke,
      };
    },

    remove(userId: UserId, id: RecipeId): boolean {
      return qRemove.run(id, userId).changes > 0;
    },

    versions(userId: UserId, id: RecipeId): RecipeVersion[] {
      return qVersions.all(id, userId).flatMap((row) => {
        const recipe = recipeOf(row.json, id, "json");
        return recipe === undefined
          ? []
          : [{ version: row.version, recipe, savedAt: row.saved_at }];
      });
    },
  };
}

export type RecipesRepo = ReturnType<typeof recipesRepo>;
