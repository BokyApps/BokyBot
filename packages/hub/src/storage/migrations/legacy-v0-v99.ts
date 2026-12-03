/**
 * ⚠️ FROZEN (RF-13): the Hub's schema, migrations v1..v99, exactly as they shipped.
 *
 * NEVER edit this file. Every live Hub stores the SHA-256 of each migration's SQL in
 * `schema_migrations` and refuses to start on a mismatch, so a change here — even one
 * whitespace byte in a SQL string — breaks every deployed database. Fix forward with a
 * new migration instead. `migrate.test.ts` pins a digest over this whole list, so
 * accidental drift fails the build rather than a Hub's startup.
 *
 * New migrations (v100 and later) do not go here: each one lives in its own file in this
 * directory, named `vNNN_<name>.ts`, and is registered in `migrations/index.ts`. The
 * rules for adding one are in that file's header. Apart from the export's name, the
 * numbering, names and SQL below are byte-for-byte what the single `migrations.ts` held
 * before the split.
 *
 * Rules the runner still enforces on every migration, legacy or new:
 *  - Numbers are 1..N with no gaps; each migration runs in its own transaction (SQLite DDL
 *    is transactional), so it either applies completely or not at all.
 *  - `PRAGMA foreign_keys` is a no-op inside a transaction; a table rebuild that needs it
 *    off must use `PRAGMA defer_foreign_keys`.
 *  - No SQL string building: the SQL here is static text, and repositories only ever pass
 *    values as bound parameters.
 *  - Keep the conventions below, and re-run `schema.test.ts`: it checks them on every table.
 */
export interface Migration {
  /** 1-based, consecutive. */
  readonly version: number;
  /** Short snake_case label, for the history table and error messages. */
  readonly name: string;
  /** One or more statements. */
  readonly sql: string;
}

/*
 * Conventions (migration 1 and everything after it):
 *  - Ids are TEXT: the prefixed, branded ids from @bokybot/protocol (usr_..., dev_..., ...).
 *  - Timestamps are INTEGER epoch milliseconds, like the protocol's `Timestamp`.
 *  - Booleans are INTEGER 0/1 with a CHECK. Nested values (objects, lists) are TEXT holding
 *    JSON (CHECK json_valid); the repositories validate them with the protocol zod schemas.
 *  - NO `DEFAULT` clauses. Secure defaults (device policy, personal bots, untainted runs,
 *    untrusted tool output, ...) come from the protocol schemas and nowhere else, so a row
 *    can't be created "by accident" with a default the protocol doesn't define.
 *  - Every user-owned table has `user_id TEXT NOT NULL REFERENCES users(id)` and an index
 *    that starts with `user_id`. Repositories scope every statement by it.
 *  - A child row also carries a COMPOSITE foreign key (parent_id, user_id) to its parent,
 *    which has UNIQUE (id, user_id). The database itself then refuses a message, run, step
 *    or approval whose user differs from its parent's (PR-30), whatever the caller did.
 *  - Soft references (device ids on messages, steps and approvals; run ids on messages)
 *    carry no foreign key on purpose: history must outlive a deleted device or run, and
 *    nothing joins through them.
 *  - Secrets never live here. `providers.secret_ref` is a pointer into the vault (H-15).
 */
const INITIAL_SCHEMA = `
CREATE TABLE users (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  disabled     INTEGER NOT NULL CHECK (disabled IN (0, 1))
) STRICT;

-- ── Devices ───────────────────────────────────────────────────────────────────
CREATE TABLE devices (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  info         TEXT CHECK (info IS NULL OR json_valid(info)),
  status       TEXT NOT NULL,
  last_seen_at INTEGER,
  policy       TEXT NOT NULL CHECK (json_valid(policy)),
  created_at   INTEGER NOT NULL,
  revoked_at   INTEGER,
  UNIQUE (id, user_id)
) STRICT;
CREATE INDEX idx_devices_user ON devices (user_id);

-- Device.sharedWith. user_id is the device's OWNER; shared_with_user_id is who may target it.
CREATE TABLE device_shares (
  user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id           TEXT NOT NULL,
  shared_with_user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (device_id, shared_with_user_id),
  CHECK (shared_with_user_id <> user_id),
  FOREIGN KEY (device_id, user_id) REFERENCES devices (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_device_shares_user ON device_shares (user_id);
CREATE INDEX idx_device_shares_shared_with ON device_shares (shared_with_user_id);

-- ── Providers ─────────────────────────────────────────────────────────────────
-- secret_ref is a vault reference, never a secret (INV-07, PR-34).
CREATE TABLE providers (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  base_url   TEXT,
  auth       TEXT NOT NULL,
  secret_ref TEXT,
  models     TEXT NOT NULL CHECK (json_valid(models)),
  enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_providers_user ON providers (user_id);
CREATE INDEX idx_providers_scope ON providers (scope);

-- ── Bots ──────────────────────────────────────────────────────────────────────
CREATE TABLE bots (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  avatar          TEXT NOT NULL,
  instructions    TEXT NOT NULL,
  model           TEXT CHECK (model IS NULL OR json_valid(model)),
  tools           TEXT NOT NULL CHECK (json_valid(tools)),
  skills          TEXT NOT NULL CHECK (json_valid(skills)),
  allowed_devices TEXT NOT NULL CHECK (json_valid(allowed_devices)),
  visibility      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  archived_at     INTEGER
) STRICT;
CREATE INDEX idx_bots_user ON bots (user_id);
CREATE INDEX idx_bots_visibility ON bots (visibility);

-- ── Conversations and messages ────────────────────────────────────────────────
-- bot_id is not user-scoped: a shared bot is used from other users' conversations. The
-- trigger below stops a user starting one against somebody else's personal bot. The plain
-- foreign key also means a bot with conversations can't be deleted: archive it instead.
CREATE TABLE conversations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id      TEXT NOT NULL REFERENCES bots (id),
  title       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  archived_at INTEGER,
  UNIQUE (id, user_id)
) STRICT;
CREATE INDEX idx_conversations_user_updated ON conversations (user_id, updated_at);
CREATE INDEX idx_conversations_bot ON conversations (bot_id);

CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL,
  text            TEXT NOT NULL,
  is_final        INTEGER NOT NULL CHECK (is_final IN (0, 1)),
  run_id          TEXT,
  device_id       TEXT,
  created_at      INTEGER NOT NULL,
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_messages_user_conversation ON messages (user_id, conversation_id, created_at);

-- ── Runs, trace steps and approvals ───────────────────────────────────────────
CREATE TABLE runs (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  conversation_id    TEXT NOT NULL,
  bot_id             TEXT NOT NULL REFERENCES bots (id),
  trigger_message_id TEXT,
  status             TEXT NOT NULL,
  model              TEXT CHECK (model IS NULL OR json_valid(model)),
  trigger_kind       TEXT NOT NULL,
  parent_run_id      TEXT,
  origin_device_id   TEXT,
  tainted            INTEGER NOT NULL CHECK (tainted IN (0, 1)),
  taint_sources      TEXT NOT NULL CHECK (json_valid(taint_sources)),
  usage              TEXT CHECK (usage IS NULL OR json_valid(usage)),
  error              TEXT CHECK (error IS NULL OR json_valid(error)),
  started_at         INTEGER NOT NULL,
  finished_at        INTEGER,
  UNIQUE (id, conversation_id, user_id),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_runs_user_conversation ON runs (user_id, conversation_id, started_at);
CREATE INDEX idx_runs_user_status ON runs (user_id, status);
CREATE INDEX idx_runs_bot ON runs (bot_id);

-- The kind-specific part of a step (text, tool, args, output, ...) is JSON in "data".
CREATE TABLE trace_steps (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  run_id          TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  step_index      INTEGER NOT NULL CHECK (step_index >= 0),
  kind            TEXT NOT NULL,
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  usage           TEXT CHECK (usage IS NULL OR json_valid(usage)),
  data            TEXT NOT NULL CHECK (json_valid(data)),
  FOREIGN KEY (run_id, conversation_id, user_id) REFERENCES runs (id, conversation_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_trace_steps_user_run ON trace_steps (user_id, run_id, step_index);

CREATE TABLE approvals (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  run_id          TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  call_id         TEXT NOT NULL,
  device_id       TEXT,
  tool            TEXT NOT NULL,
  risk            TEXT NOT NULL,
  summary         TEXT NOT NULL,
  args            TEXT NOT NULL CHECK (json_valid(args)),
  args_hash       TEXT NOT NULL,
  reason          TEXT NOT NULL,
  status          TEXT NOT NULL,
  decided_by      TEXT,
  decided_at      INTEGER,
  scope           TEXT,
  user_verified   INTEGER CHECK (user_verified IS NULL OR user_verified IN (0, 1)),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  FOREIGN KEY (run_id, conversation_id, user_id) REFERENCES runs (id, conversation_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_approvals_user_status ON approvals (user_id, status);
CREATE INDEX idx_approvals_user_run ON approvals (user_id, run_id);
CREATE INDEX idx_approvals_user_call ON approvals (user_id, call_id);

-- A conversation or run may only use a bot its user can see: their own, or a shared one.
CREATE TRIGGER conversations_bot_visible BEFORE INSERT ON conversations
WHEN NOT EXISTS (
  SELECT 1 FROM bots b
  WHERE b.id = NEW.bot_id AND (b.user_id = NEW.user_id OR b.visibility = 'shared')
)
BEGIN
  SELECT RAISE(ABORT, 'bot is not visible to this user');
END;

CREATE TRIGGER runs_bot_visible BEFORE INSERT ON runs
WHEN NOT EXISTS (
  SELECT 1 FROM bots b
  WHERE b.id = NEW.bot_id AND (b.user_id = NEW.user_id OR b.visibility = 'shared')
)
BEGIN
  SELECT RAISE(ABORT, 'bot is not visible to this user');
END;

-- ── Event log (H-03 builds the client stream on this) ─────────────────────────
-- seq is allocated per user from event_seq, not from MAX(seq), so it keeps increasing even
-- after rows are purged (threat model G7). Deletion semantics are H-03's call, so the table
-- carries no UPDATE or DELETE guard.
CREATE TABLE event_seq (
  user_id  TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL CHECK (last_seq >= 0)
) STRICT;

CREATE TABLE events (
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  seq             INTEGER NOT NULL CHECK (seq > 0),
  ts              INTEGER NOT NULL,
  type            TEXT NOT NULL,
  conversation_id TEXT,
  data            TEXT NOT NULL CHECK (json_valid(data)),
  PRIMARY KEY (user_id, seq)
) STRICT;
CREATE INDEX idx_events_user_conversation ON events (user_id, conversation_id) WHERE conversation_id IS NOT NULL;

-- ── Audit log (H-14 builds the writer and the query API on this) ──────────────
-- INV-20: one row per tool call (and other security-relevant decisions), written BEFORE
-- dispatch and closed after. Rows are append-only: never deleted, and only the outcome
-- columns of a still-open row may change. user_id is the user the action is attributed to
-- (the requester, T5.11); it is RESTRICT, so a user with audit history is disabled, not
-- deleted. args_hash is the protocol's hashArgs() value, never the arguments themselves.
CREATE TABLE audit_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          TEXT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  ts               INTEGER NOT NULL,
  kind             TEXT NOT NULL,
  bot_id           TEXT,
  run_id           TEXT,
  call_id          TEXT,
  device_id        TEXT,
  tool             TEXT,
  args_hash        TEXT,
  approval_id      TEXT,
  decision         TEXT,
  approver_user_id TEXT,
  user_verified    INTEGER CHECK (user_verified IS NULL OR user_verified IN (0, 1)),
  status           TEXT,
  closed_at        INTEGER,
  detail           TEXT CHECK (detail IS NULL OR json_valid(detail))
) STRICT;
CREATE INDEX idx_audit_log_user_ts ON audit_log (user_id, ts);
CREATE INDEX idx_audit_log_user_run ON audit_log (user_id, run_id);
CREATE INDEX idx_audit_log_user_device ON audit_log (user_id, device_id, ts);

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_close_only BEFORE UPDATE ON audit_log
WHEN OLD.closed_at IS NOT NULL
  OR NEW.id IS NOT OLD.id
  OR NEW.user_id IS NOT OLD.user_id
  OR NEW.ts IS NOT OLD.ts
  OR NEW.kind IS NOT OLD.kind
  OR NEW.bot_id IS NOT OLD.bot_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.call_id IS NOT OLD.call_id
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.tool IS NOT OLD.tool
  OR NEW.args_hash IS NOT OLD.args_hash
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only: only the outcome of an open row may change');
END;
`;

/*
 * Migration 2: memory (M-01). M-02 and M-03 write it, M-04 searches it, SEC-25 decides what to
 * do with a memory that came from a tainted run.
 *
 * One row per entry, identified by (user, scope, entry_key) and whichever reference the scope
 * needs. The CHECK is what makes `scope` mean something: a row must carry exactly the reference
 * its scope requires, so no scope can be half-specified.
 *
 *   `user`      the user's own profile memory (the `USER.md` layer): theirs alone.
 *   `bot`       a bot's shared memory (its `MEMORY.md`). Read as "meant to be shared": the row
 *               records the user who *wrote* it, so a shared bot's knowledge written by its
 *               owner is the owner's row, and which rows a run may read for a shared bot is the
 *               audience question M-02 and M-04 answer.
 *   `bot_user`  one user's private memory inside a bot. The row's `user_id` IS the privacy
 *               boundary, which is what M-02 promises for a shared bot. It is a separate scope
 *               from `bot` for that reason, even though both name a bot.
 *   `device`    facts about one device, written by that device's owner (N-04, M-03).
 *
 * `source` is the protocol's `TrustSource` and says where the entry came from; the repository
 * validates it, so the list can grow with the contract without a migration. Provenance is what
 * SEC-25 needs to quarantine a memory written during a tainted run — the quarantine and
 * approval state are that task's own additive migration, not this one.
 *
 * Uniqueness is per scope, through partial indexes: one UNIQUE over the nullable reference
 * columns would not hold, because SQLite treats NULLs as distinct and would let the same
 * `user`- or `device`-scoped key be written twice.
 */
