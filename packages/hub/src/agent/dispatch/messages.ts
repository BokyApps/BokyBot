/**
 * RF-10: the one place a `role: "tool"` message is built. It takes `FencedToolContent` only
 * (`./tainted.ts`), so raw tool output can't reach the model's context by this route, and
 * `tests/security/dispatch-boundary.test.ts` fails on a tool message built anywhere else
 * under `packages/hub/src/agent/`.
 */
import type { LlmMessage, LlmToolCall } from "../../providers/index.ts";
import { type FencedToolContent, TaintLeakError } from "./tainted.ts";

/**
 * Appends one tool message per call, in the order the calls were made. `missing` answers a
 * call that has no result (it was never run); it is asked lazily, in order, so its note and
 * audit row land where they always did. Every content is scrubbed once more on the way in
 * (SEC-23): a secret registered while the call ran is redacted too.
 */
export function appendToolResults(
  msgs: LlmMessage[],
  calls: readonly Pick<LlmToolCall, "callId" | "name">[],
  results: readonly (FencedToolContent | undefined)[],
  o: {
    scrub: (text: string) => string;
    missing: (call: Pick<LlmToolCall, "callId" | "name">) => FencedToolContent;
  },
): void {
  for (const [i, call] of calls.entries()) {
    const content = results[i] ?? o.missing(call);
    // The type says fenced; the runtime makes sure a `Tainted` value (or anything else
    // that isn't text) never reaches the model, whatever a cast upstream claimed.
    if (typeof content !== "string") {
      throw new TaintLeakError();
    }
    msgs.push({
      role: "tool",
      callId: call.callId,
      content: o.scrub(content),
    });
  }
}
