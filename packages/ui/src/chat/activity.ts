/**
 * What a conversation is doing, from the client's state (U-12, F1), extracted from
 * `ChatView.tsx` (RF-16): the avatar states the bot rows and replies show, the failure
 * hints under a failed run, the devices a run touched, and a bot row's one-line preview.
 */
import type { Bot, Conversation, Run, TraceStep } from "@bokybot/protocol";
import type { State } from "../bots/pixel-avatar.ts";
import { matchPlaceholder } from "../quarantine/quarantine.ts";

/** What a conversation is doing, from the client's state: `avatarState`'s input (U-12). */
export interface Activity {
  /** The conversation's latest run. */
  run?: Run | undefined;
  /** That run's trace. */
  steps: readonly TraceStep[];
  /** An answer of that run is still being written. */
  streaming: boolean;
  /** A secret request in the conversation waits on the user. */
  asking: boolean;
  /** The run's end has been seen: it ended before this page opened, or the user left the chat since. */
  seen: boolean;
  /** The last final message, for the bot list. */
  preview?: string | undefined;
}

/**
 * The avatar state a conversation's bot is in (U-12), from the run and its events. A tool
 * call without its result yet is work in progress; a finished run shows done or blocked
 * until it has been seen; a cancelled one is simply over.
 */
export function avatarState(a: Activity | undefined, typing = false): State {
  const status = a?.run?.status;
  if (status === "awaiting_approval" || a?.asking) return "review";
  if (status === "running") {
    const open = new Set<string>();
    for (const step of a?.steps ?? [])
      if (step.kind === "tool_call") open.add(step.callId);
      else if (step.kind === "tool_result") open.delete(step.callId);
    return open.size > 0 ? "working" : a?.streaming ? "talking" : "thinking";
  }
  if (status === "queued" || typing) return "listening";
  if (a?.seen) return "idle";
  return status === "succeeded"
    ? "done"
    : status === "failed"
      ? "error"
      : "idle";
}

const STATE_PRIORITY: Record<State, number> = {
  idle: 0,
  done: 1,
  error: 2,
  listening: 3,
  thinking: 4,
  talking: 5,
  working: 6,
  review: 7,
};

/** Picks the highest-priority state across a bot's live chats when collapsed. */
export function dominantState(states: readonly State[]): State {
  let best: State = "idle";
  for (const state of states) {
    if (STATE_PRIORITY[state] > STATE_PRIORITY[best]) best = state;
  }
  return best;
}

/**
 * F1: what to do about a failed run, from its error. The provider's HTTP status is in
 * the message ("the provider answered HTTP 401"); the code covers a provider that
 * reported it as `bad_key` or `rate_limited`. Undefined when there is nothing to add.
 */
export function runErrorHint(error: {
  code: string;
  message: string;
}): string | undefined {
  const status = /\bHTTP (\d{3})\b/.exec(error.message)?.[1];
  if (status === "401" || status === "403" || error.code === "bad_key")
    return "Check the provider key in Settings > Brains.";
  if (status === "429" || error.code === "rate_limited")
    return "The model is rate limited, try again or pick another model.";
  if (error.code === "runtime_unavailable")
    return "Open Settings → Brains to check that this brain is installed, turned on, and signed in — or pick another brain above.";
  if (error.code === "device_offline")
    return "The device looks offline. Open BokyBot on that device or check Settings → Devices.";
  if (error.code === "empty_answer")
    return "The model sent back a blank response. Try Retry below, or switch brains in the top-right.";
  if (error.code === "timeout" || error.code === "timed_out")
    return "The request timed out. Try Retry below or switch brains in the top-right.";
  return undefined;
}

/**
 * F1: the failed runs still worth showing, from a conversation's runs oldest first. A run
 * that succeeded since answered the retry, so only the failures after the last success stay.
 */
export function failedSinceSuccess(
  runs: readonly (Run | undefined)[],
): readonly Run[] {
  const failed: Run[] = [];
  for (const run of runs) {
    if (run?.status === "succeeded") failed.length = 0;
    else if (run?.status === "failed") failed.push(run);
  }
  return failed;
}
/**
 * The device ids a run touched, in first-touch order. Only tool calls and their
 * results run on a device; reasoning and notes never do, and Hub-side tools
 * carry no device. Used for the "which device answered" chips on a reply (U-15).
 */
export function touchedDeviceIds(steps: readonly TraceStep[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    const id =
      step.kind === "tool_call" || step.kind === "tool_result"
        ? step.deviceId
        : undefined;
    if (id !== undefined && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}
/** Strip common inline/block Markdown tokens for single-line sidebar previews. */
function stripMarkdownPreview(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, " ")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])(\*|_)([^*_]+)\2(?=[\s).,!?;:]|$)/g, "$1$3")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "");
}

/**
 * Live (non-archived) conversations belonging to `botId`, sorted most recently active first
 * (`updatedAt DESC`, `createdAt DESC`, `id ASC` — matching `selectConversations`).
 */
export function botLiveConversations(
  conversations: readonly Conversation[],
  botId: Bot["id"],
): Conversation[] {
  return conversations
    .filter((c) => c.botId === botId && c.archivedAt === undefined)
    .sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

/**
 * The conversation a bot card opens when clicked from another bot or the collapsed list:
 * its most recently active live chat (topical or main), matching its preview snippet.
 */
export function latestBotConversation(
  conversations: readonly Conversation[],
  botId: Bot["id"],
): Conversation | undefined {
  return botLiveConversations(conversations, botId)[0];
}

/** A bot row's one-line preview: untrusted text, flattened to one line, kept short. */
export function previewText(text: string | undefined): string | undefined {
  const line = (
    text === undefined
      ? undefined
      : stripMarkdownPreview(heldSecretsAsText(text))
  )
    ?.replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/^(?:·\s*)+|(?:\s*·)+$/g, "")
    .trim()
    .slice(0, 160);
  return line === "" ? undefined : line;
}

/**
 * U-34/OB-86: a held secret's placeholder reads in a bot row's preview as the chat's chip
 * does ("🔒 Secret held: <label>"), never as the raw `[secret held: …, q_…]` text. Only
 * the one exact shape `matchPlaceholder` accepts is replaced; the label stays text.
 */
function heldSecretsAsText(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf("[secret held: ", from);
    if (at < 0) return out + text.slice(from);
    const held = matchPlaceholder(text, at);
    if (held) {
      out += `${text.slice(from, at)}🔒 Secret held: ${held.label}`;
      from = at + held.length;
    } else {
      out += text.slice(from, at + 1);
      from = at + 1;
    }
  }
}