const MEMORY_SCHEMA = `
CREATE TABLE memories (
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  scope      TEXT NOT NULL CHECK (scope IN ('user', 'bot', 'bot_user', 'device')),
  entry_key  TEXT NOT NULL,
  bot_id     TEXT REFERENCES bots (id),
  device_id  TEXT,
  content    TEXT NOT NULL,
  source     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (scope = 'user'     AND bot_id IS NULL     AND device_id IS NULL) OR
    (scope = 'bot'      AND bot_id IS NOT NULL AND device_id IS NULL) OR
    (scope = 'bot_user' AND bot_id IS NOT NULL AND device_id IS NULL) OR
    (scope = 'device'   AND device_id IS NOT NULL AND bot_id IS NULL)
  )
) STRICT;
CREATE INDEX idx_memories_user ON memories (user_id, scope);
CREATE INDEX idx_memories_bot ON memories (bot_id) WHERE bot_id IS NOT NULL;
CREATE INDEX idx_memories_device ON memories (device_id) WHERE device_id IS NOT NULL;
CREATE UNIQUE INDEX idx_memories_key_user ON memories (user_id, entry_key) WHERE scope = 'user';
CREATE UNIQUE INDEX idx_memories_key_bot ON memories (user_id, entry_key, bot_id) WHERE scope IN ('bot', 'bot_user');
CREATE UNIQUE INDEX idx_memories_key_device ON memories (user_id, entry_key, device_id) WHERE scope = 'device';

-- The visibility rules the rest of this schema already enforces: a row may only name a bot its
-- user can see, or a device that user owns. Device facts are the owner's, not a shared user's;
-- a member reading facts about someone else's device is a different feature (H-13), and relaxing
-- this later is additive.
CREATE TRIGGER memories_bot_visible BEFORE INSERT ON memories
WHEN NEW.bot_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM bots b
  WHERE b.id = NEW.bot_id AND (b.user_id = NEW.user_id OR b.visibility = 'shared')
)
BEGIN
  SELECT RAISE(ABORT, 'bot is not visible to this user');
END;

CREATE TRIGGER memories_device_owned BEFORE INSERT ON memories
WHEN NEW.device_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM devices d WHERE d.id = NEW.device_id AND d.user_id = NEW.user_id
)
BEGIN
  SELECT RAISE(ABORT, 'device facts belong to the device owner');
END;

-- An entry's identity is fixed once written. Without this, an UPDATE could move a row onto
-- another user's bot and sidestep the insert-time checks above; changing what a memory *is* is a
-- delete and a write, not an edit. Content, source and updated_at stay editable.
CREATE TRIGGER memories_identity_fixed BEFORE UPDATE ON memories
WHEN NEW.user_id IS NOT OLD.user_id
  OR NEW.scope IS NOT OLD.scope
  OR NEW.entry_key IS NOT OLD.entry_key
  OR NEW.bot_id IS NOT OLD.bot_id
  OR NEW.device_id IS NOT OLD.device_id
BEGIN
  SELECT RAISE(ABORT, 'a memory entry''s identity is fixed: delete it and write a new one');
END;
`;

/*
 * Migration 3: three corrections to memory, from the review of migration 2. Migration 2 has
 * been applied wherever it has been applied, and its checksum is recorded, so these are fixed
 * forward rather than by editing it.
 *
 * 1. `idx_memories_key_bot` left `scope` out of the key, so one user could not hold both a
 *    shared `bot` entry and a private `bot_user` entry under the same key on the same bot —
 *    which is exactly the pair M-02 writes (`MEMORY.md` and that user's own memory for it).
 *    The index now includes `scope`, as its comment always claimed.
 *
 * 2. `bot` versus `bot_user`, decided rather than left ambiguous. PLAN.md §5 gives a bot one
 *    `MEMORY.md`, and M-02 adds each user's private memory on a shared bot, so:
 *      - `bot` is the bot's own shared memory, written **only by the bot's owner**. One bot, one
 *        canonical document. Before this, any user who could see a shared bot could write into
 *        it, which — the moment M-02 read those rows across users — would have let a member put
 *        words in another user's prompt before SEC-25 exists to quarantine them.
 *      - `bot_user` stays open to anyone who can see the bot, because it is theirs alone.
 *    Nothing leaked before this: reads are per-user, so a non-owner's `bot` row was invisible to
 *    everyone but its writer. It was a writer fence that was missing, not a read fence.
 *
 * 3. The identity trigger froze everything except `created_at`, which its own comment claimed was
 *    fixed. An UPDATE could set it to 0.
 *
 * Considered and not done: `CHECK (updated_at >= created_at)`. SQLite cannot add a CHECK without
 * the twelve-step table rebuild, both stamps come from the same injected clock, and a writer that
 * moves `updated_at` backwards by hand is already outside every fence here — so it buys nothing
 * for the cost. Recorded so the next reader does not re-litigate it.
 *
 * Known and left alone: `bot_id` has no ON DELETE action, so a memory row blocks deleting the
 * bot it names — including through the owner's `users` cascade when the row is a member's. That
 * is the same coupling conversations already have, deliberately and with a test
 * (`schema.test.ts`), and the product archives bots rather than deleting them. If H-11 needs
 * user deletion to work regardless, that is its own migration.
 */
const MEMORY_SCOPE_FIXES = `
DROP INDEX idx_memories_key_bot;
CREATE UNIQUE INDEX idx_memories_key_bot ON memories (user_id, scope, entry_key, bot_id) WHERE scope IN ('bot', 'bot_user');

DROP TRIGGER memories_bot_visible;
CREATE TRIGGER memories_bot_visible BEFORE INSERT ON memories
WHEN NEW.bot_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM bots b
  WHERE b.id = NEW.bot_id AND (
    (NEW.scope = 'bot' AND b.user_id = NEW.user_id)
    OR (NEW.scope = 'bot_user' AND (b.user_id = NEW.user_id OR b.visibility = 'shared'))
  )
)
BEGIN
  SELECT RAISE(ABORT, 'cannot write that memory scope for this bot');
END;

DROP TRIGGER memories_identity_fixed;
CREATE TRIGGER memories_identity_fixed BEFORE UPDATE ON memories
WHEN NEW.user_id IS NOT OLD.user_id
  OR NEW.scope IS NOT OLD.scope
  OR NEW.entry_key IS NOT OLD.entry_key
  OR NEW.bot_id IS NOT OLD.bot_id
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'a memory entry''s identity is fixed: delete it and write a new one');
END;
`;

/*
 * Migration 4: the vault (H-15). One row per secret, holding only ciphertext: the module that
 * reads and writes it is `src/vault/`, and its README says why the columns are what they are.
 *
 *   `id`          the `secretRef` other rows point at (`providers.secret_ref`). Not secret.
 *   `kind`        what the secret is for (`provider_api_key`, `oauth_token`, ...), a label the
 *                 vault binds into the ciphertext, so a row relabelled as another kind won't open.
 *   `version`     the ciphertext format: cipher, key derivation and AAD layout. 1 is AES-256-GCM.
 *   `key_id`      a fingerprint of the master key that sealed the row, so SEC-23 can rotate keys
 *                 and the Hub can refuse to start under a key that doesn't match its rows.
 *   `nonce`       the per-secret random nonce.
 *   `ciphertext`  the sealed plaintext with its authentication tag appended.
 *
 * Lengths are checked in code, not with CHECKs, so a later format with another nonce size is a
 * new `version`, not a table rebuild. Deleting a user deletes their secrets (CASCADE), and
 * `secure_delete` (db.ts) overwrites the freed pages.
 */
const VAULT_SCHEMA = `
CREATE TABLE vault_entries (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  version    INTEGER NOT NULL CHECK (version > 0),
  key_id     TEXT NOT NULL,
  nonce      BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_vault_entries_user ON vault_entries (user_id);
CREATE INDEX idx_vault_entries_key ON vault_entries (key_id, version);
`;

/**
 * H-16: whether the owner confirmed a provider may live on a private address, so the Hub
 * can hold a provider added under a public name to that answer when the name later moves.
 * Nullable rather than defaulted (schema rule: no column DEFAULT): NULL reads as "not
 * confirmed", which is the closed answer.
 */
const PROVIDER_PRIVATE_HOST = `
ALTER TABLE providers ADD COLUMN private_host INTEGER
  CHECK (private_host IS NULL OR private_host IN (0, 1));
`;

/**
 * H-10: accounts and sessions. A password is kept only as its argon2id verifier, a TOTP seed
 * only in the vault (by ref), a session only as the SHA-256 digest of its token: nothing here
 * signs a user in on its own if the database leaks. Nullable rather than defaulted (schema
 * rule: no column DEFAULT).
 */
const ACCOUNTS_SCHEMA = `
CREATE TABLE accounts (
  user_id        TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  login_name     TEXT NOT NULL UNIQUE CHECK (login_name = lower(login_name) AND length(login_name) BETWEEN 1 AND 64),
  login_verifier TEXT,
  totp_vault_ref TEXT,
  totp_enabled   INTEGER NOT NULL CHECK (totp_enabled IN (0, 1)),
  totp_last_step INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
) STRICT;

CREATE TABLE sessions (
  digest       TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  user_agent   TEXT
) STRICT;
CREATE INDEX idx_sessions_user ON sessions (user_id);
`;

/**
 * H-17: the subscription a provider signed in with. Its tokens stay in the vault behind
 * `secret_ref`; this only names which fixed endpoint they belong to.
 */
const PROVIDER_SUBSCRIPTION = `
ALTER TABLE providers ADD COLUMN subscription TEXT
  CHECK (subscription IS NULL OR subscription IN ('xai'));
`;

/**
 * H-10: passkeys. Only public keys: a stolen database can't sign anyone in. `sign_count`
 * catches a cloned authenticator whose counter goes backwards.
 */
const PASSKEYS_SCHEMA = `
CREATE TABLE passkeys (
  passkey_id   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key   BLOB NOT NULL,
  sign_count   INTEGER NOT NULL CHECK (sign_count >= 0),
  transports   TEXT CHECK (transports IS NULL OR json_valid(transports)),
  label        TEXT,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
) STRICT;
CREATE INDEX idx_passkeys_user ON passkeys (user_id);
`;

/**
 * H-10 step-up: when the session last proved who it is (password, TOTP or passkey). Sensitive
 * changes need that to be recent; NULL means only at sign-in (`created_at`).
 */
const SESSION_AUTH_AT = `
ALTER TABLE sessions ADD COLUMN auth_at INTEGER;
`;

/**
 * H-12: a paired device's key and certificate serial, and the Hub's own signing key (its
 * private half sealed in the vault, under the bootstrap owner). One key per device: the
 * unique index refuses a second device with the same key.
 */
const DEVICE_KEYS = `
ALTER TABLE devices ADD COLUMN public_key TEXT;
ALTER TABLE devices ADD COLUMN cert_serial TEXT;
CREATE UNIQUE INDEX idx_devices_public_key ON devices (public_key)
  WHERE public_key IS NOT NULL;
CREATE TABLE hub_identity (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  public_key  TEXT NOT NULL,
  vault_ref   TEXT NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;
`;

/**
 * H-11: invites. Only the SHA-256 digest of an invite token is kept, like a session's.
 * `user_id` is the owner who made it. Single use (`used_at`), expiring, revocable.
 */
const INVITES = `
CREATE TABLE invites (
  invite_id       TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  digest          TEXT NOT NULL UNIQUE,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  used_at         INTEGER,
  used_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  revoked_at      INTEGER
) STRICT;
CREATE INDEX idx_invites_user ON invites (user_id, created_at);
`;

/**
 * K-03: the skill curator's own state, in four parts.
 *
 * `skill_state` is per skill and Hub-wide, because installed skills live in one owner-owned
 * directory any bot on the Hub can enable (K-02) — the curator only ever touches that
 * directory, never a member's own. `skill_curator_proposals` is per user, in the shape
 * H-42's are: pending until the owner approves the exact text (INV-14). It is separate because
 * a merge or a removal has no run behind it, and H-42's `run_id` is NOT NULL.
 * `skill_curator_config` is a single row: the owner's settings, overriding the env defaults.
 * `skill_removed` names the skills the owner removed through the curator, so startup's
 * bundled seeding doesn't bring one back (review L4).
 */
const SKILL_CURATOR = `
CREATE TABLE skill_state (
  name          TEXT PRIMARY KEY,
  use_count     INTEGER NOT NULL CHECK (use_count >= 0),
  last_used_at  INTEGER NOT NULL CHECK (last_used_at >= 0),
  pinned        INTEGER NOT NULL CHECK (pinned IN (0, 1)),
  disabled      INTEGER NOT NULL CHECK (disabled IN (0, 1)),
  disabled_bots TEXT NOT NULL CHECK (json_valid(disabled_bots)),
  disabled_at   INTEGER CHECK (disabled_at IS NULL OR disabled_at >= 0),
  updated_at    INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE skill_curator_proposals (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('merge', 'remove')),
  name        TEXT NOT NULL,
  sources     TEXT NOT NULL CHECK (json_valid(sources)),
  description TEXT NOT NULL,
  content     TEXT NOT NULL,
  hash        TEXT NOT NULL,
  base_hashes TEXT NOT NULL CHECK (json_valid(base_hashes)),
  diff        TEXT,
  created_at  INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;
CREATE UNIQUE INDEX idx_skill_curator_user_name ON skill_curator_proposals (user_id, name);

CREATE TABLE skill_curator_config (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  enabled           INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  unused_days       INTEGER NOT NULL CHECK (unused_days >= 1),
  review_enabled    INTEGER NOT NULL CHECK (review_enabled IN (0, 1)),
  include_installed INTEGER NOT NULL CHECK (include_installed IN (0, 1)),
  include_bundled   INTEGER NOT NULL CHECK (include_bundled IN (0, 1)),
  updated_at        INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE skill_removed (
  name       TEXT PRIMARY KEY,
  removed_at INTEGER NOT NULL CHECK (removed_at >= 0)
) STRICT;
`;

/**
 * H-42: skills the learning loop drafted, waiting for their user's decision. One per
 * (user, name): a newer draft of the same skill replaces the older one.
 */
const SKILL_PROPOSALS = `
CREATE TABLE skill_proposals (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id        TEXT NOT NULL,
  run_id        TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('new', 'refine')),
  name          TEXT NOT NULL,
  description   TEXT NOT NULL,
  content       TEXT NOT NULL,
  hash          TEXT NOT NULL,
  base_hash     TEXT,
  diff          TEXT,
  tainted       INTEGER NOT NULL,
  taint_sources TEXT NOT NULL,
  created_at    INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX idx_skill_proposals_user_name ON skill_proposals (user_id, name);
`;

/**
 * H-13: the user's approval mode, and what tainted a run when it asked. A NULL mode means the
 * user never chose one, and code reads it as the default (Smart, decisions.md 2026-10-08), so
 * the default stays in one place.
 */
const APPROVAL_MODE = `
ALTER TABLE users ADD COLUMN approval_mode TEXT
  CHECK (approval_mode IS NULL OR approval_mode IN ('manual', 'smart', 'yolo'));
ALTER TABLE approvals ADD COLUMN taint_sources TEXT
  CHECK (taint_sources IS NULL OR json_valid(taint_sources));
`;

/**
 * H-18: what each user's devices spent through the LLM proxy, per UTC day, and the daily
 * token budget the owner set for a user (no row: no budget).
 */
