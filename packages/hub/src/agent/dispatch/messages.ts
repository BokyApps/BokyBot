/** RF-10: sole constructor of `role: "tool"` messages; accepts `FencedToolContent` only. */
import type { LlmMessage, LlmToolCall } from "../../providers/index.ts";
import { type FencedToolContent, TaintLeakError } from "./tainted.ts";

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
    if (typeof content !== "string") throw new TaintLeakError();
    msgs.push({ role: "tool", callId: call.callId, content: o.scrub(content) });
  }
}
