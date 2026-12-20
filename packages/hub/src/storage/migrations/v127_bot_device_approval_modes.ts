import type { Migration } from "./legacy-v0-v99.ts";

export const v127BotDeviceApprovalModes: Migration = {
  version: 127,
  name: "bot_device_approval_modes",
  sql: "\n    CREATE TABLE bot_device_approval_modes (\n      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,\n      bot_id     TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,\n      device_id  TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,\n      mode       TEXT NOT NULL CHECK (mode IN ('paranoid', 'auto', 'yolo')),\n      updated_at INTEGER NOT NULL,\n      PRIMARY KEY (user_id, bot_id, device_id)\n    ) STRICT;\n    CREATE INDEX idx_bot_device_approval_modes_user ON bot_device_approval_modes (user_id);\n  ",
};
