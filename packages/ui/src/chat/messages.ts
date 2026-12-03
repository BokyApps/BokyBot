/**
 * Which transcript rows are chat messages at all (U-03, OB-62, BE-01), extracted from
 * `ChatView.tsx` (RF-16). The view and the SDK agree on these rules, so a view handed a
 * non-final answer still hides it.
 */
import type { Message } from "@bokybot/protocol";

/**
 * OB-62: a divider row (a restart line or a brain-change line) is drawn in the transcript,
 * but it is not a chat message: no bubble, no avatar and nothing a model ever read.
 */
export function isBoundaryMessage(message: Message): boolean {
  return message.boundary !== undefined;
}

/**
 * A user message, a final assistant answer, OB-62's divider, or BE-01's mail. A stranger's
 * mail is a `system` message (fenced for the model) and is shown because it carries the
 * `email` chip; a handoff's task has neither and stays hidden.
 */
export function isVisibleMessage(message: Message): boolean {
  if (message.boundary) return true;
  if (message.email !== undefined) return true;
  if (message.role === "user") return true;
  return message.role === "assistant" && message.final;
}

export function visibleMessages(messages: readonly Message[]): Message[] {
  return messages.filter(isVisibleMessage);
}
