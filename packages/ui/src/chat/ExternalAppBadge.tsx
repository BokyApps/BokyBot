/**
 * External Bot Bridge: the mark on a chat that is an external app's dedicated thread
 * (`Conversation.externalApp`). The "user" there is a program (Hermes, GrokBot, a script),
 * not the owner, so the topic list and the chat header say so: the owner can watch it or
 * step in without mistaking it for their own chat.
 *
 * The app's name came from its owner's Settings, but it is still rendered as text only.
 */
import type { ConversationExternalApp } from "@bokybot/protocol";
import { visible } from "../shared/text.ts";

/** How a screen reader and a tooltip name the thread, e.g. "bridge thread with Hermes". */
export function externalAppLabel(app: ConversationExternalApp): string {
  return `bridge thread with ${visible(app.name)}`;
}

export function ExternalAppBadge({
  app,
  className = "",
}: {
  app: ConversationExternalApp;
  className?: string;
}) {
  return (
    <span
      data-testid="external-app-badge"
      title={`External bot app thread: messages here come from ${visible(app.name)} (${app.slug})`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-muted ${className}`}
    >
      <svg
        viewBox="0 0 16 16"
        aria-hidden="true"
        className="size-3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M2 6h10l-3-3M14 10H4l3 3" />
      </svg>
      Bridge
      <span className="sr-only">: {externalAppLabel(app)}</span>
    </span>
  );
}
