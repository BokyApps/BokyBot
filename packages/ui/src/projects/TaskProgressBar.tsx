import type {
  Run,
  Task,
  TaskProgressLiveState,
  TaskProgressStep,
} from "@bokybot/protocol";
import { useEffect, useId, useMemo, useState } from "react";
import {
  formatCountdown,
  formatElapsed,
  type ProgressBarTone,
  ProgressBarTrack,
  ProgressLiveDot,
} from "../shared/ProgressBarTrack.tsx";
import { visible } from "../shared/text.ts";
import {
  formatScheduledTime,
  isPendingScheduledTask,
  isQueuedTask,
} from "./task-state.ts";

export interface DisplayTaskProgress {
  mode: "determinate" | "indeterminate";
  percent: number | null;
  completedSteps: number;
  totalSteps: number;
  steps: readonly TaskProgressStep[];
  currentStepLabel: string | null;
  headline: string;
  detail: string;
  liveState: TaskProgressLiveState;
  tone: ProgressBarTone;
  moving: boolean;
  terminal: boolean;
  stalled: boolean;
  startedAt: number;
  updatedAt: number;
  nextCheckinAt: number | null;
  activityCount: number;
}

const TERMINAL_STATES = new Set<TaskProgressLiveState>([
  "completed",
  "not_completed",
  "failed",
  "cancelled",
  "idle",
]);

function toneForState(state: TaskProgressLiveState): ProgressBarTone {
  switch (state) {
    case "running":
      return "accent";
    case "completed":
      return "ok";
    case "waiting_approval":
    case "waiting_person":
    case "stalled":
    case "not_completed":
    case "queued":
      return "warning";
    case "failed":
      return "danger";
    case "waiting_checkin":
    case "scheduled":
    case "cancelled":
    case "idle":
      return "muted";
  }
}

function accentTextForTone(tone: ProgressBarTone): string {
  switch (tone) {
    case "accent":
      return "text-accent";
    case "ok":
      return "text-ok";
    case "warning":
      return "text-warning";
    case "danger":
      return "text-danger";
    case "muted":
      return "text-muted";
  }
}

function headlineForState(
  liveState: TaskProgressLiveState,
  task: Task,
  currentStepLabel: string | null,
): string {
  switch (liveState) {
    case "running":
      return currentStepLabel ?? "Working";
    case "waiting_approval":
      return "Needs your approval";
    case "waiting_person":
      return "Waiting on you";
    case "waiting_checkin":
      return "Waiting for check-in";
    case "queued":
      return task.queuePosition !== undefined
        ? `Queued #${task.queuePosition}`
        : "Queued";
    case "scheduled":
      return "Scheduled";
    case "stalled":
      return "Stalled";
    case "completed":
      return "Completed";
    case "not_completed":
      return "Not completed";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "idle":
      return "Idle";
  }
}

function fallbackLiveState(params: {
  task: Task;
  latestRun?: Run | undefined;
  needsApproval?: boolean | undefined;
  needsPerson?: boolean | undefined;
  now: number;
}): TaskProgressLiveState {
  const { task, latestRun, needsApproval, needsPerson, now } = params;
  const runStatus = latestRun?.status ?? task.lastRunStatus;

  if (task.state === "settled") {
    if (task.outcome === "not_completed") return "not_completed";
    if (runStatus === "failed") return "failed";
    if (runStatus === "cancelled") return "cancelled";
    return "completed";
  }
  if (needsApproval || runStatus === "awaiting_approval") {
    return "waiting_approval";
  }
  if (needsPerson) {
    return "waiting_person";
  }
  if (isQueuedTask(task, latestRun?.status)) {
    return "queued";
  }
  if (runStatus === "running") return "running";
  if (runStatus === "queued") return "queued";
  if (task.checkinAt !== undefined) return "waiting_checkin";
  if (isPendingScheduledTask(task, latestRun?.status)) return "scheduled";
  if (runStatus === "failed") return "failed";
  if (runStatus === "cancelled") return "cancelled";
  if (task.scheduledAt !== undefined && task.scheduledAt > now) {
    return "scheduled";
  }
  return "idle";
}

