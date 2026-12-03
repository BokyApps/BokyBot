import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Hub-wide Approval Brain: an optional dedicated brain (Claude Code, Codex, or an API
 * provider model) that judges actions on the user's behalf in Smart mode instead of falling
 * back to the bot's own model or the hardcoded harness judge. No row means Automatic.
 */
export const v101ApprovalBrain: Migration = {
  version: 101,
  name: "approval_brain",
  sql: `
    CREATE TABLE approval_brain (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      brain TEXT NOT NULL CHECK (json_valid(brain))
    ) STRICT;
  `,
};
