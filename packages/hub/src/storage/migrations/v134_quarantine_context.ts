import type { Migration } from "./legacy-v0-v99.ts";

export const v134QuarantineContext: Migration = {
  version: 134,
  name: "quarantine_context",
  sql: "ALTER TABLE secret_quarantines ADD COLUMN conversation_id TEXT;\n        ALTER TABLE secret_quarantines ADD COLUMN context_title TEXT;\n        ALTER TABLE secret_quarantines ADD COLUMN source_detail TEXT;",
};
