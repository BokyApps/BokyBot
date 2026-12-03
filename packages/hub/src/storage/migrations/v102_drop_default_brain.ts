import type { Migration } from "./legacy-v0-v99.ts";

/**
 * OB-89 (Sarel 2026-11-23): no Hub default brain. Every bot carries its own brain, so first
 * each bot with nothing to think with of its own (no harness brain, no model, no named
 * model) is given the stored default, exactly what it ran on until now; then the table goes.
 *
 * "Brainless" is what the run loop treated as "on the Hub default": `model` and
 * `model_preset_id` empty and the brain absent or an `api` brain with no provider. A
 * harness default is written as the bot's harness brain. An API default is written as the
 * bot's `model` (and its `api` brain), with the default's reasoning only where the bot has
 * none of its own, as the DF-57 run-time fallback did. A default that could not run for that
 * bot writes nothing, so it ends up brainless rather than on a brain it cannot use: an API
 * default only where its provider row is there, enabled, and the bot owner's own (D-06); a
 * harness default only where its account row is there, or the account is `default` or
 * `pool`, which need no row. No other row changes.
 */
export const v102DropDefaultBrain: Migration = {
  version: 102,
  name: "drop_default_brain",
  sql: `
    UPDATE bots SET brain = (SELECT brain FROM default_brain WHERE singleton = 1)
      WHERE model IS NULL AND model_preset_id IS NULL
        AND (brain IS NULL OR (json_extract(brain, '$.kind') = 'api'
          AND json_extract(brain, '$.providerId') IS NULL))
        AND EXISTS (SELECT 1 FROM default_brain WHERE singleton = 1
          AND json_extract(brain, '$.kind') = 'harness'
          AND json_extract(brain, '$.runtimeId') IS NOT NULL
          AND (json_extract(brain, '$.accountId') IN ('default', 'pool')
            OR EXISTS (SELECT 1 FROM runtime_accounts a
              WHERE a.runtime_id = json_extract(brain, '$.runtimeId')
                AND a.id = json_extract(brain, '$.accountId'))));
    UPDATE bots SET
        model = (SELECT json_object('providerId', json_extract(d.brain, '$.providerId'),
            'model', json_extract(d.brain, '$.model'))
          FROM default_brain d WHERE d.singleton = 1),
        reasoning_effort = coalesce(reasoning_effort,
          (SELECT json_extract(d.brain, '$.reasoning') FROM default_brain d WHERE d.singleton = 1)),
        brain = (SELECT json_patch('{"kind":"api"}', json_object(
            'providerId', json_extract(d.brain, '$.providerId'),
            'model', json_extract(d.brain, '$.model'),
            'reasoning', coalesce(bots.reasoning_effort, json_extract(d.brain, '$.reasoning'))))
          FROM default_brain d WHERE d.singleton = 1)
      WHERE model IS NULL AND model_preset_id IS NULL
        AND (brain IS NULL OR (json_extract(brain, '$.kind') = 'api'
          AND json_extract(brain, '$.providerId') IS NULL))
        AND EXISTS (SELECT 1 FROM default_brain d JOIN providers p
            ON p.id = json_extract(d.brain, '$.providerId')
          WHERE d.singleton = 1 AND json_extract(d.brain, '$.kind') = 'api'
            AND json_extract(d.brain, '$.model') IS NOT NULL
            AND p.enabled = 1 AND p.user_id = bots.user_id);
    DROP TABLE default_brain;
  `,
};
