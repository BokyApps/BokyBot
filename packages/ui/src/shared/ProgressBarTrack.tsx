export type ProgressBarTone = "accent" | "ok" | "warning" | "danger" | "muted";

export type ProgressBarSize = "xs" | "sm" | "md";

const TONE_FILL_CLASS: Record<ProgressBarTone, string> = {
  accent: "bg-accent",
  ok: "bg-ok",
  warning: "bg-warning",
  danger: "bg-danger",
  muted: "bg-muted/65",
};

const TONE_RING_CLASS: Record<ProgressBarTone, string> = {
  accent: "bg-accent/55",
  ok: "bg-ok/55",
  warning: "bg-warning/55",
  danger: "bg-danger/55",
  muted: "bg-muted/45",
};

const SIZE_HEIGHT_CLASS: Record<ProgressBarSize, string> = {
  xs: "h-1.5",
  sm: "h-2.5",
  md: "h-3",
};

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

export function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  if (totalSec <= 0) return "soon";
  if (totalSec < 60) return `${totalSec}s`;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function ProgressLiveDot({
  tone = "accent",
  pulsing = true,
  size = "md",
  testId,
}: {
  tone?: ProgressBarTone;
  pulsing?: boolean;
  size?: "sm" | "md";
  testId?: string | undefined;
}) {
  const outer = size === "sm" ? "size-2.5" : "size-3";
  const inner = size === "sm" ? "size-1.5" : "size-2";
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      data-tone={tone}
      data-pulsing={pulsing ? "true" : "false"}
      className={`relative flex ${outer} shrink-0 items-center justify-center`}
    >
      {pulsing ? (
        <span
          data-dot-ring="true"
          className={`update-progress-dot-ring update-progress-dot-ring-active absolute inset-0 rounded-full ${TONE_RING_CLASS[tone]}`}
        />
      ) : null}
      <span
        data-dot-core="true"
        className={`relative ${inner} rounded-full ${TONE_FILL_CLASS[tone]}`}
      />
    </span>
  );
}

/**
 * Shared video-game-style HUD progress track used by both Hub Updates and Background Tasks.
 * - GPU-composited `clip-path` fill + crisp top bevel + animated sheen sweep (determinate mode).
 * - GPU-composited `transform` sweep (indeterminate mode, no fake percentage, omits `aria-valuenow`).
 * - Optional segmented step notches (`0..100` percentages).
 * - Full `prefers-reduced-motion` and RTL support.
 */
export function ProgressBarTrack({
  mode,
  percent,
  tone,
  moving,
  notches,
  size = "sm",
  ariaLabel,
  ariaValueText,
  decorative = false,
  fillTestId,
}: {
  mode: "determinate" | "indeterminate";
  percent?: number | undefined;
  tone: ProgressBarTone;
  moving: boolean;
  notches?: readonly number[] | undefined;
  size?: ProgressBarSize;
  ariaLabel: string;
  ariaValueText: string;
  /** When true (e.g. inside a `<button>`), marks the visual track `aria-hidden` to avoid nested presentational roles. */
  decorative?: boolean | undefined;
  fillTestId?: string | undefined;
}) {
  const fillBgClass = TONE_FILL_CLASS[tone];
  const heightClass = SIZE_HEIGHT_CLASS[size];
  const clampedPercent =
    mode === "determinate"
      ? Math.max(0, Math.min(100, Math.round(percent ?? 0)))
      : undefined;
  const clipRightPct =
    clampedPercent !== undefined
      ? Math.max(
          0,
          Math.min(
            98.5,
            Number((100 - Math.max(1.5, clampedPercent)).toFixed(2)),
          ),
        )
      : 0;

  return (
    <div
      {...(decorative
        ? { "aria-hidden": true as const }
        : {
            role: "progressbar" as const,
            "aria-label": ariaLabel,
            "aria-valuemin": mode === "determinate" ? 0 : undefined,
            "aria-valuemax": mode === "determinate" ? 100 : undefined,
            "aria-valuenow": clampedPercent,
            "aria-valuetext": ariaValueText,
          })}
      className={`relative w-full overflow-hidden rounded-full border border-border bg-surface-2 ${heightClass}`}
    >
      {mode === "determinate" ? (
        <div
          data-testid={fillTestId}
          className={`update-progress-clip relative h-full w-full overflow-hidden rounded-full ${fillBgClass}`}
          style={{
            clipPath: `inset(0 ${clipRightPct}% 0 0 round 9999px)`,
          }}
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-1/2 bg-white/15"
          />
          {moving ? (
            <div
              aria-hidden="true"
              className="update-progress-sheen update-progress-sheen-active pointer-events-none absolute inset-y-0 w-1/2"
            />
          ) : null}
        </div>
      ) : moving ? (
        <div
          data-testid={fillTestId}
          className={`progress-indeterminate-bar progress-indeterminate-bar-active relative h-full w-full overflow-hidden rounded-full ${fillBgClass}`}
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-1/2 bg-white/15"
          />
        </div>
      ) : (
        <div
          data-testid={fillTestId}
          className={`relative h-full w-full rounded-full opacity-45 ${fillBgClass}`}
        />
      )}

      {notches?.map((pos) => (
        <span
          key={pos}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 w-px bg-surface/55"
          style={{ insetInlineStart: `${pos}%` }}
        />
      ))}
    </div>
  );
}
