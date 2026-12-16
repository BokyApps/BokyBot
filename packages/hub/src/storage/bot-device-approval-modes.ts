import type { Database } from "bun:sqlite";
import {
  ApprovalMode,
  type BotDeviceApprovalOverride,
  type BotId,
  type DeviceId,
  type UserId,
} from "@bokybot/protocol";
import type { Clock } from "./util.ts";

interface Row {
  bot_id: string;
  device_id: string;
  mode: string;
  updated_at: number;
}

/**
 * Security and Approvals (v127): each user's explicit approval mode for one of their bots on
 * one device. No row means the user's default. Scoped to the user on every read and write.
 * A row whose mode no longer parses is skipped (fail back to the default) rather than
 * trusted.
 */
export function botDeviceApprovalModesRepo(db: Database, now: Clock) {
  const toOverride = (r: Row): BotDeviceApprovalOverride | null => {
    const mode = ApprovalMode.safeParse(r.mode);
    if (!mode.success) return null;
    return {
      botId: r.bot_id as BotId,
      deviceId: r.device_id as DeviceId,
      mode: mode.data,
      updatedAt: r.updated_at,
    };
  };

  return {
    /** The user's override for this bot on this device, or null. */
    get(userId: UserId, botId: BotId, deviceId: DeviceId): ApprovalMode | null {
      const row = db
        .query<Row, [string, string, string]>(
          `SELECT bot_id, device_id, mode, updated_at FROM bot_device_approval_modes
           WHERE user_id = ? AND bot_id = ? AND device_id = ?`,
        )
        .get(userId, botId, deviceId);
      return row ? (toOverride(row)?.mode ?? null) : null;
    },

    /** Every override the user set, oldest bot and device first. */
    list(userId: UserId): BotDeviceApprovalOverride[] {
      return db
        .query<Row, [string]>(
          `SELECT bot_id, device_id, mode, updated_at FROM bot_device_approval_modes
           WHERE user_id = ? ORDER BY bot_id, device_id`,
        )
        .all(userId)
        .map(toOverride)
        .filter((o): o is BotDeviceApprovalOverride => o !== null);
    },

    /** Sets (upserts) the override; returns it. */
    set(
      userId: UserId,
      botId: BotId,
      deviceId: DeviceId,
      mode: ApprovalMode,
    ): BotDeviceApprovalOverride {
      const at = now();
      db.query(
        `INSERT INTO bot_device_approval_modes (user_id, bot_id, device_id, mode, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, bot_id, device_id)
         DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
      ).run(userId, botId, deviceId, ApprovalMode.parse(mode), at);
      return { botId, deviceId, mode, updatedAt: at };
    },

    /** Clears the override, back to the default. True when there was one. */
    clear(userId: UserId, botId: BotId, deviceId: DeviceId): boolean {
      return (
        db
          .query(
            `DELETE FROM bot_device_approval_modes
             WHERE user_id = ? AND bot_id = ? AND device_id = ?`,
          )
          .run(userId, botId, deviceId).changes > 0
      );
    },
  };
}

export type BotDeviceApprovalModesRepo = ReturnType<
  typeof botDeviceApprovalModesRepo
>;
