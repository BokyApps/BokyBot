/**
 * Mock LLM provider (P-06): deterministic, script-driven, no network. Hub tests and e2e use
 * it so CI never calls a real model.
 *
 * This file also defines the small provider-neutral streaming interface (`LlmProvider`,
 * `LlmRequest`, `LlmEvent`) that the Hub's agent loop (H-05) codes against and that the
 * OpenAI-compatible adapter (H-04) implements.
 */
import {
  llmParamsSchema,
  type ReasoningEffort,
  type ToolSpec,
} from "../src/index.ts";
import { pc, vm } from "./fixtures.ts";
import { filesList, filesWrite, shell } from "./tools.ts";

// ── The provider interface ──────────────────────────────────────────────────────

/** Diagnostic marker when a model emitted malformed/truncated tool-call arguments. */
export interface LlmToolCallMalformed {
  readonly code: "bad_json" | "not_object" | "truncated";
  readonly detail: string;
  readonly rawPreview?: string;
}

/** A tool call the model made. `args` is the parsed object, `device` (if any) still inside. */
export interface LlmToolCall {
  /** Provider-assigned id. Tool results refer back to it. Unique within a conversation. */
  callId: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when arguments could not be safely parsed; the loop returns an error instead of executing. */
  malformed?: LlmToolCallMalformed;
  /** Provider-specific opaque call metadata (e.g., Gemini `thought_signature` / `extra_content`). */
  extraContent?: Record<string, unknown>;
}

export type LlmReasoningProtocol = "chat" | "anthropic" | "responses";

/** Provider-native opaque thinking/reasoning blocks preserved verbatim for same-model replay. */
export type LlmThinkingBlock =
  | {
      readonly type: "thinking";
      readonly thinking: string;
      readonly signature?: string;
    }
  | {
      readonly type: "redacted_thinking";
      readonly data: string;
    }
  | {
      readonly type: "reasoning_details";
      readonly items: readonly unknown[];
    }
  | {
      readonly type: "responses_item";
      readonly item: Record<string, unknown>;
    };

export interface LlmReasoningOrigin {
  readonly protocol: LlmReasoningProtocol;
  readonly providerId?: string;
  readonly model: string;
}

export interface LlmMessageReasoning {
  readonly origin?: LlmReasoningOrigin;
  readonly text?: string;
  readonly blocks?: readonly LlmThinkingBlock[];
}

export type LlmToolChoice = "auto" | "none";

/**
 * One message of the conversation sent to the model. A `tool` message carries a tool
 * result and points at the `assistant` message's call through `callId`. Tool content is
 * untrusted text; providers and the mock pass it through untouched.
 *
 * A `user` (or, rarely, `assistant`) message may carry images: screenshots, photos,
 * or frames the model is asked about (H-44). Bytes stay bytes on the wire path —
 * adapters base64-encode them per API — and the mock clones them like the text.
 */
export interface LlmImage {
  /** One of `image/png`, `image/jpeg`, `image/webp`, `image/gif`. Adapters refuse the rest. */
  mediaType: string;
  data: Uint8Array;
}

export interface LlmAudio {
  /** One of `audio/mpeg`, `audio/wav`, `audio/ogg`, `audio/webm`, `audio/mp4`, `audio/aac`. */
  mediaType: string;
  data: Uint8Array;
}

export type LlmMessage =
  | { role: "system"; content: string }
  | {
      role: "user";
      content: string;
      images?: readonly LlmImage[];
      audio?: readonly LlmAudio[];
    }
  | {
      role: "assistant";
      content: string;
      toolCalls?: readonly LlmToolCall[];
      images?: readonly LlmImage[];
      /** In-run reasoning / signed thinking blocks preserved for multi-turn tool replay. */
      reasoning?: LlmMessageReasoning;
    }
  | { role: "tool"; callId: string; content: string };

/** What the model sees of a tool: name, description and a JSON Schema for the arguments. */
export interface LlmToolDef {
  name: string;
  description: string;
  /** JSON Schema with an `object` root. For a targetable tool it includes `device`. */
  parameters: Record<string, unknown>;
}

