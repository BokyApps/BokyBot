/**
 * Manual smoke test for the provider layer (H-04): one streamed request with a tool to a
 * real OpenAI-compatible server, then the tool's answer sent back for a final reply. It is
 * the 🔑 check in TASKS.md. CI has no keys, so no automated test can stand in for it.
 *
 * Run it by hand, once per provider you want to vouch for:
 *
 *   # DeepSeek
 *   BOKY_SMOKE_BASE_URL=https://api.deepseek.com/v1 \
 *   BOKY_SMOKE_MODEL=deepseek-chat \
 *   BOKY_SMOKE_API_KEY=... \
 *   bun run scripts/provider-smoke.ts
 *
 *   # Local Ollama (no key; use a model that supports tools, e.g. qwen2.5:7b)
 *   BOKY_SMOKE_BASE_URL=http://127.0.0.1:11434/v1 \
 *   BOKY_SMOKE_MODEL=qwen2.5:7b \
 *   bun run scripts/provider-smoke.ts
 *
 * Keys go in the environment, never on the command line: argv is visible to every user of
 * the machine. The script reads only the three BOKY_SMOKE_* variables and never prints the
 * key, its length or its prefix.
 *
 * Exit codes: 0 both turns pass, 1 a turn failed or the run timed out, 2 bad configuration
 * (usage is printed to stderr).
 */
import {
  type LlmEvent,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmToolCall,
  type LlmToolDef,
  OpenAiCompatibleProvider,
  ProviderConfigError,
} from "@bokybot/hub";

/** Whole run, both turns. A stalled provider must not hang the operator. */
const TOTAL_TIMEOUT_MS = 120_000;
const TIME_ANSWER = "2026-10-08T12:00:00Z";
const SYSTEM = "You are a test. Use tools when asked.";
const USER = "Call the get_time tool, then tell me the time it returned.";

