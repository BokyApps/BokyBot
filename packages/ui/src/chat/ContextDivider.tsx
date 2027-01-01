/**
 * OB-62: the transcript's context line, extracted from `ChatView.tsx` (RF-16). A solid
 * rule for a restart, a lighter dashed one for an informational brain change; a
 * separator, never a message.
 */
import type { MessageBoundary } from "@bokybot/protocol";

/**
 * OB-62: the line where the bot's context starts fresh ("Fresh context · Boss restarted ·
 * 14:02"), or where its brain changed ("Boss now uses gpt-6-luna:high · 14:20"). A solid
 * rule for a restart, a lighter dashed one for an informational brain change. It is a
 * separator, not a message: no bubble, no avatar, and its label is plain text.
 */
export function ContextDivider({
  boundary,
  at,
}: {
  boundary: MessageBoundary;
  at: number;
}) {
  const label =
    boundary.label ??
    (boundary.kind === "restart" ? "Fresh context" : "Brain changed");
  const text = boundary.kind === "restart" ? `Fresh context · ${label}` : label;
  // The card's own shape, "14:02": 24-hour, whatever the device's locale.
  const time = new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  if (boundary.tone === "warn" || boundary.tone === "info") {
    const isWarn = boundary.tone === "warn";
    return (
      <li className="min-w-0 py-1.5">
        <div
          role="status"
          data-notice-tone={boundary.tone}
          className={`mx-auto flex w-fit max-w-[94%] items-start gap-2 rounded-xl border px-3 py-2 text-left text-xs leading-relaxed sm:max-w-[85%] sm:px-3.5 sm:text-[13px] ${
            isWarn
              ? "border-warning/35 bg-warning/10 text-fg"
              : "border-border bg-surface/80 text-fg"
          }`}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`mt-0.5 size-4 shrink-0 ${
              isWarn ? "text-warning" : "text-muted"
            }`}
          >
            {isWarn ? (
              <>
                <path d="M10 2.75 17.5 16a1 1 0 0 1-.87 1.5H3.37a1 1 0 0 1-.87-1.5L10 2.75Z" />
                <path d="M10 8v3.75" />
                <path d="M10 14.5h.01" />
              </>
            ) : (
              <>
                <circle cx="10" cy="10" r="7.25" />
                <path d="M10 9v4" />
                <path d="M10 6.5h.01" />
              </>
            )}
          </svg>
          <p className="min-w-0 flex-1 wrap-anywhere">
            <span>{text}</span>
            <span className="ml-1.5 whitespace-nowrap text-[11px] tabular-nums text-muted">
              · {time}
            </span>
          </p>
        </div>
      </li>
    );
  }
  const rule =
    boundary.kind === "restart"
      ? "border-border"
      : "border-dashed border-border";
  return (
    <li className="min-w-0 py-1">
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
        {/* `<hr>` is the separator role; its label names the whole line for a reader. */}
        <hr
          aria-label={`${text} · ${time}`}
          className={`my-0 min-w-2 flex-1 border-0 border-t ${rule}`}
        />
        <span className="max-w-[85%] text-center wrap-anywhere">
          {text} · {time}
        </span>
        {/* The other half of the rule; the `<hr>` above already names the separator. */}
        <span
          aria-hidden="true"
          className={`min-w-2 flex-1 border-t ${rule}`}
        />
      </div>
    </li>
  );
}
