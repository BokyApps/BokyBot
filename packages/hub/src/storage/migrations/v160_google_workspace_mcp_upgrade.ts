import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Adds the remaining official Google Workspace MCP presets (`google_slides`, `google_chat`,
 * `google_contacts`) to `mcp_connectors` and `mcp_oauth_pending`, and adds the per-user
 * `user_google_oauth_clients` table so each user can save their Google OAuth Client ID and
 * sealed Vault Client Secret reference once and reuse them for 1-click sign-in across all
 * official Google MCP presets.
 */
export const v160GoogleWorkspaceMcpUpgrade: Migration = {
  version: 160,
  name: "google_workspace_mcp_upgrade",
  sql: `CREATE TABLE mcp_connectors_new (
      id                         TEXT PRIMARY KEY,
      user_id                    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      catalogue_id               TEXT NOT NULL CHECK (catalogue_id IN (
        'bokydo', 'custom',
        'google_gmail', 'google_calendar', 'google_drive',
        'google_docs', 'google_sheets', 'google_slides',
        'google_chat', 'google_tasks', 'google_contacts',
        'google_colab'
      )),
      name                       TEXT NOT NULL,
      url                        TEXT NOT NULL,
      host                       TEXT NOT NULL,
      quota_project              TEXT CHECK (
        quota_project IS NULL OR (length(quota_project) >= 6 AND length(quota_project) <= 30)
      ),
      vault_ref                  TEXT,
      oauth_ref                  TEXT,
      oauth_client_id            TEXT,
      oauth_client_secret_ref    TEXT,
      oauth_token_auth_method    TEXT CHECK (oauth_token_auth_method IS NULL OR oauth_token_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
      oauth_token_endpoint       TEXT,
      oauth_authorization_server TEXT,
      oauth_scopes               TEXT,
      oauth_expires_at           INTEGER,
      tools                      TEXT NOT NULL DEFAULT '[]',
      tool_count                 INTEGER NOT NULL DEFAULT 0,
      status                     TEXT NOT NULL CHECK (status IN ('connected', 'error', 'needs_sign_in')),
      last_error                 TEXT,
      created_at                 INTEGER NOT NULL,
      updated_at                 INTEGER NOT NULL,
      last_used_at               INTEGER
    ) STRICT;
    INSERT INTO mcp_connectors_new
      (id, user_id, catalogue_id, name, url, host, quota_project, vault_ref, oauth_ref,
       oauth_client_id, oauth_client_secret_ref, oauth_token_auth_method, oauth_token_endpoint,
       oauth_authorization_server, oauth_scopes, oauth_expires_at,
       tools, tool_count, status, last_error, created_at, updated_at, last_used_at)
    SELECT id, user_id, catalogue_id, name, url, host, quota_project, vault_ref, oauth_ref,
           oauth_client_id, oauth_client_secret_ref, oauth_token_auth_method, oauth_token_endpoint,
           oauth_authorization_server, oauth_scopes, oauth_expires_at,
           tools, tool_count, status, last_error, created_at, updated_at, last_used_at
    FROM mcp_connectors;
    DROP TABLE mcp_connectors;
    ALTER TABLE mcp_connectors_new RENAME TO mcp_connectors;
    CREATE INDEX idx_mcp_connectors_user ON mcp_connectors (user_id);
    CREATE UNIQUE INDEX idx_mcp_connectors_bokydo ON mcp_connectors (user_id)
      WHERE catalogue_id = 'bokydo';
    CREATE UNIQUE INDEX idx_mcp_connectors_preset ON mcp_connectors (user_id, catalogue_id)
      WHERE catalogue_id != 'custom';
    CREATE UNIQUE INDEX idx_mcp_connectors_url ON mcp_connectors (user_id, url);

    CREATE TABLE mcp_oauth_pending_new (
      state_hash           TEXT PRIMARY KEY,
      user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      catalogue_id         TEXT NOT NULL CHECK (catalogue_id IN (
        'bokydo', 'custom',
        'google_gmail', 'google_calendar', 'google_drive',
        'google_docs', 'google_sheets', 'google_slides',
        'google_chat', 'google_tasks', 'google_contacts',
        'google_colab'
      )),
      connector_id         TEXT,
      name                 TEXT NOT NULL,
      url                  TEXT NOT NULL,
      host                 TEXT NOT NULL,
      quota_project        TEXT CHECK (
        quota_project IS NULL OR (length(quota_project) >= 6 AND length(quota_project) <= 30)
      ),
      client_id            TEXT NOT NULL,
      client_secret_ref    TEXT,
      token_auth_method    TEXT CHECK (token_auth_method IS NULL OR token_auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
      token_endpoint       TEXT NOT NULL,
      authorization_server TEXT NOT NULL,
      scopes               TEXT NOT NULL DEFAULT '',
      redirect_uri         TEXT NOT NULL,
      verifier_ref         TEXT NOT NULL,
      created_at           INTEGER NOT NULL,
      expires_at           INTEGER NOT NULL
    ) STRICT;
    INSERT INTO mcp_oauth_pending_new
      (state_hash, user_id, catalogue_id, connector_id, name, url, host, quota_project,
       client_id, client_secret_ref, token_auth_method, token_endpoint, authorization_server,
       scopes, redirect_uri, verifier_ref, created_at, expires_at)
    SELECT state_hash, user_id, catalogue_id, connector_id, name, url, host, quota_project,
           client_id, client_secret_ref, token_auth_method, token_endpoint, authorization_server,
           scopes, redirect_uri, verifier_ref, created_at, expires_at
    FROM mcp_oauth_pending;
    DROP TABLE mcp_oauth_pending;
    ALTER TABLE mcp_oauth_pending_new RENAME TO mcp_oauth_pending;
    CREATE INDEX idx_mcp_oauth_pending_user ON mcp_oauth_pending (user_id);

    CREATE TABLE user_google_oauth_clients (
      user_id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      client_id         TEXT NOT NULL,
      client_secret_ref TEXT NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    ) STRICT;`,
};
