import type { Migration } from "./legacy-v0-v99.ts";

export const v143TaskBrainOverride: Migration = {
  version: 143,
  name: "task_brain_override",
  sql: `
    ALTER TABLE tasks ADD COLUMN brain_override TEXT CHECK (brain_override IS NULL OR json_valid(brain_override));
  `,
};
