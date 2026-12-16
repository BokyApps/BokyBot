/**
 * SB-05 + OB-90 terminal line state tracker.
 *
 * Tracks the committed pending command line per `${deviceId}\0${session}` across
 * `terminal_send` chunks. Classification inspects state read-only (`inspect`) and only
 * mutates committed state once a send is actually allowed (`commit`), so denied sends
 * never corrupt the buffer and approvals stay bound to the committed state (`versionOf`).
 *
 * For OB-90, destructive command classification happens at submission (Enter/`\r`/`\n`),
 * never on mid-line chunks like a split `>`. Reconstructed lines without editing/history/
 * cursor control sequences, continuations, or truncation are marked `reliable: true` and
 * may go to Auto's Approval Brain (Boss) with the complete line; ambiguous submissions stay
 * human-only. SB-05's privileged helper detection (including `tab` completion of a helper
 * prefix) continues to see the reconstructed line on every chunk.
 */
import { HELPERS } from "./privileged.ts";

const MAX_LINE_CHARS = 4096;
const MAX_SESSIONS = 1024;

/** Keys that cleanly terminate or clear a line without introducing unobservable terminal edits. */
const CLEAN_KEYS: ReadonlySet<string> = new Set(["enter", "ctrl+c", "ctrl+u"]);

/**
 * Control characters (other than CR/LF, which act as Enter in `terminal_send`), ESC/CSI
 * sequences, TAB, BS, DEL, or invisible bidi/zero-width characters make exact line
 * reconstruction unreliable.
 */
const AMBIGUOUS_TEXT_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of terminal control chars
  /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

interface SessionState {
  buffer: string;
  ambiguous: boolean;
}

export interface TerminalInspection {
  /** Session key (`${deviceId}\0${session}`). */
  key: string;
  /** Committed state version observed at inspection time (for approval binding). */
  version: number;
  /** True when this send submits a line (`\r`, `\n`, or `enter` key). */
  submitted: boolean;
  /** Full reconstructed text for this chunk (committed buffer + text, with SB-05 tab completion). */
  line: string;
  /** Complete submitted command line(s) up to the final line terminator, normalized to `\n`. */
  submittedLine: string;
  /**
   * True iff the reconstructed line has no cursor-movement/editing/history keys, control/
   * escape sequences, continuations, or truncation.
   */
  reliable: boolean;
}

export interface TerminalLines {
  /**
   * Read-only inspection of a `terminal_send` against the session's committed line state.
   * Returns `null` when the call is not a `terminal_send` with a string session id.
   */
  inspect(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): TerminalInspection | null;
  /**
   * Commits an allowed `terminal_send` or `terminal_close` to the session's line state.
   * Must only be called when the call is actually allowed/dispatched.
   */
  commit(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): void;
  /** Current monotonic committed version for the call's session (0 if never committed). */
  versionOf(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): number;
  /**
   * Convenience inspect+commit returning the reconstructed line string (or `null`),
   * preserving SB-05's single-call API for tests.
   */
  classify(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): string | null;
  /** Sessions with an active buffered line, for the bound. */
  readonly size: number;
}

/**
 * True when a submitted shell line leaves the shell in a PS2 continuation prompt
 * (trailing unescaped `\`, unclosed quote or grouping, heredoc `<<`, or dangling binary op).
 */
export function hasLineContinuation(line: string): boolean {
  if (line === "") return false;
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let trailingBackslashes = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === undefined) break;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      trailingBackslashes = 0;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        trailingBackslashes++;
        if (i + 1 < line.length) {
          i++;
          trailingBackslashes = 0;
        }
        continue;
      }
      trailingBackslashes = 0;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "\\") {
      trailingBackslashes++;
      if (i + 1 < line.length) {
        i++;
        trailingBackslashes = 0;
      }
      continue;
    }
    trailingBackslashes = 0;
    if (ch === "#") {
      while (i < line.length && line[i] !== "\n") i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<") {
        i += 2;
      } else {
        return true;
      }
    }
  }

  if (
    inSingle ||
    inDouble ||
    parenDepth > 0 ||
    braceDepth > 0 ||
    trailingBackslashes % 2 === 1
  ) {
    return true;
  }

  const trimmed = line.trimEnd();
  return (
    trimmed.endsWith("&&") ||
    trimmed.endsWith("||") ||
    (trimmed.endsWith("|") && !trimmed.endsWith(">|"))
  );
}