/**
 * Builds the model-facing definition of a tool. `devices` (names the run may target)
 * limits the `device` argument of a targetable tool, see `llmParamsSchema`.
 */
export function toLlmTool(
  spec: ToolSpec,
  devices?: readonly string[],
): LlmToolDef {
  return {
    name: spec.name,
    description: spec.description,
    parameters: llmParamsSchema(spec, devices),
  };
}

export interface LlmRequest {
  model: string;
  messages: readonly LlmMessage[];
  tools?: readonly LlmToolDef[];
  /** Controls whether the model may invoke tools on this turn (`"none"` keeps tools in schema for cache/history validity). */
  toolChoice?: LlmToolChoice;
  /** Sampling temperature from the named model (DA-02), if it sets one. */
  temperature?: number;
  /** Reasoning-token budget from the named model, where the provider supports one. */
  thinkingBudget?: number;
  reasoningEffort?: ReasoningEffort;
  /** Hard cap on output tokens (e.g., for helper calls). */
  maxTokens?: number;
  /** Explicitly turn off hidden reasoning/thinking on providers that default it on. */
  disableReasoning?: boolean;
  /** Opt-in/opt-out hint to emit prompt-cache breakpoints. */
  cacheControl?: boolean;
  /** Aborting it stops the stream; the provider ends it with `done: "cancelled"`. */
  signal?: AbortSignal;
}

export type LlmFinishReason = "stop" | "tool_calls" | "length" | "cancelled";

/**
 * What a provider streams back. Text and reasoning arrive as deltas: concatenate them.
 * A tool call arrives whole, with its arguments already parsed.
 */
export type LlmEvent =
  | { type: "reasoning"; text: string }
  | { type: "reasoning_block"; block: LlmThinkingBlock }
  | { type: "text"; text: string }
  | ({ type: "tool_call" } & LlmToolCall)
  | {
      type: "usage";
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      cacheWriteInputTokens?: number;
      reasoningTokens?: number;
      costUsd?: number;
      /** DF-12: the effort the provider says it used, where its response reports one. */
      reasoningEffort?: ReasoningEffort;
      /** Concrete upstream model ID reported by the provider response, when present. */
      resolvedModel?: string;
    }
  | { type: "done"; reason: LlmFinishReason; resolvedModel?: string }
  | { type: "error"; message: string; code?: LlmErrorCode };

/**
 * Why a call failed, for callers that switch on it (credential pools, H-43).
 * Optional: older providers and the mock's own harness errors omit it, and
 * consumers must treat an uncoded error as a generic failure. The message stays
 * human-readable either way.
 */
export type LlmErrorCode =
  | "rate_limited"
  | "bad_key"
  | "unsupported"
  | "unreachable"
  | "timeout"
  | "bad_response"
  | "refused"
  | "too_large"
  | "provider_error"
  | "http_error"
  | "brain_spend_cap_exceeded"
  | "brain_price_unknown"
  | "brain_share_denied";

/**
 * The contract every provider keeps:
 *
 * - The stream ends after the first terminal event: `done` (normal end, `reason` says why)
 *   or `error` (the call failed; no `done` follows). Consumers can stop reading at either.
 * - Cancelling `request.signal` ends the stream promptly with `done: "cancelled"`.
 * - `usage` comes at most once, before `done`.
 * - Reasoning, text and tool calls may interleave; consumers must not assume an order.
 * - `stream()` itself never throws: failures are `error` events.
 */
export interface LlmProvider {
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
}

/** Reads a stream to its end. Handy in tests. */
export async function collect(
  stream: AsyncIterable<LlmEvent>,
): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// ── Scripts ─────────────────────────────────────────────────────────────────────

/**
 * An event in a script. Same as `LlmEvent`, except a tool call's `callId` may be left out:
 * the mock then assigns `call_mock0001`, `call_mock0002`... in the order it emits them.
 * Those are also valid protocol `ToolCallId`s.
 */
