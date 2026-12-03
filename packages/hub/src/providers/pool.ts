/**
 * Credential pools (H-43): several providers behind one `LlmProvider`, rotating
 * on rate limits and falling back on errors.
 *
 * The pool tries its members in order and forwards everything the winning one
 * streams. Failover only happens before any answer-affecting event (`text`,
 * `tool_call`, `usage`): once content has flowed, the caller's transcript
 * already contains it, and switching providers mid-answer would fork the run.
 * A failure after content therefore passes through untouched.
 *
 * - A `rate_limited` error advances the pool's preferred start past the member
 *   that was just limited, so the next call starts elsewhere (rotation).
 * - Any other error tries the next member in order without moving the
 *   preference (fallback). An uncoded error is a generic failure: it falls
 *   back, never rotates.
 * - `done: "cancelled"` is the caller's own doing: it is forwarded at once and
 *   never fails over.
 * - When every member fails before content, the last error is forwarded: it is
 *   the closest cause. An empty pool reports `provider_error` without calling
 *   anything.
 *
 * The pool keeps the `LlmProvider` contract: at most one `usage`, and the
 * stream ends after the first terminal event. Members keep their own models: a
 * member is `{ llm, model }`, and each attempt runs under its own model name.
 */
import type { LlmEvent, LlmProvider, LlmRequest } from "./types.ts";

export interface PoolMember {
  llm: LlmProvider;
  model: string;
}

export interface PoolOptions {
  /**
   * Where the next call starts. Default 0. Kept between calls: rate limits
   * advance it, so a hot provider stops being tried first.
   */
  startAt?: number | undefined;
}

/** Several providers as one: failover before content, rotation on 429s. */
export class PoolingProvider implements LlmProvider {
  readonly #members: readonly PoolMember[];
  #start: number;

  constructor(members: readonly PoolMember[], options: PoolOptions = {}) {
    this.#members = members;
    this.#start =
      members.length === 0
        ? 0
        : (((options.startAt ?? 0) % members.length) + members.length) %
          members.length;
  }

  /** Where the next `stream()` starts. Tests pin the rotation through this. */
  get startIndex(): number {
    return this.#start;
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    return this.#run(request);
  }

  async *#run(request: LlmRequest): AsyncGenerator<LlmEvent> {
    if (request.signal?.aborted) {
      yield { type: "done", reason: "cancelled" };
      return;
    }
    if (this.#members.length === 0) {
      yield {
        type: "error",
        code: "provider_error",
        message: "the credential pool is empty",
      };
      return;
    }
    let lastError: LlmEvent | undefined;
    // Frozen for this call: rate limits move the preference for the *next* call,
    // never the iteration in progress.
    const first = this.#start;
    for (let attempt = 0; attempt < this.#members.length; attempt++) {
      const index = (first + attempt) % this.#members.length;
      const member = this.#members[index] as PoolMember;
      let content = false;
      let terminal: LlmEvent | undefined;
      for await (const event of member.llm.stream({
        ...request,
        model: member.model,
      })) {
        if (event.type === "done" || event.type === "error") {
          terminal = event;
          break;
        }
        if (
          event.type === "text" ||
          event.type === "tool_call" ||
          event.type === "usage"
        ) {
          content = true;
        }
        yield event;
      }
      if (terminal === undefined) {
        // A member that ends its stream without a terminal event is broken;
        // treat it like a generic failure and try the next one.
        lastError = {
          type: "error",
          code: "bad_response",
          message: "the provider stream ended without finishing",
        };
        continue;
      }
      if (terminal.type === "done") {
        yield terminal;
        return;
      }
      if (terminal.type !== "error") {
        // The contract says members end with done or error; anything else is
        // a broken member, treated like a generic failure.
        lastError = {
          type: "error",
          code: "bad_response",
          message: "the provider stream ended without finishing",
        };
        continue;
      }
      if (content) {
        yield terminal;
        return;
      }
      // Pre-content failure: fall back for anything, rotate past rate limits.
      lastError = terminal;
      if (terminal.code === "rate_limited") {
        this.#start = (index + 1) % this.#members.length;
      }
    }
    if (lastError) yield lastError;
  }
}

/** Builds the pool for `members`, or throws when there is nothing to pool. */
export function createPool(
  members: readonly PoolMember[],
  options: PoolOptions = {},
): PoolingProvider {
  if (members.length === 0) {
    throw new Error("a credential pool needs at least one provider");
  }
  return new PoolingProvider(members, options);
}
