import type { Migration } from "./legacy-v0-v99.ts";

export const v126ThreeModeApprovals: Migration = {
  version: 126,
  name: "three_mode_approvals",
  sql: "\n    ALTER TABLE users ADD COLUMN approval_mode_v126 TEXT\n      CHECK (approval_mode_v126 IS NULL OR approval_mode_v126 IN ('paranoid', 'auto', 'yolo'));\n    UPDATE users SET approval_mode_v126 = CASE lower(trim(approval_mode))\n      WHEN 'manual' THEN 'paranoid'\n      WHEN 'cautious' THEN 'paranoid'\n      WHEN 'ask' THEN 'paranoid'\n      WHEN 'paranoid' THEN 'paranoid'\n      WHEN 'smart' THEN 'auto'\n      WHEN 'auto' THEN 'auto'\n      WHEN 'yolo' THEN 'yolo'\n      WHEN 'off' THEN 'yolo'\n      WHEN 'bypass' THEN 'yolo'\n      ELSE NULL\n    END;\n    ALTER TABLE users DROP COLUMN approval_mode;\n    ALTER TABLE users RENAME COLUMN approval_mode_v126 TO approval_mode;\n\n    ALTER TABLE approvals ADD COLUMN boss_reason TEXT\n      CHECK (boss_reason IS NULL OR length(boss_reason) <= 1000);\n  ",
};
