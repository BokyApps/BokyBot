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
  applyPatch,
  bit,
  compact,
  type Input,
  json,
  type Patch,
  parseInput,
  parseStored,
  readJson,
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
>;
const MUTABLE = [
  // D-06: accepted for old internal callers, ignored by SQL; the wire always says "user".
  "scope",
  "kind",
  "name",
  "baseUrl",
  "auth",
  "secretRef",
  "models",
  "modelFilter",
  "enabled",
];

/**
 * Providers. A provider row holds a `secretRef` (a vault pointer) and never a secret: the
 * schema has no column for one, and the protocol schema strips unknown fields on the way in.
 *
 * `get`, `list`, `update` and `delete` touch only the user's own providers.
 * `getUsable` and `listUsable` are the read-only view for running a model: the user's own
 * enabled providers only (D-06). The `secretRef` they carry must never be sent to a client, node or the LLM.
 */
export function providersRepo(db: Database) {
  const fromRow = (r: ProviderRow): Provider =>
    parseStored(
      Provider,
      "provider",
      r.id,
      compact({
        id: r.id,
        userId: r.user_id,
        scope: "user",
        kind: r.kind,
        name: r.name,
        baseUrl: r.base_url,
        auth: r.auth,
        secretRef: r.secret_ref,
        modelFilter:
          r.model_filter === null
            ? undefined
            : readJson(r.model_filter, "provider", r.id, "modelFilter"),
        models: readJson(r.models, "provider", r.id, "models"),
        enabled: r.enabled === 1,
        createdAt: r.created_at,
        privateHost: r.private_host === 1 ? true : undefined,
        subscription: r.subscription,
      }),
    );

  const get = (userId: UserId, id: ProviderId): Provider | null => {
    const row = db
      .query<ProviderRow, [string, string]>(
        `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter
         FROM providers WHERE id = ? AND user_id = ?`,
      )
      .get(id, userId);
    return row ? fromRow(row) : null;
  };

  return {
    getReasoningDefault(): ReasoningEffort | null {
      const row = db
        .query<{ effort: string | null }, []>(
          "SELECT effort FROM reasoning_default WHERE singleton = 1",
        )
        .get();
      return ReasoningEffort.nullable().parse(row?.effort ?? null);
    },
    setReasoningDefault(effort: ReasoningEffort | null): void {
      const parsed = ReasoningEffort.nullable().parse(effort);
      db.query(
        "INSERT INTO reasoning_default (singleton, effort) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET effort = excluded.effort",
      ).run(parsed);
    },
    create(userId: UserId, input: NewProvider): Provider {
      const p = parseInput(Provider, "provider", { ...input, userId });
      db.query(
        `INSERT INTO providers
           (id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at,
            private_host, subscription, model_filter)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        p.id,
        p.userId,
        p.kind,
        p.name,
        p.baseUrl ?? null,
        p.auth,
        p.secretRef ?? null,
        json(p.models),
        bit(p.enabled),
        p.createdAt,
        bit(p.privateHost === true),
        p.subscription ?? null,
        p.modelFilter ? json(p.modelFilter) : null,
      );
      return get(userId, p.id) as Provider;
    },

    get,

    initializeModelFilter(
      userId: UserId,
      id: ProviderId,
      models: readonly string[],
    ): ModelFilter {
      const existing = get(userId, id)?.modelFilter;
      if (existing) return existing;
      const used = db
        .query<{ model: string }, [string, string, string, string, string]>(`
        SELECT json_extract(model, '$.model') AS model FROM bots
          WHERE user_id = ? AND json_extract(model, '$.providerId') = ?
        UNION SELECT json_extract(brain, '$.model') FROM approval_brain
          WHERE json_extract(brain, '$.kind') = 'api' AND json_extract(brain, '$.providerId') = ?
        UNION SELECT model FROM model_presets WHERE provider_id = ?
        UNION SELECT json_extract(value, '$.model') FROM capability_settings, json_each(selections)
          WHERE json_extract(value, '$.providerId') = ?
      `)
        .all(userId, id, id, id, id)
        .map((r) => r.model)
        .filter(Boolean);
      const botSlots = db
        .query<{ capabilities: string }, [string]>(
          "SELECT capabilities FROM bots WHERE user_id = ? AND capabilities IS NOT NULL",
        )
        .all(userId);
      for (const row of botSlots) {
        const slots = JSON.parse(row.capabilities) as Record<
          string,
          { providerId: string; model: string }
        >;
        for (const slot of Object.values(slots))
          if (slot.providerId === id) used.push(slot.model);
      }
      const filter = defaultModelFilter(models, used);
      db.query(
        "UPDATE providers SET model_filter = ? WHERE id = ? AND user_id = ? AND model_filter IS NULL",
      ).run(json(filter), id, userId);
      return filter;
    },

    list(userId: UserId): Provider[] {
      return db
        .query<ProviderRow, [string]>(
          `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter
           FROM providers WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId)
        .map(fromRow);
    },

    update(
      userId: UserId,
      id: ProviderId,
      patch: ProviderPatch,
    ): Provider | null {
      const current = get(userId, id);
      if (!current) return null;
      const next = parseInput(
        Provider,
        "provider",
        applyPatch("provider", current, patch, MUTABLE),
      );
      db.query(
        `UPDATE providers SET kind = ?, name = ?, base_url = ?, auth = ?,
           secret_ref = ?, models = ?, enabled = ?, model_filter = ?
         WHERE id = ? AND user_id = ?`,
      ).run(
        next.kind,
        next.name,
        next.baseUrl ?? null,
        next.auth,
        next.secretRef ?? null,
        json(next.models),
        bit(next.enabled),
        next.modelFilter ? json(next.modelFilter) : null,
        id,
        userId,
      );
      return get(userId, id);
    },

    delete(userId: UserId, id: ProviderId): boolean {
      return (
        db
          .query("DELETE FROM providers WHERE id = ? AND user_id = ?")
          .run(id, userId).changes > 0
      );
    },

    /** D-06: only this user's own enabled provider, never another user's. */
    getUsable(userId: UserId, id: ProviderId): Provider | null {
      const row = db
        .query<ProviderRow, [string, string]>(
          `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter
           FROM providers
           WHERE id = ? AND enabled = 1 AND user_id = ?`,
        )
        .get(id, userId);
      return row ? fromRow(row) : null;
    },

    /** At most `limit` of this user's enabled providers (default 1000). */
    listUsable(userId: UserId, limit = 1000): Provider[] {
      return db
        .query<ProviderRow, [string, string, number]>(
          `SELECT id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at, private_host, subscription, model_filter
           FROM providers
           WHERE enabled = 1 AND user_id = ?
           ORDER BY user_id <> ?, created_at, id
           LIMIT ?`,
        )
        .all(userId, userId, Math.max(0, Math.floor(limit)))
        .map(fromRow);
    },
  };
}

export type ProvidersRepo = ReturnType<typeof providersRepo>;
