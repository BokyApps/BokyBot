import type { LlmEvent, LlmProvider, LlmRequest } from "./types.ts";

const DETERMINISTIC_ERROR_CODES: ReadonlySet<string> = new Set([
  "refused",
  "too_large",
  "unsupported",
  "context_length_exceeded",
  "content_policy",
  "invalid_request",
]);

const NON_DETERMINISTIC_ACCOUNT_RE =
  /(?:insufficient[_ ]credits|credit balance|billing|quota|rate[_ ]limit|overloaded|capacity|resource_exhausted|unauthorized|forbidden|bad[_ ]key|invalid[_ ]api[_ ]key)/i;

const DETERMINISTIC_ERROR_MSG_RE =
  /(?:context[_ ]length[_ ]exceeded|content[_ ]policy|invalid[_ ]request|maximum context length|prompt is too long|content filter|safety (?:policy|filter|block)|\bHTTP (?:400|413|422)\b|does not support native audio|an (?:image|audio clip) (?:has an unsupported media type|is empty|is over the size limit)|the request has more (?:images|audio clips) than allowed)/i;

function isDeterministicRequestError(
  event: Extract<LlmEvent, { type: "error" }>,
): boolean {
  const code = (event.code as string | undefined)?.trim().toLowerCase();
  if (code && DETERMINISTIC_ERROR_CODES.has(code)) return true;
  if (NON_DETERMINISTIC_ACCOUNT_RE.test(event.message)) return false;
  if (
    (code === "http_error" || code === "provider_error" || !code) &&
    DETERMINISTIC_ERROR_MSG_RE.test(event.message)
  ) {
    return true;
  }
  return false;
}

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
      if (request.signal?.aborted) {
        yield { type: "done", reason: "cancelled" };
        return;
      }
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
        // Any non-terminal event (including thinking, text, tool_call, usage)
        // commits output so failover never splices two responses together.
        content = true;
        yield event;
      }
      if (
        !terminal ||
        (terminal.type !== "done" && terminal.type !== "error")
      ) {
        const truncatedError: LlmEvent = {
          type: "error",
          code: "bad_response",
          message: "the provider stream ended without finishing",
        };
        if (content) {
          yield truncatedError;
          return;
        }
        lastError = truncatedError;
        continue;
      }
      if (terminal.type === "done" || content) {
        yield terminal;
        return;
      }
      if (isDeterministicRequestError(terminal)) {
        yield terminal;
        return;
      }
      lastError = terminal;
      if (terminal.code === "rate_limited") {
        this.#start = (index + 1) % this.#members.length;
      }
    }
    if (request.signal?.aborted) {
      yield { type: "done", reason: "cancelled" };
      return;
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
