/**
 * OB-92: the Hub's own record of the terminal sessions runs opened (RA-19), so a password
 * typed on the secure card goes only into a session this conversation's bot opened, on
 * the device the node said it runs on. The model names a session id; everything else —
 * whose it is, which device, whether it is still open — comes from here, never from the
 * model's arguments (INV-03/04).
 *
 * The tool pipeline feeds it every `terminal_*` result it dispatched (`observe`): a
 * `terminal_open` that worked adds the session the node's screen header names, a send or
 * read notes whether it is still running, and a close, an exit or `no_session` forgets it.
 * It is memory only, bounded, and lost on a restart: a session from before one can't take
 * a password, which fails closed.
 *
 * Whether the session is waiting for a password, and what for, is the node's to say
 * (`terminal.secret`): a screen is drawn by whatever runs in it, and a command line rebuilt
 * from keystrokes misses history recall and aliases (Sol's review of #556).
 */
import type {
  BotId,
  ConversationId,
  DeviceId,
  RunId,
  UserId,
} from "@bokybot/protocol";

const MAX_SESSIONS = 256;
/** Sessions whose typed values are masked; kept apart from the records, and longer. */
const MAX_MASKED_SESSIONS = 1024;
/** Values masked per session: a run raises at most 3 cards, a conversation a few runs. */
const MAX_MASKS_PER_SESSION = 16;
/** What a masked value becomes: the same marker the Hub's scrub uses (SEC-23). */
export const TERMINAL_MASK = "[redacted]";

/** `[terminal term_… · running · 120x40 · cursor row 1 col 27]`, RA-19's screen header. */
const HEADER =
  /^\[terminal (term_[a-z0-9]{1,59}) · (running|exited[^·\]]*) · \d+x\d+(?: · cursor row (\d+) col (\d+))?\]/;

export interface TerminalSessionRecord {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
  /** The device the router sent the open to: the Hub's, never the model's word. */
  deviceId: DeviceId;
  sessionId: string;
  exited: boolean;
  lastSeenAt: number;
}

/** One dispatched `terminal_*` call, as the pipeline saw its result. */
export interface ObservedTerminalCall {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
  deviceId: DeviceId;
  tool: string;
  args: Record<string, unknown>;
  status: string;
  /** The result's text, already cleaned and scrubbed: only its header is read. */
  output: string;
  errorCode?: string | undefined;
}

/** Who asks for a session: the run's user, bot, run and conversation. */
export interface TerminalSessionCaller {
  userId: UserId;
  botId: BotId;
  runId: RunId;
  conversationId: ConversationId;
}

export interface TerminalSessions {
  observe(call: ObservedTerminalCall): void;
  /**
   * The open session by this id that the caller may type into: the run's user's, opened by
   * this run, or by the same bot in the same conversation. Null otherwise, alike for a
   * missing one and someone else's (no oracle, PR-29).
   */
  find(
    sessionId: string,
    caller: TerminalSessionCaller,
  ): TerminalSessionRecord | null;
  /**
   * OB-92: masks `value` in every later result of this session (`redact`), whatever its
   * length: a sudo password can be 3 characters, and the Hub-wide scrub ignores values
   * under 8 so as not to mask short strings in every other run (Sol's re-review of #556).
   * Memory only, never written anywhere.
   */
  addSecret(deviceId: DeviceId, sessionId: string, value: string): void;
  /** `text` with every value typed into this session masked. */
  redact(deviceId: DeviceId, sessionId: unknown, text: string): string;
  readonly size: number;
}

export function createTerminalSessions(
  options: { now?: () => number; maxSessions?: number } = {},
): TerminalSessions {
  const now = options.now ?? Date.now;
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  // Insertion order is the eviction order: a write re-inserts its key.
  const sessions = new Map<string, TerminalSessionRecord>();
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
  const forget = (key: string) => {
    sessions.delete(key);
  };
  // Not forgotten with the record: the node's session may outlive the Hub's note of it.
  const masks = new Map<string, { values: string[]; pattern: RegExp }>();

  return {
    observe(call) {
      if (call.tool === "terminal_open") {
        if (call.status !== "ok") return;
        const header = HEADER.exec(call.output);
        if (!header?.[1]) return;
        const sessionId = header[1];
        put(keyOf(call.deviceId, sessionId), {
          userId: call.userId,
          botId: call.botId,
          runId: call.runId,
          conversationId: call.conversationId,
          deviceId: call.deviceId,
          sessionId,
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
      // Only the run's user and bot move a record: the node binds a session to its bot.
      if (
        !record ||
        record.userId !== call.userId ||
        record.botId !== call.botId
      ) {
        return;
      }
      if (call.tool === "terminal_close" || call.errorCode === "no_session") {
        forget(key);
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
        if (record.sessionId !== sessionId || record.exited) continue;
        if (record.userId !== caller.userId) continue;
        const sameRun = record.runId === caller.runId;
        const sameBotHere =
          record.botId === caller.botId &&
          record.conversationId === caller.conversationId;
        if (!sameRun && !sameBotHere) continue;
        if (!best || record.lastSeenAt >= best.lastSeenAt) best = record;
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
      // One pass, longest first: a value inside another is masked whole, and a mask
      // already written is never matched again by a short value.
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
