/**
 * `memory.list` and `memory.set` (U-13): the settings screen's memory viewer and editor.
 *
 * The read is the caller's own profile memory — `USER.md`, and one `MEMORY.md` per bot they
 * can see — each with the revision it was read at. The write replaces one document, with the
 * same cleaning and the same note-length, note-count and document caps the `memory_update`
 * tool uses (M-02), and records it as the user's own text (source `user`). It does not run
 * the tool's injection scan: only the caller's own `USER.md` and private `bot_user` notes reach
 * here (a shared document is Forbidden), so it is self-injection, not a way into anyone else's
 * prompt. Which scopes a row may name is the store's rule (M-01); the user id is the
 * authenticated one, never a param (INV-03).
 *
 * A save carries the revision the text was read at, so a note saved in the meantime is never
 * dropped by a stale whole-document write: the Hub answers Conflict and stores nothing.
 *
 * On a bot with shared memory the document is the one everyone who uses it reads
 * (decisions.md 2026-10-10), and each note in it carries the name of whoever told it. A whole
 * document could strip another member's attribution, so it is written one note at a time by
 * their runs and this editor reads it only. A bot the caller can't see reads as missing.
 *
 * The read also names Hindsight's extraction model when one is set (M-06), so the screen can
 * say that a non-reasoning model is recommended, and warn without blocking when it isn't one.
 */
import {
  type Bot,
  type BotId,
  ErrorCode,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import { StorageError } from "../storage/errors.ts";
import type { ProfileMemory } from "./profile.ts";
import { extractionModelLooksReasoning } from "./recall/advice.ts";

export function memoryClientHandler({
  memory,
  bots,
  extraction,
}: {
  memory: ProfileMemory;
  /** The bots the caller can see: their own plus the ones shared with everyone. */
  bots: {
    listVisible(userId: UserId): Bot[];
    getVisible(userId: UserId, botId: BotId): Bot | null;
  };
  /** The operator's extraction model, when the memory provider has its own (M-06). */
  extraction?: { provider: string; model: string };
}): ConnectionHandler {
  const advice = extraction && {
    ...extraction,
    recommended: !extractionModelLooksReasoning(extraction.model),
  };
  return {
    client: {
      methods: {
        "memory.list": (conn: ClientConnection) => {
          const userId = conn.identity.userId;
          return {
            user: memory.doc(userId, "user"),
            bots: bots.listVisible(userId).map((bot) => ({
              botId: bot.id,
              name: bot.name,
              shared: bot.sharedMemory === true,
              ...memory.doc(userId, "bot", bot),
            })),
            ...(advice ? { extraction: advice } : {}),
          };
        },
        "memory.set": (conn: ClientConnection, p) => {
          const userId = conn.identity.userId;
          try {
            if (p.target === "user") {
              return memory.write(
                userId,
                "user",
                undefined,
                p.content,
                "user",
                p.base,
              );
            }
            const bot = bots.getVisible(userId, p.botId);
            if (!bot) throw new RpcError(ErrorCode.NotFound, "not found");
            // A shared bot's document is refused by the profile memory itself, which owns
            // the rule that each note there carries its author's name (U-13 review).
            return memory.write(userId, "bot", bot, p.content, "user", p.base);
          } catch (e) {
            // The store's message names the rule and the cap, never the text.
            if (e instanceof RpcError) throw e;
            if (e instanceof StorageError && e.code === "invalid_input") {
              throw new RpcError(ErrorCode.InvalidParams, e.message);
            }
            throw e;
          }
        },
      },
    },
  };
}