const TOOLS: readonly LlmToolDef[] = [
  {
    name: "get_time",
    description: "Returns the current time as an ISO 8601 string.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

const USAGE = [
  "usage: BOKY_SMOKE_BASE_URL=<api root> BOKY_SMOKE_MODEL=<model> \\",
  "       [BOKY_SMOKE_API_KEY=<key>] bun run scripts/provider-smoke.ts",
  "  BOKY_SMOKE_BASE_URL  required, e.g. https://api.deepseek.com/v1",
  "  BOKY_SMOKE_MODEL     required, e.g. deepseek-chat or qwen2.5:7b",
  "  BOKY_SMOKE_API_KEY   optional; leave unset for Ollama",
].join("\n");

export interface SmokeConfig {
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
}

export type ReadConfigResult =
  | { ok: true; config: SmokeConfig }
  | { ok: false; missing: string[] };

/**
 * Reads the three variables from `env`. Reports missing names only, never values: the key
 * may be among what is being checked.
 */
export function readConfig(
  env: Readonly<Record<string, string | undefined>>,
): ReadConfigResult {
  const baseUrl = env.BOKY_SMOKE_BASE_URL;
  const model = env.BOKY_SMOKE_MODEL;
  const missing: string[] = [];
  if (baseUrl === undefined || baseUrl === "") {
    missing.push("BOKY_SMOKE_BASE_URL");
  }
  if (model === undefined || model === "") missing.push("BOKY_SMOKE_MODEL");
  if (missing.length > 0 || baseUrl === undefined || model === undefined) {
    return { ok: false, missing };
  }
  const key = env.BOKY_SMOKE_API_KEY;
  return {
    ok: true,
    config: {
      baseUrl,
      model,
      apiKey: key === undefined || key === "" ? undefined : key,
    },
  };
}

/** Code-point-safe clip, so a cut never splits a surrogate pair. */
function clip(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join("")}...` : text;
}

/** One event on one line. JSON quoting escapes newlines and control characters. */
function render(event: LlmEvent): string {
  switch (event.type) {
    case "reasoning":
      return `reasoning: ${JSON.stringify(clip(event.text, 80))}`;
    case "reasoning_block":
      return `reasoning_block: ${event.block.type}`;
    case "text":
      return `text: ${JSON.stringify(clip(event.text, 80))}`;
    case "tool_call":
      return `tool_call: ${event.name} ${clip(JSON.stringify(event.args), 200)}`;
    case "usage":
      return `usage: ${event.inputTokens} in / ${event.outputTokens} out`;
    case "done":
      return `done: ${event.reason}`;
    case "error":
      return `error: ${event.message}`;
  }
}

interface TurnOutcome {
  text: string;
  calls: LlmToolCall[];
  end: "done" | "error" | "none";
  reason: string | undefined;
  message: string | undefined;
}

/** Streams one request, logging each event, and stops at the first terminal event. */
async function runTurn(
  provider: LlmProvider,
  request: LlmRequest,
  log: (line: string) => void,
): Promise<TurnOutcome> {
  const outcome: TurnOutcome = {
    text: "",
    calls: [],
    end: "none",
    reason: undefined,
    message: undefined,
  };
  for await (const event of provider.stream(request)) {
    log(render(event));
    if (event.type === "text") outcome.text += event.text;
    if (event.type === "tool_call") {
      outcome.calls.push({
        callId: event.callId,
        name: event.name,
        args: event.args,
      });
    }
    if (event.type === "done") {
      outcome.end = "done";
      outcome.reason = event.reason;
      break;
    }
    if (event.type === "error") {
      outcome.end = "error";
      outcome.message = event.message;
      break;
    }
  }
  return outcome;
}

/** Runs both turns against `provider` and logs a PASS/FAIL line per turn. */
export async function smoke(
  provider: LlmProvider,
  model: string,
  log: (line: string) => void,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOTAL_TIMEOUT_MS);
  const signal = controller.signal;
  const timedOut = (): string | undefined =>
    signal.aborted
      ? `the ${TOTAL_TIMEOUT_MS / 1000} s limit ran out`
      : undefined;
  try {
    // Turn 1: the model should call get_time and stop for the tool result.
    const first: LlmMessage[] = [
      { role: "system", content: SYSTEM },
      { role: "user", content: USER },
    ];
    const t1 = await runTurn(
      provider,
      { model, messages: first, tools: TOOLS, signal },
      log,
    );
    const timeCalls = t1.calls.filter((c) => c.name === "get_time");
    const t1Problem =
      timedOut() ??
      (t1.end === "error"
        ? `error: ${t1.message}`
        : t1.end === "none"
          ? "the stream ended without done"
          : t1.reason !== "tool_calls"
            ? `done: ${t1.reason}, expected tool_calls`
            : timeCalls.length === 0
              ? "no get_time call"
              : undefined);
    if (t1Problem !== undefined) {
      log(`FAIL turn 1: ${t1Problem}`);
      log("FAIL turn 2: not run, turn 1 failed");
      return false;
    }
    log(`PASS turn 1: get_time called, done: tool_calls`);

    // Turn 2: answer each get_time call and expect a final reply with no tools offered.
    const second: LlmMessage[] = [
      ...first,
      { role: "assistant", content: t1.text, toolCalls: timeCalls },
      ...timeCalls.map(
        (c): LlmMessage => ({
          role: "tool",
          callId: c.callId,
          content: TIME_ANSWER,
        }),
      ),
    ];
    const t2 = await runTurn(
      provider,
      { model, messages: second, signal },
      log,
    );
    const t2Problem =
      timedOut() ??
      (t2.end === "error"
        ? `error: ${t2.message}`
        : t2.end === "none"
          ? "the stream ended without done"
          : t2.reason !== "stop"
            ? `done: ${t2.reason}, expected stop`
            : t2.text.trim() === ""
              ? "the final answer is empty"
              : undefined);
    if (t2Problem !== undefined) {
      log(`FAIL turn 2: ${t2Problem}`);
      return false;
    }
    log("PASS turn 2: final answer, done: stop");
    return true;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function main(): Promise<number> {
  const read = readConfig(process.env);
  if (!read.ok) {
    console.error(USAGE);
    console.error(`missing: ${read.missing.join(", ")}`);
    return 2;
  }
  const { config } = read;
  let provider: OpenAiCompatibleProvider;
  try {
    provider = new OpenAiCompatibleProvider({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
    });
  } catch (e) {
    // The adapter's messages name the rule, never the URL or the key.
    if (e instanceof ProviderConfigError) {
      console.error(`configuration: ${e.message}`);
      return 2;
    }
    throw e;
  }
  console.log(`model: ${config.model}`);
  const ok = await smoke(provider, config.model, (line) => console.log(line));
  return ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main();
}
