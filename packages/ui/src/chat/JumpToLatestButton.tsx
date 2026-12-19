/**
 * Floating button shown when the user has scrolled up into older transcript history,
 * letting them jump straight back to the latest message with one tap.
 */
export function JumpToLatestButton({
  visible,
  unseenCount = 0,
  onClick,
}: {
  visible: boolean;
  unseenCount?: number | undefined;
  onClick: () => void;
}) {
  if (!visible) return null;
  const label =
    unseenCount > 0
      ? unseenCount === 1
        ? "1 new message"
        : `${unseenCount} new messages`
      : "Latest";
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-end px-3 md:px-4">
      <button
        type="button"
        data-testid="jump-to-latest"
        onClick={onClick}
        aria-label={
          unseenCount > 0
            ? `Scroll to latest (${unseenCount} new)`
            : "Scroll to latest"
        }
        className={`pointer-events-auto inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium shadow-md transition-colors md:min-h-9 ${
          unseenCount > 0
            ? "border-accent bg-accent text-accent-fg hover:opacity-90"
            : "border-border bg-surface text-fg hover:bg-surface-2"
        }`}
      >
        <svg
          aria-hidden="true"
          className="size-3.5 shrink-0"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" />
        </svg>
        <span>{label}</span>
      </button>
    </div>
  );
}
