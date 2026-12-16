import {
  type HubState,
  initialState,
  selectTaskTargetConversationId,
} from "@bokybot/client";
import type { Activity } from "../chat/index";

export type ConversationActivityState = Pick<
  HubState,
  "conversations" | "runIds" | "runs" | "messages" | "steps" | "secretRequests"
> &
  Partial<
    Pick<
      HubState,
      "approvals" | "browserHelps" | "desktopHelps" | "quarantines" | "tasks"
    >
  >;

/**
 * What each conversation is doing (U-12), for the avatars' states: its latest run, that run's
 * trace, whether an answer is streaming or an interactive card waits (direct or routed from
 * a background task), and its last final message. A run's end counts as seen once it ended
 * before `since` (the page opened) or the user left the conversation after it (`left`: the
 * latest run id each one had when they left).
 */
export function conversationActivity(
  s: ConversationActivityState,
  since: number,
  left: Readonly<Record<string, string>>,
  now?: number,
): Record<string, Activity> {
  const askingConversations = new Set<string>();
  const tasks = s.tasks ?? {};
  const taskByConv = new Map<string, string>();
  for (const t of Object.values(tasks)) {
    taskByConv.set(t.conversationId, t.id);
  }
  const routingState: HubState | undefined =
    taskByConv.size > 0
      ? { ...initialState, conversations: s.conversations, tasks }
      : undefined;

  const markAsking = (conversationId: string | undefined): void => {
    if (!conversationId) return;
    askingConversations.add(conversationId);
    const taskId = taskByConv.get(conversationId);
    if (taskId && routingState) {
      const targetId = selectTaskTargetConversationId(routingState, taskId);
      if (targetId) askingConversations.add(targetId);
    }
  };

  for (const r of Object.values(s.secretRequests)) {
    if (r.status === "pending") markAsking(r.conversationId);
  }
  for (const a of Object.values(s.approvals ?? {})) {
    if (
      a.status === "pending" &&
      !(a.deciderId !== undefined && a.deciderId !== a.userId)
    ) {
      markAsking(a.conversationId);
    }
  }
  for (const h of Object.values(s.browserHelps ?? {})) {
    if (
      (h.status === "waiting" || h.status === "watching") &&
      (now === undefined || h.expiresAt > now)
    ) {
      markAsking(h.conversationId);
    }
  }
  for (const h of Object.values(s.desktopHelps ?? {})) {
    if (h.status === "waiting" && (now === undefined || h.expiresAt > now)) {
      markAsking(h.conversationId);
    }
  }
  for (const q of Object.values(s.quarantines ?? {})) {
    if (q.status !== "pending") continue;
    if (now !== undefined && q.expiresAt <= now) continue;
    const run =
      q.runId && Object.hasOwn(s.runs, q.runId) ? s.runs[q.runId] : undefined;
    if (run) markAsking(run.conversationId);
  }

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
      asking: askingConversations.has(id),
      seen:
        run !== undefined &&
        ((run.finishedAt ?? since) < since || left[id] === run.id),
      preview: messages?.final.at(-1)?.text,
    };
  }
  return out;
}
