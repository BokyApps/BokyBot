import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds shareable brain grants (`brain_shares`) and per-recipient spend tracking
 * (`brain_spend_ledger`) so owners can share API brains (with raw keys kept
 * strictly in the encrypted Vault) with specific users or all Hub members,
 * with optional allowed-model subsets and daily/monthly USD spend caps.
 */
export const v153ShareableBrains: Migration = {
  version: 153,
  name: "shareable_brains",
  sql: `
    CREATE TABLE brain_shares (
      id                TEXT PRIMARY KEY,
      brain_id          TEXT NOT NULL CHECK (length(brain_id) BETWEEN 3 AND 160),
      owner_user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      target_kind       TEXT NOT NULL CHECK (target_kind IN ('user', 'all_members')),
      target_user_id    TEXT REFERENCES users (id) ON DELETE CASCADE,
      allowed_models    TEXT CHECK (allowed_models IS NULL OR json_valid(allowed_models)),
      daily_limit_usd   REAL CHECK (daily_limit_usd IS NULL OR daily_limit_usd >= 0),
      monthly_limit_usd REAL CHECK (monthly_limit_usd IS NULL OR monthly_limit_usd >= 0),
      tos_risk_ack_at   INTEGER CHECK (tos_risk_ack_at IS NULL OR tos_risk_ack_at >= 0),
      created_at        INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at        INTEGER NOT NULL CHECK (updated_at >= 0),
      CHECK (
        (target_kind = 'all_members' AND target_user_id IS NULL) OR
        (target_kind = 'user' AND target_user_id IS NOT NULL AND target_user_id <> owner_user_id)
      )
    ) STRICT;
    CREATE UNIQUE INDEX idx_brain_shares_user
      ON brain_shares (brain_id, target_user_id)
      WHERE target_kind = 'user';
    CREATE UNIQUE INDEX idx_brain_shares_all
      ON brain_shares (brain_id)
      WHERE target_kind = 'all_members';
    CREATE INDEX idx_brain_shares_owner
      ON brain_shares (owner_user_id, brain_id);
    CREATE INDEX idx_brain_shares_target
      ON brain_shares (target_user_id)
      WHERE target_user_id IS NOT NULL;

    CREATE TABLE brain_spend_ledger (
      id                  TEXT PRIMARY KEY,
      brain_id            TEXT NOT NULL CHECK (length(brain_id) BETWEEN 3 AND 160),
      owner_user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      consumer_user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      run_id              TEXT,
      bot_id              TEXT,
      model               TEXT,
      input_tokens        INTEGER NOT NULL CHECK (input_tokens >= 0),
      output_tokens       INTEGER NOT NULL CHECK (output_tokens >= 0),
      cached_input_tokens INTEGER NOT NULL CHECK (cached_input_tokens >= 0),
      cost_usd            REAL NOT NULL CHECK (cost_usd >= 0),
      created_at          INTEGER NOT NULL CHECK (created_at >= 0)
    ) STRICT;
    CREATE UNIQUE INDEX idx_brain_spend_run
      ON brain_spend_ledger (run_id)
      WHERE run_id IS NOT NULL;
    CREATE INDEX idx_brain_spend_cap
      ON brain_spend_ledger (brain_id, consumer_user_id, created_at);
    CREATE INDEX idx_brain_spend_owner
      ON brain_spend_ledger (owner_user_id, brain_id, created_at);
  `,
};
