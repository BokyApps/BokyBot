import type { Migration } from "./legacy-v0-v99.ts";

export const v101ApprovalBrain: Migration = {
  version: 101,
  name: "approval_brain",
  sql: "\n    CREATE TABLE approval_brain (\n      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),\n      brain TEXT NOT NULL CHECK (json_valid(brain))\n    ) STRICT;\n  ",
};
