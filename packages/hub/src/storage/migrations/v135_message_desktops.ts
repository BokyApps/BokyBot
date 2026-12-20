import type { Migration } from "./legacy-v0-v99.ts";

export const v135MessageDesktops: Migration = {
  version: 135,
  name: "message_desktops",
  sql: "ALTER TABLE messages ADD COLUMN desktops TEXT CHECK (desktops IS NULL OR json_valid(desktops));",
};
