import type { ConnectionState } from "@bokybot/client";
import type { HubUpdatePhase, HubUpdateStatus } from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";

export type UpdateMilestoneId = "check" | "snapshot" | "transfer" | "restart";

const MILESTONE_ORDER: readonly UpdateMilestoneId[] = [
  "check",
  "snapshot",
  "transfer",
  "restart",
];

// Subtle visual notch marks on the track corresponding to phase boundaries (6%, 14%, 80%, 92%).
const TRACK_NOTCHES = [6, 14, 80, 92] as const;

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

export function formatEta(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `~${m}m ${rem}s left` : `~${m}m left`;
}

function inferClientFallbackProgress(status: HubUpdateStatus | undefined): {
  percent: number;
  phase: HubUpdatePhase;
  detail: string;
} {
  if (!status) {
    return { percent: 2, phase: "check", detail: "Starting update…" };
  }
  if (status.state === "updated") {
    return {
      percent: 100,
      phase: "verify",
      detail: status.progressMessage ?? "Up to date!",
    };
  }
  if (status.state === "restarting") {
    return {
      percent: 88,
      phase: "restart",
      detail:
        status.progressMessage ??
        "Restarting Hub — reconnecting automatically…",
    };
  }
  const msg = status.progressMessage ?? "Installing update…";
  if (/rollback|snapshot|backup/i.test(msg)) {
    return { percent: 10, phase: "snapshot", detail: msg };
  }
  if (/migration|pre-flight|preflight/i.test(msg)) {
    return { percent: 82, phase: "restart", detail: msg };
  }
  if (/building\s*\(4\/4\)|assembling runtime/i.test(msg)) {
    return { percent: 72, phase: "transfer", detail: msg };
  }
  if (/building\s*\(3\/4\)|bundling web/i.test(msg)) {
    return { percent: 58, phase: "transfer", detail: msg };
  }
  if (/building\s*\(2\/4\)|compiling device node/i.test(msg)) {
    return { percent: 44, phase: "transfer", detail: msg };
  }
  if (/building\s*\(1\/4\)|installing dependenc/i.test(msg)) {
    return { percent: 28, phase: "transfer", detail: msg };
  }
  if (/pull|download|prebuilt|building|verifying and pulling/i.test(msg)) {
    return { percent: 20, phase: "transfer", detail: msg };
  }
  return { percent: 4, phase: "check", detail: msg };
}

export interface DisplayUpdateProgress {
  percent: number;
  phase: HubUpdatePhase;
  milestone: UpdateMilestoneId;
  transferLabel: "Download" | "Build";
  headline: string;
  detail: string;
  stalled: boolean;
  complete: boolean;
  reconnecting: boolean;
  startedAt: number | null;
  updatedAt: number | null;
  etaSeconds: number | null;
  recentLines: readonly string[];
}

export function deriveDisplayProgress(params: {
  status: HubUpdateStatus | undefined;
  connState: ConnectionState | "unknown";
  reloading: boolean;
  wasUpdating: boolean;
  sawDisconnect?: boolean | undefined;
  buildChanged?: boolean | undefined;
  reconnectNudge: number;
  floorPercent: number;
}): DisplayUpdateProgress {
  const {
    status,
    connState,
    reloading,
    wasUpdating,
    sawDisconnect = false,
    buildChanged = false,
    reconnectNudge,
    floorPercent,
  } = params;
  const serverProgress = status?.progress ?? null;
  const fallback = inferClientFallbackProgress(status);

  const reconnectedAfterUpdate =
    wasUpdating &&
    (sawDisconnect || buildChanged) &&
    connState === "live" &&
    status !== undefined &&
    status.state !== "applying" &&
    status.state !== "restarting" &&
    status.state !== "failed";
  const complete =
    reloading || status?.state === "updated" || reconnectedAfterUpdate;
  const isReconnecting =
    !complete &&
    (status?.state === "restarting" ||
      (wasUpdating &&
        (connState === "reconnecting" || connState === "syncing")));

  let rawPercent = serverProgress ? serverProgress.percent : fallback.percent;
  let phase: HubUpdatePhase = serverProgress
    ? serverProgress.phase
    : fallback.phase;
  let detail =
    serverProgress?.detail ?? status?.progressMessage ?? fallback.detail;

  if (complete) {
    rawPercent = 100;
    phase = "verify";
    detail = reloading
      ? "Reloading BokyBot with the updated version…"
      : (serverProgress?.detail ?? status?.progressMessage ?? "Up to date!");
  } else if (isReconnecting) {
    const baseReconnect = Math.max(rawPercent, 88);
    rawPercent = Math.min(97, baseReconnect + Math.max(0, reconnectNudge));
    if (connState === "syncing") {
      phase = "verify";
      detail = "Reconnected — verifying updated Hub…";
    } else if (connState === "reconnecting") {
      phase = rawPercent >= 92 ? "verify" : "restart";
      detail = "Restarting Hub — reconnecting…";
    } else if (phase !== "verify") {
      phase = "restart";
    }
  }

  const percent = complete
    ? 100
    : Math.max(
        Math.min(99, Math.max(0, Math.round(floorPercent))),
        Math.min(99, Math.max(0, Math.round(rawPercent))),
      );

  const isBuildFlow =
    /build|compil|bundl|clon|source|step \d+\/\d+/i.test(detail) ||
    (serverProgress?.recentLines ?? []).some((l) =>
      /boky-build|STEP \d+\/\d+|bun install|vite/i.test(l),
    );
  const transferLabel: "Download" | "Build" = isBuildFlow
    ? "Build"
    : "Download";

  const milestone: UpdateMilestoneId = phase === "verify" ? "restart" : phase;

  const stalled =
    !complete && !isReconnecting && Boolean(serverProgress?.stalled);

  let headline: string;
  if (complete) {
    headline = reloading ? "Up to date — reloading…" : "Up to date!";
  } else if (stalled) {
    headline = "Update looks stalled";
  } else if (isReconnecting) {
    headline =
      connState === "syncing" ? "Verifying new version" : "Restarting Hub";
  } else if (phase === "check") {
    headline = "Checking release";
  } else if (phase === "snapshot") {
    headline = "Saving snapshot";
  } else if (phase === "transfer") {
    headline = isBuildFlow ? "Building update" : "Downloading update";
  } else if (phase === "verify") {
    headline = "Verifying Hub";
  } else {
    headline = "Restarting Hub";
  }

  return {
    percent,
    phase,
    milestone,
    transferLabel,
    headline,
    detail,
    stalled,
    complete,
    reconnecting: isReconnecting,
    startedAt: serverProgress?.startedAt ?? null,
    updatedAt: serverProgress?.updatedAt ?? null,
    etaSeconds:
      !complete && !stalled && !isReconnecting
        ? (serverProgress?.etaSeconds ?? null)
        : null,
    recentLines: serverProgress?.recentLines ?? [],
  };
}

