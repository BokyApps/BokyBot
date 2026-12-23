/**
 * The conversation header's small framed pieces (OB-32, OB-70, F1), extracted
 * from `ChatView.tsx` (RF-16): the header buttons, the "…" menu rows, the restart note,
 * the failed-run row, and the two pure helpers they share.
 */
import type { Bot, Conversation, Run, Task } from "@bokybot/protocol";
import type { ReactNode, Ref } from "react";
import { runErrorHint } from "./activity.ts";

export type ChatThreadKind = "main" | "topic" | "task" | "bridge" | "group";

export interface ChatThreadInfo {
  kind: ChatThreadKind;
  /** Short scannable label for the current conversation/thread type. */
  label: string;
  /** Descriptive tooltip naming the conversation/thread type and title. */
  tooltip: string;
  /** Specific thread title for non-main threads (topic, task, bridge, or group). */
  title: string | undefined;
}

/**
 * Classifies the currently open chat pane so mobile (and desktop where relevant)
 * can distinguish Main chat, Topic chats, Task threads, Bridge threads, and Groups.
 */
export function resolveChatThread(
  selected: Conversation | undefined,
  taskByConversation?: Readonly<Record<string, Task>> | undefined,
): ChatThreadInfo {
  if (!selected) {
    return {
      kind: "main",
      label: "Main",
      tooltip: "Main chat with this bot",
      title: undefined,
    };
  }
  const linkedTask =
    taskByConversation !== undefined &&
    Object.hasOwn(taskByConversation, selected.id)
      ? taskByConversation[selected.id]
      : undefined;
  if (linkedTask) {
    const title =
      linkedTask.title.trim() || selected.title || "Untitled conversation";
    return {
      kind: "task",
      label: "Task",
      tooltip: `Task thread: ${title}`,
      title,
    };
  }
  if (selected.externalApp) {
    const title = selected.title || "Untitled conversation";
    return {
      kind: "bridge",
      label: "Bridge",
      tooltip: `External bot app thread: ${title}`,
      title,
    };
  }
  if (selected.kind === "main") {
    return {
      kind: "main",
      label: "Main",
      tooltip: "Main chat with this bot",
      title: undefined,
    };
  }
  const title = selected.title || "Untitled conversation";
  if ((selected.participantBotIds?.length ?? 0) > 1) {
    return {
      kind: "group",
      label: "Group",
      tooltip: `Group chat: ${title}`,
      title,
    };
  }
  return {
    kind: "topic",
    label: "Topic",
    tooltip: `Topic chat: ${title}`,
    title,
  };
}

/**
 * Compact pill identifying the open thread kind in the chat header (Main vs Topic,
 * Task, or Group; Bridge threads reuse `ExternalAppBadge`).
 */
