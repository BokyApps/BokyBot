import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds nullable `token_pass` subscription flag to `providers` for Vercel AI Gateway:
 * - `NULL`: unset / legacy default (eligible for auto-detection on `provider.test`)
 * - `1`: Vercel Token Pass subscription mode enabled
 * - `0`: explicitly disabled by the user (pay-as-you-go API mode)
 */
export const v162VercelTokenPass: Migration = {
  version: 162,
  name: "vercel_token_pass",
  sql: `
    ALTER TABLE providers
      ADD COLUMN token_pass INTEGER CHECK (
        token_pass IS NULL OR token_pass IN (0, 1)
      );
  `,
};
