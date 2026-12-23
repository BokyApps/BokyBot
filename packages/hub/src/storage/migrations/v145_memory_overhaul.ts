import type { Migration } from "./legacy-v0-v99.ts";

export const v145MemoryOverhaul: Migration = {
  version: 145,
  name: "memory_overhaul",
  sql: `
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text,
      content='messages',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF text ON messages WHEN old.text IS NOT new.text BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;

    INSERT INTO messages_fts(messages_fts) VALUES('rebuild');

    DELETE FROM hub_config_settings
    WHERE key IN ('memoryProvider', 'hindsightLlmProvider', 'hindsightLlmModel');

    UPDATE bots
    SET tools = COALESCE(
      (SELECT json_group_array(value) FROM json_each(bots.tools) WHERE value != 'memory_search'),
      '[]'
    )
    WHERE instr(tools, 'memory_search') > 0;

    DELETE FROM bot_permission_grants
    WHERE kind = 'tool' AND target_key = 'memory_search';

    DROP TABLE IF EXISTS recall_entries;
  `,
};
