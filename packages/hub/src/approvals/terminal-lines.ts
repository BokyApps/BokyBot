/**
 * SB-05 + OB-90 terminal line state tracker per `${deviceId}\0${session}`.
 */
import { HELPERS } from "./privileged.ts";

const MAX_LINE_CHARS = 4096;
const MAX_SESSIONS = 1024;
const CLEAN_KEYS: ReadonlySet<string> = new Set(["enter", "ctrl+c", "ctrl+u"]);
const AMBIGUOUS_TEXT_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of terminal control chars
  /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

interface SessionState {
  buffer: string;
  ambiguous: boolean;
}

export interface TerminalInspection {
  key: string;
  version: number;
  submitted: boolean;
  line: string;
  submittedLine: string;
  reliable: boolean;
}

export interface TerminalLines {
  inspect(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): TerminalInspection | null;
  commit(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): void;
  versionOf(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): number;
  classify(
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ): string | null;
  readonly size: number;
}

/** True when a submitted line leaves the shell at a PS2 continuation prompt. */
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
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<") i += 2;
      else return true;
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

const normalizeBreaks = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

function evictOldest<K, V>(map: Map<K, V>, max: number): void {
  if (map.size < max) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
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
    evictOldest(versions, maxSessions * 2);
    versions.set(key, next);
    return next;
  };

  const remember = (key: string, buffer: string, ambiguous: boolean): void => {
    lines.delete(key);
    const truncated = buffer.length > maxChars;
    const kept = truncated ? buffer.slice(-maxChars) : buffer;
    const nextAmbiguous = ambiguous || truncated;
    if (kept === "" && !nextAmbiguous) return;
    evictOldest(lines, maxSessions);
    lines.set(key, { buffer: kept, ambiguous: nextAmbiguous });
  };

  const evaluate = (
    call: { tool: string; args: Record<string, unknown> },
    deviceId: string | undefined,
  ) => {
    if (call.tool !== "terminal_send" || typeof call.args.session !== "string")
      return null;
    const key = keyOf(deviceId, call.args.session);
    const prev = lines.get(key);
    const before = prev?.buffer ?? "";
    const prevAmbiguous = prev?.ambiguous ?? false;
    const version = versions.get(key) ?? 0;

    const text = typeof call.args.text === "string" ? call.args.text : "";
    const rawKeys = Array.isArray(call.args.keys) ? call.args.keys : [];
    const keys = rawKeys.filter((k): k is string => typeof k === "string");
    const hasKey = (k: string) => keys.includes(k);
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

    const submittedLine = submitted
      ? normalizeBreaks(
          hasKey("enter")
            ? effective
            : effective.slice(0, before.length + lastBreak),
        ).replace(/\n+$/g, "")
      : "";

    const chunkTextAmbiguous = AMBIGUOUS_TEXT_CHARS.test(text);
    const continuation = submitted && hasLineContinuation(submittedLine);
    const reliable =
      !prevAmbiguous &&
      !hasUnrecognizedKey &&
      !chunkTextAmbiguous &&
      line.length <= maxChars &&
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
    inspect: (call, deviceId) => evaluate(call, deviceId)?.inspection ?? null,

    commit(call, deviceId) {
      if (call.tool === "terminal_close") {
        if (typeof call.args.session === "string") {
          const key = keyOf(deviceId, call.args.session);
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
      } else if (ev.hasKey("enter")) {
        if (ev.continuation) remember(key, "", true);
        else lines.delete(key);
      } else if (ev.hasBreak) {
        const tail = ev.completed ?? ev.current;
        remember(
          key,
          tail,
          ev.continuation ||
            ev.hasUnrecognizedKey ||
            (tail.length > 0 && AMBIGUOUS_TEXT_CHARS.test(tail)),
        );
      } else {
        remember(
          key,
          ev.completed ?? ev.line,
          ev.prevAmbiguous || ev.hasUnrecognizedKey || ev.chunkTextAmbiguous,
        );
      }
    },

    versionOf(call, deviceId) {
      if (
        (call.tool !== "terminal_send" && call.tool !== "terminal_close") ||
        typeof call.args.session !== "string"
      ) {
        return 0;
      }
      return versions.get(keyOf(deviceId, call.args.session)) ?? 0;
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

function completeHelper(line: string): string | undefined {
  const word = line.trim().split(/\s+/).at(-1);
  if (word === undefined || word.length < 2) return undefined;
  for (const helper of HELPERS) {
    if (!helper.startsWith(word)) continue;
    const at = line.lastIndexOf(word);
    if (at !== -1) return `${line.slice(0, at)}${helper} `;
  }
  return undefined;
}
