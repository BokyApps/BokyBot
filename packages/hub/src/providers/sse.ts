/**
 * A minimal server-sent-events reader for provider streams (H-04).
 *
 * Only the `data` field matters to an OpenAI-compatible stream, so this yields each event's
 * data and ignores comments (`: keep-alive`), `event`, `id` and `retry`. Lines are capped:
 * the body comes from a remote server, and an endless line with no newline would otherwise
 * grow one string without bound.
 */

/** A size cap on a provider response was crossed. Names the cap, never the content. */
export class StreamLimitError extends Error {
  constructor(readonly limit: "line" | "event" | "body") {
    super(`the provider response exceeded the ${limit} size limit`);
    this.name = "StreamLimitError";
  }
}

export interface SseLimits {
  /** Longest single line, in UTF-16 code units. */
  maxLineLength: number;
  /** Longest event (all its `data` lines joined), in UTF-16 code units. */
  maxEventLength: number;
}

/**
 * Yields the `data` of each event in `body`, in order. A final event without its blank line
 * is still dispatched when the body ends: some servers close right after `data: [DONE]`.
 * Throws `StreamLimitError` when a cap is crossed; read errors from `body` propagate.
 */
export async function* readSse(
  body: AsyncIterable<Uint8Array>,
  limits: SseLimits,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  let dataLength = 0;

  const line = function* (raw: string): Generator<string> {
    // Splitting on LF leaves CRLF's CR behind. (A bare-CR stream, which the spec also
    // allows, is not something any OpenAI-compatible server sends.)
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (text === "") {
      if (data.length > 0) yield data.join("\n");
      data = [];
      dataLength = 0;
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    if (field !== "data") return;
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    dataLength += value.length + 1;
    if (dataLength > limits.maxEventLength) throw new StreamLimitError("event");
    data.push(value);
  };

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    // A cursor, not repeated slicing: one big chunk of many lines stays linear.
    let start = 0;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      if (newline - start > limits.maxLineLength) {
        throw new StreamLimitError("line");
      }
      yield* line(buffer.slice(start, newline));
      start = newline + 1;
      newline = buffer.indexOf("\n", start);
    }
    buffer = buffer.slice(start);
    if (buffer.length > limits.maxLineLength)
      throw new StreamLimitError("line");
  }
  buffer += decoder.decode();
  if (buffer !== "") yield* line(buffer);
  yield* line("");
}
