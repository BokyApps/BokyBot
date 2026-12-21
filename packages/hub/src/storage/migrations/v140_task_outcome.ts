import type { Migration } from "./legacy-v0-v99.ts";

export const v140TaskOutcome: Migration = {
  version: 140,
  name: "task_outcome",
  sql: "ALTER TABLE tasks ADD COLUMN outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'not_completed'));",
};