const LLM_USAGE = `
CREATE TABLE llm_usage (
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day           TEXT NOT NULL CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  device_id     TEXT NOT NULL,
  requests      INTEGER NOT NULL CHECK (requests >= 0),
  input_tokens  INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  PRIMARY KEY (user_id, day, device_id)
) STRICT;
CREATE TABLE llm_budgets (
  user_id      TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  daily_tokens INTEGER NOT NULL CHECK (daily_tokens >= 0)
) STRICT;
`;

/**
 * H-18 review M2: LLM proxy tokens a device issued before this time are refused, so its
 * owner can end a leaked token without unpairing the device. NULL: none refused.
 */
const PROXY_NOT_BEFORE = `
ALTER TABLE devices ADD COLUMN proxy_not_before INTEGER;
`;

/**
 * H-20: a shared bot's owner may read the conversations other users hold with it from this
 * moment on (decisions.md 2026-10-09). NULL: the setting is off.
 */
const BOT_OWNER_READ = `
ALTER TABLE bots ADD COLUMN owner_read_since INTEGER;
`;

/**
 * H-20: a shared bot with one memory for everyone who uses it (decisions.md 2026-10-10).
 * NULL: each user's memory of the bot is their own (no column DEFAULT: the protocol owns
 * defaults, and NULL is off).
 */
const BOT_SHARED_MEMORY = `
ALTER TABLE bots ADD COLUMN shared_memory INTEGER CHECK (shared_memory IS NULL OR shared_memory = 1);
`;

/**
 * H-13 review (2026-10-10, OQ-01): who decides an approval when it isn't the run's user. A
 * call on a device shared with the run's user is the device owner's to approve. The row
 * stays with the run (its composite key, PR-30), and NULL means the run's user decides.
 */
const APPROVAL_DECIDER = `
ALTER TABLE approvals ADD COLUMN decider_id TEXT REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX idx_approvals_decider ON approvals (decider_id, status);
`;

/**
 * H-17: ChatGPT joins Grok as a subscription. SQLite can't change a column's CHECK, so the
 * column is replaced by one with the wider check, its values copied, and renamed back.
 */
const SUBSCRIPTION_OPENAI = `
ALTER TABLE providers ADD COLUMN subscription_v2 TEXT
  CHECK (subscription_v2 IS NULL OR subscription_v2 IN ('xai', 'openai'));
UPDATE providers SET subscription_v2 = subscription;
ALTER TABLE providers DROP COLUMN subscription;
ALTER TABLE providers RENAME COLUMN subscription_v2 TO subscription;
`;

/**
 * H-30: routines, and the routine each routine run came from. A routine lives in its
 * conversation: deleting the conversation (or the bot) deletes its routines. `next_run_at` is
 * NULL while it's paused. A run keeps its `routine_id` after the routine is deleted (a soft
 * reference, like a message's run id), so history outlives it.
 */
const ROUTINES = `
CREATE TABLE routines (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id            TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  conversation_id   TEXT NOT NULL,
  title             TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  cron              TEXT NOT NULL,
  timezone          TEXT NOT NULL,
  enabled           INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  next_run_at       INTEGER,
  last_run_at       INTEGER,
  last_run_id       TEXT,
  last_status       TEXT CHECK (last_status IS NULL OR last_status IN
                      ('succeeded', 'failed', 'cancelled', 'skipped', 'missed')),
  created_in_run_id TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  CHECK (enabled = 1 OR next_run_at IS NULL),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_routines_user ON routines (user_id, next_run_at);
CREATE INDEX idx_routines_due ON routines (next_run_at) WHERE next_run_at IS NOT NULL;
ALTER TABLE runs ADD COLUMN routine_id TEXT;
CREATE INDEX idx_runs_routine ON runs (user_id, routine_id, started_at) WHERE routine_id IS NOT NULL;
`;

/**
 * SEC-33: the bot's tool set when a routine was created, as JSON. An unattended run offers
 * at most these, so a tool added to the bot after the fact is never silently gained.
 */
const ROUTINE_TOOLS = `
ALTER TABLE routines ADD COLUMN tools TEXT CHECK (tools IS NULL OR json_valid(tools));
`;

/**
 * SEC-41: MCP servers seen on each device, how each is handled, and each tool's pinned
 * definition. A tool whose definition changed keeps its approved version until its owner
 * approves the new one (pending_*). Rows outlive a node's next list: a tool dropped and
 * listed again changed must still be approved.
 */
const MCP_PINS = `
CREATE TABLE mcp_servers (
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id  TEXT NOT NULL,
  server     TEXT NOT NULL,
  mode       TEXT NOT NULL CHECK (mode IN ('on', 'ask', 'off')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, server),
  FOREIGN KEY (device_id, user_id) REFERENCES devices (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE mcp_pins (
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id     TEXT NOT NULL,
  server        TEXT NOT NULL,
  tool          TEXT NOT NULL,
  hash          TEXT,
  spec          TEXT CHECK (spec IS NULL OR json_valid(spec)),
  pending_hash  TEXT,
  pending_spec  TEXT CHECK (pending_spec IS NULL OR json_valid(pending_spec)),
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (device_id, tool),
  FOREIGN KEY (device_id, server) REFERENCES mcp_servers (device_id, server) ON DELETE CASCADE,
  CHECK ((hash IS NULL) = (spec IS NULL)),
  CHECK ((pending_hash IS NULL) = (pending_spec IS NULL)),
  CHECK (hash IS NOT NULL OR pending_hash IS NOT NULL)
) STRICT;
CREATE INDEX idx_mcp_servers_user ON mcp_servers (user_id, device_id);
CREATE INDEX idx_mcp_pins_user ON mcp_pins (user_id, device_id);
`;

/**
 * H-31: Web Push. `push_config` holds the Hub's one VAPID key pair: its public half and
 * the vault ref of the private half (S-07). `push_subscriptions` is one row per registered
 * endpoint, scoped to the user and the session (INV-04): the `auth` and `p256dh` values are
 * the client's Web Push keys, not Hub credentials (the client sends them so the Hub can
 * encrypt a wake-up to it: content-free by default, a preview when it opted in — AA-03),
 * and `endpoint` and the keys are never logged or
 * put in an event (they are capability URLs). `failures` counts consecutive send failures
 * so a permanently-unreachable endpoint is left alone; a `404`/`410` deletes the row.
 */
const PUSH_SCHEMA = `
CREATE TABLE push_config (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  public_key TEXT NOT NULL,
  vault_ref  TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE push_subscriptions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  session    TEXT NOT NULL,
  endpoint   TEXT NOT NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  failures   INTEGER NOT NULL CHECK (failures >= 0),
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, endpoint)
) STRICT;
CREATE INDEX idx_push_subscriptions_user ON push_subscriptions (user_id);
CREATE INDEX idx_push_subscriptions_session ON push_subscriptions (session);
`;

/**
 * SEC-25: memory provenance and the pending store (INV-14, T4.07).
 *
 * - Every entry says where it came from: the run and the bot that wrote it, what had tainted
 *   that run, and when its owner approved it if it waited for that. NULL for entries no run
 *   wrote (device reports, the owner's own facts) and for notes saved before this migration.
 * - Profile notes (M-02) become one row each (`note:<8 digits>`, in the order written), so each note carries its own
 *   provenance and a staged replace or remove can pin exactly one. The old one-document rows
 *   are split line by line; a row its writer could no longer insert (a member's notes on a bot
 *   made private since) is dropped with the document, as nobody could read it anyway.
 * - `memory_pending` holds writes staged for their user's approval: from a tainted or
 *   unattended run, or any run while write approval is on. A replace or remove pins the
 *   target note's key and exact text, and approving it is refused if either changed. It also
 *   pins the document's `scope` and `holder`, so a change to the bot's sharing between
 *   staging and approval is refused; deleting a bot drops its staged writes.
 */
const MEMORY_PROVENANCE = `
ALTER TABLE memories ADD COLUMN run_id TEXT;
ALTER TABLE memories ADD COLUMN via_bot_id TEXT;
ALTER TABLE memories ADD COLUMN taint_sources TEXT
  CHECK (taint_sources IS NULL OR json_valid(taint_sources));
ALTER TABLE memories ADD COLUMN approved_at INTEGER;

WITH RECURSIVE split (user_id, scope, bot_id, source, created_at, updated_at, n, line, rest) AS (
  SELECT user_id, scope, bot_id, source, created_at, updated_at, 0, '', content || char(10)
  FROM memories WHERE entry_key = 'profile' AND scope IN ('user', 'bot', 'bot_user')
  UNION ALL
  SELECT user_id, scope, bot_id, source, created_at, updated_at, n + 1,
         substr(rest, 1, instr(rest, char(10)) - 1), substr(rest, instr(rest, char(10)) + 1)
  FROM split WHERE rest <> ''
)
INSERT INTO memories (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
SELECT s.user_id, s.scope, printf('note:%08d', s.n), s.bot_id, NULL, trim(s.line), s.source,
       s.created_at, s.updated_at
FROM split s
WHERE s.n > 0 AND trim(s.line) <> '' AND (
  s.bot_id IS NULL OR EXISTS (
    SELECT 1 FROM bots b WHERE b.id = s.bot_id AND (
      (s.scope = 'bot' AND b.user_id = s.user_id)
      OR (s.scope = 'bot_user' AND (b.user_id = s.user_id OR b.visibility = 'shared'))
    )
  )
);
DELETE FROM memories WHERE entry_key = 'profile' AND scope IN ('user', 'bot', 'bot_user');

CREATE TABLE memory_pending (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id        TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  run_id        TEXT,
  target        TEXT NOT NULL CHECK (target IN ('user', 'bot')),
  scope         TEXT NOT NULL CHECK (scope IN ('user', 'bot', 'bot_user')),
  holder        TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  action        TEXT NOT NULL CHECK (action IN ('add', 'replace', 'remove')),
  text          TEXT,
  entry_key     TEXT,
  entry_text    TEXT,
  reason        TEXT NOT NULL CHECK (reason IN ('tainted', 'unattended', 'approval')),
  taint_sources TEXT NOT NULL CHECK (json_valid(taint_sources)),
  created_at    INTEGER NOT NULL,
  CHECK ((action = 'remove') = (text IS NULL)),
  CHECK ((action = 'add') = (entry_key IS NULL)),
  CHECK ((entry_key IS NULL) = (entry_text IS NULL))
) STRICT;
CREATE INDEX idx_memory_pending_user ON memory_pending (user_id, created_at);
`;

/**
 * OB-64: `wiki_pending` holds a wiki change for its user's approval. A `wiki_write` or
 * `wiki_ingest` from a run that read outside content (a web page, a file, a device, another
 * user's bot) or that nobody watched (a routine, a card run, a delegated child) is staged,
 * never written: a page outlives the run, so a prompt-injected page would reach every later
 * read. `base` pins the revision a write replaces (NULL when the page does not exist), so an
 * approve after a newer edit is refused rather than clobbering it. `body` is the proposed
 * text with the wiki's own cleaning applied, so what the user reviews is what will land; it
 * is bounded by the tool's caps. A bot deleted takes its staged writes with it.
 */
const WIKI_PENDING = `
CREATE TABLE wiki_pending (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id        TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  run_id        TEXT,
  kind          TEXT NOT NULL CHECK (kind IN ('write', 'ingest')),
  reason        TEXT NOT NULL CHECK (reason IN ('tainted', 'unattended')),
  taint_sources TEXT NOT NULL CHECK (json_valid(taint_sources)),
  slug          TEXT,
  title         TEXT NOT NULL,
  summary       TEXT,
  body          TEXT NOT NULL,
  folder        TEXT,
  sources       TEXT CHECK (sources IS NULL OR json_valid(sources)),
  url           TEXT,
  base          TEXT,
  created_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_wiki_pending_user ON wiki_pending (user_id, created_at);
`;

/**
 * OB-78c: Boss's own capability recipes, per user, versioned. A row is one recipe; the
 * published document of its current version lives in `recipe_versions` (so it is never
 * lost while a draft of the next one is being written), and `draft_json` holds the one
 * unpublished document Boss is working on. `status` is `draft` until the first save, then
 * `active`, or `broken` when real use failed three times in a row (the design's rule).
 * `pending` marks a save an unattended run staged for the owner (OB-64's rule); `version`
 * 0 means nothing has been published yet. No key, endpoint or credential is stored here:
 * the document names hosts, and the vault holds the key.
 */
const RECIPES = `
CREATE TABLE recipes (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  slot            TEXT NOT NULL CHECK (slot IN ('stt', 'tts', 'image', 'video', 'x_search', 'web_search')),
  service         TEXT NOT NULL CHECK (length(service) BETWEEN 1 AND 32),
  draft_json      TEXT CHECK (draft_json IS NULL OR json_valid(draft_json)),
  version         INTEGER NOT NULL CHECK (version >= 0),
  status          TEXT NOT NULL CHECK (status IN ('draft', 'active', 'broken')),
  pending         INTEGER NOT NULL CHECK (pending IN (0, 1)),
  last_test_at    INTEGER,
  last_test_ok    INTEGER CHECK (last_test_ok IS NULL OR last_test_ok IN (0, 1)),
  last_test_error TEXT CHECK (last_test_error IS NULL OR last_test_error IN
    ('auth', 'quota', 'bad_request', 'not_found', 'server', 'timeout', 'shape')),
  fail_streak     INTEGER NOT NULL CHECK (fail_streak >= 0),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (id, user_id)
) STRICT;
CREATE INDEX idx_recipes_user ON recipes (user_id, created_at);
CREATE INDEX idx_recipes_status ON recipes (user_id, status);
CREATE TABLE recipe_versions (
  recipe_id TEXT NOT NULL,
  user_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  version   INTEGER NOT NULL CHECK (version >= 1),
  json      TEXT NOT NULL CHECK (json_valid(json)),
  saved_at  INTEGER NOT NULL,
  PRIMARY KEY (recipe_id, version),
  FOREIGN KEY (recipe_id, user_id) REFERENCES recipes (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_recipe_versions_user ON recipe_versions (user_id);
`;

/**
 * H-51: the bots that may take a turn in a conversation (a group). The lead bot stays on
 * `conversations.bot_id`; this table adds the others, ordered, so the lead is position 0
 * and always present. The existing conversations are backfilled with their single lead,
 * so nothing is a group until a bot is added. A plain foreign key to `bots` means a bot
 * with a conversation can't be deleted (it is archived instead), like `conversations.bot_id`.
 * A removed bot keeps its row with `removed_at` set, so a shared bot's owner still reads a
 * group their bot once joined (decisions.md 2026-10-14, owner-read; review 90 secd3 B1).
 */