function CheckMarkIcon({ className = "size-3" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  );
}

function StalledIcon({ className = "size-3.5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M8 2.5 14 13H2L8 2.5Z" />
      <path d="M8 6.5v3" />
      <circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={`size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m6 4 4 4-4 4" />
    </svg>
  );
}

export function UpdateProgressBar({
  display,
  compact = false,
}: {
  display: DisplayUpdateProgress;
  compact?: boolean;
}) {
  const [logOpen, setLogOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const localStartRef = useRef<number>(Date.now());
  const logId = useId();

  // Keep a smooth 1-second elapsed clock while the update is active.
  useEffect(() => {
    if (display.startedAt && display.startedAt > 0) {
      localStartRef.current = display.startedAt;
    }
  }, [display.startedAt]);

  useEffect(() => {
    if (display.complete) return;
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [display.complete]);

  const effectiveStart = display.startedAt ?? localStartRef.current;
  const elapsedMs = Math.max(0, nowMs - effectiveStart);
  const stalledForMs =
    display.stalled && display.updatedAt
      ? Math.max(0, nowMs - display.updatedAt)
      : 0;

  const activeIdx = MILESTONE_ORDER.indexOf(display.milestone);
  const milestones: { id: UpdateMilestoneId; label: string }[] = [
    { id: "check", label: "Check" },
    { id: "snapshot", label: "Snapshot" },
    { id: "transfer", label: display.transferLabel },
    { id: "restart", label: "Restart" },
  ];

  const isMoving = !display.complete && !display.stalled;
  const fillBgClass = display.complete
    ? "bg-ok"
    : display.stalled
      ? "bg-warning"
      : "bg-accent";
  const accentTextClass = display.complete
    ? "text-ok"
    : display.stalled
      ? "text-warning"
      : "text-accent";

  const valueText = `${display.percent}% — ${display.headline}: ${display.detail}`;
  const clipRightPct = Math.max(
    0,
    Math.min(98.5, Number((100 - Math.max(1.5, display.percent)).toFixed(2))),
  );

  return (
    <div
      className={`flex min-w-0 flex-col rounded-card border border-border/90 bg-bg/70 ${
        compact ? "gap-2 p-2.5" : "gap-2.5 p-3.5"
      }`}
    >
      {/* Top telemetry row: live indicator, headline, tabular percentage, elapsed */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-2">
          {display.complete ? (
            <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-ok/15 text-ok">
              <CheckMarkIcon className="size-3" />
            </span>
          ) : display.stalled ? (
            <span className="flex size-4 shrink-0 items-center justify-center text-warning">
              <StalledIcon className="size-3.5" />
            </span>
          ) : (
            <span
              aria-hidden="true"
              className="relative flex size-2.5 shrink-0 items-center justify-center"
            >
              <span className="update-progress-dot-ring update-progress-dot-ring-active absolute inset-0 rounded-full bg-accent/55" />
              <span className="relative size-2 rounded-full bg-accent" />
            </span>
          )}
          <span
            className={`min-w-0 break-words font-semibold text-fg ${
              compact ? "text-xs" : "text-sm"
            }`}
          >
            {display.headline}
          </span>
        </div>

        <div className="flex shrink-0 items-baseline gap-2 tabular-nums">
          <span
            className={`font-semibold ${accentTextClass} ${
              compact ? "text-xs" : "text-sm"
            }`}
          >
            {display.percent}%
          </span>
          <time
            className="text-[11px] text-muted"
            title={`Elapsed time ${formatElapsed(elapsedMs)}`}
          >
            {formatElapsed(elapsedMs)}
          </time>
          {!compact && display.etaSeconds !== null ? (
            <span className="hidden text-[11px] text-muted sm:inline">
              · {formatEta(display.etaSeconds)}
            </span>
          ) : null}
        </div>
      </div>

      {/* Video-game style progress track with GPU-only clip-path fill & sheen sweep */}
      <div
        role="progressbar"
        aria-label="BokyBot update progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={display.percent}
        aria-valuetext={valueText}
        className={`relative w-full overflow-hidden rounded-full border border-border bg-surface-2 ${
          compact ? "h-2.5" : "h-3"
        }`}
      >
        {/* GPU-composited clip-path fill keeps leading cap and sheen angle undistorted */}
        <div
          data-testid="update-progress-fill"
          className={`update-progress-clip relative h-full w-full overflow-hidden rounded-full ${fillBgClass}`}
          style={{
            clipPath: `inset(0 ${clipRightPct}% 0 0 round 9999px)`,
          }}
        >
          {/* Crisp top inner bevel for tactile HUD depth */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-1/2 bg-white/15"
          />
          {/* Animated diagonal sheen sweep while moving */}
          {isMoving ? (
            <div
              aria-hidden="true"
              className="update-progress-sheen update-progress-sheen-active pointer-events-none absolute inset-y-0 w-1/2"
            />
          ) : null}
        </div>

        {/* Subtle segmented milestone notches */}
        {TRACK_NOTCHES.map((pos) => (
          <span
            key={pos}
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-px bg-surface/55"
            style={{ left: `${pos}%` }}
          />
        ))}
      </div>

      {/* Segmented milestone pills (2x2 on narrow/compact widths so labels never clip) */}
      <ol
        aria-label="Update stages"
        className={`grid min-w-0 gap-1 ${
          compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-4"
        }`}
      >
        {milestones.map((step, idx) => {
          const isDone = display.complete || idx < activeIdx;
          const isCurrent = !display.complete && idx === activeIdx;
          return (
            <li
              key={step.id}
              aria-current={isCurrent ? "step" : undefined}
              className={`flex min-w-0 items-center justify-center gap-1 rounded-md border px-1.5 py-1 text-[11px] font-medium leading-tight transition-colors ${
                isDone
                  ? "border-ok/35 bg-ok/10 text-fg"
                  : isCurrent
                    ? display.stalled
                      ? "border-warning/40 bg-warning/10 text-fg"
                      : "border-accent/40 bg-accent/12 text-fg"
                    : "border-transparent bg-surface-2/70 text-muted"
              }`}
            >
              {isDone ? (
                <CheckMarkIcon className="size-2.5 shrink-0 text-ok" />
              ) : isCurrent ? (
                <span
                  aria-hidden="true"
                  className={`size-1.5 shrink-0 rounded-full ${
                    display.stalled ? "bg-warning" : "bg-accent"
                  }`}
                />
              ) : null}
              <span className="truncate">{step.label}</span>
            </li>
          );
        })}
      </ol>

      {/* Live micro-activity subtitle (polite status region) */}
      <p
        role="status"
        aria-live="polite"
        className={`min-w-0 break-words leading-snug ${
          compact ? "text-[11px]" : "text-xs"
        } ${display.stalled ? "text-fg" : "text-muted"}`}
      >
        {display.detail}
      </p>

      {/* Explicit stalled warning: static text inside role="alert" so screen readers announce once */}
      {display.stalled ? (
        <div className="flex items-start gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 text-xs text-fg">
          <StalledIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <div className="min-w-0 leading-snug">
            <p role="alert">
              Update looks stalled. A heavy step may still be finishing, or
              check the host updater logs if this persists.
            </p>
            {stalledForMs >= 1000 ? (
              <p className="mt-0.5 text-[11px] text-muted tabular-nums">
                No new activity for {formatElapsed(stalledForMs)}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Optional collapsible live log drawer */}
      {display.recentLines.length > 0 ? (
        <div className="min-w-0 border-t border-border/70 pt-1.5">
          <button
            type="button"
            aria-expanded={logOpen}
            aria-controls={logId}
            onClick={() => setLogOpen((v) => !v)}
            className="inline-flex min-h-8 items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <ChevronIcon open={logOpen} />
            <span>
              {logOpen ? "Hide live log" : "Show live log"} (
              {display.recentLines.length})
            </span>
          </button>
          {logOpen ? (
            <section
              id={logId}
              aria-label="Live update log"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region requires keyboard focus (WCAG 2.1.1)
              tabIndex={0}
              className="mt-1.5 max-h-36 overflow-y-auto overscroll-contain rounded-md border border-border bg-code-bg p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <pre className="font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-fg">
                {display.recentLines.join("\n")}
              </pre>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
