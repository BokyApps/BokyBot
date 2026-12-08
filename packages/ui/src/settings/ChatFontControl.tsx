import {
  CHAT_FONT_META,
  CHAT_FONT_SIZES,
  DEFAULT_CHAT_FONT_SIZE,
  useChatFontSize,
} from "../chat/chat-font.ts";

/**
 * Settings control for adjusting bot chat font size (stored per browser in
 * `localStorage`), shown in Settings > You & people below Theme.
 */
export function ChatFontControl() {
  const { size, setSize } = useChatFontSize();
  const current = CHAT_FONT_META[size];

  return (
    <section aria-label="Chat font size" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="font-medium">Chat font size</h3>
        <span className="text-xs text-muted">
          {current.name}
          {size === DEFAULT_CHAT_FONT_SIZE ? " (default)" : ""}
        </span>
      </div>
      <fieldset className="flex w-fit overflow-hidden rounded-card border border-border">
        <legend className="sr-only">Chat font size</legend>
        {CHAT_FONT_SIZES.map((option) => {
          const meta = CHAT_FONT_META[option];
          return (
            <button
              key={option}
              type="button"
              aria-pressed={size === option}
              title={`${meta.name} (${meta.px}px)`}
              onClick={() => setSize(option)}
              className={`min-h-11 min-w-11 px-3 text-sm ${
                size === option
                  ? "bg-accent text-accent-fg"
                  : "text-muted hover:bg-surface-2"
              }`}
            >
              {meta.short}
            </button>
          );
        })}
      </fieldset>
      <div className="max-w-md pt-1">
        <div className="pixel-bubble pixel-bubble-bot px-3.5 py-2.5">
          <div className="chat-markdown space-y-1 break-words [overflow-wrap:anywhere]">
            <p>
              Sample reply with <strong>bold text</strong> and{" "}
              <code className="rounded bg-surface-2 px-1 font-mono">
                inline code
              </code>
              .
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