function normalizeBreaks(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function createTerminalLines(
  options: { maxChars?: number; maxSessions?: number } = {},
): TerminalLines {
  const maxChars = options.maxChars ?? MAX_LINE_CHARS;
  const maxSessions = options.maxSessions ?? MAX_SESSIONS;
  const lines = new Map<string, SessionState>();
  const versions = new Map<string, number>();
  let seq = 0;

  const keyOf = (deviceId: string | undefined, session: string): string =>
    `${deviceId ?? ""}\u0000${session}`;

  const bumpVersion = (key: string): number => {
    const next = ++seq;
    versions.delete(key);
    if (versions.size >= maxSessions * 2) {
      const oldest = versions.keys().next().value;
      if (oldest !== undefined) versions.delete(oldest);
    }
    versions.set(key, next);
    return next;
  };

  const remember = (key: string, buffer: string, ambiguous: boolean): void => {
    lines.delete(key);
    const truncated = buffer.length > maxChars;
    const kept = truncated ? buffer.slice(-maxChars) : buffer;
    const nextAmbiguous = ambiguous || truncated;
    if (kept === "" && !nextAmbiguous) return;
    if (lines.size >= maxSessions) {
      const oldest = lines.keys().next().value;
      if (oldest !== undefined) lines.delete(oldest);
    }
    lines.set(key, { buffer: kept, ambiguous: nextAmbiguous });
  };

  const evaluate = (
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ) => {
    if (call.tool !== "terminal_send") return null;
    const session = call.args.session;
    if (typeof session !== "string") return null;
    const key = keyOf(deviceId, session);
    const prev = lines.get(key);
    const before = prev?.buffer ?? "";
    const prevAmbiguous = prev?.ambiguous ?? false;
    const version = versions.get(key) ?? 0;

    const text = typeof call.args.text === "string" ? call.args.text : "";
    const rawKeys = Array.isArray(call.args.keys) ? call.args.keys : [];
    const keys = rawKeys.filter((k): k is string => typeof k === "string");
    const hasKey = (k: string): boolean => keys.includes(k);
    const hasUnrecognizedKey =
      rawKeys.length !== keys.length || keys.some((k) => !CLEAN_KEYS.has(k));

    const line = before + text;
    const lastBreak = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
    const hasBreak = lastBreak !== -1;
    const submitted = hasBreak || hasKey("enter");
    const current = hasBreak ? text.slice(lastBreak + 1) : line;
    const completed = hasKey("tab") ? completeHelper(current) : undefined;
    const effective =
      completed === undefined
        ? line
        : `${line.slice(0, line.length - current.length)}${completed}`;

    let submittedLine = "";
    if (submitted) {
      const rawSubmitted = hasKey("enter")
        ? effective
        : effective.slice(0, before.length + lastBreak);
      submittedLine = normalizeBreaks(rawSubmitted).replace(/\n+$/g, "");
    }

    const chunkTextAmbiguous = AMBIGUOUS_TEXT_CHARS.test(text);
    const continuation = submitted && hasLineContinuation(submittedLine);
    const truncated = line.length > maxChars;
    const reliable =
      !prevAmbiguous &&
      !hasUnrecognizedKey &&
      !chunkTextAmbiguous &&
      !truncated &&
      !continuation;

    return {
      inspection: {
        key,
        version,
        submitted,
        line: effective,
        submittedLine,
        reliable,
      } satisfies TerminalInspection,
      hasBreak,
      hasKey,
      hasUnrecognizedKey,
      chunkTextAmbiguous,
      continuation,
      prevAmbiguous,
      current,
      completed,
      line,
    };
  };

  return {
    inspect(call, deviceId) {
      return evaluate(call, deviceId)?.inspection ?? null;
    },

    commit(call, deviceId) {
      if (call.tool === "terminal_close") {
        const session = call.args.session;
        if (typeof session === "string") {
          const key = keyOf(deviceId, session);
          lines.delete(key);
          bumpVersion(key);
        }
        return;
      }
      const ev = evaluate(call, deviceId);
      if (!ev) return;
      const { key } = ev.inspection;
      bumpVersion(key);

      if (ev.hasKey("ctrl+c") || ev.hasKey("ctrl+u")) {
        lines.delete(key);
        return;
      }
      if (ev.hasKey("enter")) {
        if (ev.continuation) {
          remember(key, "", true);
        } else {
          lines.delete(key);
        }
        return;
      }
      if (ev.hasBreak) {
        const tail = ev.completed ?? ev.current;
        const tailAmbiguous =
          ev.continuation ||
          ev.hasUnrecognizedKey ||
          (tail.length > 0 && AMBIGUOUS_TEXT_CHARS.test(tail));
        remember(key, tail, tailAmbiguous);
        return;
      }
      const nextBuf = ev.completed ?? ev.line;
      const nextAmbiguous =
        ev.prevAmbiguous || ev.hasUnrecognizedKey || ev.chunkTextAmbiguous;
      remember(key, nextBuf, nextAmbiguous);
    },

    versionOf(call, deviceId) {
      if (call.tool !== "terminal_send" && call.tool !== "terminal_close") {
        return 0;
      }
      const session = call.args.session;
      if (typeof session !== "string") return 0;
      return versions.get(keyOf(deviceId, session)) ?? 0;
    },

    classify(call, deviceId) {
      if (call.tool === "terminal_close") {
        this.commit(call, deviceId);
        return null;
      }
      const ev = evaluate(call, deviceId);
      if (!ev) return null;
      this.commit(call, deviceId);
      return ev.inspection.line;
    },

    get size() {
      return lines.size;
    },
  };
}

/** The line with its last word replaced by the helper it completes to, if any. */
function completeHelper(line: string): string | undefined {
  const word = line.trim().split(/\s+/).at(-1);
  if (word === undefined || word.length < 2) return undefined;
  for (const helper of HELPERS) {
    if (!helper.startsWith(word)) continue;
    const at = line.lastIndexOf(word);
    if (at === -1) return undefined;
    return `${line.slice(0, at)}${helper} `;
  }
  return undefined;
}
