import type {
  BotId,
  ConversationId,
  DeviceId,
  RunId,
  UserId,
} from "@bokybot/protocol";

const MAX_SESSIONS = 256;
const MAX_MASKED_SESSIONS = 1024;
const MAX_MASKS_PER_SESSION = 16;
export const TERMINAL_MASK = "[redacted]";

const HEADER =
  /^\[terminal (term_[a-z0-9]{1,59}) · (running|exited[^·\]]*) · \d+x\d+(?: · cursor row (\d+) col (\d+))?\]/;

export interface TerminalSessionRecord {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
  deviceId: DeviceId;
  sessionId: string;
  exited: boolean;
  lastSeenAt: number;
}

export interface ObservedTerminalCall {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
  deviceId: DeviceId;
  tool: string;
  args: Record<string, unknown>;
  status: string;
  output: string;
  errorCode?: string | undefined;
}

export interface TerminalSessionCaller {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
}

export interface TerminalSessions {
  observe(call: ObservedTerminalCall): void;
  find(
    sessionId: string,
    caller: TerminalSessionCaller,
  ): TerminalSessionRecord | null;
  addSecret(deviceId: DeviceId, sessionId: string, value: string): void;
  redact(deviceId: DeviceId, sessionId: unknown, text: string): string;
  readonly size: number;
}

export function createTerminalSessions(
  options: { now?: () => number; maxSessions?: number } = {},
): TerminalSessions {
  const now = options.now ?? Date.now;
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  const sessions = new Map<string, TerminalSessionRecord>();
  const masks = new Map<string, { values: string[]; pattern: RegExp }>();
  const keyOf = (deviceId: string, sessionId: string) =>
    `${deviceId}\u0000${sessionId}`;

  const put = (key: string, record: TerminalSessionRecord) => {
    sessions.delete(key);
    if (sessions.size >= maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    sessions.set(key, record);
  };

  return {
    observe(call) {
      if (call.tool === "terminal_open") {
        if (call.status !== "ok") return;
        const header = HEADER.exec(call.output);
        if (!header?.[1]) return;
        put(keyOf(call.deviceId, header[1]), {
          userId: call.userId,
          botId: call.botId,
          runId: call.runId,
          conversationId: call.conversationId,
          deviceId: call.deviceId,
          sessionId: header[1],
          exited: header[2] !== "running",
          lastSeenAt: now(),
        });
        return;
      }
      if (
        call.tool !== "terminal_send" &&
        call.tool !== "terminal_read" &&
        call.tool !== "terminal_close"
      ) {
        return;
      }
      const sessionId = call.args.session;
      if (typeof sessionId !== "string") return;
      const key = keyOf(call.deviceId, sessionId);
      const record = sessions.get(key);
      if (
        !record ||
        record.userId !== call.userId ||
        record.botId !== call.botId
      ) {
        return;
      }
      if (call.tool === "terminal_close" || call.errorCode === "no_session") {
        sessions.delete(key);
        return;
      }
      const header = HEADER.exec(call.output);
      if (header) record.exited = header[2] !== "running";
      record.lastSeenAt = now();
      put(key, record);
    },

    find(sessionId, caller) {
      let best: TerminalSessionRecord | null = null;
      for (const record of sessions.values()) {
        if (
          record.sessionId !== sessionId ||
          record.exited ||
          record.userId !== caller.userId
        ) {
          continue;
        }
        const allowed =
          record.runId === caller.runId ||
          (record.botId === caller.botId &&
            record.conversationId === caller.conversationId);
        if (allowed && (!best || record.lastSeenAt >= best.lastSeenAt)) {
          best = record;
        }
      }
      return best;
    },

    addSecret(deviceId, sessionId, value) {
      if (value === "") return;
      const key = keyOf(deviceId, sessionId);
      const held = (masks.get(key)?.values ?? []).filter((v) => v !== value);
      held.push(value);
      while (held.length > MAX_MASKS_PER_SESSION) held.shift();
      masks.delete(key);
      if (masks.size >= MAX_MASKED_SESSIONS) {
        const oldest = masks.keys().next().value;
        if (oldest !== undefined) masks.delete(oldest);
      }
      const pattern = new RegExp(
        [...held]
          .sort((a, b) => b.length - a.length)
          .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|"),
        "g",
      );
      masks.set(key, { values: held, pattern });
    },

    redact(deviceId, sessionId, text) {
      if (typeof sessionId !== "string" || masks.size === 0) return text;
      const held = masks.get(keyOf(deviceId, sessionId));
      return held ? text.replace(held.pattern, TERMINAL_MASK) : text;
    },

    get size() {
      return sessions.size;
    },
  };
}
