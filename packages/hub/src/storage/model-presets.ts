import type { Database } from "bun:sqlite";
import {
  ModelPreset,
  type ModelPresetId,
  type UserId,
} from "@bokybot/protocol";
import {
  type Bind,
  type Input,
  type Patch,
  parseInput,
  patchEntity,
  rowMapper,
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
> & { id: ModelPresetId };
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

export function modelPresetsRepo(db: Database) {
  const fromRow = rowMapper<ModelPresetRow, ModelPreset>(
    ModelPreset,
    "modelPreset",
    (r) => r.id,
    (r) => ({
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

  const qGet = db.query<ModelPresetRow, [string, string]>(
    `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at FROM model_presets WHERE id = ? AND user_id = ?`,
  );
  const qInsert = db.query<void, Bind[]>(
    "INSERT INTO model_presets (id, user_id, created_at, scope, name, provider_id, model, temperature, thinking_budget) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const qList = db.query<ModelPresetRow, [string]>(
    `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at FROM model_presets WHERE user_id = ? ORDER BY created_at, id`,
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE model_presets SET scope = ?, name = ?, provider_id = ?, model = ?,
       temperature = ?, thinking_budget = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM model_presets WHERE id = ? AND user_id = ?",
  );
  const qGetUsable = db.query<ModelPresetRow, [string, string]>(
    `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at FROM model_presets
     WHERE id = ? AND (user_id = ? OR (scope = 'hub' AND user_id IN (SELECT id FROM users WHERE role = 'owner' AND disabled = 0)))`,
  );
  const qListUsable = db.query<ModelPresetRow, [string, string, number]>(
    `SELECT id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at FROM model_presets
     WHERE user_id = ? OR (scope = 'hub' AND user_id IN (SELECT id FROM users WHERE role = 'owner' AND disabled = 0))
     ORDER BY user_id <> ?, created_at, id LIMIT ?`,
  );

  const mutableArgs = (p: ModelPreset): Bind[] => [
    p.scope,
    p.name,
    p.providerId,
    p.model,
    p.temperature ?? null,
    p.thinkingBudget ?? null,
  ];

  const get = (userId: UserId, id: ModelPresetId): ModelPreset | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    create(userId: UserId, input: NewModelPreset): ModelPreset {
      const p = parseInput(ModelPreset, "modelPreset", { ...input, userId });
      qInsert.run(p.id, p.userId, p.createdAt, ...mutableArgs(p));
      return p;
    },

    get,

    list(userId: UserId): ModelPreset[] {
      return qList.all(userId).map(fromRow);
    },

    update(
      userId: UserId,
      id: ModelPresetId,
      patch: ModelPresetPatch,
    ): ModelPreset | null {
      const next = patchEntity(
        "modelPreset",
        ModelPreset,
        get(userId, id),
        patch,
        MUTABLE,
      );
      if (!next) return null;
      qUpdate.run(...mutableArgs(next), id, userId);
      return next;
    },

    delete(userId: UserId, id: ModelPresetId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },

    getUsable(userId: UserId, id: ModelPresetId): ModelPreset | null {
      const row = qGetUsable.get(id, userId);
      return row ? fromRow(row) : null;
    },

    listUsable(userId: UserId, limit = 1000): ModelPreset[] {
      return qListUsable
        .all(userId, userId, Math.max(0, Math.floor(limit)))
        .map(fromRow);
    },
  };
}

export type ModelPresetsRepo = ReturnType<typeof modelPresetsRepo>;