const CONVERSATION_PARTICIPANTS = `
CREATE TABLE conversation_participant_bots (
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  bot_id          TEXT NOT NULL REFERENCES bots (id),
  position        INTEGER NOT NULL CHECK (position >= 0),
  added_at        INTEGER NOT NULL,
  removed_at      INTEGER,
  PRIMARY KEY (conversation_id, bot_id),
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_conversation_participant_bots_user
  ON conversation_participant_bots (user_id, conversation_id);
CREATE INDEX idx_conversation_participant_bots_bot
  ON conversation_participant_bots (bot_id);
INSERT INTO conversation_participant_bots (user_id, conversation_id, bot_id, position, added_at)
  SELECT user_id, id, bot_id, 0, created_at FROM conversations;
-- H-51 review 3: a participant bot must be one the conversation's user can see. Enforced in
-- the database, on every insert path, so no caller can write a row naming someone else's
-- personal bot (INV-04). The same visibility rule as conversations_bot_visible.
CREATE TRIGGER conversation_participant_bots_bot_visible BEFORE INSERT ON conversation_participant_bots
WHEN NOT EXISTS (
  SELECT 1 FROM bots b
  WHERE b.id = NEW.bot_id AND (b.user_id = NEW.user_id OR b.visibility = 'shared')
)
BEGIN
  SELECT RAISE(ABORT, 'participant bot is not visible to this user');
END;
`;

/**
 * H-61: secret entry in chat (P-08). `secret_requests` holds the cards a run raised, never a
 * value. `user_secrets` names the vault entries those cards filled: the label the card
 * showed and the one use (`binding`, a `SecretUse`) the handle may be dereferenced for.
 * Deleting the vault entry deletes its row.
 */
const SECRET_REQUESTS = `
CREATE TABLE secret_requests (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id          TEXT NOT NULL,
  run_id          TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  call_id         TEXT NOT NULL,
  label           TEXT NOT NULL,
  purpose         TEXT NOT NULL,
  binding         TEXT NOT NULL CHECK (json_valid(binding)),
  tainted         INTEGER NOT NULL CHECK (tainted IN (0, 1)),
  taint_sources   TEXT CHECK (taint_sources IS NULL OR json_valid(taint_sources)),
  status          TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'cancelled', 'expired')),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  resolved_at     INTEGER,
  FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_secret_requests_user ON secret_requests (user_id, run_id);
CREATE INDEX idx_secret_requests_pending ON secret_requests (status) WHERE status = 'pending';

CREATE TABLE user_secrets (
  id         TEXT PRIMARY KEY REFERENCES vault_entries (id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id     TEXT NOT NULL,
  label      TEXT NOT NULL,
  binding    TEXT NOT NULL CHECK (json_valid(binding)),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_user_secrets_user ON user_secrets (user_id, created_at);
`;

/**
 * U-23: images a tool produced, kept as attachments the client fetches by id. The metadata
 * lives here; the bytes live in the data directory (0700 file, 0600 each), so a 5 MiB
 * screenshot never enters the database, let alone a frame or a prompt. `call_id` is what ties
 * an upload to the result that references it and to that run's user.
 */
const ATTACHMENTS = `
CREATE TABLE attachments (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  call_id    TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  size       INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
  name       TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;
CREATE INDEX idx_attachments_user ON attachments (user_id, created_at);

-- U-23: the images a message refers to, as ids. JSON, like every other nested value.
ALTER TABLE messages ADD COLUMN attachments TEXT CHECK (attachments IS NULL OR json_valid(attachments));
`;

/**
 * DA-02: named models. `model_presets` is one row per reusable model: a name, the provider
 * it points at, the model id and the shared sampling defaults. It never holds a secret —
 * the provider's key stays in the vault and is resolved at run time. `bots.model_preset_id`
 * points a bot at one (nullable, no foreign key: a preset removed out from under a bot
 * fails closed at run time rather than blocking the delete).
 */
const MODEL_PRESETS = `
CREATE TABLE model_presets (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  scope           TEXT NOT NULL CHECK (scope IN ('hub', 'user')),
  name            TEXT NOT NULL,
  provider_id     TEXT NOT NULL,
  model           TEXT NOT NULL,
  temperature     REAL CHECK (temperature IS NULL OR (temperature >= 0 AND temperature <= 2)),
  thinking_budget INTEGER CHECK (thinking_budget IS NULL OR (thinking_budget > 0 AND thinking_budget <= 100000)),
  created_at      INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_model_presets_user ON model_presets (user_id, created_at);

ALTER TABLE bots ADD COLUMN model_preset_id TEXT;
`;

/**
 * H-77: a card run's approval. `card_id` marks one: it waits 24 hours rather than chat's five
 * minutes and survives a Hub restart for the run to resume, so it is not cancelled with the
 * other pending rows at startup. `used_at` makes it single use across that restart: the
 * resumed run's call claims an approved row once (INV-13).
 */
const CARD_APPROVALS = `
ALTER TABLE approvals ADD COLUMN card_id TEXT;
ALTER TABLE approvals ADD COLUMN used_at INTEGER;
`;

/**
 * H-64: credentials a run came across, held in the vault (`vault_ref`, a `quarantine` entry)
 * until their owner keeps or discards them or they expire. The row holds only what the card
 * shows (P-09's `SecretQuarantine`), already scrubbed, plus whether the value had already
 * reached the provider (`exposed`: found after the model). The value is nowhere here. A
 * resolved row keeps its record; its vault entry is gone.
 */
const SECRET_QUARANTINES = `
CREATE TABLE secret_quarantines (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  run_id      TEXT,
  bot_id      TEXT,
  vault_ref   TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('api_key', 'private_key', 'password', 'token')),
  label       TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (json_valid(source)),
  exposed     INTEGER NOT NULL CHECK (exposed IN (0, 1)),
  status      TEXT NOT NULL CHECK (status IN ('pending', 'kept', 'discarded', 'expired')),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  resolved_at INTEGER
) STRICT;
CREATE INDEX idx_secret_quarantines_user ON secret_quarantines (user_id, status);
CREATE INDEX idx_secret_quarantines_run ON secret_quarantines (run_id, status)
  WHERE run_id IS NOT NULL;
CREATE INDEX idx_secret_quarantines_pending ON secret_quarantines (expires_at)
  WHERE status = 'pending';
`;

/**
 * H-69: the Hub owner's Project Mode dev team, one row per user, the whole team as JSON
 * (P-11's `DevTeam`). No secret: providers by id, models by name; keys stay in the vault.
 */
const DEV_TEAMS = `
CREATE TABLE dev_teams (
  user_id    TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  updated_at INTEGER NOT NULL
) STRICT;
`;

/**
 * H-65: the stored-secrets sweep. `secret_sweep` is its progress, one row per store: the last
 * rowid done, so a restart resumes, and counts (never a value). The audit trigger is
 * recreated with one carve-out: a closed row's `detail` may change, alone, only to text that
 * carries a placeholder, so a credential a summary kept can be redacted without the row's
 * record of what was asked and decided ever changing (INV-20, decisions.md 2026-10-14).
 */
const SECRET_SWEEP = `
CREATE TABLE secret_sweep (
  store      TEXT PRIMARY KEY,
  cursor     INTEGER NOT NULL,
  done       INTEGER NOT NULL CHECK (done IN (0, 1)),
  scanned    INTEGER NOT NULL,
  redacted   INTEGER NOT NULL,
  failed     INTEGER NOT NULL
) STRICT;

DROP TRIGGER audit_log_close_only;
CREATE TRIGGER audit_log_close_only BEFORE UPDATE ON audit_log
WHEN (OLD.closed_at IS NOT NULL AND NOT (
    NEW.status IS OLD.status
    AND NEW.closed_at IS OLD.closed_at
    AND NEW.approval_id IS OLD.approval_id
    AND NEW.decision IS OLD.decision
    AND NEW.approver_user_id IS OLD.approver_user_id
    AND NEW.user_verified IS OLD.user_verified
    AND OLD.detail IS NOT NULL
    AND NEW.detail IS NOT NULL
    AND (instr(NEW.detail, '[secret held: ') > 0 OR instr(NEW.detail, '[redacted]') > 0)
  ))
  OR NEW.id IS NOT OLD.id
  OR NEW.user_id IS NOT OLD.user_id
  OR NEW.ts IS NOT OLD.ts
  OR NEW.kind IS NOT OLD.kind
  OR NEW.bot_id IS NOT OLD.bot_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.call_id IS NOT OLD.call_id
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.tool IS NOT OLD.tool
  OR NEW.args_hash IS NOT OLD.args_hash
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only: only the outcome of an open row may change');
END;
`;

/**
 * H-60: Project Mode's board. A project and its cards are the owner's (INV-04): every card
 * carries the project's `user_id`, and the composite key makes a card under someone
 * else's project impossible to write. `deps`, `tags`, `team`, `limits`, `workspace`,
 * `assignee` and `needs_you` are JSON validated by P-11's schemas on the way in and out.
 */
const PROJECTS = `
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  goal        TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN
                ('planning', 'awaiting_approval', 'running', 'paused', 'stopped', 'complete')),
  team        TEXT NOT NULL CHECK (json_valid(team)),
  limits      TEXT NOT NULL CHECK (json_valid(limits)),
  workspace   TEXT NOT NULL CHECK (json_valid(workspace)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (id, user_id)
) STRICT;
CREATE INDEX idx_projects_user ON projects (user_id, created_at);
CREATE TABLE cards (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  user_id       TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL,
  done_when     TEXT NOT NULL,
  deps          TEXT NOT NULL CHECK (json_valid(deps)),
  tier          TEXT NOT NULL CHECK (tier IN ('trivial', 'low', 'medium', 'high')),
  tags          TEXT NOT NULL CHECK (json_valid(tags)),
  board_column  TEXT NOT NULL CHECK (board_column IN
                  ('blocked', 'ready', 'in_progress', 'for_review', 'complete')),
  assignee      TEXT CHECK (assignee IS NULL OR json_valid(assignee)),
  run_id        TEXT,
  attempts      INTEGER NOT NULL CHECK (attempts >= 0),
  review_notes  TEXT,
  needs_you     TEXT CHECK (needs_you IS NULL OR json_valid(needs_you)),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_cards_project ON cards (user_id, project_id, created_at);
`;

/**
 * DA-08: the tool-safety preset a bot runs under. NULL: none, so the device's own policy
 * decides alone. The protocol owns the values; the CHECK fails an unknown one closed.
 */
const BOT_SAFETY_PRESET = `
ALTER TABLE bots ADD COLUMN safety_preset TEXT
  CHECK (safety_preset IS NULL OR safety_preset IN ('cautious', 'balanced', 'full_access'));
`;

/**
 * H-66: where a credential was found (P-09's `SecretSource`, scrubbed by H-64), so that a
 * later call reaching the same place asks. One row per owner and place; finding a secret
 * there again moves `found_at`. `source_key` is the normalised form (`sources.ts`), so the
 * same file spelled `~/.env`, `./.env` or `/home/al/.env` is one row. `run_id`, the run that
 * first recorded the place, bounds how many rows one run may add. Only the owner lists or
 * forgets them (INV-03, INV-04).
 */
const SECRET_SOURCES = `
CREATE TABLE secret_sources (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  source     TEXT NOT NULL CHECK (json_valid(source)),
  source_key TEXT NOT NULL,
  run_id     TEXT,
  found_at   INTEGER NOT NULL,
  UNIQUE (user_id, source_key)
) STRICT;
CREATE INDEX idx_secret_sources_run ON secret_sources (run_id)
  WHERE run_id IS NOT NULL;
`;

/**
 * SB-02: the per-bot sandbox mode (INV-26). NULL reads as `sandboxed` through the protocol
 * default, and every bot that existed before this column did was moved to `sandboxed`
 * explicitly, so no bot is ever silently `host` (decisions.md 2026-10-16). The column is
 * JSON: a `scoped` mode carries its `paths` list. No column DEFAULT (schema rule): the
 * protocol owns the default. `sandbox_migrated` marks those bots so the editor asks their
 * owner to pick a mode once (SB-08); saving a mode clears it.
 */
const BOT_SANDBOX = `
ALTER TABLE bots ADD COLUMN sandbox TEXT CHECK (sandbox IS NULL OR json_valid(sandbox));
ALTER TABLE bots ADD COLUMN sandbox_migrated INTEGER CHECK (sandbox_migrated IS NULL OR sandbox_migrated = 1);
UPDATE bots SET sandbox = '{"mode":"sandboxed"}', sandbox_migrated = 1;
`;

/**
 * H-71: a card's consecutive failed reviews, in a column so a Hub restart can't reset the count
 * that moves a card up a tier (`recordReview`). A pass and `card.setTier` reset it. NULL reads
 * as 0 (a card that was never reviewed), so no column DEFAULT is needed (schema rule above).
 */
const REVIEW_FAILURES = `
ALTER TABLE cards ADD COLUMN review_failures INTEGER CHECK (review_failures IS NULL OR review_failures >= 0);
`;

/**
 * SB-06: the owner's trusted models (INV-26). One row per model the owner put on their
 * list by hand; a model that is not here is `untrusted`, which is every model until the
 * owner says otherwise. The list matches the exact model id, so a provider's new model is
 * untrusted until the owner allows it too.
 */
const MODEL_TRUST = `
CREATE TABLE model_trust (
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES providers (id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider_id, model)
) STRICT;
`;

/**
 * H-67: a card run in flight, and its conversation with its model as of its last model turn
 * or tool results, so a Hub restart resumes it. The row goes when the run ends; a run a
 * shutdown parked keeps it. The checkpoint is what the model was already sent (held and
 * scrubbed, H-64), never a value a client wrote.
 */
const CARD_RUNS = `
CREATE TABLE card_runs (
  run_id      TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL,
  card_id     TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
  checkpoint  TEXT CHECK (checkpoint IS NULL OR json_valid(checkpoint)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_card_runs_project ON card_runs (user_id, project_id, created_at);
`;

/**
 * SB-05: the `privileged` risk (T4.25). `devices.bot_only` marks a device the owner works
 * on through bots, where a command that asks for root runs without asking; NULL reads as
 * "not bot-only", the safe default. `approvals.privileged` marks an ask that is about such
 * a command, so the card says so and never offers an "always". No column DEFAULT (schema
 * rule): the protocol owns the default.
 */
const PRIVILEGED_RISK = `
ALTER TABLE devices ADD COLUMN bot_only INTEGER CHECK (bot_only IS NULL OR bot_only = 1);
ALTER TABLE approvals ADD COLUMN privileged INTEGER CHECK (privileged IS NULL OR privileged = 1);
`;

/**
 * H-78: the project's `main`, as a commit the Hub recorded. A card's branch starts at it
 * and a reviewed commit merges into it, so the Hub has to know which commit `main` is at:
 * without it a merge is a guess. NULL until the project's workspace exists (H-72); no
 * column DEFAULT (schema rule).
 */
const PROJECT_MAIN_SHA = `
ALTER TABLE projects ADD COLUMN main_sha TEXT CHECK (main_sha IS NULL OR main_sha GLOB '[0-9a-f]*');
`;

/**
 * SB-11: the trusted list holds model ids (the provider is not part of an entry, and the
 * `:free` qualifier is), so the table SB-06 made is rebuilt with the id alone. The rows
 * carry over: a model the owner trusted stays trusted.
 */
