import type { Logger } from "../log.ts";

/** A logger that records every line, for asserting on what the node logs. */
export function captureLogger(): {
  logger: Logger;
  lines: string[];
  text(): string;
} {
  const lines: string[] = [];
  const add =
    (level: string) => (message: string, fields?: Record<string, unknown>) => {
      lines.push(
        `${level} ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}`,
      );
    };
  return {
    lines,
    text: () => lines.join("\n"),
    logger: {
      debug: add("debug"),
      info: add("info"),
      warn: add("warn"),
      error: add("error"),
    },
  };
}
