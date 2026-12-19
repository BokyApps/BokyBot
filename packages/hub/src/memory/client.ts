/** `memory.list` and `memory.set` (U-13): Settings screen profile memory viewer/editor. */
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
  bots: {
    listVisible(userId: UserId): Bot[];
    getVisible(userId: UserId, botId: BotId): Bot | null;
  };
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
            return memory.write(userId, "bot", bot, p.content, "user", p.base);
          } catch (e) {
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
