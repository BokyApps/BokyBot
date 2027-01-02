import type { Database } from "bun:sqlite";
import {
  defaultModelFilter,
  type ModelFilter,
  Provider,
  type ProviderId,
  ReasoningEffort,
  type UserId,
} from "@bokybot/protocol";
import {
  type Bind,
  bit,
  compact,
  fromFlagBit,
  type Input,
  json,
  type Patch,
  parseInput,
  patchEntity,
  rowMapper,
} from "./util.ts";

interface ProviderRow {
  id: string;
  user_id: string;
  kind: string;
  name: string;
  base_url: string | null;
  auth: string;
  secret_ref: string | null;
  models: string;
  model_filter: string | null;
  enabled: number;
  created_at: number;
  private_host: number | null;
  subscription: string | null;
  token_pass: number | null;
}

export type NewProvider = Omit<Input<typeof Provider>, "id" | "userId"> & {
  id: ProviderId;
};
export type ProviderPatch = Patch<
  Provider,
  | "scope"
  | "kind"
  | "name"
  | "baseUrl"
  | "auth"
  | "secretRef"
  | "modelFilter"
  | "models"
  | "enabled"
  | "tokenPass"
>;
const MUTABLE = [
  "scope",
  "kind",
  "name",
  "baseUrl",
  "auth",
  "secretRef",
  "models",
  "modelFilter",
  "enabled",
  "tokenPass",
];