export type ScriptEvent =
  | Exclude<LlmEvent, { type: "tool_call" }>
  | {
      type: "tool_call";
      callId?: string | undefined;
      name: string;
      args: Record<string, unknown>;
      malformed?: LlmToolCallMalformed;
      extraContent?: Record<string, unknown>;
    };

/**
 * What the model answers to one request: a fixed list of events, or a function of the
 * request (so a test can branch on the conversation). The mock appends `done` unless the
 * list has its own terminal event (`done` or `error`); anything after that is ignored.
 * The `done` it adds is `tool_calls` if the turn made tool calls, else `stop`.
 */
export type Turn =
  | readonly ScriptEvent[]
  | ((
      request: LlmRequest,
    ) => readonly ScriptEvent[] | Promise<readonly ScriptEvent[]>);

/**
 * Picks a call by its last user message (tool results don't count as user messages). A
 * string matches if the message contains it, a RegExp if it matches, a function if it
 * returns true. With no user message at all the text is "".
 */
export type Matcher =
  | string
  | RegExp
  | ((lastUserText: string, request: LlmRequest) => boolean);

export interface ScriptEntry {
  /** Only calls whose last user message matches use this entry. Absent: any call. */
  when?: Matcher;
  turn: Turn;
  /** Never used up. Default false: each entry answers exactly one call. */
  repeat?: boolean;
}

/**
 * A script is a list of turns, or entries when a turn needs a matcher or `repeat`.
 *
 * Selection is deterministic: each `stream()` call takes the **first unused entry, in
 * script order, whose matcher accepts it** (an entry without one accepts anything). So a
 * script of plain turns is answered by call index, and with matchers a conditional turn
 * is used by the first matching call and the rest fall through to the plain turns.
 */
export type Script = readonly (Turn | ScriptEntry)[];

function isEntry(item: Turn | ScriptEntry): item is ScriptEntry {
  return !Array.isArray(item) && typeof item === "object";
}

export interface ReplyParts {
  reasoning?: string | undefined;
  toolCalls?:
    | readonly {
        name: string;
        args: Record<string, unknown>;
        callId?: string | undefined;
      }[]
    | undefined;
  text?: string | undefined;
  usage?:
    | {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens?: number;
        cacheWriteInputTokens?: number;
        reasoningTokens?: number;
        costUsd?: number;
      }
    | undefined;
}

/** Builds a turn's events in the usual order: reasoning, tool calls, text, usage. */
export function reply(parts: ReplyParts): ScriptEvent[] {
  const events: ScriptEvent[] = [];
  if (parts.reasoning)
    events.push({ type: "reasoning", text: parts.reasoning });
  for (const call of parts.toolCalls ?? []) {
    events.push({ type: "tool_call", ...call });
  }
  if (parts.text) events.push({ type: "text", text: parts.text });
  if (parts.usage) events.push({ type: "usage", ...parts.usage });
  return events;
}

// ── The mock ────────────────────────────────────────────────────────────────────

export interface MockLlmOptions {
  /** Pause before every event, in ms. Default 0: no timers at all. */
  delayMs?: number;
  /**
   * Longest reasoning or text delta, in characters (code points, so an emoji is never
   * split). Default 8. `Infinity` sends each scripted text as a single delta.
   */
  chunkSize?: number;
}

const DEFAULT_CHUNK_SIZE = 8;

