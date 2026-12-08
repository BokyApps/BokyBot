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
    (boundary.kind === "restart"
      ? "Fresh context"
      : boundary.kind === "handoff"
        ? "Context refreshed via handoff"
        : "Brain changed");
  const text = boundary.kind === "restart" ? `Fresh context · ${label}` : label;
  // The card's own shape, "14:02": 24-hour, whatever the device's locale.
  const time = new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  if (boundary.kind === "handoff") {
    return (
      <li className="min-w-0 py-1" data-testid="context-divider-handoff">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
          <hr
            aria-label={`${text} · ${time}`}
            className="my-0 min-w-2 flex-1 border-0 border-t border-dotted border-accent/40"
          />
          <span className="inline-flex max-w-[85%] items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-center wrap-anywhere">
            <span aria-hidden="true">↻</span>
            <span>
              {text} · {time}
            </span>
          </span>
          <span
            aria-hidden="true"
            className="min-w-2 flex-1 border-t border-dotted border-accent/40"
          />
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
