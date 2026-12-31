import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds optional `shared_devices` scoping column on `bots` so bot owners can
 * control which of the bot's configured owner devices authorized recipients
 * inherit through a shared bot (NULL defaults to inheriting the bot's
 * configured `allowed_devices` within its sandbox/folder boundaries).
 */
export const v154BotSharedDevices: Migration = {
  version: 154,
  name: "bot_shared_devices",
  sql: `
    ALTER TABLE bots
      ADD COLUMN shared_devices TEXT CHECK (shared_devices IS NULL OR json_valid(shared_devices));
    UPDATE bots
      SET shared_devices = '[]'
      WHERE visibility = 'shared';
  `,
};