/** Splits on code points so a delta never ends in half a surrogate pair. */
function* chunks(text: string, size: number): Generator<string> {
  if (text === "") return;
  if (size === Number.POSITIVE_INFINITY) {
    yield text;
    return;
  }
  const points = Array.from(text);
  for (let i = 0; i < points.length; i += size) {
    yield points.slice(i, i + size).join("");
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. Leaves no timer or listener behind. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function lastUserText(messages: readonly LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user") return m.content;
  }
  return "";
}

function matches(
  when: Matcher | undefined,
  text: string,
  request: LlmRequest,
): boolean {
  if (when === undefined) return true;
  if (typeof when === "string") return text.includes(when);
  if (typeof when === "function") return when(text, request);
  when.lastIndex = 0; // a /g or /y regex would otherwise remember the previous call
  return when.test(text);
}

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

/** A scripted `LlmProvider`. See `Script` for how a call picks its turn. */
export class MockLlm implements LlmProvider {
  readonly #entries: { entry: ScriptEntry; used: boolean }[];
  readonly #requests: LlmRequest[] = [];
  readonly #delayMs: number;
  readonly #chunkSize: number;
  #callSeq = 0;

  constructor(script: Script, options: MockLlmOptions = {}) {
    const delayMs = options.delayMs ?? 0;
    const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    if (!(delayMs >= 0 && Number.isFinite(delayMs))) {
      throw new RangeError("MockLlm: delayMs must be a finite number >= 0");
    }
    if (
      !(
        chunkSize === Number.POSITIVE_INFINITY ||
        (Number.isInteger(chunkSize) && chunkSize >= 1)
      )
    ) {
      throw new RangeError(
        "MockLlm: chunkSize must be an integer >= 1 or Infinity",
      );
    }
    this.#delayMs = delayMs;
    this.#chunkSize = chunkSize;
    this.#entries = script.map((item) => ({
      entry: isEntry(item) ? item : { turn: item },
      used: false,
    }));
  }

  /**
   * Every request received, in call order. A snapshot taken when `stream()` was called, so
   * later changes to the caller's arrays don't alter it. Message content, including tool
   * results, is exactly what was sent. `signal` is the caller's own signal.
   */
  get requests(): readonly LlmRequest[] {
    return this.#requests;
  }

  /** Turns not used yet (entries marked `repeat` don't count). */
  get remaining(): number {
    return this.#entries.filter((e) => !e.used && !e.entry.repeat).length;
  }

  stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    const snapshot: LlmRequest = {
      model: request.model,
      messages: structuredClone(request.messages),
      ...(request.tools ? { tools: structuredClone(request.tools) } : {}),
      ...(request.temperature !== undefined
        ? { temperature: request.temperature }
        : {}),
      ...(request.reasoningEffort !== undefined
        ? { reasoningEffort: request.reasoningEffort }
        : {}),
      ...(request.thinkingBudget !== undefined
        ? { thinkingBudget: request.thinkingBudget }
        : {}),
      ...(request.toolChoice !== undefined
        ? { toolChoice: request.toolChoice }
        : {}),
      ...(request.maxTokens !== undefined
        ? { maxTokens: request.maxTokens }
        : {}),
      ...(request.disableReasoning !== undefined
        ? { disableReasoning: request.disableReasoning }
        : {}),
      ...(request.cacheControl !== undefined
        ? { cacheControl: request.cacheControl }
        : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    };
    this.#requests.push(snapshot);
    const call = this.#requests.length;

    const text = lastUserText(snapshot.messages);
    const picked = this.#entries.find(
      (e) => !e.used && matches(e.entry.when, text, snapshot),
    );
    if (picked && !picked.entry.repeat) picked.used = true;
    const failure = picked
      ? undefined
      : `MockLlm: script exhausted at call #${call} (model "${request.model}", last user message "${preview(text)}"): ` +
        (this.#entries.length === 0
          ? "the script is empty"
          : `no unused turn accepts it, ${this.#entries.length} turn(s) in the script`);
    return this.#run(snapshot, picked?.entry.turn, failure);
  }

  async *#run(
    request: LlmRequest,
    turn: Turn | undefined,
    failure: string | undefined,
  ): AsyncGenerator<LlmEvent> {
    const signal = request.signal;
    const cancelled: LlmEvent = { type: "done", reason: "cancelled" };
    /** Waits out the delay; true if the signal aborted by then. */
    const aborted = async (): Promise<boolean> => {
      if (this.#delayMs > 0) await sleep(this.#delayMs, signal);
      return signal?.aborted === true;
    };

    if (failure !== undefined || turn === undefined) {
      yield { type: "error", message: failure ?? "MockLlm: no turn" };
      return;
    }
    if (signal?.aborted) {
      yield cancelled;
      return;
    }

    let events: readonly ScriptEvent[];
    try {
      events = typeof turn === "function" ? await turn(request) : turn;
    } catch (e) {
      yield {
        type: "error",
        message: `MockLlm: turn function threw: ${e instanceof Error ? e.message : String(e)}`,
      };
      return;
    }

    let calledTool = false;
    for (const event of events) {
      switch (event.type) {
        case "reasoning":
        case "text":
          for (const delta of chunks(event.text, this.#chunkSize)) {
            if (await aborted()) {
              yield cancelled;
              return;
            }
            yield { type: event.type, text: delta };
          }
          break;
        case "reasoning_block":
          if (await aborted()) {
            yield cancelled;
            return;
          }
          yield {
            type: "reasoning_block",
            block: structuredClone(event.block),
          };
          break;
        case "tool_call": {
          if (await aborted()) {
            yield cancelled;
            return;
          }
          calledTool = true;
          const callId =
            event.callId ??
            `call_mock${String(++this.#callSeq).padStart(4, "0")}`;
          yield {
            type: "tool_call",
            callId,
            name: event.name,
            args: structuredClone(event.args),
            ...(event.malformed !== undefined
              ? { malformed: structuredClone(event.malformed) }
              : {}),
            ...(event.extraContent !== undefined
              ? { extraContent: structuredClone(event.extraContent) }
              : {}),
          };
          break;
        }
        case "usage":
          if (await aborted()) {
            yield cancelled;
            return;
          }
          yield { ...event };
          break;
        case "done":
        case "error":
          if (await aborted()) {
            yield cancelled;
            return;
          }
          yield { ...event };
          return; // terminal: whatever the script lists after it is ignored
      }
    }
    if (await aborted()) {
      yield cancelled;
      return;
    }
    yield { type: "done", reason: calledTool ? "tool_calls" : "stop" };
  }
}

// ── Ready-made scripts ──────────────────────────────────────────────────────────

const usage = (inputTokens: number, outputTokens: number) =>
  ({ inputTokens, outputTokens }) as const;

const VM = vm.name;
const PC = pc.name;

/** Final answer of the two-device scripts; same wording as `fixtures.answer`. */
const FILES_ANSWER =
  "Your VM home has `notes/` and `backup.sh`. I created `hello.txt` on your PC.";

export const scripts = {
  /** One turn: the answer, optionally preceded by reasoning. No tools. */
  simpleAnswer(text: string, options: { reasoning?: string } = {}): Script {
    return [
      reply({ reasoning: options.reasoning, text, usage: usage(40, 12) }),
    ];
  },

  /**
   * "List files in ~ on the VM": reasoning, one `files_list` call on the VM, then (after
   * the tool result) the final text.
   */
  listFilesOnVm(): Script {
    return [
      reply({
        reasoning:
          "The user wants the VM's home directory, so list it on the VM.",
        toolCalls: [
          { name: filesList.spec.name, args: { path: "~", device: VM } },
        ],
        usage: usage(120, 30),
      }),
      reply({
        text: "Your VM home has `notes/` and `backup.sh`.",
        usage: usage(160, 14),
      }),
    ];
  },

  /**
   * Three tool calls on two devices over two turns, then the final answer:
   * turn 1 lists `~` on the VM; turn 2 writes `hello.txt` on the PC and, in parallel, runs
   * a `shell` command on the VM; turn 3 (after those results) is the final text.
   */
  twoDeviceRun(): Script {
    return [
      reply({
        reasoning: "Two devices are involved: list on the VM, write on the PC.",
        toolCalls: [
          { name: filesList.spec.name, args: { path: "~", device: VM } },
        ],
        usage: usage(120, 30),
      }),
      reply({
        reasoning: "Now create the file on the PC and check notes/ on the VM.",
        toolCalls: [
          {
            name: filesWrite.spec.name,
            args: { path: "~/hello.txt", content: "hello\n", device: PC },
          },
          {
            name: shell.spec.name,
            args: { command: "ls -la ~/notes", device: VM },
          },
        ],
        usage: usage(190, 52),
      }),
      reply({ text: FILES_ANSWER, usage: usage(260, 24) }),
    ];
  },
};
