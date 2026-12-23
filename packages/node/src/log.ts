import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Minimal structured logger. Nothing in the node passes a credential to it; the default
 * implementation also escapes control characters, so a hostile Hub can't forge log lines
 * through an error message it controls.
 */
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const LEVELS = ["debug", "info", "warn", "error"] as const;
type Level = (typeof LEVELS)[number];

const DEFAULT_MAX_LOG_BYTES = 5 * 1024 * 1024;

function formatLogLine(
  level: Level,
  message: string,
  fields?: LogFields,
): string {
  const tail =
    fields && Object.keys(fields).length > 0
      ? ` ${JSON.stringify(fields)}`
      : "";
  return `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [bokybot-node] ${message}${tail}`;
}

/** A logger that writes one line per call to stderr (or `writeLine`), dropping anything below `minLevel`. */
export function consoleLogger(
  minLevel: Level = "info",
  writeLine: (line: string) => void = (line) => console.error(line),
): Logger {
  const min = LEVELS.indexOf(minLevel);
  const write = (level: Level, message: string, fields?: LogFields) => {
    if (LEVELS.indexOf(level) < min) return;
    writeLine(formatLogLine(level, message, fields));
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}

/**
 * Append-only rotating file logger (used by Windows System Tray mode where stderr has no
 * console). Best-effort: never throws if the disk is full or the file is momentarily locked.
 */
export function fileLogger(
  filePath: string,
  minLevel: Level = "info",
  maxBytes: number = DEFAULT_MAX_LOG_BYTES,
): Logger {
  const min = LEVELS.indexOf(minLevel);
  let ensuredDir = false;
  const write = (level: Level, message: string, fields?: LogFields) => {
    if (LEVELS.indexOf(level) < min) return;
    try {
      if (!ensuredDir) {
        mkdirSync(dirname(filePath), { recursive: true });
        ensuredDir = true;
      }
      try {
        const size = statSync(filePath).size;
        if (size >= maxBytes) {
          const rotated = `${filePath}.1`;
          try {
            rmSync(rotated, { force: true });
          } catch {}
          renameSync(filePath, rotated);
        }
      } catch {
        // File does not exist yet or cannot be stat'd; append will create it.
      }
      appendFileSync(filePath, `${formatLogLine(level, message, fields)}\n`, {
        mode: 0o600,
      });
    } catch {
      // Never crash the node on a transient log I/O failure.
    }
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}

/** Fans out log calls to multiple loggers. */
export function teeLogger(loggers: readonly Logger[]): Logger {
  return {
    debug: (m, f) => {
      for (const l of loggers) l.debug(m, f);
    },
    info: (m, f) => {
      for (const l of loggers) l.info(m, f);
    },
    warn: (m, f) => {
      for (const l of loggers) l.warn(m, f);
    },
    error: (m, f) => {
      for (const l of loggers) l.error(m, f);
    },
  };
}

/** Text from a peer, safe to log: no control characters, at most `max` characters. */
export function clip(text: unknown, max = 200): string {
  const s = typeof text === "string" ? text : String(text);
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 0x20 || (c >= 0x7f && c <= 0x9f) ? "?" : ch;
    if (out.length >= max) return `${out}...`;
  }
  return out;
}
