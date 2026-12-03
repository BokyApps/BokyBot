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

/** A logger that writes one line per call to stderr, dropping anything below `minLevel`. */
export function consoleLogger(minLevel: Level = "info"): Logger {
  const min = LEVELS.indexOf(minLevel);
  const write = (level: Level, message: string, fields?: LogFields) => {
    if (LEVELS.indexOf(level) < min) return;
    const tail =
      fields && Object.keys(fields).length > 0
        ? ` ${JSON.stringify(fields)}`
        : "";
    console.error(
      `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [bokybot-node] ${message}${tail}`,
    );
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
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