/**
 * Merges server-provided `task.progress` with real-time client store signals
 * (pending approvals/prompts, active run status, check-in timestamps) and degrades
 * gracefully when an older Hub or fixture omits `task.progress`.
 */
export function deriveDisplayTaskProgress(params: {
  task: Task;
  latestRun?: Run | undefined;
  needsApproval?: boolean | undefined;
  needsPerson?: boolean | undefined;
  now: number;
}): DisplayTaskProgress {
  const { task, latestRun, needsApproval, needsPerson, now } = params;
  const server = task.progress;

  let liveState: TaskProgressLiveState =
    server?.liveState ?? fallbackLiveState(params);

  // Instant client-side responsiveness if a pending approval/prompt or terminal state
  // arrived in the client store slightly ahead of a task.updated event.
  if (task.state === "settled") {
    liveState = fallbackLiveState(params);
  } else if (needsApproval || latestRun?.status === "awaiting_approval") {
    liveState = "waiting_approval";
  } else if (needsPerson && liveState !== "waiting_approval") {
    liveState = "waiting_person";
  } else if (
    server === undefined &&
    latestRun?.status === "running" &&
    liveState !== "stalled"
  ) {
    liveState = "running";
  }

  const stalled =
    liveState === "stalled" ||
    (liveState === "running" && server?.stalled === true);
  const effectiveState: TaskProgressLiveState =
    stalled && liveState === "running" ? "stalled" : liveState;
  const terminal = TERMINAL_STATES.has(effectiveState);
  const steps = server?.steps ?? [];
  const totalSteps = server?.totalSteps ?? steps.length;
  const completedSteps =
    server?.completedSteps ?? steps.filter((s) => s.status === "done").length;

  let mode: "determinate" | "indeterminate";
  let percent: number | null;
  if (effectiveState === "completed") {
    mode = "determinate";
    percent = 100;
  } else if (server?.mode === "determinate" && server.percent !== undefined) {
    mode = "determinate";
    percent = Math.max(0, Math.min(99, server.percent));
  } else if (totalSteps > 0) {
    mode = "determinate";
    percent = Math.max(
      0,
      Math.min(99, Math.round((completedSteps / totalSteps) * 100)),
    );
  } else {
    mode = "indeterminate";
    percent = null;
  }

  const currentStepLabel =
    effectiveState === "completed"
      ? null
      : (server?.currentStepLabel ??
        steps.find((s) => s.status === "in_progress")?.label ??
        null);

  const nextCheckinAt =
    effectiveState === "waiting_checkin"
      ? (server?.nextCheckinAt ?? task.checkinAt ?? null)
      : null;

  const startedAt = server?.startedAt ?? latestRun?.startedAt ?? task.createdAt;
  const updatedAt = server?.updatedAt ?? task.updatedAt;
  const activityCount = server?.activityCount ?? 0;

  const headline = headlineForState(effectiveState, task, currentStepLabel);

  let detail: string;
  if (effectiveState === "waiting_checkin" && nextCheckinAt !== null) {
    const remaining = nextCheckinAt - now;
    detail =
      remaining <= 1000
        ? "Checking in soon…"
        : `Next check-in in ${formatCountdown(remaining)}`;
  } else if (effectiveState === "scheduled" && task.scheduledAt !== undefined) {
    detail = `Starts ${formatScheduledTime(task.scheduledAt, { now, compact: true })}`;
  } else if (effectiveState === "waiting_approval") {
    detail =
      server?.activeDetail && server.liveState === "waiting_approval"
        ? server.activeDetail
        : "Waiting for your approval to continue";
  } else if (effectiveState === "waiting_person") {
    detail =
      server?.activeDetail && server.liveState === "waiting_person"
        ? server.activeDetail
        : "Waiting for your input to continue";
  } else if (effectiveState === "stalled") {
    detail = server?.activeDetail ?? "No recent activity";
  } else if (server?.activeDetail) {
    detail = server.activeDetail;
  } else if (effectiveState === "running") {
    detail = "Working…";
  } else if (effectiveState === "queued") {
    detail =
      task.queuePosition !== undefined
        ? `Queued (#${task.queuePosition}) — waiting for an open slot`
        : "Queued — waiting for an open slot";
  } else if (effectiveState === "completed") {
    detail = "Completed";
  } else if (effectiveState === "not_completed") {
    detail = "Could not be completed";
  } else if (effectiveState === "failed") {
    detail = "Run failed";
  } else if (effectiveState === "cancelled") {
    detail = "Cancelled";
  } else {
    detail = "Idle";
  }

  return {
    mode,
    percent,
    completedSteps,
    totalSteps,
    steps,
    currentStepLabel,
    headline,
    detail,
    liveState: effectiveState,
    tone: toneForState(effectiveState),
    moving: effectiveState === "running" && !stalled,
    terminal,
    stalled,
    startedAt,
    updatedAt,
    nextCheckinAt,
    activityCount,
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

function WarningIcon({ className = "size-3.5" }: { className?: string }) {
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

function ClockIcon({ className = "size-3.5" }: { className?: string }) {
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
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2.1 1.3" />
    </svg>
  );
}

function StopIcon({ className = "size-3.5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 5l6 6M11 5l-6 6" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={`size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-90" : "rtl:rotate-180"}`}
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

function StateLeadingIcon({
  display,
  size = "md",
}: {
  display: DisplayTaskProgress;
  size?: "sm" | "md";
}) {
  const iconSize = size === "sm" ? "size-3" : "size-3.5";
  switch (display.liveState) {
    case "running":
      return <ProgressLiveDot tone="accent" pulsing size={size} />;
    case "completed":
      return (
        <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-ok/15 text-ok">
          <CheckMarkIcon className="size-2.5" />
        </span>
      );
    case "waiting_approval":
    case "waiting_person":
    case "stalled":
    case "not_completed":
      return (
        <span className="flex shrink-0 items-center justify-center text-warning">
          <WarningIcon className={iconSize} />
        </span>
      );
    case "waiting_checkin":
    case "scheduled":
      return (
        <span className="flex shrink-0 items-center justify-center text-muted">
          <ClockIcon className={iconSize} />
        </span>
      );
    case "queued":
      return <ProgressLiveDot tone="warning" pulsing={false} size={size} />;
    case "failed":
      return (
        <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-danger/15 text-danger">
          <StopIcon className="size-2.5" />
        </span>
      );
    case "cancelled":
    case "idle":
      return <ProgressLiveDot tone="muted" pulsing={false} size={size} />;
  }
}

export function TaskProgressBar({
  task,
  latestRun,
  needsApproval = false,
  needsPerson = false,
  variant = "detailed",
  decorative = false,
  clock,
}: {
  task: Task;
  latestRun?: Run | undefined;
  needsApproval?: boolean | undefined;
  needsPerson?: boolean | undefined;
  variant?: "compact" | "detailed";
  /** True when rendered inside a `<button>` (marks track `aria-hidden` to satisfy ARIA 1.2). */
  decorative?: boolean | undefined;
  clock?: (() => number) | undefined;
}) {
  const [stepsOpen, setStepsOpen] = useState(false);
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  const stepsId = useId();
  const nowMs = clock ? clock() : liveNowMs;

  const display = deriveDisplayTaskProgress({
    task,
    latestRun,
    needsApproval,
    needsPerson,
    now: nowMs,
  });

  const needsLiveTick =
    clock === undefined &&
    !display.terminal &&
    display.liveState !== "scheduled" &&
    (variant === "detailed" ||
      display.liveState === "waiting_checkin" ||
      display.mode === "indeterminate");

  useEffect(() => {
    if (!needsLiveTick) return;
    setLiveNowMs(Date.now());
    const id = setInterval(() => {
      setLiveNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [needsLiveTick]);

  const keyedSteps = useMemo(() => {
    const counts = new Map<string, number>();
    return display.steps.map((step) => {
      const n = (counts.get(step.label) ?? 0) + 1;
      counts.set(step.label, n);
      return { key: `${step.label}#${n}`, step };
    });
  }, [display.steps]);
  const elapsedRefTime = display.terminal
    ? Math.max(display.startedAt, task.settledAt ?? display.updatedAt)
    : nowMs;
  const elapsedMs = Math.max(0, elapsedRefTime - display.startedAt);
  const stalledForMs =
    display.stalled && display.updatedAt > 0
      ? Math.max(0, nowMs - display.updatedAt)
      : 0;

  const notches =
    display.mode === "determinate" &&
    display.totalSteps >= 2 &&
    display.totalSteps <= 12
      ? Array.from({ length: display.totalSteps - 1 }, (_, i) =>
          Number((((i + 1) / display.totalSteps) * 100).toFixed(2)),
        )
      : undefined;

  const accentTextClass = accentTextForTone(display.tone);
  const taskName = visible(task.title);
  const visibleHeadline = visible(display.headline);
  const visibleDetail = visible(display.detail);
  const showStepRatio =
    display.totalSteps > 0 &&
    (display.liveState !== "completed" ||
      display.completedSteps === display.totalSteps);
  const summaryPhrase =
    visibleHeadline.toLowerCase() === visibleDetail.toLowerCase()
      ? visibleHeadline
      : `${visibleHeadline}: ${visibleDetail}`;
  const valueText =
    display.mode === "determinate" && display.percent !== null
      ? `${display.percent}%${showStepRatio ? ` (${display.completedSteps} of ${display.totalSteps} steps)` : ""} — ${summaryPhrase}`
      : summaryPhrase;

  const showElapsedTime =
    display.liveState !== "scheduled" &&
    !(display.liveState === "idle" && task.lastRunId === undefined);

  if (variant === "compact") {
    const compactLabel =
      display.liveState === "running" && display.currentStepLabel
        ? visible(display.currentStepLabel)
        : visibleDetail;
    return (
      <div
        data-testid={`task-progress-compact-${task.id}`}
        className="flex w-full min-w-0 flex-col gap-1 pt-0.5"
      >
        <ProgressBarTrack
          mode={display.mode}
          percent={display.percent ?? undefined}
          tone={display.tone}
          moving={display.moving}
          notches={notches}
          size="xs"
          ariaLabel={`Progress for ${taskName}`}
          ariaValueText={valueText}
          decorative={decorative}
          fillTestId={`task-progress-fill-${task.id}`}
        />
        <div className="flex min-w-0 items-center justify-between gap-2 text-[11px] leading-tight">
          <span
            dir="auto"
            className={`min-w-0 flex-1 truncate ${
              display.liveState === "waiting_checkin" ? "tabular-nums " : ""
            }${
              display.stalled ||
              display.liveState === "waiting_approval" ||
              display.liveState === "waiting_person"
                ? accentTextClass
                : "text-muted"
            }`}
            title={compactLabel}
          >
            {compactLabel}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap tabular-nums">
            {display.mode === "determinate" && display.percent !== null ? (
              <>
                {showStepRatio ? (
                  <span className="text-[10px] text-muted">
                    {display.completedSteps}/{display.totalSteps}
                  </span>
                ) : null}
                <span
                  className={`text-[11px] font-semibold ${accentTextClass}`}
                >
                  {display.percent}%
                </span>
              </>
            ) : display.liveState === "waiting_checkin" &&
              display.nextCheckinAt !== null ? null : showElapsedTime ? (
              <span className="text-[10px] text-muted">
                {formatElapsed(elapsedMs)}
              </span>
            ) : null}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="task-progress-detailed"
      className="mt-2 flex min-w-0 flex-col gap-2 rounded-card border border-border/90 bg-bg/70 p-2.5 md:p-3"
    >
      {/* Top telemetry row */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <StateLeadingIcon display={display} />
          <span
            className="min-w-0 truncate text-xs font-semibold text-fg"
            dir="auto"
            title={visibleHeadline}
          >
            {visibleHeadline}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 tabular-nums">
          {display.mode === "determinate" && display.percent !== null ? (
            <>
              {showStepRatio ? (
                <span className="text-[11px] text-muted">
                  {display.completedSteps}/{display.totalSteps}
                </span>
              ) : null}
              <span className={`text-xs font-semibold ${accentTextClass}`}>
                {display.percent}%
              </span>
            </>
          ) : display.activityCount > 0 ? (
            <span className="text-[11px] text-muted">
              {display.activityCount}{" "}
              {display.activityCount === 1 ? "action" : "actions"}
            </span>
          ) : null}
          {showElapsedTime ? (
            <time
              className="text-[11px] text-muted"
              title={`Elapsed time ${formatElapsed(elapsedMs)}`}
            >
              {formatElapsed(elapsedMs)}
            </time>
          ) : null}
        </div>
      </div>

      {/* Video-game HUD progress track */}
      <ProgressBarTrack
        mode={display.mode}
        percent={display.percent ?? undefined}
        tone={display.tone}
        moving={display.moving}
        notches={notches}
        size="sm"
        ariaLabel={`Progress for ${taskName}`}
        ariaValueText={valueText}
        decorative={decorative}
        fillTestId="task-progress-detail-fill"
      />

      {/* Live micro-activity subtitle: avoid firing aria-live every second during check-in countdown */}
      {display.liveState === "waiting_checkin" ? (
        <>
          <span role="status" aria-live="polite" className="sr-only">
            Waiting for scheduled check-in
          </span>
          <p
            dir="auto"
            className="min-w-0 break-words text-xs leading-snug text-muted tabular-nums"
          >
            {visibleDetail}
          </p>
        </>
      ) : (
        <p
          role="status"
          aria-live="polite"
          dir="auto"
          className={`min-w-0 break-words text-xs leading-snug ${
            display.stalled ||
            display.liveState === "waiting_approval" ||
            display.liveState === "waiting_person"
              ? "text-fg"
              : "text-muted"
          }`}
        >
          {visibleDetail}
        </p>
      )}

      {/* Explicit stalled banner: static role="alert" so screen readers announce once */}
      {display.stalled ? (
        <div className="flex items-start gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 text-xs text-fg">
          <WarningIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <div className="min-w-0 leading-snug">
            <p role="alert">
              Task looks stalled — no recent runtime activity detected.
            </p>
            {stalledForMs >= 1000 ? (
              <p className="mt-0.5 text-[11px] text-muted tabular-nums">
                No activity for {formatElapsed(stalledForMs)}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Optional collapsible checklist steps preview */}
      {display.steps.length > 0 ? (
        <div className="min-w-0 border-t border-border/70 pt-1.5">
          <button
            type="button"
            aria-expanded={stepsOpen}
            aria-controls={stepsOpen ? stepsId : undefined}
            onClick={() => setStepsOpen((open) => !open)}
            className="inline-flex min-h-8 items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <ChevronIcon open={stepsOpen} />
            <span className="tabular-nums">
              {stepsOpen ? "Hide steps" : "Show steps"} (
              {display.completedSteps}/{display.totalSteps})
            </span>
          </button>
          {stepsOpen ? (
            <ol
              id={stepsId}
              aria-label="Task steps"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable checklist requires keyboard focus (WCAG 2.1.1)
              tabIndex={0}
              className="mt-1.5 flex max-h-40 flex-col gap-1 overflow-y-auto overscroll-contain rounded-md border border-border bg-surface p-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              {keyedSteps.map(({ key, step }) => {
                const isDone = step.status === "done";
                const isCurrent = step.status === "in_progress";
                return (
                  <li
                    key={key}
                    aria-current={isCurrent ? "step" : undefined}
                    className="flex min-w-0 items-start gap-2 text-xs leading-snug"
                  >
                    {isDone ? (
                      <span
                        aria-hidden="true"
                        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full bg-ok/15 text-ok"
                      >
                        <CheckMarkIcon className="size-2.5" />
                      </span>
                    ) : isCurrent ? (
                      <span
                        aria-hidden="true"
                        className="mt-1 flex shrink-0 items-center justify-center"
                      >
                        <ProgressLiveDot
                          tone={display.stalled ? "warning" : "accent"}
                          pulsing={display.moving}
                          size="sm"
                        />
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className="mt-1 size-2.5 shrink-0 rounded-full border border-border bg-bg"
                      />
                    )}
                    <span className="sr-only">
                      {isDone
                        ? "Completed: "
                        : isCurrent
                          ? "In progress: "
                          : "Pending: "}
                    </span>
                    <span
                      className={`min-w-0 flex-1 break-words ${
                        isDone
                          ? "text-muted line-through decoration-muted/60"
                          : isCurrent
                            ? "font-medium text-fg"
                            : "text-muted"
                      }`}
                      dir="auto"
                    >
                      {visible(step.label)}
                    </span>
                  </li>
                );
              })}
            </ol>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
