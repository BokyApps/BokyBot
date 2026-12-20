/**
 * Quoted message reply helpers and swipe-to-reply gesture physics (pure functions so
 * `MessageRow`, `Composer`, and `ConversationPane` share one source of truth).
 */
import {
  MAX_REPLY_TEXT,
  type Message,
  type MessageId,
  type MessageReply,
  type MessageRole,
} from "@bokybot/protocol";

export interface ReplyTarget {
  messageId: MessageId;
  role: MessageRole;
  text: string;
  hasAttachments?: boolean | undefined;
  senderLabel: string;
}

/** Distance in px a left swipe must travel to arm a reply trigger. */
export const SWIPE_TRIGGER_PX = 56;
/** Maximum visual left displacement in px (rubber-band asymptote). */
export const SWIPE_MAX_PULL_PX = 76;
/** Minimum movement in px before locking gesture axis to horizontal or vertical. */
export const SWIPE_AXIS_LOCK_PX = 8;
/** Minimum pull distance in px paired with a fast flick velocity to trigger reply. */
export const SWIPE_FLICK_MIN_PX = 28;
/** Leftward velocity threshold in px/ms for a quick flick to trigger reply. */
export const SWIPE_FLICK_VELOCITY = -0.45;
/** Viewport horizontal edge margin in px reserved for OS back/forward gestures. */
export const SWIPE_EDGE_GUARD_PX = 16;
/** Maximum hold duration in ms before axis lock so mobile long-press text selection wins. */
export const SWIPE_LONG_PRESS_MS = 500;

export function replySenderLabel(
  role: MessageRole,
  botName?: string | undefined,
): string {
  if (role === "user") return "You";
  if (role === "assistant") return botName ?? "Assistant";
  return "Email";
}

export function replySnippet(
  text: string,
  hasAttachments?: boolean | undefined,
): string {
  const normalized = text.trim().replace(/\s+/gu, " ");
  if (normalized !== "") {
    if (normalized.length <= MAX_REPLY_TEXT) return normalized;
    return normalized.slice(0, MAX_REPLY_TEXT).replace(/[\uD800-\uDBFF]$/, "");
  }
  return hasAttachments ? "Attachment" : "Message";
}

export function resolveMessageReply(
  message: Message,
  messagesById?: ReadonlyMap<string, Message> | undefined,
): MessageReply | undefined {
  if (message.replyTo) return message.replyTo;
  if (!message.replyToMessageId || !messagesById) return undefined;
  const original = messagesById.get(message.replyToMessageId);
  if (!original) return undefined;
  return {
    messageId: original.id,
    role: original.role,
    text: original.text,
    ...(original.attachments && original.attachments.length > 0
      ? { hasAttachments: true }
      : {}),
  };
}

export function toReplyTarget(
  message: Message,
  botName?: string | undefined,
): ReplyTarget {
  return {
    messageId: message.id,
    role: message.role,
    text: message.text,
    ...(message.attachments && message.attachments.length > 0
      ? { hasAttachments: true }
      : {}),
    senderLabel: replySenderLabel(message.role, botName),
  };
}

/**
 * Applies Telegram-style rubber-band damping to a leftward swipe (`dx <= 0`):
 * 1:1 tracking up to `SWIPE_TRIGGER_PX`, smooth resistance capped at `SWIPE_MAX_PULL_PX`.
 */
export function dampSwipeOffset(dx: number): number {
  if (dx >= 0) return 0;
  const abs = -dx;
  const damped =
    abs <= SWIPE_TRIGGER_PX
      ? abs
      : SWIPE_TRIGGER_PX +
        (SWIPE_MAX_PULL_PX - SWIPE_TRIGGER_PX) *
          (1 - Math.exp(-(abs - SWIPE_TRIGGER_PX) / 40));
  return -Math.min(SWIPE_MAX_PULL_PX, damped);
}

/**
 * Returns true if the touch target lies inside a horizontally scrollable element or
 * explicitly opted-out region (`pre`, `code`, `table`, `[data-no-swipe]`, or an element
 * with `overflow-x: auto|scroll` whose content overflows horizontally).
 */
export function isInsideHorizontalScroller(
  target: EventTarget | null,
  stopAt: HTMLElement | null,
): boolean {
  let node: Element | null =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  while (node && node !== stopAt) {
    const tag = node.tagName.toUpperCase();
    if (
      tag === "PRE" ||
      tag === "TABLE" ||
      node.hasAttribute("data-no-swipe")
    ) {
      return true;
    }
    if (
      node instanceof HTMLElement &&
      node.scrollWidth > node.clientWidth + 2
    ) {
      const overflowX =
        typeof getComputedStyle === "function"
          ? getComputedStyle(node).overflowX
          : "";
      if (overflowX === "auto" || overflowX === "scroll") {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}
