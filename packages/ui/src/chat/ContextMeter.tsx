import type { ConversationContext } from "@bokybot/protocol";
import { useEffect, useRef, useState } from "react";

export type ContextMeterTone = "normal" | "warn" | "critical";

/** Formats token counts compactly for pills and thresholds (`42k`, `512k`, `1M`). */
export function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

export function formatTokensExact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  return Math.round(tokens).toLocaleString("en-US");
}

export function contextMeterTone(
  context: Pick<
    ConversationContext,
    "usedTokens" | "thresholdTokens" | "percent"
  >,
): ContextMeterTone {
  if (context.usedTokens >= context.thresholdTokens || context.percent >= 90) {
    return "critical";
  }
  if (context.percent >= 75) {
    return "warn";
  }
  return "normal";
}

function formatCompactionKind(
  kind: NonNullable<ConversationContext["lastCompactionKind"]>,
): string {
  switch (kind) {
    case "manual":
      return "Manual";
    case "threshold":
      return "Threshold";
    case "idle":
      return "Idle";
  }
}

export function ContextMeter({
  context,
  running,
  onCompact,
}: {
  context: ConversationContext;
  running: boolean;
  onCompact?: (() => Promise<void>) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const tone = contextMeterTone(context);
  const pct = Math.min(100, Math.max(0, Math.round(context.percent)));
  const isCompacting = busy || context.compacting;
  const compactDisabled =
    isCompacting || running || !context.canCompact || !onCompact;

  const pillToneClass =
    tone === "critical"
      ? "border-danger/60 bg-danger/10 text-danger hover:border-danger"
      : tone === "warn"
        ? "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:border-amber-500"
        : "border-border bg-surface-2 text-muted hover:border-accent hover:text-fg";

  const dotClass =
    tone === "critical"
      ? "bg-danger"
      : tone === "warn"
        ? "bg-amber-500"
        : "bg-ok";

  const barClass =
    tone === "critical"
      ? "bg-danger"
      : tone === "warn"
        ? "bg-amber-500"
        : "bg-ok";

  const strategyLine = context.autoCompactEnabled
    ? context.strategy === "handoff_rotate"
      ? `Handoff + fresh session at ${formatTokensCompact(context.thresholdTokens)}`
      : `Native compact at ${formatTokensCompact(context.thresholdTokens)}`
    : "Auto-refresh off";

  const idleLine = context.idleEnabled
    ? `After ${context.idleMinutes}m idle when ≥${formatTokensCompact(context.idleMinTokens)}`
    : "Idle auto-refresh off";

  const lastTime =
    context.lastCompactedAt !== undefined
      ? new Date(context.lastCompactedAt).toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : undefined;

  const handleCompact = async () => {
    if (!onCompact || compactDisabled) return;
    setBusy(true);
    setError(undefined);
    try {
      await onCompact();
    } catch {
      setError("Couldn't refresh context. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="context-meter-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Context window usage"
        onClick={() => setOpen((v) => !v)}
        className={`flex min-h-11 items-center gap-1.5 rounded-card border px-2.5 text-xs font-medium transition-colors ${pillToneClass}`}
      >
        <span
          aria-hidden="true"
          className={`h-2 w-2 shrink-0 rounded-full ${dotClass} ${isCompacting ? "animate-pulse" : ""}`}
        />
        <span className="whitespace-nowrap">
          {isCompacting
            ? "Refreshing…"
            : `${formatTokensCompact(context.usedTokens)} / ${formatTokensCompact(context.windowTokens)} · ${pct}%`}
        </span>
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Context window"
          data-testid="context-meter-popover"
          className="absolute right-0 top-full z-20 mt-1 flex w-[min(21rem,calc(100vw-1.5rem))] flex-col gap-2.5 rounded-card border border-border bg-surface p-3 text-xs text-fg shadow-lg"
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-semibold">Context window</span>
            <span className="font-mono text-muted">
              {formatTokensExact(context.usedTokens)} /{" "}
              {formatTokensExact(context.windowTokens)} · {pct}%
            </span>
          </div>
          <div
            aria-hidden="true"
            className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
          >
            <div
              className={`h-full rounded-full transition-all ${barClass}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <dl className="flex flex-col gap-1 text-muted">
            <div className="flex items-start justify-between gap-2">
              <dt className="shrink-0">Threshold</dt>
              <dd className="text-right text-fg">{strategyLine}</dd>
            </div>
            <div className="flex items-start justify-between gap-2">
              <dt className="shrink-0">Idle refresh</dt>
              <dd className="text-right text-fg">{idleLine}</dd>
            </div>
            {context.lastCompactedAt !== undefined &&
            context.lastCompactionKind !== undefined &&
            lastTime !== undefined ? (
              <div className="flex items-start justify-between gap-2">
                <dt className="shrink-0">Last refresh</dt>
                <dd className="text-right text-fg">
                  {formatCompactionKind(context.lastCompactionKind)} ·{" "}
                  {lastTime}
                </dd>
              </div>
            ) : null}
          </dl>
          {error ? (
            <p role="alert" className="text-danger">
              {error}
            </p>
          ) : null}
          <button
            type="button"
            data-testid="context-compact-button"
            disabled={compactDisabled}
            onClick={() => void handleCompact()}
            className="min-h-10 rounded-card border border-border bg-surface-2 px-3 text-xs font-medium text-fg transition-colors hover:border-accent hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isCompacting ? "Refreshing…" : "Refresh via handoff"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