export function providersRepo(db: Database) {
  const fromRow = rowMapper<ProviderRow, Provider>(
    Provider,
    "provider",
    (r) => r.id,
    (r, j) => ({
      id: r.id,
      userId: r.user_id,
      scope: "user",
      kind: r.kind,
      name: r.name,
      baseUrl: r.base_url,
      auth: r.auth,
      secretRef: r.secret_ref,
      modelFilter:
        r.model_filter === null ? undefined : j("modelFilter", r.model_filter),
      models: j("models", r.models),
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      privateHost: fromFlagBit(r.private_host),
      subscription: r.subscription,
      tokenPass: r.token_pass === null ? undefined : r.token_pass === 1,
    }),
  );

  const qGet = db.query<ProviderRow, [string, string]>(
    `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter, token_pass FROM providers WHERE id = ? AND user_id = ?`,
  );
  const qGetReasoning = db.query<{ effort: string | null }, []>(
    "SELECT effort FROM reasoning_default WHERE singleton = 1",
  );
  const qSetReasoning = db.query<void, [string | null]>(
    "INSERT INTO reasoning_default (singleton, effort) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET effort = excluded.effort",
  );
  const qInsert = db.query<void, Bind[]>(
    `INSERT INTO providers
       (id, user_id, created_at, private_host, subscription, kind, name, base_url, auth, secret_ref, models, enabled, model_filter, token_pass)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const qUsedModels = db.query<
    { model: string },
    [string, string, string, string, string, string, string, string, string]
  >(
    `SELECT json_extract(model, '$.model') AS model FROM bots
       WHERE user_id = ? AND json_extract(model, '$.providerId') = ?
     UNION SELECT json_extract(backup_brain, '$.model') FROM bots
       WHERE user_id = ? AND json_extract(backup_brain, '$.kind') = 'api' AND json_extract(backup_brain, '$.providerId') = ? AND json_extract(backup_brain, '$.model') IS NOT NULL
     UNION SELECT json_extract(brain, '$.model') FROM approval_brain
       WHERE json_extract(brain, '$.kind') = 'api' AND json_extract(brain, '$.providerId') = ? AND json_extract(brain, '$.model') IS NOT NULL
     UNION SELECT json_extract(brain, '$.model') FROM computer_use_brain
       WHERE json_extract(brain, '$.kind') = 'api' AND json_extract(brain, '$.providerId') = ? AND json_extract(brain, '$.model') IS NOT NULL
     UNION SELECT json_extract(brain, '$.model') FROM backup_brain
       WHERE json_extract(brain, '$.kind') = 'api' AND json_extract(brain, '$.providerId') = ? AND json_extract(brain, '$.model') IS NOT NULL
     UNION SELECT model FROM model_presets WHERE provider_id = ?
     UNION SELECT json_extract(value, '$.model') FROM capability_settings, json_each(selections)
       WHERE json_extract(value, '$.providerId') = ?`,
  );
  const qBotCaps = db.query<{ capabilities: string }, [string]>(
    "SELECT capabilities FROM bots WHERE user_id = ? AND capabilities IS NOT NULL",
  );
  const qInitFilter = db.query<void, [string, string, string]>(
    "UPDATE providers SET model_filter = ? WHERE id = ? AND user_id = ? AND model_filter IS NULL",
  );
  const qList = db.query<ProviderRow, [string]>(
    `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter, token_pass FROM providers WHERE user_id = ? ORDER BY created_at, id`,
  );
  const qUpdate = db.query<void, Bind[]>(
    `UPDATE providers SET kind = ?, name = ?, base_url = ?, auth = ?,
       secret_ref = ?, models = ?, enabled = ?, model_filter = ?, token_pass = ?
     WHERE id = ? AND user_id = ?`,
  );
  const qDelete = db.query<void, [string, string]>(
    "DELETE FROM providers WHERE id = ? AND user_id = ?",
  );
  const qGetUsable = db.query<ProviderRow, [string, string]>(
    `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter, token_pass FROM providers WHERE id = ? AND enabled = 1 AND user_id = ?`,
  );
  const qListUsable = db.query<ProviderRow, [string, string, number]>(
    `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter, token_pass FROM providers WHERE enabled = 1 AND user_id = ?
     ORDER BY user_id <> ?, created_at, id LIMIT ?`,
  );

  const mutableArgs = (p: Provider): Bind[] => [
    p.kind,
    p.name,
    p.baseUrl ?? null,
    p.auth,
    p.secretRef ?? null,
    json(p.models),
    bit(p.enabled),
    p.modelFilter ? json(p.modelFilter) : null,
    p.tokenPass === undefined ? null : bit(p.tokenPass),
  ];

  const get = (userId: UserId, id: ProviderId): Provider | null => {
    const row = qGet.get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    getReasoningDefault(): ReasoningEffort | null {
      const row = qGetReasoning.get();
      return ReasoningEffort.nullable().parse(row?.effort ?? null);
    },
    setReasoningDefault(effort: ReasoningEffort | null): void {
      qSetReasoning.run(ReasoningEffort.nullable().parse(effort));
    },

    create(userId: UserId, input: NewProvider): Provider {
      const p = parseInput(Provider, "provider", { ...input, userId });
      qInsert.run(
        p.id,
        p.userId,
        p.createdAt,
        bit(p.privateHost === true),
        p.subscription ?? null,
        ...mutableArgs(p),
      );
      return compact({
        ...p,
        privateHost: p.privateHost === true ? true : undefined,
      }) as Provider;
    },

    get,

    initializeModelFilter(
      userId: UserId,
      id: ProviderId,
      models: readonly string[],
    ): ModelFilter {
      const existing = get(userId, id)?.modelFilter;
      if (existing) return existing;
      const used = qUsedModels
        .all(userId, id, userId, id, id, id, id, id, id)
        .map((r) => r.model)
        .filter(Boolean);
      for (const row of qBotCaps.all(userId)) {
        const slots = JSON.parse(row.capabilities) as Record<
          string,
          { providerId: string; model: string }
        >;
        for (const slot of Object.values(slots)) {
          if (slot.providerId === id) used.push(slot.model);
        }
      }
      const filter = defaultModelFilter(models, used);
      qInitFilter.run(json(filter), id, userId);
      return filter;
    },

    list(userId: UserId): Provider[] {
      return qList.all(userId).map(fromRow);
    },

    update(
      userId: UserId,
      id: ProviderId,
      patch: ProviderPatch,
    ): Provider | null {
      const next = patchEntity(
        "provider",
        Provider,
        get(userId, id),
        patch,
        MUTABLE,
      );
      if (!next) return null;
      qUpdate.run(...mutableArgs(next), id, userId);
      return next;
    },

    delete(userId: UserId, id: ProviderId): boolean {
      return qDelete.run(id, userId).changes > 0;
    },

    getUsable(userId: UserId, id: ProviderId): Provider | null {
      const row = qGetUsable.get(id, userId);
      return row ? fromRow(row) : null;
    },

    listUsable(userId: UserId, limit = 1000): Provider[] {
      return qListUsable
        .all(userId, userId, Math.max(0, Math.floor(limit)))
        .map(fromRow);
    },
  };
}

export type ProvidersRepo = ReturnType<typeof providersRepo>;
