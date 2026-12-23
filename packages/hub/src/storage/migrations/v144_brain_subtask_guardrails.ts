import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Per-brain subtask routing guardrail toggles on `brain_settings`:
 * - `allow_subtask_models`: allow same-brain upgrades / unknown-tier model switches without asking
 * - `allow_other_brains`: allow cross-brain subtask routing without asking
 * Both columns are nullable (NULL = false, safe conservative default).
 */
export const v144BrainSubtaskGuardrails: Migration = {
  version: 144,
  name: "brain_subtask_guardrails",
  sql: `
    ALTER TABLE brain_settings
      ADD COLUMN allow_subtask_models INTEGER
      CHECK (allow_subtask_models IS NULL OR allow_subtask_models IN (0, 1));
    ALTER TABLE brain_settings
      ADD COLUMN allow_other_brains INTEGER
      CHECK (allow_other_brains IS NULL OR allow_other_brains IN (0, 1));
  `,
};
