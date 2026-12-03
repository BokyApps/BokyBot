import type { Database } from "bun:sqlite";
import {
  ModelPreset,
  type ModelPresetId,
  type UserId,
} from "@bokybot/protocol";
import {
  applyPatch,
  compact,
  type Input,
  type Patch,
  parseInput,
  parseStored,
} from "./util.ts";

interface ModelPresetRow {
  id: string;
  user_id: string;
  scope: string;
  name: string;
  provider_id: string;
  model: string;
  temperature: number | null;
  thinking_budget: number | null;
  created_at: number;
}

export type NewModelPreset = Omit<
  Input<typeof ModelPreset>,
  "id" | "userId"
> & {
  id: ModelPresetId;
};
export type ModelPresetPatch = Patch<
  ModelPreset,
  "scope" | "name" | "providerId" | "model" | "temperature" | "thinkingBudget"
>;
const MUTABLE = [
  "scope",
  "name",
  "providerId",
  "model",
  "temperature",
  "thinkingBudget",
];

/**
 * Named models (DA-02). A row holds a provider id and a model id plus the shared sampling
 * defaults; it never holds a key or a base URL — the provider row does. `get`, `list`,
 * `update` and `delete` touch only the user's own rows. `getUsable` and `listUsable` add
 * Hub-wide ones (`scope: "hub"`, owned by the owner), for a run's *chatting* user.
 */
export function modelPresetsRepo(db: Database) {
  const fromRow = (r: ModelPresetRow): ModelPreset =>
    parseStored(
      ModelPreset,
      "modelPreset",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        scope: r.scope,
        name: r.name,
        providerId: r.provider_id,
        model: r.model,
        temperature: r.temperature,
        thinkingBudget: r.thinking_budget,
        createdAt: r.created_at,
      }),
    );

  const get = (userId: UserId, id: ModelPresetId): ModelPreset | null => {
    const row = db
      .query<ModelPresetRow, [string, string]>(
        `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at
         FROM model_presets WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewModelPreset): ModelPreset {
      const p = parseInput(ModelPreset, "modelPreset", { ...input, userId });
      db.query(
        `INSERT INTO model_presets
           (id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        p.id,
        p.userId,
        p.scope,
        p.name,
        p.providerId,
        p.model,
        p.temperature ?? null,
        p.thinkingBudget ?? null,
        p.createdAt,
      );
      return get(userId, p.id) as ModelPreset;
    },

    get,

    list(userId: UserId): ModelPreset[] {
      return db
        .query<ModelPresetRow, [string]>(
          `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at
           FROM model_presets WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId)
        .map(fromRow);
    },

    update(
      userId: UserId,
      id: ModelPresetId,
      patch: ModelPresetPatch,
    ): ModelPreset | null {
      const current = get(userId, id);
      if (!current) return null;
      const next = parseInput(
        ModelPreset,
        "modelPreset",
        applyPatch("modelPreset", current, patch, MUTABLE),
      );
      db.query(
        `UPDATE model_presets SET scope = ?, name = ?, provider_id = ?, model = ?,
           temperature = ?, thinking_budget = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        next.scope,
        next.name,
        next.providerId,
        next.model,
        next.temperature ?? null,
        next.thinkingBudget ?? null,
        id,
        userId,
      );
      return get(userId, id);
    },

    delete(userId: UserId, id: ModelPresetId): boolean {
      return (
        db
          .query("DELETE FROM model_presets WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    /** A preset the user may use: their own, or one the Hub's owner shared (PR-29). */
    getUsable(userId: UserId, id: ModelPresetId): ModelPreset | null {
      const row = db
        .query<ModelPresetRow, [string, string]>(
          `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at
           FROM model_presets
           WHERE id = ? AND (user_id = ? OR (scope = 'hub' AND user_id IN (SELECT id FROM users WHERE role = 'owner' AND disabled = 0)))`,
        )
        .get(id, userId);
      return row ? fromRow(row) : null;
    },

    /** The user's own first, then others' shared ones, capped by the caller. */
    listUsable(userId: UserId, limit = 1000): ModelPreset[] {
      return db
        .query<ModelPresetRow, [string, string, number]>(
          `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at
           FROM model_presets
           WHERE user_id = ? OR (scope = 'hub' AND user_id IN (SELECT id FROM users WHERE role = 'owner' AND disabled = 0))
           ORDER BY user_id <> ?, created_at, id
           LIMIT ?`,
        )
        .all(userId, userId, Math.max(0, Math.floor(limit)))
        .map(fromRow);
    },
  };
}

export type ModelPresetsRepo = ReturnType<typeof modelPresetsRepo>;
