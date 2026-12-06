import type { HubState } from "@bokybot/client";
import type { Activity } from "../chat/index";

/**
 * What each conversation is doing (U-12), for the avatars' states: its latest run, that run's
 * trace, whether an answer is streaming or a secret request waits, and its last final message.
 * A run's end counts as seen once it ended before `since` (the page opened) or the user left
 * the conversation after it (`left`: the latest run id each one had when they left).
 */
export function conversationActivity(
  s: Pick<
    HubState,
    | "conversations"
    | "runIds"
    | "runs"
    | "messages"
    | "steps"
    | "secretRequests"
  >,
  since: number,
  left: Readonly<Record<string, string>>,
): Record<string, Activity> {
  const out: Record<string, Activity> = {};
  for (const id of Object.keys(s.conversations)) {
    const runId = s.runIds[id]?.at(-1);
    const run = runId === undefined ? undefined : s.runs[runId];
    const messages = s.messages[id];
    out[id] = {
      run,
      steps: (runId !== undefined && s.steps[runId]) || [],
      streaming:
        runId !== undefined &&
        (messages?.all ?? []).some((m) => !m.final && m.runId === runId),
      asking: Object.values(s.secretRequests).some(
        (r) => r.conversationId === id && r.status === "pending",
      ),
      seen:
        run !== undefined &&
        ((run.finishedAt ?? since) < since || left[id] === run.id),
      preview: messages?.final.at(-1)?.text,
    };
  }
  return out;
}