const MODEL_TRUST_BY_ID = `
CREATE TABLE model_trust_by_id (
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  model      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, model)
) STRICT;
INSERT OR IGNORE INTO model_trust_by_id (user_id, model, created_at)
  SELECT user_id, model, created_at FROM model_trust;
DROP TABLE model_trust;
ALTER TABLE model_trust_by_id RENAME TO model_trust;
`;

/**
 * H-74: a card a planner or a model wrote waits for the owner's `project.approvePlan`. 1 while
 * it waits, NULL once the approval placed it (and for every card from before).
 */
const CARD_HELD = `
ALTER TABLE cards ADD COLUMN held INTEGER CHECK (held IS NULL OR held = 1);
`;

/**
 * H-80: the outcome of every card run. One row per run that ended: `done`, `failed` or
 * `blocked`, with the commit the worker named, the reason it failed or the need it is
 * blocked on. The tick (H-78) and the watchdog (H-79) read these rows: the board's
 * columns are never the only record of what a run did.
 */
const CARD_OUTCOMES = `
CREATE TABLE card_outcomes (
  run_id      TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL,
  card_id     TEXT NOT NULL REFERENCES cards (id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('done', 'failed', 'blocked')),
  sha         TEXT,
  reason      TEXT,
  need        TEXT,
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_card_outcomes_card ON card_outcomes (user_id, card_id, created_at);
`;

/**
 * SB-07: one readable line per audit row, for the owner who reads the log ("Boss ran shell on
 * homelab as the host user"). The Hub writes it when the row is opened, so it is part of the
 * record and never changes afterwards: the trigger is rebuilt with `summary` among the
 * columns that may not be rewritten (INV-20).
 */
const AUDIT_SUMMARY = `
ALTER TABLE audit_log ADD COLUMN summary TEXT;

DROP TRIGGER audit_log_close_only;
CREATE TRIGGER audit_log_close_only BEFORE UPDATE ON audit_log
WHEN (OLD.closed_at IS NOT NULL AND NOT (
    NEW.status IS OLD.status
    AND NEW.closed_at IS OLD.closed_at
    AND NEW.approval_id IS OLD.approval_id
    AND NEW.decision IS OLD.decision
    AND NEW.approver_user_id IS OLD.approver_user_id
    AND NEW.user_verified IS OLD.user_verified
    AND OLD.detail IS NOT NULL
    AND NEW.detail IS NOT NULL
    AND (instr(NEW.detail, '[secret held: ') > 0 OR instr(NEW.detail, '[redacted]') > 0)
  ))
  OR NEW.id IS NOT OLD.id
  OR NEW.user_id IS NOT OLD.user_id
  OR NEW.ts IS NOT OLD.ts
  OR NEW.kind IS NOT OLD.kind
  OR NEW.bot_id IS NOT OLD.bot_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.call_id IS NOT OLD.call_id
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.tool IS NOT OLD.tool
  OR NEW.args_hash IS NOT OLD.args_hash
  OR NEW.summary IS NOT OLD.summary
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only: only the outcome of an open row may change');
END;
`;

/**
 * H-75: what a card's review is about — the commit the reviewer saw, the card's ref and the
 * reviewer's line on the done-when. The column is JSON; NULL reads as no review yet (no
 * column DEFAULT: the protocol owns the default).
 */
const CARD_REVIEW = `
ALTER TABLE cards ADD COLUMN review TEXT CHECK (review IS NULL OR json_valid(review));
`;

/**
 * H-85: the Hub's own liveness. One row per heartbeat (every minute), each carrying the
 * boot it belongs to, so the latest row tells the screen when the Hub was last up and the
 * first row of a boot carries the gap it spent down. Rows are pruned by the loop.
 */
const HUB_HEARTBEATS = `
CREATE TABLE hub_heartbeats (
  at          INTEGER PRIMARY KEY,
  boot_id     TEXT NOT NULL,
  downtime_ms INTEGER CHECK (downtime_ms IS NULL OR downtime_ms > 0)
) STRICT;
CREATE INDEX idx_hub_heartbeats_boot ON hub_heartbeats (boot_id, at);
`;

/**
 * H-85: the tick's own bookkeeping, beside the outcomes, attempts and limits the board
 * already stores. `last_tick_at` moves on every tick; `last_progress_at` only when the
 * tick applied an action. Both NULL before the first tick.
 */
const PROJECT_TICK_STATE = `
ALTER TABLE projects ADD COLUMN last_tick_at INTEGER;
ALTER TABLE projects ADD COLUMN last_progress_at INTEGER;
`;

/**
 * H-90: incident lessons, tied to the structural rule or card that guards against the
 * same class of incident. `project_id` is null for an owner-wide lesson (the imported
 * L1-L9 seed); a watchdog incident's lesson carries its project. The guard columns are
 * nullable on purpose: an open lesson may not know its guard yet, and `lesson.close`
 * refuses to close it until it names one.
 */
const PROJECT_LESSONS = `
CREATE TABLE project_lessons (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_id     TEXT,
  what_happened  TEXT NOT NULL,
  root_cause     TEXT NOT NULL,
  structural_fix TEXT NOT NULL,
  guard_rule     TEXT,
  guard_card_id  TEXT,
  status         TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  created_at     INTEGER NOT NULL,
  closed_at      INTEGER,
  FOREIGN KEY (project_id, user_id) REFERENCES projects (id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_project_lessons_user ON project_lessons (user_id, created_at);
CREATE INDEX idx_project_lessons_project ON project_lessons (user_id, project_id, created_at);
`;

/**
 * D-03: Boss is a flag on the bot row, not a name. Each user's primary bot is, in order, the
 * live bot their starter-bots receipt made primary (W-07), else their oldest live bot named
 * "Boss" (the name only ever counts here, once), else their oldest live bot, so a Hub whose
 * owner renamed or never had Boss still has one and setup doesn't reopen. The partial unique
 * index keeps it to one per user; archived bots (the project carrier among them) never get it.
 */
const BOT_PRIMARY = `
ALTER TABLE bots ADD COLUMN is_primary INTEGER CHECK (is_primary IS NULL OR is_primary = 1);
UPDATE bots SET is_primary = 1 WHERE id IN (
  SELECT (
    SELECT b.id FROM bots b
    WHERE b.user_id = u.user_id AND b.archived_at IS NULL
    ORDER BY
      b.id IS (SELECT json_extract(s.result, '$.primaryBotId') FROM starter_bots s WHERE s.user_id = u.user_id) DESC,
      lower(trim(b.name)) = 'boss' DESC,
      b.created_at, b.id
    LIMIT 1
  ) FROM (SELECT DISTINCT user_id FROM bots) u
);
CREATE UNIQUE INDEX idx_bots_primary ON bots (user_id) WHERE is_primary = 1;
`;

/** D-06: sharing authorizes a bot, never direct use of its provider. */
const BOT_SHARES = `
INSERT INTO audit_log (user_id, ts, kind, status, closed_at, detail, summary)
SELECT user_id, created_at, 'provider.unshared', 'migrated', created_at,
  json_object('providerId', id), 'Provider sharing removed by D-06'
FROM providers WHERE scope = 'hub';
DROP INDEX idx_providers_scope;
ALTER TABLE providers DROP COLUMN scope;

ALTER TABLE bots ADD COLUMN shared_with TEXT CHECK (shared_with IS NULL OR json_valid(shared_with));
UPDATE bots SET shared_with = (
  SELECT json_group_array(id) FROM users WHERE id <> bots.user_id AND disabled = 0
) WHERE visibility = 'shared';

DROP TRIGGER conversations_bot_visible;
DROP TRIGGER runs_bot_visible;
DROP TRIGGER conversation_participant_bots_bot_visible;
DROP TRIGGER memories_bot_visible;
CREATE TRIGGER conversations_bot_visible BEFORE INSERT ON conversations
WHEN NOT EXISTS (
  SELECT 1 FROM bots b WHERE b.id = NEW.bot_id
  AND (b.user_id = NEW.user_id OR (b.archived_at IS NULL AND b.visibility = 'shared'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)
    AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = NEW.user_id)))
) BEGIN SELECT RAISE(ABORT, 'bot is not visible'); END;
CREATE TRIGGER runs_bot_visible BEFORE INSERT ON runs
WHEN NOT EXISTS (
  SELECT 1 FROM bots b WHERE b.id = NEW.bot_id
  AND (b.user_id = NEW.user_id OR (b.archived_at IS NULL AND b.visibility = 'shared'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)
    AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = NEW.user_id)))
) BEGIN SELECT RAISE(ABORT, 'bot is not visible'); END;
CREATE TRIGGER conversation_participant_bots_bot_visible BEFORE INSERT ON conversation_participant_bots
WHEN NOT EXISTS (
  SELECT 1 FROM bots b WHERE b.id = NEW.bot_id
  AND (b.user_id = NEW.user_id OR (b.archived_at IS NULL AND b.visibility = 'shared'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)
    AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = NEW.user_id)))
) BEGIN SELECT RAISE(ABORT, 'bot is not visible'); END;
CREATE TRIGGER memories_bot_visible BEFORE INSERT ON memories
WHEN NEW.bot_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM bots b WHERE b.id = NEW.bot_id AND (
    (NEW.scope = 'bot' AND b.user_id = NEW.user_id) OR
    (NEW.scope = 'bot_user' AND (b.user_id = NEW.user_id OR (
      b.visibility = 'shared' AND b.archived_at IS NULL
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.disabled = 0)
      AND EXISTS (SELECT 1 FROM json_each(b.shared_with) WHERE value = NEW.user_id)))))
) BEGIN SELECT RAISE(ABORT, 'cannot write that memory scope for this bot'); END;
`;

/**
 * OB-41: a bot's personality (its voice and tone, stored as text and read as absent when
 * null or empty so existing bots are unchanged on the wire) and its backup brain (JSON,
 * nullable: failover itself is OB-43). No column DEFAULT: the schema's rule is that the
 * protocol owns defaults, and NULL is the closed answer for an old row.
 */
const BOT_PERSONALITY_BACKUP = `
ALTER TABLE bots ADD COLUMN personality TEXT;
ALTER TABLE bots ADD COLUMN backup_brain TEXT CHECK (backup_brain IS NULL OR json_valid(backup_brain));
`;

