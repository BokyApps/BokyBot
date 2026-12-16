import type { Migration } from "./legacy-v0-v99.ts";

/**
 * The three approval modes (decisions.md 2026-12-16): `paranoid` / `auto` / `yolo`.
 *
 * - `users.approval_mode`: the CHECK allowed only `manual` / `smart` / `yolo`. The column is
 *   rebuilt in place (add, copy, drop, rename) rather than the whole `users` table, which
 *   most tables reference with `ON DELETE CASCADE`. Every legacy name maps to its mode:
 *   `manual`, `cautious`, `ask` → `paranoid`; `smart`, `auto` → `auto`; `yolo`, `off`,
 *   `bypass` → `yolo`. Anything else becomes NULL, which reads as the default (Auto).
 * - `approvals.boss_reason`: Boss's plain-English reason an Auto-mode call should be denied
 *   (or that Boss couldn't review a high-impact one), shown on the card. NULL otherwise.
 *
 * Nothing else stores a mode name: `devices.policy` holds a risk-by-risk `DevicePolicy`,
 * and `bots.safety_preset` keeps its wire names (`cautious` / `balanced` / `full_access`),
 * which the protocol maps to Paranoid / Auto / Yolo.
 */
export const v126ThreeModeApprovals: Migration = {
  version: 126,
  name: "three_mode_approvals",
  sql: `
    ALTER TABLE users ADD COLUMN approval_mode_v126 TEXT
      CHECK (approval_mode_v126 IS NULL OR approval_mode_v126 IN ('paranoid', 'auto', 'yolo'));
    UPDATE users SET approval_mode_v126 = CASE lower(trim(approval_mode))
      WHEN 'manual' THEN 'paranoid'
      WHEN 'cautious' THEN 'paranoid'
      WHEN 'ask' THEN 'paranoid'
      WHEN 'paranoid' THEN 'paranoid'
      WHEN 'smart' THEN 'auto'
      WHEN 'auto' THEN 'auto'
      WHEN 'yolo' THEN 'yolo'
      WHEN 'off' THEN 'yolo'
      WHEN 'bypass' THEN 'yolo'
      ELSE NULL
    END;
    ALTER TABLE users DROP COLUMN approval_mode;
    ALTER TABLE users RENAME COLUMN approval_mode_v126 TO approval_mode;

    ALTER TABLE approvals ADD COLUMN boss_reason TEXT
      CHECK (boss_reason IS NULL OR length(boss_reason) <= 1000);
  `,
};
