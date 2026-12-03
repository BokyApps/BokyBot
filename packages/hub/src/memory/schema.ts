/**
 * What a memory entry is (M-01).
 *
 * Memory is not a protocol entity: it never crosses the wire and no client ever sees a row, so
 * these schemas live here rather than in `packages/protocol`. What they *do* take from the
 * contract is the vocabulary — `UserId`, `BotId`, `DeviceId`, `Timestamp` and `TrustSource` —
 * so a memory records where it came from in the same terms everything else does.
 *
 * The scope rule is written twice on purpose, and deliberately: here, so a caller gets a clear
 * error naming the field, and in the table's `CHECK`, so a row that skipped this code cannot be
 * stored at all. This is the one that explains itself.
 */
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

/**
 * The scopes that name a bot, and the one that names a device.
 *
 * `bot` and `bot_user` differ in who may write and who may read, not just in the reference:
 * `bot` is the bot's own shared memory, written only by the bot's owner (one bot, one
 * `MEMORY.md`), while `bot_user` is one user's private memory on that bot and anyone who can see
 * the bot may write theirs. Migration 3 enforces the write half; the read half is M-02's.
 */
const BOT_SCOPES: readonly MemoryScope[] = ["bot", "bot_user"];

/** Whether a scope needs a `botId`, a `deviceId`, or neither. */
export function scopeRefs(scope: MemoryScope): {
  bot: boolean;
  device: boolean;
} {
  return { bot: BOT_SCOPES.includes(scope), device: scope === "device" };
}

/**
 * The longest entry this store accepts, in characters. Bounded because a memory is injected
 * into a prompt: M-02 caps what it actually sends, and this is the outer limit the row itself
 * may not exceed. `entry_key` is bounded for the same reason — it is a label a prompt will
 * contain.
 */
export const MAX_CONTENT = 65_536;
export const MAX_KEY = 128;

export const MemoryEntry = z.object({
  userId: UserId,
  scope: MemoryScope,
  /** Names the entry within its scope. The profile layer uses `profile` for its one document. */
  key: z.string().trim().min(1).max(MAX_KEY),
  /** Present for `bot` and `bot_user` only. */
  botId: BotId.optional(),
  /** Present for `device` only. */
  deviceId: DeviceId.optional(),
  content: z.string().max(MAX_CONTENT),
  /** Where this came from, in the contract's terms. */
  source: TrustSource,
  /**
   * Provenance (SEC-25): the run and bot that wrote it, what had tainted that run, and when
   * its user approved it if it was staged. Absent for entries no run wrote.
   */
  runId: RunId.optional(),
  viaBotId: BotId.optional(),
  taintSources: z.array(TrustSource).max(16).optional(),
  approvedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

/**
 * What a caller supplies. No `userId`: the store takes the writing user as its first argument,
 * the way every repository here does, so identity comes from the authenticated caller and never
 * from the payload (INV-03).
 */
export const NewMemoryEntry = MemoryEntry.omit({
  userId: true,
  createdAt: true,
  updatedAt: true,
});
export type NewMemoryEntry = z.infer<typeof NewMemoryEntry>;

/**
 * The scope rule as a sentence, or `null` when the entry is well-formed.
 *
 * It mirrors the table's `CHECK`: exactly the reference a scope needs, and no other.
 */
export function scopeProblem(entry: {
  scope: MemoryScope;
  botId?: string | undefined;
  deviceId?: string | undefined;
}): string | null {
  const needs = scopeRefs(entry.scope);
  const hasBot = entry.botId !== undefined;
  const hasDevice = entry.deviceId !== undefined;
  if (needs.bot && !hasBot) {
    return `scope "${entry.scope}" needs a botId`;
  }
  if (needs.device && !hasDevice) {
    return `scope "${entry.scope}" needs a deviceId`;
  }
  if (!needs.bot && hasBot) {
    return `scope "${entry.scope}" must not carry a botId`;
  }
  if (!needs.device && hasDevice) {
    return `scope "${entry.scope}" must not carry a deviceId`;
  }
  return null;
}
