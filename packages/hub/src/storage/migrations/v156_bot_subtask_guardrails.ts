import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Moves subtask routing guardrail toggles (`allow_subtask_models`,
 * `allow_other_brains`) from `brain_settings` onto per-bot rows in `bots`:
 * - New bots default to NULL (false) for both flags.
 * - Existing bots whose resolved primary brain had either flag enabled in
 *   `brain_settings` automatically inherit those enabled flags, preserving
 *   live configurations on upgrade.
 * - Multi-user safety: never auto-copies a brain owner's old brain-level flag
 *   onto another user's bot sharing that provider or runtime account.
 * - Clears legacy brain-level values in `brain_settings` to NULL after backfill
 *   so existing DBs upgrade cleanly without dropping columns on STRICT tables.
 */
export const v156BotSubtaskGuardrails: Migration = {
  version: 156,
  name: "bot_subtask_guardrails",
  sql: `
    ALTER TABLE bots
      ADD COLUMN allow_subtask_models INTEGER
      CHECK (allow_subtask_models IS NULL OR allow_subtask_models IN (0, 1));
    ALTER TABLE bots
      ADD COLUMN allow_other_brains INTEGER
      CHECK (allow_other_brains IS NULL OR allow_other_brains IN (0, 1));

    WITH resolved AS (
      SELECT
        b.id AS bot_id,
        b.user_id AS bot_user_id,
        CASE
          WHEN json_extract(b.brain, '$.kind') IN ('harness', 'runtime')
            AND NULLIF(json_extract(b.brain, '$.runtimeId'), '') IS NOT NULL
          THEN 'harness:' || json_extract(b.brain, '$.runtimeId') || ':' ||
            COALESCE(NULLIF(json_extract(b.brain, '$.accountId'), ''), 'default')
          WHEN b.model_preset_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM model_presets mp
              WHERE mp.id = b.model_preset_id
                AND (mp.scope = 'hub' OR mp.user_id = b.user_id)
            )
          THEN 'api:' || (
            SELECT mp.provider_id FROM model_presets mp
            WHERE mp.id = b.model_preset_id
              AND (mp.scope = 'hub' OR mp.user_id = b.user_id)
            LIMIT 1
          )
          WHEN json_extract(b.brain, '$.kind') = 'api'
            AND COALESCE(
              NULLIF(json_extract(b.brain, '$.providerId'), ''),
              NULLIF(json_extract(b.model, '$.providerId'), '')
            ) IS NOT NULL
          THEN 'api:' || COALESCE(
            NULLIF(json_extract(b.brain, '$.providerId'), ''),
            NULLIF(json_extract(b.model, '$.providerId'), '')
          )
          WHEN NULLIF(json_extract(b.model, '$.providerId'), '') IS NOT NULL
          THEN 'api:' || json_extract(b.model, '$.providerId')
          ELSE NULL
        END AS brain_id
      FROM bots b
    ),
    eligible AS (
      SELECT
        r.bot_id,
        bs.allow_subtask_models,
        bs.allow_other_brains
      FROM resolved r
      JOIN brain_settings bs ON bs.brain_id = r.brain_id
      WHERE (bs.allow_subtask_models = 1 OR bs.allow_other_brains = 1)
        AND NOT EXISTS (
          SELECT 1 FROM providers p
          WHERE 'api:' || p.id = r.brain_id
            AND p.user_id <> r.bot_user_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM runtime_accounts ra
          WHERE 'harness:' || ra.runtime_id || ':' || ra.id = r.brain_id
            AND ra.owner_user_id IS NOT NULL
            AND ra.owner_user_id <> r.bot_user_id
        )
    )
    UPDATE bots
    SET
      allow_subtask_models = CASE
        WHEN (SELECT e.allow_subtask_models FROM eligible e WHERE e.bot_id = bots.id) = 1
        THEN 1 ELSE allow_subtask_models END,
      allow_other_brains = CASE
        WHEN (SELECT e.allow_other_brains FROM eligible e WHERE e.bot_id = bots.id) = 1
        THEN 1 ELSE allow_other_brains END
    WHERE id IN (SELECT bot_id FROM eligible);

    UPDATE brain_settings
    SET allow_subtask_models = NULL, allow_other_brains = NULL
    WHERE allow_subtask_models IS NOT NULL OR allow_other_brains IS NOT NULL;
  `,
};
