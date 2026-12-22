import type { Migration } from "./legacy-v0-v99.ts";

export const v142MemoryOverhaul: Migration = {
  version: 142,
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

    CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF text ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;

    INSERT INTO messages_fts(messages_fts) VALUES('rebuild');

    DELETE FROM hub_config_settings
    WHERE key IN ('memoryProvider', 'hindsightLlmProvider', 'hindsightLlmModel');

    DROP TABLE IF EXISTS recall_entries;
  `,
};
