/**
 * Global `Cmd+K` / `Ctrl+K` Command Palette (`packages/ui/src/palette/CommandPalette.tsx`).
 *
 * - Opens instantaneously from anywhere in the app via `(metaKey || ctrlKey) && key === "k"`
 *   (except while a remote BrowserTakeover holds keyboard capture).
 * - Full keyboard navigation (`ArrowUp`, `ArrowDown`, `Home`, `End`, `Enter`, `Escape`).
 * - Pure React text rendering (INV-21: zero `dangerouslySetInnerHTML`, zero `<svg>`/`<img>`).
 */
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  filterCommands,
  type PaletteCommand,
  type PaletteSection,
} from "./commands.ts";

export function isCommandPaletteShortcut(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  return (
    Boolean(event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "k"
  );
}

function isTakeoverCapturingKeys(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.querySelector('[data-takeover-active="true"]') !== null ||
    document.querySelector('[aria-label^="Browser takeover"]') !== null
  );
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Optional custom executor (used by `PowerUserShell` to wrap command execution in
   * `nav.consumeLayer("palette", ...)` so selecting a destination replaces the palette
   * history entry directly instead of doing `back()` + `push()`).
   */
  onExecute?: ((cmd: PaletteCommand) => void) | undefined;
  commands: readonly PaletteCommand[];
  /** Disable global Cmd+K capture when another full-screen remote input owns keys. */
  disabledShortcut?: boolean | undefined;
}

