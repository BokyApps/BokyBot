/**
 * Clean-room API-brain doom-loop detector.
 *
 * Tracks repeated identical tool calls (same tool + canonicalized args + outcome hash)
 * and short alternating A-B-A-B cycles so higher step limits (40 chat / 120 task)
 * never spin endlessly on a stuck tool call.
 */
import { createHash } from "node:crypto";

export const DOOM_WARN_THRESHOLD = 3;
export const DOOM_STOP_THRESHOLD = 5;
export const DOOM_CYCLE_REPEATS = 3;
export const DOOM_MAX_CONSECUTIVE_MALFORMED = 2;

export type DoomLoopVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "warn"; readonly tool: string; readonly message: string }
  | { readonly kind: "stop"; readonly tool: string; readonly message: string };

const POLLING_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "task_list",
  "task_inspect",
  "terminal_read",
  "gui_screenshot",
]);

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export class DoomLoopTracker {
  readonly #callCounts = new Map<string, number>();
  readonly #recentKeys: string[] = [];
  #warnedKeys = new Set<string>();
  #consecutiveMalformedTurns = 0;

  reset(): void {
    this.#callCounts.clear();
    this.#recentKeys.length = 0;
    this.#warnedKeys.clear();
    this.#consecutiveMalformedTurns = 0;
  }

  recordTurnMalformed(allMalformed: boolean): DoomLoopVerdict {
    if (!allMalformed) {
      this.#consecutiveMalformedTurns = 0;
      return { kind: "ok" };
    }
    this.#consecutiveMalformedTurns++;
    if (this.#consecutiveMalformedTurns >= DOOM_MAX_CONSECUTIVE_MALFORMED) {
      return {
        kind: "stop",
        tool: "malformed_tool_call",
        message:
          "Repeated malformed tool-call JSON across consecutive turns; stopping tool loop to wrap up.",
      };
    }
    return { kind: "ok" };
  }

  /**
   * Records a completed tool invocation and returns whether to continue, warn,
   * or stop the loop and force a final wrap-up turn.
   */
  recordCall(
    tool: string,
    args: Record<string, unknown>,
    resultContent: string,
  ): DoomLoopVerdict {
    if (POLLING_EXEMPT_TOOLS.has(tool)) {
      return { kind: "ok" };
    }
    const callSig = `${tool}:${shortHash(stableJson(args))}:${shortHash(resultContent.slice(0, 2048))}`;
    const count = (this.#callCounts.get(callSig) ?? 0) + 1;
    this.#callCounts.set(callSig, count);
    this.#recentKeys.push(callSig);
    if (this.#recentKeys.length > 16) {
      this.#recentKeys.shift();
    }

    if (count >= DOOM_STOP_THRESHOLD) {
      return {
        kind: "stop",
        tool,
        message: `You repeated the exact same "${tool}" call ${count} times with the same outcome. Stopping tool calls so you can summarize what worked and what blocked you.`,
      };
    }
    if (count >= DOOM_WARN_THRESHOLD && !this.#warnedKeys.has(callSig)) {
      this.#warnedKeys.add(callSig);
      return {
        kind: "warn",
        tool,
        message: `You have called "${tool}" with the same arguments ${count} times and received the same result. Change your approach, try a different tool or arguments, or explain to the user what blocked you instead of repeating the call.`,
      };
    }

    // Check alternating A-B-A-B-A-B cycle (6 trailing entries).
    const cycleLen = DOOM_CYCLE_REPEATS * 2;
    if (this.#recentKeys.length >= cycleLen) {
      const tail = this.#recentKeys.slice(-cycleLen);
      const a = tail[0];
      const b = tail[1];
      if (
        a &&
        b &&
        a !== b &&
        tail.every((k, idx) => k === (idx % 2 === 0 ? a : b))
      ) {
        const cycleKey = `cycle:${a}|${b}`;
        if (!this.#warnedKeys.has(cycleKey)) {
          this.#warnedKeys.add(cycleKey);
          return {
            kind: "warn",
            tool,
            message:
              "You are repeating the same two tool calls in a cycle without making progress. Change strategy or wrap up with what you found.",
          };
        }
        return {
          kind: "stop",
          tool,
          message:
            "Detected a repeated alternating tool-call cycle without progress; stopping tool calls to wrap up.",
        };
      }
    }

    return { kind: "ok" };
  }
}
