import type { Message, Run, UserId } from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";
import type { JudgeInput } from "./judge.ts";

export const isUserAuthoredMessage = (m: Message): boolean =>
  m.role === "user" &&
  m.requestedBy === undefined &&
  m.email === undefined &&
  m.boundary === undefined &&
  m.runId === undefined;

export function isTaskPrompt(run: Run, m: Message): boolean {
  return (
    (run.trigger === "task" ||
      run.trigger === "routine" ||
      run.trigger === "proactive") &&
    m.requestedBy === undefined &&
    m.email === undefined
  );
}

/** Follow only this user's ancestry. A delegation is context, never user authorization. */
export function originRequest(
  storage: Pick<Storage, "runs" | "messages">,
  userId: UserId,
  run: Run,
): JudgeInput["originRequest"] {
  let id = run.parentRunId;
  for (let hop = 0; id && hop < 16; hop++) {
    const ancestor = storage.runs.get(userId, id);
    if (!ancestor) break;
    id = ancestor.parentRunId;
    const m =
      ancestor.triggerMessageId &&
      storage.messages.get(userId, ancestor.triggerMessageId);
    if (!m) continue;
    if (ancestor.trigger === "user" && isUserAuthoredMessage(m))
      return { source: "user", text: m.text };
    if (isTaskPrompt(ancestor, m)) return { source: "task", text: m.text };
  }
  return undefined;
}