export function CommandPalette({
  open,
  onOpenChange,
  onExecute,
  commands,
  disabledShortcut = false,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const listboxId = useId();
  const labelId = useId();

  const close = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  // Global Cmd+K / Ctrl+K listener (capture phase so focused textareas never swallow it).
  useEffect(() => {
    if (disabledShortcut || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isCommandPaletteShortcut(event)) return;
      if (!open && isTakeoverCapturingKeys()) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(!open);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [disabledShortcut, onOpenChange, open]);

  // Reset search state and manage focus cleanly on open/close.
  useEffect(() => {
    if (open) {
      if (typeof document !== "undefined") {
        previousFocus.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      }
      setQuery("");
      setActiveIndex(0);
      queueMicrotask(() => {
        inputRef.current?.focus();
      });
      return;
    }
    const prev = previousFocus.current;
    previousFocus.current = null;
    if (prev && typeof prev.focus === "function" && prev.isConnected) {
      try {
        prev.focus();
      } catch {
        // Ignore detached focus target.
      }
    }
  }, [open]);

  const results = useMemo(
    () => filterCommands(commands, query),
    [commands, query],
  );

  // Clamp active index whenever results shrink.
  const clampedIndex =
    results.length === 0 ? 0 : Math.min(activeIndex, results.length - 1);

  // Group filtered commands into sections while keeping flat index mapping for ↑/↓.
  const groups = useMemo(() => {
    const out: {
      section: PaletteSection;
      items: { cmd: PaletteCommand; flatIndex: number }[];
    }[] = [];
    const bySection = new Map<
      PaletteSection,
      { cmd: PaletteCommand; flatIndex: number }[]
    >();
    results.forEach((cmd, idx) => {
      let bucket = bySection.get(cmd.section);
      if (!bucket) {
        bucket = [];
        bySection.set(cmd.section, bucket);
        out.push({ section: cmd.section, items: bucket });
      }
      bucket.push({ cmd, flatIndex: idx });
    });
    return out;
  }, [results]);

  // Keep highlighted option scrolled into view on keyboard navigation.
  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      `[data-palette-index="${clampedIndex}"]`,
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex, open]);

  const execute = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return;
    if (onExecute) {
      onExecute(cmd);
      return;
    }
    close();
    void cmd.run();
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (results.length > 0) {
        setActiveIndex((clampedIndex + 1) % results.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length > 0) {
        setActiveIndex((clampedIndex - 1 + results.length) % results.length);
      }
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      if (results.length > 0) setActiveIndex(results.length - 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      execute(results[clampedIndex]);
    }
  };

  if (!open) return null;

  const activeCmd = results[clampedIndex];
  const activeOptionId = activeCmd
    ? `${listboxId}-opt-${clampedIndex}`
    : undefined;

  return (
    <div
      data-testid="command-palette-overlay"
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[max(1rem,env(safe-area-inset-top))] md:pt-[13dvh]"
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close command palette"
        onClick={close}
        className="fixed inset-0 bg-black/45 md:backdrop-blur-[1px]"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        className="relative z-10 flex max-h-[calc(100dvh-2rem)] w-full max-w-xl flex-col overflow-y-auto md:max-h-[76dvh] rounded-card border border-border bg-surface shadow-2xl"
      >
        <h2 id={labelId} className="sr-only">
          Command palette
        </h2>
        <div className="flex items-center gap-2 border-b border-border bg-surface px-3.5 py-2.5">
          <span
            aria-hidden="true"
            className="select-none font-mono text-xs font-semibold text-accent"
          >
            ⌘K
          </span>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            aria-label="Search commands, bots, threads, models, and settings"
            placeholder="Jump to bot, thread, model, setting, MCP, or Needs You…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={onInputKeyDown}
            className="min-h-9 min-w-0 flex-1 bg-transparent text-sm text-fg placeholder:text-muted focus:outline-none"
          />
          {query !== "" ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
              className="rounded-card px-2 py-1 text-xs text-muted hover:bg-surface-2 hover:text-fg"
            >
              Clear
            </button>
          ) : null}
          <kbd className="hidden rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted sm:inline-block">
            Esc
          </kbd>
        </div>

        <div
          id={listboxId}
          ref={listRef}
          role="listbox"
          aria-label="Commands"
          className="min-h-0 flex-1 overflow-y-auto p-1.5"
        >
          {groups.length === 0 ? (
            <p
              role="status"
              className="px-3 py-8 text-center text-sm text-muted"
            >
              No matching commands for &ldquo;{query}&rdquo;.
            </p>
          ) : (
            groups.map((group) => (
              <div key={group.section} className="mb-1.5 last:mb-0">
                <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted">
                  {group.section}
                </div>
                {group.items.map(({ cmd, flatIndex }) => {
                  const active = flatIndex === clampedIndex;
                  return (
                    <div
                      key={cmd.id}
                      id={`${listboxId}-opt-${flatIndex}`}
                      role="option"
                      tabIndex={-1}
                      aria-selected={active}
                      data-palette-index={flatIndex}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onMouseDown={(e) => {
                        // Prevent input blur before click executes.
                        e.preventDefault();
                      }}
                      onClick={() => execute(cmd)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          execute(cmd);
                        }
                      }}
                      className={`flex min-h-11 md:min-h-0 cursor-pointer items-center justify-between gap-3 rounded-card px-2.5 py-2 text-left text-sm transition-colors ${
                        active
                          ? "bg-accent/15 text-fg ring-1 ring-accent/40"
                          : "text-fg hover:bg-surface-2"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`truncate font-medium ${
                              cmd.danger ? "text-danger" : "text-fg"
                            }`}
                          >
                            {cmd.title}
                          </span>
                          {cmd.badge ? (
                            <span className="shrink-0 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-accent">
                              {cmd.badge}
                            </span>
                          ) : null}
                        </div>
                        {cmd.subtitle ? (
                          <p className="truncate text-xs text-muted">
                            {cmd.subtitle}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {cmd.shortcut ? (
                          <kbd className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-muted">
                            {cmd.shortcut}
                          </kbd>
                        ) : null}
                        {active ? (
                          <span
                            aria-hidden="true"
                            className="font-mono text-xs text-accent"
                          >
                            ↵
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <footer className="hidden md:flex items-center justify-between border-t border-border bg-surface-2/60 px-3.5 py-1.5 text-[11px] text-muted">
          <span>
            <kbd className="font-mono">↑↓</kbd> navigate ·{" "}
            <kbd className="font-mono">↵</kbd> run ·{" "}
            <kbd className="font-mono">Esc</kbd> close
          </span>
          <span>{results.length} commands</span>
        </footer>
      </section>
    </div>
  );
}
