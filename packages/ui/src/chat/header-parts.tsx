/**
 * The conversation header's small framed pieces (OB-32, OB-70, F1), extracted
 * from `ChatView.tsx` (RF-16): the header buttons, the "…" menu rows, the restart note,
 * the failed-run row, and the two pure helpers they share.
 */
import type { Bot, Run } from "@bokybot/protocol";
import type { ReactNode, Ref } from "react";
import { runErrorHint } from "./activity.ts";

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

/** OB-32: a small framed button in the chat header; its label hides on a narrow phone. */
export function HeaderButton({
  label,
  title,
  icon,
  disabled = false,
  expanded,
  hasPopup = false,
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
      className="flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-card border border-border bg-surface px-2.5 text-sm shadow-sm transition-colors hover:border-accent hover:bg-surface-2 active:translate-y-px active:shadow-none disabled:opacity-50"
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
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}

/** OB-70: one row of the header's "…" menu. A real button, so Enter and Space work. */
export function MenuItem({
  children,
  icon,
  danger = false,
  disabled = false,
  onClick,
}: {
  children: ReactNode;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex min-h-11 w-full items-center gap-2 rounded-card px-2 text-left text-sm hover:bg-surface-2 disabled:opacity-50 ${
        danger ? "text-danger" : "text-fg"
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
