/** Memory entry schema and scope validation (M-01). */
import {
  BotId,
  DeviceId,
  RunId,
  Timestamp,
  TrustSource,
  UserId,
} from "@bokybot/protocol";
import { z } from "zod";

export const MemoryScope = z.enum(["user", "bot", "bot_user", "device"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

const BOT_SCOPES: readonly MemoryScope[] = ["bot", "bot_user"];

export function scopeRefs(scope: MemoryScope): {
  bot: boolean;
  device: boolean;
} {
  return { bot: BOT_SCOPES.includes(scope), device: scope === "device" };
}

export const MAX_CONTENT = 65_536;
export const MAX_KEY = 128;

export const MemoryEntry = z.object({
  userId: UserId,
  scope: MemoryScope,
  key: z.string().trim().min(1).max(MAX_KEY),
  botId: BotId.optional(),
  deviceId: DeviceId.optional(),
  content: z.string().max(MAX_CONTENT),
  source: TrustSource,
  runId: RunId.optional(),
  viaBotId: BotId.optional(),
  taintSources: z.array(TrustSource).max(16).optional(),
  approvedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

export const NewMemoryEntry = MemoryEntry.omit({
  userId: true,
  createdAt: true,
  updatedAt: true,
});
export type NewMemoryEntry = z.infer<typeof NewMemoryEntry>;

export function scopeProblem(entry: {
  scope: MemoryScope;
  botId?: string | undefined;
  deviceId?: string | undefined;
}): string | null {
  const needs = scopeRefs(entry.scope);
  const hasBot = entry.botId !== undefined;
  const hasDevice = entry.deviceId !== undefined;
  if (needs.bot && !hasBot) return `scope "${entry.scope}" needs a botId`;
  if (needs.device && !hasDevice)
    return `scope "${entry.scope}" needs a deviceId`;
  if (!needs.bot && hasBot)
    return `scope "${entry.scope}" must not carry a botId`;
  if (!needs.device && hasDevice)
    return `scope "${entry.scope}" must not carry a deviceId`;
  return null;
}
