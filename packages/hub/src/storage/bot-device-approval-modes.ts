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

export function botDeviceApprovalModesRepo(db: Database, now: Clock) {
  const qGet = db.query<Row, [string, string, string]>(
    "SELECT bot_id, device_id, mode, updated_at FROM bot_device_approval_modes WHERE user_id = ? AND bot_id = ? AND device_id = ?",
  );
  const qList = db.query<Row, [string]>(
    "SELECT bot_id, device_id, mode, updated_at FROM bot_device_approval_modes WHERE user_id = ? ORDER BY bot_id, device_id",
  );
  const qSet = db.query<void, [string, string, string, string, number]>(
    `INSERT INTO bot_device_approval_modes (user_id, bot_id, device_id, mode, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, bot_id, device_id)
     DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
  );
  const qClear = db.query<void, [string, string, string]>(
    "DELETE FROM bot_device_approval_modes WHERE user_id = ? AND bot_id = ? AND device_id = ?",
  );

  const toOverride = (r: Row): BotDeviceApprovalOverride | null => {
    const mode = ApprovalMode.safeParse(r.mode);
    return mode.success
      ? {
          botId: r.bot_id as BotId,
          deviceId: r.device_id as DeviceId,
          mode: mode.data,
          updatedAt: r.updated_at,
        }
      : null;
  };

  return {
    get(userId: UserId, botId: BotId, deviceId: DeviceId): ApprovalMode | null {
      const row = qGet.get(userId, botId, deviceId);
      return row ? (toOverride(row)?.mode ?? null) : null;
    },

    list(userId: UserId): BotDeviceApprovalOverride[] {
      return qList
        .all(userId)
        .map(toOverride)
        .filter((o): o is BotDeviceApprovalOverride => o !== null);
    },

    set(
      userId: UserId,
      botId: BotId,
      deviceId: DeviceId,
      mode: ApprovalMode,
    ): BotDeviceApprovalOverride {
      const at = now();
      qSet.run(userId, botId, deviceId, ApprovalMode.parse(mode), at);
      return { botId, deviceId, mode, updatedAt: at };
    },

    clear(userId: UserId, botId: BotId, deviceId: DeviceId): boolean {
      return qClear.run(userId, botId, deviceId).changes > 0;
    },
  };
}

export type BotDeviceApprovalModesRepo = ReturnType<
  typeof botDeviceApprovalModesRepo
>;
