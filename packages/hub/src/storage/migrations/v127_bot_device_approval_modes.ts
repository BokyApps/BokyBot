import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Security and Approvals (decisions.md 2026-12-16): a per-user, per-bot, per-device
 * approval mode for bots with full system access (`sandbox.mode = 'host'`).
 *
 * - One row is an explicit override the user chose in Settings → Security and Approvals,
 *   e.g. "Terry is Yolo on Devbox". No row means the user's default (`users.approval_mode`,
 *   absent: Auto). Scoped-folder and sandboxed bots always run in Yolo, so their rows are
 *   never read.
 * - Each row goes with its user, its bot or its device (`ON DELETE CASCADE`).
 */
export const v127BotDeviceApprovalModes: Migration = {
  version: 127,
  name: "bot_device_approval_modes",
  sql: `
    CREATE TABLE bot_device_approval_modes (
      user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      bot_id     TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
      device_id  TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
      mode       TEXT NOT NULL CHECK (mode IN ('paranoid', 'auto', 'yolo')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, bot_id, device_id)
    ) STRICT;
    CREATE INDEX idx_bot_device_approval_modes_user ON bot_device_approval_modes (user_id);
  `,
};