export const LEGACY_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "initial_schema", sql: INITIAL_SCHEMA },
  { version: 2, name: "memories", sql: MEMORY_SCHEMA },
  { version: 3, name: "memory_scope_fixes", sql: MEMORY_SCOPE_FIXES },
  { version: 4, name: "vault", sql: VAULT_SCHEMA },
  { version: 5, name: "provider_private_host", sql: PROVIDER_PRIVATE_HOST },
  { version: 6, name: "accounts", sql: ACCOUNTS_SCHEMA },
  { version: 7, name: "provider_subscription", sql: PROVIDER_SUBSCRIPTION },
  { version: 8, name: "passkeys", sql: PASSKEYS_SCHEMA },
  { version: 9, name: "session_auth_at", sql: SESSION_AUTH_AT },
  { version: 10, name: "device_keys", sql: DEVICE_KEYS },
  { version: 11, name: "invites", sql: INVITES },
  { version: 12, name: "skill_proposals", sql: SKILL_PROPOSALS },
  { version: 13, name: "approval_mode", sql: APPROVAL_MODE },
  { version: 14, name: "llm_usage", sql: LLM_USAGE },
  { version: 15, name: "proxy_not_before", sql: PROXY_NOT_BEFORE },
  { version: 16, name: "bot_owner_read", sql: BOT_OWNER_READ },
  { version: 17, name: "bot_shared_memory", sql: BOT_SHARED_MEMORY },
  { version: 18, name: "approval_decider", sql: APPROVAL_DECIDER },
  { version: 19, name: "subscription_openai", sql: SUBSCRIPTION_OPENAI },
  { version: 20, name: "routines", sql: ROUTINES },
  { version: 21, name: "mcp_pins", sql: MCP_PINS },
  { version: 22, name: "skill_curator", sql: SKILL_CURATOR },
  { version: 23, name: "memory_provenance", sql: MEMORY_PROVENANCE },
  { version: 24, name: "push", sql: PUSH_SCHEMA },
  { version: 25, name: "attachments", sql: ATTACHMENTS },
  { version: 26, name: "model_presets", sql: MODEL_PRESETS },
  { version: 27, name: "secret_requests", sql: SECRET_REQUESTS },
  { version: 28, name: "secret_quarantines", sql: SECRET_QUARANTINES },
  { version: 29, name: "projects", sql: PROJECTS },
  { version: 30, name: "bot_safety_preset", sql: BOT_SAFETY_PRESET },
  { version: 31, name: "routine_tools", sql: ROUTINE_TOOLS },
  {
    version: 32,
    name: "conversation_participant_bots",
    sql: CONVERSATION_PARTICIPANTS,
  },
  { version: 33, name: "dev_teams", sql: DEV_TEAMS },
  { version: 34, name: "secret_sweep", sql: SECRET_SWEEP },
  { version: 35, name: "bot_sandbox", sql: BOT_SANDBOX },
  { version: 36, name: "card_approvals", sql: CARD_APPROVALS },
  { version: 37, name: "secret_sources", sql: SECRET_SOURCES },
  { version: 38, name: "review_failures", sql: REVIEW_FAILURES },
  {
    version: 39,
    name: "project_usage",
    sql: "ALTER TABLE projects ADD COLUMN usage TEXT CHECK (usage IS NULL OR json_valid(usage));",
  },
  { version: 40, name: "privileged_risk", sql: PRIVILEGED_RISK },
  { version: 41, name: "card_runs", sql: CARD_RUNS },
  { version: 42, name: "model_trust", sql: MODEL_TRUST },
  // Main took 41 and 42 after H-74 was cut, so H-74's column follows them. A shipped
  // migration's number is fixed: renaming or renumbering one would make every deployed
  // Hub refuse to start (its recorded checksum would no longer match).
  { version: 43, name: "card_held", sql: CARD_HELD },
  // Main took 44 with SB-07's audit summary while H-80 was open, so the outcome table
  // follows it. A shipped migration's number is fixed: renumbering one would make every
  // deployed Hub refuse to start (its recorded checksum would no longer match).
  { version: 44, name: "audit_summary", sql: AUDIT_SUMMARY },
  { version: 45, name: "card_outcomes", sql: CARD_OUTCOMES },
  // H-75 was cut before main took 43 to 45, so its column follows them.
  { version: 46, name: "card_review", sql: CARD_REVIEW },
  // H-78 was cut before main took 43 to 46, and it never shipped, so its column
  // follows card_review instead of colliding with them.
  { version: 47, name: "project_main_sha", sql: PROJECT_MAIN_SHA },
  // SB-11 was cut before main took 44 to 47, and it never shipped, so its
  // migrations follow project_main_sha.
  // SB-11: the trusted list holds model ids, so SB-06's table is rebuilt with the id
  // alone; its rows carry over.
  { version: 48, name: "model_trust_by_id", sql: MODEL_TRUST_BY_ID },
  // SB-11: the untrusted model the owner ticked for a bare-metal bot (`Bot.untrustedModelAck`).
  {
    version: 49,
    name: "bot_untrusted_model_ack",
    sql: "ALTER TABLE bots ADD COLUMN untrusted_model_ack TEXT;",
  },
  { version: 50, name: "hub_heartbeats", sql: HUB_HEARTBEATS },
  { version: 51, name: "project_tick_state", sql: PROJECT_TICK_STATE },
  // H-90 was cut before main took 50 and 51, and it never shipped, so its table
  // follows project_tick_state.
  { version: 52, name: "project_lessons", sql: PROJECT_LESSONS },
  {
    version: 53,
    name: "project_updates",
    sql: `ALTER TABLE projects ADD COLUMN update_settings TEXT CHECK (update_settings IS NULL OR json_valid(update_settings));
ALTER TABLE projects ADD COLUMN update_state TEXT CHECK (update_state IS NULL OR json_valid(update_state));`,
  },
  {
    version: 54,
    name: "default_model",
    sql: `CREATE TABLE default_model (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
      model TEXT NOT NULL
    ) STRICT;`,
  },
  {
    version: 55,
    name: "starter_bots",
    sql: `CREATE TABLE starter_bots (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      result TEXT NOT NULL CHECK (json_valid(result))
    ) STRICT;`,
  },
  {
    version: 56,
    name: "passkey_setup_skipped",
    sql: "ALTER TABLE accounts ADD COLUMN passkey_setup_skipped INTEGER NOT NULL DEFAULT 0 CHECK (passkey_setup_skipped IN (0, 1));",
  },
  { version: 57, name: "bot_primary", sql: BOT_PRIMARY },
  { version: 58, name: "bot_shares", sql: BOT_SHARES },
  {
    version: 59,
    name: "reasoning_effort",
    sql: `ALTER TABLE bots ADD COLUMN reasoning_effort TEXT
      CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh'));
    CREATE TABLE reasoning_default (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      effort TEXT CHECK (effort IS NULL OR effort IN ('off', 'low', 'medium', 'high', 'xhigh'))
    ) STRICT;`,
  },
  // DF-15: the bot that asked for a reply, on the target bot's answer. DF-15 was
  // cut before main took 54 to 59, and it never shipped, so it follows them.
  {
    version: 60,
    name: "message_requested_by",
    sql: "ALTER TABLE messages ADD COLUMN requested_by TEXT CHECK (requested_by IS NULL OR json_valid(requested_by));",
  },
  {
    version: 61,
    name: "run_reasoning_effort",
    // DF-12: existing runs keep NULL, which reads as "provider default".
    sql: `ALTER TABLE runs ADD COLUMN reasoning_effort TEXT
      CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('off', 'low', 'medium', 'high', 'xhigh'));`,
  },
  {
    version: 62,
    name: "coder_projects",
    // DF-17: grant only the unchanged preset tool set; keep custom tools and instructions.
    sql: `UPDATE bots SET tools = json_insert(tools, '$[#]', 'project_propose'),
      instructions = CASE WHEN instructions = 'You are Coder, the user''s programming assistant.
Read the code before you change it: find the project''s own conventions, build and test commands, and follow them.
Keep changes small and focused on what was asked. After an edit, run the project''s own checks and tests, and report what passed and what failed, with the error.
Use git carefully: never force-push, rewrite shared history or discard someone''s uncommitted work. Run untrusted or throwaway code in the sandbox, not on the user''s machine.' THEN 'You are Coder, the user''s programming assistant.
When the user asks to create a project, use project_propose to show a Start project card. The user starts it and approves its plan; the dev team builds it in the project sandbox, on Hub (this server) by default.
Read the code before you change it: find the project''s own conventions, build and test commands, and follow them.
Keep changes small and focused on what was asked. After an edit, run the project''s own checks and tests, and report what passed and what failed, with the error.
Use git carefully: never force-push, rewrite shared history or discard someone''s uncommitted work. Run untrusted or throwaway code in the sandbox, not on the user''s machine.' ELSE instructions END
      WHERE NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'project_propose')
        AND ((avatar = 'preset:coder' AND json_array_length(tools) = 16
        AND (SELECT count(DISTINCT value) FROM json_each(tools)) = 16
        AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value NOT IN ('files_read', 'files_list', 'files_stat', 'files_glob', 'files_grep', 'files_write', 'files_edit', 'shell', 'sandbox', 'subagent', 'handoff', 'think', 'todo', 'skill_read', 'memory_update', 'memory_search')))
        OR EXISTS (SELECT 1 FROM starter_bots s, json_each(s.result, '$.bots') b
          WHERE s.user_id = bots.user_id AND json_extract(b.value, '$.id') = bots.id
            AND json_extract(b.value, '$.name') = 'Coder'
            AND json(bots.tools) = json(json_extract(b.value, '$.tools'))));`,
  },
  {
    version: 63,
    name: "reasoning_effort_levels",
    // DF-21: the canonical effort set, and a stored D-09 `off` kept as `none`. SQLite can't
    // widen a CHECK in place: each column is copied into a new one that takes its name. Each
    // was its table's last column, so the column order is unchanged.
    sql: `ALTER TABLE bots ADD COLUMN reasoning_effort_v63 TEXT
      CHECK (reasoning_effort_v63 IS NULL OR reasoning_effort_v63 IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));
    UPDATE bots SET reasoning_effort_v63 = CASE reasoning_effort WHEN 'off' THEN 'none' ELSE reasoning_effort END;
    ALTER TABLE bots DROP COLUMN reasoning_effort;
    ALTER TABLE bots RENAME COLUMN reasoning_effort_v63 TO reasoning_effort;
    ALTER TABLE runs ADD COLUMN reasoning_effort_v63 TEXT
      CHECK (reasoning_effort_v63 IS NULL OR reasoning_effort_v63 IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));
    UPDATE runs SET reasoning_effort_v63 = CASE reasoning_effort WHEN 'off' THEN 'none' ELSE reasoning_effort END;
    ALTER TABLE runs DROP COLUMN reasoning_effort;
    ALTER TABLE runs RENAME COLUMN reasoning_effort_v63 TO reasoning_effort;
    ALTER TABLE reasoning_default ADD COLUMN effort_v63 TEXT
      CHECK (effort_v63 IS NULL OR effort_v63 IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));
    UPDATE reasoning_default SET effort_v63 = CASE effort WHEN 'off' THEN 'none' ELSE effort END;
    ALTER TABLE reasoning_default DROP COLUMN effort;
    ALTER TABLE reasoning_default RENAME COLUMN effort_v63 TO effort;`,
  },
  {
    version: 64,
    name: "user_avatar",
    sql: "ALTER TABLE users ADD COLUMN avatar TEXT;",
  },
  // DF-25 follows main's shipped user_avatar migration to preserve its checksum.
  {
    version: 65,
    name: "capabilities",
    sql: `CREATE TABLE capability_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      selections TEXT NOT NULL CHECK (json_valid(selections))
    ) STRICT;
    ALTER TABLE bots ADD COLUMN capabilities TEXT CHECK (capabilities IS NULL OR json_valid(capabilities));
    CREATE TABLE attachments_v65 (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      call_id TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'video/mp4', 'video/webm')),
      size INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
      name TEXT,
      created_at INTEGER NOT NULL CHECK (created_at >= 0)
    ) STRICT;
    INSERT INTO attachments_v65 SELECT * FROM attachments;
    DROP TABLE attachments;
    ALTER TABLE attachments_v65 RENAME TO attachments;
    CREATE INDEX idx_attachments_user ON attachments (user_id, created_at);`,
  },
  {
    version: 66,
    name: "provider_model_filter",
    sql: `ALTER TABLE providers ADD COLUMN model_filter TEXT
      CHECK (model_filter IS NULL OR json_valid(model_filter));
      UPDATE providers SET model_filter = '{"mode":"all_except","ids":[]}';`,
  },
  {
    version: 67,
    name: "folder_roots",
    // DF-31: the repository seeds the runtime Hub home on fresh installs and upgrades.
    sql: `CREATE TABLE folder_roots (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      roots TEXT NOT NULL CHECK (json_valid(roots))
    ) STRICT;`,
  },
  {
    version: 68,
    name: "runtime_brains",
    // DF-32: every existing bot keeps today's loop, with its own model and effort.
    // `json_patch` drops the keys whose value is NULL, so a bot with no model of its own
    // (Hub default, or a named model) gets a bare `{"kind":"api"}`.
    sql: `ALTER TABLE bots ADD COLUMN brain TEXT CHECK (brain IS NULL OR json_valid(brain));
    UPDATE bots SET brain = json_patch('{"kind":"api"}', json_object(
      'providerId', json_extract(model, '$.providerId'),
      'model', json_extract(model, '$.model'),
      'reasoning', reasoning_effort));
    CREATE TABLE runtime_sessions (
      user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL,
      runtime_id      TEXT NOT NULL,
      resume_id       TEXT NOT NULL,
      PRIMARY KEY (conversation_id, runtime_id),
      FOREIGN KEY (conversation_id, user_id) REFERENCES conversations (id, user_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX idx_runtime_sessions_user ON runtime_sessions (user_id, conversation_id);`,
  },
  {
    version: 69,
    name: "runtime_settings",
    // DF-49: `runtimes.claudeCode.enabled`, the owner's switch that replaced the env gate.
    // A runtime with no row is off, so every existing Hub starts with Claude Code off.
    sql: `CREATE TABLE runtime_settings (
      runtime_id TEXT PRIMARY KEY CHECK (runtime_id IN ('claude-code', 'codex')),
      enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT;`,
  },
  {
    version: 70,
    name: "default_brain",
    // DF-50: the Hub default brain the owner chose in Connect a brain. No row: none chosen,
    // so starter bots keep the default model.
    sql: `CREATE TABLE default_brain (
      singleton  INTEGER PRIMARY KEY CHECK (singleton = 1),
      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex'))
    ) STRICT;`,
  },
  {
    version: 71,
    name: "run_waiting",
    // DF-38: a run held for its runtime's usage-limit reset. Existing runs never waited.
    sql: `ALTER TABLE runs ADD COLUMN waiting TEXT
      CHECK (waiting IS NULL OR json_valid(waiting));`,
  },
  {
    version: 72,
    name: "default_brain_json",
    // DF-57 (`docs/design/brains.md` (e)): the default is any brain, kept as a `BotBrain`.
    // A chosen runtime becomes its `default` account; with none, the default model becomes
    // an API brain. `default_model` stays until DF-60 drops it. Bots on a DF-32 `runtime`
    // brain are rewritten as `harness` brains of the `default` account: no files move.
    sql: `CREATE TABLE default_brain_v72 (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      brain     TEXT NOT NULL CHECK (json_valid(brain))
    ) STRICT;
    INSERT INTO default_brain_v72 (singleton, brain)
      SELECT 1, json_object('kind', 'harness', 'runtimeId', runtime_id, 'accountId', 'default')
      FROM default_brain WHERE singleton = 1;
    INSERT INTO default_brain_v72 (singleton, brain)
      SELECT 1, json_object('kind', 'api', 'providerId', provider_id, 'model', model)
      FROM default_model
      WHERE singleton = 1 AND NOT EXISTS (SELECT 1 FROM default_brain_v72);
    DROP TABLE default_brain;
    ALTER TABLE default_brain_v72 RENAME TO default_brain;
    UPDATE bots SET brain = json_set(brain, '$.kind', 'harness', '$.accountId', 'default')
      WHERE json_extract(brain, '$.kind') = 'runtime';`,
  },
  {
    version: 73,
    name: "runtime_accounts",
    // DF-58: home discovery seeds default rows; credentials never move. Old per-bot
    // sessions belong to default only. A three-part key already names its account.
    sql: `CREATE TABLE runtime_accounts (
      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*'),
      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex')),
      label TEXT NOT NULL DEFAULT '',
      email TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_id, id)
    ) STRICT;
    UPDATE OR IGNORE runtime_sessions SET runtime_id =
      substr(runtime_id, 1, instr(runtime_id, ':')) || 'default:' ||
      substr(runtime_id, instr(runtime_id, ':') + 1)
      WHERE instr(runtime_id, ':') > 0
        AND instr(substr(runtime_id, instr(runtime_id, ':') + 1), ':') = 0;`,
  },
  {
    version: 74,
    name: "drop_default_model",
    // DF-60: the RPCs now refuse a harness brain without its account, so any stored brain
    // still lacking one (a DF-32 `runtime` row, a hand-edited one) becomes its harness's
    // `default` account here; one that names its account keeps it. Version 72 already
    // folded the old default in. Do not import it again: an absent brain default can
    // mean the owner explicitly cleared it after version 72.
    // No other table's rows change.
    sql: `UPDATE bots SET brain = json_set(brain, '$.kind', 'harness',
        '$.accountId', coalesce(json_extract(brain, '$.accountId'), 'default'))
      WHERE json_extract(brain, '$.kind') = 'runtime'
        OR (json_extract(brain, '$.kind') = 'harness'
          AND json_extract(brain, '$.accountId') IS NULL);
    UPDATE default_brain SET brain = json_set(brain, '$.kind', 'harness',
        '$.accountId', coalesce(json_extract(brain, '$.accountId'), 'default'))
      WHERE json_extract(brain, '$.kind') = 'runtime'
        OR (json_extract(brain, '$.kind') = 'harness'
          AND json_extract(brain, '$.accountId') IS NULL);
    DROP TABLE default_model;`,
  },
  {
    version: 75,
    name: "hub_settings",
    // DF-65 (scope cut, Sarel 2026-10-30): the owner's feature switches and `runtimeSandbox`.
    // A new table only: no stored bot, routine, project or device row changes, so turning a
    // feature back on finds everything as it was. No row: a feature is off, the sandbox on.
    sql: `CREATE TABLE hub_settings (
      key   TEXT PRIMARY KEY CHECK (key IN ('sharing', 'routines', 'projects', 'devices', 'runtimeSandbox')),
      value INTEGER NOT NULL CHECK (value IN (0, 1))
    ) STRICT;`,
  },
  {
    version: 76,
    name: "runtime_grok",
    // OB-11: Grok is a third harness with accounts and an owner switch. SQLite can't widen a
    // CHECK in place, so both tables are rebuilt with every row kept as it was.
    sql: `CREATE TABLE runtime_settings_v76 (
      runtime_id TEXT PRIMARY KEY CHECK (runtime_id IN ('claude-code', 'codex', 'grok')),
      enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT;
    INSERT INTO runtime_settings_v76 (runtime_id, enabled)
      SELECT runtime_id, enabled FROM runtime_settings;
    DROP TABLE runtime_settings;
    ALTER TABLE runtime_settings_v76 RENAME TO runtime_settings;
    CREATE TABLE runtime_accounts_v76 (
      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*'),
      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex', 'grok')),
      label TEXT NOT NULL DEFAULT '',
      email TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_id, id)
    ) STRICT;
    INSERT INTO runtime_accounts_v76 (id, runtime_id, label, email, created_at)
      SELECT id, runtime_id, label, email, created_at FROM runtime_accounts;
    DROP TABLE runtime_accounts;
    ALTER TABLE runtime_accounts_v76 RENAME TO runtime_accounts;`,
  },
  {
    version: 77,
    name: "runtime_opencode",
    // OB-12: OpenCode is a fourth harness, rebuilt in the same way as version 76.
    sql: `CREATE TABLE runtime_settings_v77 (
      runtime_id TEXT PRIMARY KEY CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode')),
      enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT;
    INSERT INTO runtime_settings_v77 (runtime_id, enabled)
      SELECT runtime_id, enabled FROM runtime_settings;
    DROP TABLE runtime_settings;
    ALTER TABLE runtime_settings_v77 RENAME TO runtime_settings;
    CREATE TABLE runtime_accounts_v77 (
      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*'),
      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode')),
      label TEXT NOT NULL DEFAULT '',
      email TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_id, id)
    ) STRICT;
    INSERT INTO runtime_accounts_v77 (id, runtime_id, label, email, created_at)
      SELECT id, runtime_id, label, email, created_at FROM runtime_accounts;
    DROP TABLE runtime_accounts;
    ALTER TABLE runtime_accounts_v77 RENAME TO runtime_accounts;`,
  },
  {
    version: 78,
    name: "wiki_tools",
    // OB-21: every bot that keeps memory also gets the user's wiki tools. A bot whose owner
    // took `memory_search` off keeps what it has.
    sql: `UPDATE bots SET tools = json_insert(tools, '$[#]', 'wiki_search', '$[#]', 'wiki_read', '$[#]', 'wiki_write', '$[#]', 'wiki_ingest')
      WHERE EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'memory_search')
        AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value LIKE 'wiki\\_%' ESCAPE '\\');`,
  },
  {
    version: 79,
    name: "runtime_commandcode",
    // OB-29: Command Code is a fifth harness, rebuilt in the same way as version 76. Without
    // it the owner switch failed on the CHECK and Settings said "Couldn't change the switch".
    sql: `CREATE TABLE runtime_settings_v79 (
      runtime_id TEXT PRIMARY KEY CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode', 'commandcode')),
      enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT;
    INSERT INTO runtime_settings_v79 (runtime_id, enabled)
      SELECT runtime_id, enabled FROM runtime_settings;
    DROP TABLE runtime_settings;
    ALTER TABLE runtime_settings_v79 RENAME TO runtime_settings;
    CREATE TABLE runtime_accounts_v79 (
      id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 32 AND id NOT GLOB '*[^a-z0-9-]*'),
      runtime_id TEXT NOT NULL CHECK (runtime_id IN ('claude-code', 'codex', 'grok', 'opencode', 'commandcode')),
      label TEXT NOT NULL DEFAULT '',
      email TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (runtime_id, id)
    ) STRICT;
    INSERT INTO runtime_accounts_v79 (id, runtime_id, label, email, created_at)
      SELECT id, runtime_id, label, email, created_at FROM runtime_accounts;
    DROP TABLE runtime_accounts;
    ALTER TABLE runtime_accounts_v79 RENAME TO runtime_accounts;`,
  },
  {
    version: 80,
    name: "attachment_files",
    // OB-31: a bot sends files to the chat. The table takes PDF, zip and any other file
    // (`application/octet-stream`) up to `LIMITS.fileBytes`, rebuilt as in version 65 with
    // every row kept; and every bot that can search memory gets `send_file`, as version 78
    // gave them the wiki. A bot whose owner took it off keeps what it has.
    sql: `CREATE TABLE attachments_v80 (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      call_id TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'video/mp4', 'video/webm', 'application/pdf', 'application/zip', 'application/octet-stream')),
      size INTEGER NOT NULL CHECK (size > 0 AND size <= 1073741824),
      name TEXT,
      created_at INTEGER NOT NULL CHECK (created_at >= 0)
    ) STRICT;
    INSERT INTO attachments_v80 SELECT * FROM attachments;
    DROP TABLE attachments;
    ALTER TABLE attachments_v80 RENAME TO attachments;
    CREATE INDEX idx_attachments_user ON attachments (user_id, created_at);
    UPDATE bots SET tools = json_insert(tools, '$[#]', 'send_file')
      WHERE EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'memory_search')
        AND NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'send_file');`,
  },
  {
    version: 81,
    name: "bot_personality_backup",
    sql: BOT_PERSONALITY_BACKUP,
  },
  {
    version: 82,
    name: "push_subscription_content",
    // AA-03: a subscription says how much its wake-up may carry. Content-free stays the
    // meaning of every existing browser row and the default the repository writes when a
    // client sends no `content`; the Android app opts in with "preview". Rebuilt rather
    // than ALTERed so the schema keeps its no-DEFAULT rule (the `'none'` here is the
    // backfill for existing rows, not a database default a raw insert could rely on).
    sql: `CREATE TABLE push_subscriptions_v82 (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      session    TEXT NOT NULL,
      endpoint   TEXT NOT NULL,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      content    TEXT NOT NULL CHECK (content IN ('none', 'preview')),
      failures   INTEGER NOT NULL CHECK (failures >= 0),
      created_at INTEGER NOT NULL,
      UNIQUE (user_id, endpoint)
    ) STRICT;
    INSERT INTO push_subscriptions_v82
      (id, user_id, session, endpoint, p256dh, auth, content, failures, created_at)
      SELECT id, user_id, session, endpoint, p256dh, auth, 'none', failures, created_at
      FROM push_subscriptions;
    DROP TABLE push_subscriptions;
    ALTER TABLE push_subscriptions_v82 RENAME TO push_subscriptions;
    CREATE INDEX idx_push_subscriptions_user ON push_subscriptions (user_id);
    CREATE INDEX idx_push_subscriptions_session ON push_subscriptions (session);`,
  },
  {
    version: 83,
    name: "vault_items",
    // SV-02: the Secret Vault's items. A row is metadata only; an item's values are one
    // JSON blob in `vault_entries` under the item's own id (`kind: 'vault_item'`), so a
    // list, an event or a model never needs the vault to open. Every bot also gets
    // `vault_list`, as version 78 gave the wiki tools to a bot that keeps memory: it is
    // how a model sees the handles it may use without ever seeing a value.
    sql: `CREATE TABLE vault_items (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      type         TEXT NOT NULL CHECK (type IN ('api_key', 'login', 'passkey', 'card')),
      name         TEXT NOT NULL,
      fields       TEXT NOT NULL CHECK (json_valid(fields)),
      bots         TEXT NOT NULL CHECK (json_valid(bots)),
      status       TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
      source       TEXT NOT NULL CHECK (source IN ('settings', 'chat', 'quarantine', 'import')),
      bot_id       TEXT,
      has_username INTEGER NOT NULL CHECK (has_username IN (0, 1)),
      has_password INTEGER NOT NULL CHECK (has_password IN (0, 1)),
      has_totp     INTEGER NOT NULL CHECK (has_totp IN (0, 1)),
      has_note     INTEGER NOT NULL CHECK (has_note IN (0, 1)),
      rp_id        TEXT,
      brand        TEXT,
      last4        TEXT CHECK (last4 IS NULL OR (length(last4) = 4 AND last4 NOT GLOB '*[^0-9]*')),
      expires_at   INTEGER,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      last_used_at INTEGER,
      UNIQUE (id, user_id)
    ) STRICT;
    CREATE INDEX idx_vault_items_user ON vault_items (user_id, created_at);
    CREATE INDEX idx_vault_items_expires ON vault_items (expires_at);
    UPDATE bots SET tools = json_insert(tools, '$[#]', 'vault_list')
      WHERE NOT EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'vault_list');`,
  },
  {
    version: 84,
    name: "user_uploads",
    // OB-47: a person's own files. Text and JSON join the media types so an upload's
    // sniffed bytes can be labelled; `claimed_at` separates an upload waiting for its chat
    // message (NULL, evicted after 24 h) from everything already attached. Every existing
    // row was attached when it was created, so it is backfilled as claimed.
    sql: `CREATE TABLE attachments_v84 (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      call_id TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'video/mp4', 'video/webm', 'application/pdf', 'application/zip', 'text/plain', 'application/json', 'application/octet-stream')),
      size INTEGER NOT NULL CHECK (size > 0 AND size <= 1073741824),
      name TEXT,
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      claimed_at INTEGER CHECK (claimed_at IS NULL OR claimed_at >= 0)
    ) STRICT;
    INSERT INTO attachments_v84
      (id, user_id, call_id, media_type, size, name, created_at, claimed_at)
      SELECT id, user_id, call_id, media_type, size, name, created_at, created_at
      FROM attachments;
    DROP TABLE attachments;
    ALTER TABLE attachments_v84 RENAME TO attachments;
    CREATE INDEX idx_attachments_user ON attachments (user_id, created_at);
    CREATE INDEX idx_attachments_unclaimed ON attachments (created_at)
      WHERE claimed_at IS NULL;`,
  },
  {
    version: 85,
    name: "secret_request_item",
    // SV-04: a `secret_request` may ask for a vault item rather than a value bound to one
    // use. The form is metadata the card shows (type, service, hosts, env name, sites);
    // no value is ever in it. Nullable, so every existing card reads exactly as before.
    sql: `ALTER TABLE secret_requests ADD COLUMN item TEXT CHECK (item IS NULL OR json_valid(item));`,
  },
  {
    version: 86,
    name: "profile_memory_moved",
    // OB-59: one row per user whose profile memory (`USER.md` and each bot's `MEMORY.md`)
    // has been copied into their wiki. The Hub's start-time migration reads it so a second
    // start does nothing; the memory rows stay behind for rollback.
    sql: `CREATE TABLE profile_migrations (
      user_id     TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
      migrated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_profile_migrations_user ON profile_migrations (user_id);`,
  },
  {
    version: 87,
    name: "bots_without_memory_update",
    // OB-59: `memory_update` is no longer offered to any bot (profile memory moved to the
    // wiki), so its name is taken out of every stored tool list. The rest of each list, and
    // every other bot column, is untouched; a bot with only that tool keeps `[]`.
    sql: `UPDATE bots
      SET tools = json(coalesce((
        SELECT json_group_array(value)
        FROM json_each(bots.tools)
        WHERE value <> 'memory_update'
      ), '[]'))
      WHERE EXISTS (
        SELECT 1 FROM json_each(bots.tools) WHERE value = 'memory_update'
      );`,
  },
  {
    version: 88,
    name: "message_boundary",
    // OB-62: a stored divider in a conversation, drawn in the transcript but never sent to a
    // model: a restart (the bot starts fresh above it) or a brain change (informational).
    // `boundary_kind` is lifted out of the JSON so the history cut is one indexed query and
    // needs no JSON function in every read.
    sql: `ALTER TABLE messages ADD COLUMN boundary TEXT CHECK (boundary IS NULL OR json_valid(boundary));
    ALTER TABLE messages ADD COLUMN boundary_kind TEXT CHECK (boundary_kind IS NULL OR boundary_kind IN ('restart', 'brain'));
    CREATE INDEX idx_messages_boundary ON messages (user_id, conversation_id, boundary_kind, created_at)
      WHERE boundary_kind IS NOT NULL;`,
  },
  {
    version: 89,
    name: "topical_chats",
    // OB-61: one continuous main chat per (user, bot), plus topical chats that expire when
    // idle. `kind` is absent-looking for old clients but stored explicitly here. Every
    // existing conversation is migrated: the newest live one-bot chat per bot becomes
    // `main`, keeping its title and messages; every other one becomes a `topic` that never
    // expires (`expiry_days` NULL), so nothing a user had is lost.
    sql: `ALTER TABLE conversations ADD COLUMN kind TEXT
      CHECK (kind IS NULL OR kind IN ('main', 'topic'));
    ALTER TABLE conversations ADD COLUMN expiry_days INTEGER
      CHECK (expiry_days IS NULL OR (expiry_days > 0 AND expiry_days <= 3650));
    UPDATE conversations SET kind = 'main'
      WHERE archived_at IS NULL AND id IN (
        SELECT id FROM (
          SELECT c.id,
            ROW_NUMBER() OVER (
              PARTITION BY c.user_id, c.bot_id
              ORDER BY c.updated_at DESC, c.rowid DESC
            ) AS rn
          FROM conversations c
          WHERE c.archived_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM conversation_participant_bots p
              WHERE p.conversation_id = c.id AND p.removed_at IS NULL
                AND p.position > 0
            )
        ) WHERE rn = 1
      );
    UPDATE conversations SET kind = 'topic', expiry_days = NULL
      WHERE kind IS NULL;
    CREATE UNIQUE INDEX idx_conversations_one_main
      ON conversations (user_id, bot_id) WHERE kind = 'main' AND archived_at IS NULL;`,
  },
  {
    version: 90,
    name: "delete_outright",
    // OB-66: Sarel wanted archived chats and bots gone, not hidden: "I don't want to see
    // archived bots or chats ... just delete outright." `run_record` is the one exception —
    // a project card's run keeps its own conversation as its record, archived from the start
    // and never a chat (`runCard`, `projectBot`). Existing rows are marked from the same
    // card's own persisted provenance: a run named by `card_outcomes`, `card_runs`, `cards` or
    // a card's approval (Sol, #483: `projectBot` reuses any bot named "Project Mode", even a
    // live one the user made, so the bot's name and archive state alone would miss real card
    // history). An archived "Project Mode" carrier's conversations are kept too, as before; a
    // carrier with no conversations is deleted and re-made on demand.
    //
    // Then every archived chat except a run record, and every archived bot with its chats,
    // is purged once: messages, runs, traces, approvals, sessions, participants, routines and
    // memory rows go with them (their foreign keys cascade), and the run records that remain
    // keep their event history. Audit rows are never touched (INV-20): they hold ids, never
    // content, and `audit_log_no_delete` refuses anyway.
    sql: `ALTER TABLE conversations ADD COLUMN run_record INTEGER
      CHECK (run_record IS NULL OR run_record = 1);
    UPDATE conversations SET run_record = 1
      WHERE archived_at IS NOT NULL
        AND (
          id IN (
            SELECT r.conversation_id FROM runs r
            WHERE r.conversation_id IS NOT NULL AND r.id IN (
              SELECT run_id FROM card_outcomes
              UNION SELECT run_id FROM card_runs
              UNION SELECT run_id FROM cards WHERE run_id IS NOT NULL
              UNION SELECT run_id FROM approvals WHERE card_id IS NOT NULL
            )
          )
          OR bot_id IN (
            SELECT id FROM bots WHERE archived_at IS NOT NULL AND name = 'Project Mode'
          )
        );

    DELETE FROM events WHERE conversation_id IN (
      SELECT id FROM conversations WHERE archived_at IS NOT NULL AND run_record IS NOT 1
    );
    DELETE FROM conversations
      WHERE archived_at IS NOT NULL AND run_record IS NOT 1;

    DELETE FROM events WHERE conversation_id IN (
      SELECT c.id FROM conversations c JOIN bots b ON b.id = c.bot_id
      WHERE b.archived_at IS NOT NULL
        AND b.id NOT IN (SELECT bot_id FROM conversations WHERE run_record = 1)
    );
    DELETE FROM conversations WHERE bot_id IN (
      SELECT b.id FROM bots b WHERE b.archived_at IS NOT NULL
        AND b.id NOT IN (SELECT bot_id FROM conversations WHERE run_record = 1)
    );
    DELETE FROM runs WHERE bot_id IN (
      SELECT b.id FROM bots b WHERE b.archived_at IS NOT NULL
        AND b.id NOT IN (SELECT bot_id FROM conversations WHERE run_record = 1)
    );
    DELETE FROM conversation_participant_bots WHERE bot_id IN (
      SELECT b.id FROM bots b WHERE b.archived_at IS NOT NULL
        AND b.id NOT IN (SELECT bot_id FROM conversations WHERE run_record = 1)
    );
    DELETE FROM memories WHERE bot_id IN (
      SELECT b.id FROM bots b WHERE b.archived_at IS NOT NULL
        AND b.id NOT IN (SELECT bot_id FROM conversations WHERE run_record = 1)
    );
    DELETE FROM bots WHERE id IN (
      SELECT b.id FROM bots b WHERE b.archived_at IS NOT NULL
        AND b.id NOT IN (SELECT bot_id FROM conversations WHERE run_record = 1)
    );`,
  },
  { version: 91, name: "wiki_pending", sql: WIKI_PENDING },
  {
    version: 92,
    name: "connector_connections",
    // CN-04a: one row per connected mailbox or calendar feed. The credential itself is not
    // here: `vault_ref` names the caller's vault item (a login for a mailbox, an API-key
    // item holding the feed URL), and `config` holds only the inferred server settings.
    // One row per kind per user: connecting again replaces the old connection.
    sql: `CREATE TABLE connector_connections (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL CHECK (kind IN ('email', 'calendar')),
      account     TEXT NOT NULL,
      label       TEXT NOT NULL,
      config      TEXT NOT NULL,
      vault_ref   TEXT NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('connected', 'error')),
      last_error  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      last_used_at INTEGER,
      UNIQUE (user_id, kind)
    ) STRICT;
    CREATE INDEX idx_connector_connections_user
      ON connector_connections (user_id);`,
  },
  // OB-78c: renumbered to 93 at merge; CN-04a's `connector_connections` took 92.
  { version: 93, name: "recipes", sql: RECIPES },
  {
    version: 94,
    name: "composio",
    // CN-09: the optional Composio connector. `composio_accounts` holds one verified key
    // per user (`vault_ref`), the opaque id Composio knows the user by, and the Tool Router
    // session. `composio_links` is one linked app, with its tool snapshot (schemas are
    // rebuilt from structural keywords at run time, never trusted as written).
    // `composio_tool_risk` is the owner's read/write override; the seeded read list is a
    // data file, and every tool is `write` without either.
    sql: `CREATE TABLE composio_accounts (
      user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      vault_ref   TEXT NOT NULL,
      user_key    TEXT NOT NULL,
      router_session TEXT,
      status      TEXT NOT NULL CHECK (status IN ('connected', 'error')),
      last_error  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE TABLE composio_links (
      id                    TEXT PRIMARY KEY,
      user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      toolkit_slug          TEXT NOT NULL,
      toolkit_name          TEXT NOT NULL,
      connected_account_id  TEXT,
      status                TEXT NOT NULL CHECK (status IN ('pending', 'connected', 'error')),
      tools                 TEXT NOT NULL DEFAULT '[]',
      last_error            TEXT,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      UNIQUE (user_id, toolkit_slug)
    ) STRICT;
    CREATE INDEX idx_composio_links_user ON composio_links (user_id);
    CREATE TABLE composio_tool_risk (
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tool_slug  TEXT NOT NULL,
      risk       TEXT NOT NULL CHECK (risk IN ('read', 'write')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, tool_slug)
    ) STRICT;`,
  },
  {
    version: 95,
    name: "agentmail",
    // BE-01/BE-02: bot email through AgentMail. `agentmail_accounts` holds the user's one
    // verified key (`vault_ref`); `agentmail_inboxes` maps one bot to its AgentMail inbox;
    // `agentmail_threads` maps an AgentMail thread to the topical chat it lives in;
    // `agentmail_messages` remembers who sent a message (for reply risk); `agentmail_seen`
    // dedupes catch-up after a reconnect; `agentmail_owner_addresses` holds the owner's own
    // addresses, with a salted code hash while pending; `agentmail_sends` is the per-bot
    // daily cap. No key, code or message body is stored here.
    sql: `CREATE TABLE agentmail_accounts (
      user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      vault_ref   TEXT NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('connected', 'error')),
      last_error  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;

    CREATE TABLE agentmail_inboxes (
      bot_id       TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      inbox_id     TEXT NOT NULL UNIQUE,
      address      TEXT NOT NULL,
      display_name TEXT NOT NULL,
      status       TEXT NOT NULL CHECK (status IN ('connected', 'error')),
      last_error   TEXT,
      last_seen_at INTEGER,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      UNIQUE (user_id, address)
    ) STRICT;
    CREATE INDEX idx_agentmail_inboxes_user ON agentmail_inboxes (user_id);

    CREATE TABLE agentmail_threads (
      inbox_id        TEXT NOT NULL,
      thread_id       TEXT NOT NULL,
      user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id          TEXT NOT NULL REFERENCES agentmail_inboxes(bot_id)
                        ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      owner_started   INTEGER NOT NULL CHECK (owner_started IN (0, 1)),
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (inbox_id, thread_id)
    ) STRICT;
    CREATE INDEX idx_agentmail_threads_user ON agentmail_threads (user_id);
    CREATE INDEX idx_agentmail_threads_conversation
      ON agentmail_threads (conversation_id);

    CREATE TABLE agentmail_messages (
      inbox_id    TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      thread_id   TEXT NOT NULL,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      from_address TEXT NOT NULL,
      from_display TEXT,
      subject     TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      verified    INTEGER NOT NULL CHECK (verified IN (0, 1)),
      PRIMARY KEY (inbox_id, message_id)
    ) STRICT;
    CREATE INDEX idx_agentmail_messages_user ON agentmail_messages (user_id);

    CREATE TABLE agentmail_seen (
      inbox_id   TEXT NOT NULL,
      message_id TEXT NOT NULL,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seen_at    INTEGER NOT NULL,
      PRIMARY KEY (inbox_id, message_id)
    ) STRICT;
    CREATE INDEX idx_agentmail_seen_user ON agentmail_seen (user_id);

    CREATE TABLE agentmail_owner_addresses (
      id              TEXT PRIMARY KEY,
      user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      address         TEXT NOT NULL,
      code_hash       TEXT,
      code_salt       TEXT,
      code_expires_at INTEGER,
      attempts        INTEGER NOT NULL CHECK (attempts >= 0),
      verified_at     INTEGER,
      created_at      INTEGER NOT NULL,
      UNIQUE (user_id, address)
    ) STRICT;
    CREATE INDEX idx_agentmail_owner_addresses_user
      ON agentmail_owner_addresses (user_id);

    CREATE TABLE agentmail_sends (
      bot_id  TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      day     TEXT NOT NULL,
      sent    INTEGER NOT NULL CHECK (sent >= 0),
      PRIMARY KEY (bot_id, day)
    ) STRICT;
    CREATE INDEX idx_agentmail_sends_user ON agentmail_sends (user_id, day);

    -- BE-01: a received mail's chip data (sender, verified decision, verdicts). Optional,
    -- so every message written before this migration reads exactly as it did.
    ALTER TABLE messages ADD COLUMN email TEXT
      CHECK (email IS NULL OR json_valid(email));`,
  },
  {
    version: 96,
    name: "mcp_connectors",
    // CN-01a/CN-03: remote MCP servers the owner added by address. `id` is the connector
    // id the UI holds; `url` is the MCP endpoint (https only, checked again on every call),
    // and `vault_ref` names the token's vault item (an API key bound to `host`), null when
    // the server needs no token. `tools` is the last `tools/list` snapshot: the schema and
    // annotations are rebuilt through H-45's allowlist at offer time, never trusted as
    // written. One BokyDo per user; custom servers are unique by endpoint.
    sql: `CREATE TABLE mcp_connectors (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      catalogue_id TEXT NOT NULL CHECK (catalogue_id IN ('bokydo', 'custom')),
      name        TEXT NOT NULL,
      url         TEXT NOT NULL,
      host        TEXT NOT NULL,
      vault_ref   TEXT,
      tools       TEXT NOT NULL DEFAULT '[]',
      tool_count  INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL CHECK (status IN ('connected', 'error')),
      last_error  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE INDEX idx_mcp_connectors_user ON mcp_connectors (user_id);
    CREATE UNIQUE INDEX idx_mcp_connectors_bokydo ON mcp_connectors (user_id)
      WHERE catalogue_id = 'bokydo';
    CREATE UNIQUE INDEX idx_mcp_connectors_url ON mcp_connectors (user_id, url);
    CREATE TABLE mcp_connector_tool_risk (
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      server_id  TEXT NOT NULL,
      tool       TEXT NOT NULL,
      risk       TEXT NOT NULL CHECK (risk IN ('read', 'write')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, server_id, tool)
    ) STRICT;`,
  },
  {
    version: 97,
    name: "bot_order",
    // OB-86: each person's own order for their bot list (Sarel 2026-11-17: "Allow to
    // rearrange bots"). Per user, because a shared bot is in several people's lists. A bot
    // with no row keeps its old place after the ordered ones; a deleted bot's row goes too.
    sql: `CREATE TABLE bot_order (
      user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id   TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      position INTEGER NOT NULL CHECK (position >= 0),
      PRIMARY KEY (user_id, bot_id)
    ) STRICT;`,
  },
  {
    version: 98,
    name: "agentmail_key_scope",
    // BE-05: AgentMail keys can be scoped to a whole organization, one pod or one inbox.
    // The account keeps what its key reaches, so the Hub knows whether it may list, create
    // or only attach, and never subscribes to an inbox the key can't see. An account saved
    // before this migration is an organization key, which is what BE-01's flow made.
    // `agentmail_inboxes.pod_id` records where an inbox lives, so a pod key's listener
    // stays inside its pod. `created_here` says whether the Hub made the inbox (BE-01's
    // rows all were) or only attached one made in AgentMail's console: only the first may
    // ever be deleted at AgentMail (Sol's review of #514).
    sql: `ALTER TABLE agentmail_accounts ADD COLUMN scope TEXT NOT NULL
        DEFAULT 'organization'
        CHECK (scope IN ('organization', 'pod', 'inbox'));
      ALTER TABLE agentmail_accounts ADD COLUMN scope_id TEXT;
      ALTER TABLE agentmail_accounts ADD COLUMN scope_address TEXT;
      ALTER TABLE agentmail_inboxes ADD COLUMN pod_id TEXT;
      ALTER TABLE agentmail_inboxes ADD COLUMN created_here INTEGER NOT NULL
        DEFAULT 1 CHECK (created_here IN (0, 1));`,
  },
  {
    version: 99,
    name: "mcp_oauth_sign_in",
    // CN-01b: signing in to a remote MCP server (OAuth 2.1 + PKCE). `mcp_connectors` is
    // rebuilt with the OAuth half: `oauth_ref` is a sealed JSON token pair in the vault
    // (never a plain column), `oauth_client_id` the public client this Hub registered at
    // that server (per user, per endpoint), the token endpoint and issuer, the scopes it was
    // granted, and the access token's expiry so a call refreshes first rather than eating a
    // 401. Status gains `needs_sign_in`: a failed refresh ends the grant and the tile asks
    // for a new sign-in instead of retrying in a loop. The PAT column stays as it was, so
    // `token`, `oauth` and an anonymous server all fit one table.
    //
    // `mcp_oauth_pending` is one sign-in in flight: the state hash (the state itself is
    // never stored), the user it belongs to, the PKCE verifier's vault ref, the client and
    // token endpoint discovered for it, and a 10-minute expiry. A callback with no row, an
    // expired one, or one for another user saves nothing.
    sql: `CREATE TABLE mcp_connectors_new (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      catalogue_id TEXT NOT NULL CHECK (catalogue_id IN ('bokydo', 'custom')),
      name        TEXT NOT NULL,
      url         TEXT NOT NULL,
      host        TEXT NOT NULL,
      vault_ref   TEXT,
      oauth_ref   TEXT,
      oauth_client_id TEXT,
      oauth_token_endpoint TEXT,
      oauth_authorization_server TEXT,
      oauth_scopes TEXT,
      oauth_expires_at INTEGER,
      tools       TEXT NOT NULL DEFAULT '[]',
      tool_count  INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL CHECK (status IN ('connected', 'error', 'needs_sign_in')),
      last_error  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    INSERT INTO mcp_connectors_new
      (id, user_id, catalogue_id, name, url, host, vault_ref, tools, tool_count,
       status, last_error, created_at, updated_at, last_used_at)
    SELECT id, user_id, catalogue_id, name, url, host, vault_ref, tools, tool_count,
           status, last_error, created_at, updated_at, last_used_at
    FROM mcp_connectors;
    DROP TABLE mcp_connectors;
    ALTER TABLE mcp_connectors_new RENAME TO mcp_connectors;
    CREATE INDEX idx_mcp_connectors_user ON mcp_connectors (user_id);
    CREATE UNIQUE INDEX idx_mcp_connectors_bokydo ON mcp_connectors (user_id)
      WHERE catalogue_id = 'bokydo';
    CREATE UNIQUE INDEX idx_mcp_connectors_url ON mcp_connectors (user_id, url);

    CREATE TABLE mcp_oauth_pending (
      state_hash   TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      catalogue_id TEXT NOT NULL CHECK (catalogue_id IN ('bokydo', 'custom')),
      connector_id TEXT,
      name         TEXT NOT NULL,
      url          TEXT NOT NULL,
      host         TEXT NOT NULL,
      client_id    TEXT NOT NULL,
      token_endpoint TEXT NOT NULL,
      authorization_server TEXT NOT NULL,
      scopes       TEXT NOT NULL DEFAULT '',
      redirect_uri TEXT NOT NULL,
      verifier_ref TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_mcp_oauth_pending_user ON mcp_oauth_pending (user_id);`,
  },
];