export function ChatThreadBadge({
  kind,
  label,
  title,
  className = "",
}: {
  kind: Exclude<ChatThreadKind, "bridge">;
  label: string;
  title?: string | undefined;
  className?: string;
}) {
  const tone =
    kind === "main"
      ? "border-border bg-surface-2 text-muted"
      : "border-accent/25 bg-accent/10 text-accent";
  const icon =
    kind === "topic" ? (
      <path d="M6 2.5 4.8 13.5M11.2 2.5 10 13.5M2.5 6h11M2 10h11" />
    ) : kind === "task" ? (
      <>
        <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
        <path d="m5.5 8 1.8 1.8 3.2-3.6" />
      </>
    ) : kind === "group" ? (
      <>
        <circle cx="6" cy="5.5" r="2" />
        <path d="M2.5 13c.4-2 1.8-3 3.5-3s3.1 1 3.5 3" />
        <circle cx="11.2" cy="6" r="1.5" />
        <path d="M10.5 10.2c1.4.2 2.5 1.1 2.9 2.8" />
      </>
    ) : null;
  return (
    <span
      data-testid="chat-thread-badge"
      data-thread-kind={kind}
      title={title}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none ${tone}${
        className ? ` ${className}` : ""
      }`}
    >
      {icon !== null ? (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="size-3 shrink-0"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {icon}
        </svg>
      ) : null}
      {label}
    </span>
  );
}

/** Symmetric two-hemisphere brain icon sized for HeaderButton's 16x16 viewBox. */
export const BRAIN_ICON = (
  <>
    <path d="M8 3.9C8 2.9 7.2 2 6.2 2S4.3 2.9 4.3 3.9C3.3 4.1 2.5 5.1 2.5 6.2c0 .7.3 1.3.9 1.8-.6.5-.9 1.1-.9 1.8 0 1.2.8 2.2 1.9 2.3.3 1.1 1.3 1.9 2.4 1.9.5 0 .9-.2 1.2-.5M8 3.9C8 2.9 8.8 2 9.8 2s1.9.9 1.9 1.9c1 .2 1.8 1.2 1.8 2.3 0 .7-.3 1.3-.9 1.8.6.5.9 1.1.9 1.8 0 1.2-.8 2.2-1.9 2.3-.3 1.1-1.3 1.9-2.4 1.9-.5 0-.9-.2-1.2-.5" />
    <path d="M8 3.9v9.6" />
    <path d="M4.3 3.9c0 .8.6 1.5 1.4 1.7m6-1.7c0 .8-.6 1.5-1.4 1.7M3.4 8c.5.4 1.2.6 1.8.5m7.4-.5c-.5.4-1.2.6-1.8.5" />
  </>
);

/** OB-50: the current brain, short enough for the header button's title attribute. */
export function brainSummary(bot: Bot): string {
  if (bot.brain && bot.brain.kind !== "api")
    return [bot.brain.runtimeId, bot.brain.model]
      .filter((part) => part !== undefined)
      .join(" · ");
  if (bot.model)
    return [bot.model.providerId, bot.model.model]
      .filter((part) => part !== undefined)
      .join(" · ");
  return bot.modelPresetId ? "Named model" : "No brain";
}

/** OB-32: a small framed button in the chat header; its label hides on a narrow header. */
export function HeaderButton({
  label,
  title,
  icon,
  disabled = false,
  expanded,
  hasPopup = false,
  desktopOnly = false,
  className,
  buttonRef,
  onClick,
}: {
  label: string;
  title: string;
  icon: ReactNode;
  disabled?: boolean;
  /** The popout this button opens, when it opens one (OB-70's menu). */
  expanded?: boolean;
  hasPopup?: boolean;
  /** Hides the button inline below `@md/chathead` (mirrored inside the More menu). */
  desktopOnly?: boolean;
  className?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      title={title}
      aria-label={label}
      aria-haspopup={hasPopup ? "menu" : undefined}
      aria-expanded={hasPopup ? expanded : undefined}
      disabled={disabled}
      onClick={onClick}
      className={`${
        desktopOnly ? "hidden @md/chathead:flex" : "flex"
      } chat-header-btn min-h-11 min-w-11 md:min-h-9 md:min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-card border border-transparent bg-transparent px-2 text-sm shadow-none transition-colors hover:bg-surface-2 active:translate-y-px active:shadow-none disabled:opacity-50 @md/chathead:border-border @md/chathead:bg-surface @md/chathead:shadow-sm @md/chathead:hover:border-accent @2xl/chathead:px-2.5${
        className ? ` ${className}` : ""
      }`}
    >
      <svg
        viewBox="0 0 16 16"
        aria-hidden="true"
        className="size-4 shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {icon}
      </svg>
      <span className="hidden @2xl/chathead:inline">{label}</span>
    </button>
  );
}

/** OB-70: one row of the header's "…" menu. A real button, so Enter and Space work. */
export function MenuItem({
  children,
  icon,
  danger = false,
  disabled = false,
  mobileOnly = false,
  className,
  onClick,
}: {
  children: ReactNode;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Only shown in the More menu below `@md/chathead` (inline on wider headers). */
  mobileOnly?: boolean;
  className?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`${
        mobileOnly ? "flex @md/chathead:hidden" : "flex"
      } min-h-11 w-full items-center gap-2 rounded-card px-2 text-left text-sm hover:bg-surface-2 disabled:opacity-50 ${
        danger ? "text-danger" : "text-fg"
      }${className ? ` ${className}` : ""}`}
    >
      <svg
        viewBox="0 0 16 16"
        aria-hidden="true"
        className="size-4 shrink-0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {icon}
      </svg>
      <span>{children}</span>
    </button>
  );
}
/** OB-32: what a restart did, or the one question it asks while a turn is running. */
export function RestartNote({
  state,
  botName,
  onConfirm,
  onDismiss,
}: {
  state:
    | { state: "confirm" | "busy" | "failed" | "fresh" }
    | { state: "done"; stopped: number };
  botName: string;
  onConfirm: () => void;
  onDismiss: () => void;
}) {
  const text =
    state.state === "confirm"
      ? `${botName} is still working. Restarting stops that turn.`
      : state.state === "busy"
        ? `Restarting ${botName}…`
        : state.state === "failed"
          ? `Couldn't restart ${botName}. Try again.`
          : state.state === "fresh"
            ? `${botName} hasn't started in this chat yet, so there's nothing to restart.`
            : `${"stopped" in state && state.stopped > 0 ? "Stopped the running turn. " : ""}${botName} restarted: your next message starts a fresh session with its current tools and skills. Earlier messages stay visible, but ${botName} starts fresh from the line.`;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 text-sm"
    >
      <p className="min-w-0 flex-1">{text}</p>
      {state.state === "confirm" ? (
        <>
          <button
            type="button"
            onClick={onConfirm}
            className="min-h-11 rounded-card border border-danger px-3 text-danger"
          >
            Stop and restart
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="min-h-11 rounded-card border border-border px-3"
          >
            Keep working
          </button>
        </>
      ) : state.state !== "busy" ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="min-h-11 min-w-11 rounded-card text-muted"
        >
          ✕
        </button>
      ) : null}
    </div>
  );
}

/**
 * A failed run's error (F1), in the flow under the message that started it. The message
 * is untrusted text from the Hub (INV-21), so it renders as plain text, not markdown.
 */
export function RunErrorRow({
  run,
  onRetry,
}: {
  run: Run;
  onRetry?: () => void;
}) {
  const hint = run.error ? runErrorHint(run.error) : undefined;
  return (
    <li className="flex justify-start">
      <div
        role="status"
        className="min-w-0 max-w-[88%] rounded-card border border-danger bg-surface px-4 py-3 text-sm md:max-w-[72%]"
      >
        <p className="font-semibold text-danger">The run failed</p>
        <p className="mt-1 whitespace-pre-wrap wrap-anywhere" dir="auto">
          {run.error?.message ?? "No reason was given."}
        </p>
        {hint ? <p className="mt-1 text-muted">{hint}</p> : null}
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="mt-2 min-h-11 rounded-card border border-border px-3 text-xs font-medium text-fg hover:bg-surface-2"
          >
            Retry
          </button>
        ) : null}
      </div>
    </li>
  );
}
