import type { LlmEvent, LlmProvider, LlmRequest } from "./types.ts";

export interface PoolMember {
  llm: LlmProvider;
  model: string;
}

export interface PoolOptions {
  startAt?: number | undefined;
}

/** Failover before content across members; rotates start index past rate_limited errors. */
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
        )
          content = true;
        yield event;
      }
      if (
        !terminal ||
        (terminal.type !== "done" && terminal.type !== "error")
      ) {
        lastError = {
          type: "error",
          code: "bad_response",
          message: "the provider stream ended without finishing",
        };
        continue;
      }
      if (terminal.type === "done" || content) {
        yield terminal;
        return;
      }
      lastError = terminal;
      if (terminal.code === "rate_limited")
        this.#start = (index + 1) % this.#members.length;
    }
    if (lastError) yield lastError;
  }
}

export function createPool(
  members: readonly PoolMember[],
  options: PoolOptions = {},
): PoolingProvider {
  if (members.length === 0)
    throw new Error("a credential pool needs at least one provider");
  return new PoolingProvider(members, options);
}
