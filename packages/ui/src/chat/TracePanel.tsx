/**
 * U-04: the trace of one run, as a sheet (bottom sheet on mobile, side panel from md up).
 *
 * Every string here comes from the model or a node: reasoning, tool arguments, tool output,
 * device names. They are rendered as React text nodes only, never as HTML or markdown, so a
 * `<img onerror>` in a tool's output shows up as the characters it is (AGENTS.md §4).
 *
 * The pure helpers at the top are what the tests pin down; the components only lay them out.
 */
import type { HubClient } from "@bokybot/client";
import type {
  Approval,
  ConversationId,
  Device,
  DeviceKind,
  Run,
  ScreenPreviewClientFrame,
  ToolResultStatus,
  TraceStep,
} from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import {
  hasLiveSession,
  isRunActive,
  LiveView,
  liveFrame,
} from "../devices/LiveView.tsx";
import { approvalOutcome } from "./ApprovalCard.tsx";
import { AttachmentList } from "./AttachmentList.tsx";
import { type BrainSourceProvider, runModelInfo } from "./brain-label.ts";
import { extractToolStepDiffs, UnifiedDiffView } from "./UnifiedDiffView.tsx";

/** A run the panel is showing: its record (may not have arrived yet) and its steps. */
export interface TraceView {
  readonly runId: string;
  readonly run: Run | undefined;
  readonly steps: readonly TraceStep[];
}

// ── Pure helpers (tested directly) ──────────────────────────────────────────────

/** Steps in the order the run produced them. The store already sorts; this keeps the view honest. */
export function sortedSteps(steps: readonly TraceStep[]): TraceStep[] {
  return [...steps].sort((a, b) => a.index - b.index);
}

/** "350 ms", "1.2 s", "2 min 5 s". Empty while the step has not ended. */
export function formatDuration(
  startedAt: number,
  endedAt: number | undefined,
): string | undefined {
  if (endedAt === undefined) return undefined;
  const ms = endedAt - startedAt;
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** Digits with commas every three places. Done by hand so no test depends on the machine's locale. */
export function formatCount(n: number): string {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "1,200 in · 180 out" for the run's total usage, or undefined when the run has none. */
export function formatUsage(run: Run | undefined): string | undefined {
  const usage = run?.usage;
  if (!usage) return undefined;
  return `${formatCount(usage.inputTokens)} in · ${formatCount(usage.outputTokens)} out`;
}

const KIND_ICON: Readonly<Record<DeviceKind, string>> = {
  desktop: "🖥",
  server: "☁",
  mobile: "📱",
};

export interface DeviceChip {
  /** Undefined for a device the panel cannot identify. */
  readonly icon: string | undefined;
  readonly label: string;
}

/**
 * The chip for the device a step ran on. A step with no device is a Hub-side tool and gets no
 * chip. A device id the client does not know gets the plain word "device", never a guess.
 */
export function deviceChip(
  devices: readonly Device[],
  deviceId: string | undefined,
): DeviceChip | undefined {
  if (deviceId === undefined) return undefined;
  const device = devices.find((d) => d.id === deviceId);
  if (!device) return { icon: undefined, label: "device" };
  return { icon: KIND_ICON[device.kind], label: device.name };
}

const STATUS_LABEL: Readonly<Record<ToolResultStatus, string>> = {
  ok: "OK",
  error: "Error",
  timeout: "Timed out",
  cancelled: "Cancelled",
  denied: "Denied",
};

export function statusLabel(status: ToolResultStatus): string {
  return STATUS_LABEL[status];
}

/** Long text starts collapsed. Counted in lines, because that is what a reader scans. */
export function isLong(text: string, lineLimit: number): boolean {
  return text.split("\n").length > lineLimit;
}

/** Pretty-printed JSON for the arguments. Never throws: the args are data from the wire. */
export function prettyArgs(args: Readonly<Record<string, unknown>>): string {
  try {
    return JSON.stringify(args, null, 2) ?? "{}";
  } catch {
    return "(arguments could not be shown)";
  }
}

const KIND_LABEL: Readonly<Record<TraceStep["kind"], string>> = {
  reasoning: "Reasoning",
  tool_call: "Tool call",
  tool_result: "Tool result",
  note: "Note",
};

const LEVEL_LABEL: Readonly<Record<"info" | "warn" | "error", string>> = {
  info: "Info",
  warn: "Warning",
  error: "Error",
};

const OUTPUT_LINE_LIMIT = 20;
const REASONING_LINE_LIMIT = 8;

// ── Components ──────────────────────────────────────────────────────────────────

export function TracePanel({
  trace,
  devices,
  providers,
  onClose,
  onStop,
  stopping = false,
  stopError,
  approvals = [],
  client,
  conversationId,
}: {
  trace: TraceView;
  devices: readonly Device[];
  /** Optional providers list so API brain names appear alongside the answering model. */
  providers?: readonly BrainSourceProvider[] | undefined;
  onClose: () => void;
  /** The run's approvals: a decided one shows its outcome on its call (OB-24). */
  approvals?: readonly Approval[];
  /** Stop the run (U-30). Absent when the trace is read-only, so no Stop is shown. */
  onStop?: ((runId: string) => void) | undefined;
  stopping?: boolean;
  stopError?: string | undefined;
  /** Optional Hub client + conversation id to subscribe to ephemeral live screen preview frames. */
  client?: Pick<HubClient, "watchScreenPreview"> | undefined;
  conversationId?: ConversationId | undefined;
}) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);

  // A sheet takes focus once, when it opens. Re-focusing on every render would pull the focus
  // back whenever a streaming step arrives.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Escape closes it, as a modal should.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const steps = sortedSteps(trace.steps);
  const tokens = formatUsage(trace.run);
  const status = trace.run
    ? `Run ${trace.run.status.replaceAll("_", " ")}`
    : "";
  const summary = [status, tokens ? `${tokens} tokens` : undefined]
    .filter(Boolean)
    .join(" · ");
  const modelInfo = runModelInfo(trace.run, { providers });
  // U-30: a live session only earns the panel while the run can still be stopped; an ended
  // run's frames are ordinary trace images (U-23) below.
  const live = isRunActive(trace.run) && hasLiveSession(steps);
  const frame = live ? liveFrame(steps) : undefined;
  const lastToolDeviceId = steps
    .slice()
    .reverse()
    .find(
      (s): s is Extract<TraceStep, { kind: "tool_call" }> =>
        s.kind === "tool_call" && s.deviceId !== undefined,
    )?.deviceId;
  const activeDeviceId = frame?.deviceId ?? lastToolDeviceId;
  const liveDevice = activeDeviceId
    ? deviceChip(devices, activeDeviceId)?.label
    : undefined;
  const [streamFrame, setStreamFrame] = useState<
    ScreenPreviewClientFrame | undefined
  >();
  useEffect(() => {
    if (!live || !client || !activeDeviceId || !conversationId) {
      setStreamFrame(undefined);
      return;
    }
    let cancelled = false;
    let stop: (() => void) | undefined;
    void client
      .watchScreenPreview({
        deviceId: activeDeviceId,
        conversationId,
        onFrame: (next) => {
          if (!cancelled) setStreamFrame(next);
        },
      })
      .then((sub) => {
        if (cancelled) sub.stop();
        else stop = sub.stop;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      stop?.();
      setStreamFrame(undefined);
    };
  }, [live, client, activeDeviceId, conversationId]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center md:justify-end">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/40"
      />
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="relative flex max-h-[calc(100dvh-2rem)] overflow-y-auto w-full flex-col rounded-t-card border border-border bg-bg md:h-full md:max-h-none md:w-[28rem] md:rounded-none md:border-l"
      >
        <header className="flex items-start gap-3 border-b border-border bg-surface px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-base font-semibold">
              Trace
            </h2>
            <p className="text-sm text-muted">
              {summary || "Run details have not arrived yet."}
            </p>
            {modelInfo ? (
              <p
                data-testid="trace-model-meta"
                className="mt-1 wrap-anywhere text-xs text-muted"
              >
                {modelInfo.summary}
              </p>
            ) : null}
            {modelInfo?.mismatch && modelInfo.mismatchLabel ? (
              <p
                role="status"
                data-testid="trace-model-mismatch"
                className="mt-1.5 inline-flex max-w-full flex-wrap items-center gap-1 rounded-card border border-warning/40 bg-warning/15 px-2 py-1 text-xs font-medium text-warning wrap-anywhere"
              >
                <span aria-hidden="true">⚠</span>
                <span>{modelInfo.mismatchLabel}</span>
              </p>
            ) : null}
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="min-h-11 shrink-0 rounded-card px-3 text-sm text-accent"
          >
            Close
          </button>
        </header>

        <div className="flex-1 overflow-y-auto p-4">
          {live ? (
            <LiveView
              frame={frame}
              streamFrame={streamFrame}
              deviceName={liveDevice}
              stopping={stopping}
              error={stopError}
              onStop={onStop ? () => onStop(trace.runId) : undefined}
            />
          ) : null}
          <TraceStepList
            steps={trace.steps}
            devices={devices}
            approvals={approvals}
          />
        </div>
      </section>
    </div>
  );
}

/**
 * The run's steps, in order, each a card. Exported so the card detail (U-40) renders the
 * same thinking thread and tool calls inside its own sheet, without a second transcript.
 *
 * Steps are sorted chronologically before rendering.
 */
export function TraceStepList({
  steps,
  devices,
  approvals = [],
}: {
  steps: readonly TraceStep[];
  devices: readonly Device[];
  approvals?: readonly Approval[];
}) {
  const ordered = sortedSteps(steps);
  if (ordered.length === 0) {
    return <p className="text-muted">No steps recorded for this run.</p>;
  }
  return (
    <ol aria-label="Trace steps" className="flex flex-col gap-3">
      {ordered.map((step) => (
        <li key={step.id}>
          <StepView
            step={step}
            devices={devices}
            approval={
              step.kind === "tool_call"
                ? approvals.find(
                    (a) => a.callId === step.callId && a.status !== "pending",
                  )
                : undefined
            }
          />
        </li>
      ))}
    </ol>
  );
}

function StepView({
  step,
  devices,
  approval,
}: {
  step: TraceStep;
  devices: readonly Device[];
  approval?: Approval | undefined;
}) {
  const duration = formatDuration(step.startedAt, step.endedAt);
  return (
    <article className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <span className="font-medium text-fg">{KIND_LABEL[step.kind]}</span>
        {duration ? <span>{duration}</span> : null}
      </div>
      <StepBody step={step} devices={devices} />
      {/* OB-24: the decision lives here, not in the chat. */}
      {approval ? (
        <p className="text-xs text-muted">{approvalOutcome(approval)}</p>
      ) : null}
    </article>
  );
}

function StepBody({
  step,
  devices,
}: {
  step: TraceStep;
  devices: readonly Device[];
}) {
  switch (step.kind) {
    case "reasoning":
      return (
        <LongText
          text={step.text}
          lineLimit={REASONING_LINE_LIMIT}
          summary="Show full reasoning"
        />
      );
    case "tool_call": {
      const editDiffs = extractToolStepDiffs(step.tool, step.args, undefined, {
        includeWrites: false,
      });
      return (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <code className="min-w-0 break-all font-mono">{step.tool}</code>
            <DeviceChipView chip={deviceChip(devices, step.deviceId)} />
          </div>
          <p className="text-xs text-muted">Risk: {step.risk}</p>
          {editDiffs.length > 0 ? (
            <UnifiedDiffView
              files={editDiffs}
              collapsible={editDiffs.length > 1}
            />
          ) : null}
          <LongText
            text={prettyArgs(step.args)}
            lineLimit={OUTPUT_LINE_LIMIT}
            summary="Show arguments"
          />
        </>
      );
    }
    case "tool_result": {
      const outputDiffs =
        step.output !== ""
          ? extractToolStepDiffs(undefined, undefined, step.output)
          : [];
      return (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">{statusLabel(step.status)}</span>
            {step.exitCode !== undefined ? (
              <span className="text-muted">exit code {step.exitCode}</span>
            ) : null}
            <DeviceChipView chip={deviceChip(devices, step.deviceId)} />
          </div>
          {step.error ? (
            <p className="text-sm text-danger">{step.error.message}</p>
          ) : null}
          {/* U-23: a tool's images, as typed references the client fetches by id. */}
          <AttachmentList attachments={step.attachments ?? []} />
          {outputDiffs.length > 0 ? (
            <UnifiedDiffView
              files={outputDiffs}
              collapsible={isLong(step.output, OUTPUT_LINE_LIMIT)}
            />
          ) : step.output === "" ? (
            <p className="text-sm text-muted">(no output)</p>
          ) : (
            <LongText
              text={step.output}
              lineLimit={OUTPUT_LINE_LIMIT}
              summary="Show output"
            />
          )}
          {step.truncated ? (
            <p className="text-xs text-muted">
              Output truncated. The full output stays on the Hub.
            </p>
          ) : null}
        </>
      );
    }
    case "note":
      return (
        <p className="text-sm">
          <span className="font-medium">{LEVEL_LABEL[step.level]}:</span>{" "}
          {step.text}
        </p>
      );
  }
}

/** One device chip. Shared with the chat view's reply chips (U-15). */
export function DeviceChipView({ chip }: { chip: DeviceChip | undefined }) {
  if (!chip) return null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1 rounded-card border border-border bg-bg px-2 py-0.5 text-xs">
      {chip.icon ? <span aria-hidden="true">{chip.icon}</span> : null}
      <span className="min-w-0 break-words">{chip.label}</span>
    </span>
  );
}

/**
 * Text as preformatted, plain text. Long text is folded behind a native `<details>`, so it is
 * collapsed by default and needs no state, and it still works without JavaScript.
 */
function LongText({
  text,
  lineLimit,
  summary,
}: {
  text: string;
  lineLimit: number;
  summary: string;
}) {
  const block = (
    <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-card bg-bg p-2 text-xs">
      {text}
    </pre>
  );
  if (!isLong(text, lineLimit)) return block;
  return (
    <details className="min-w-0">
      <summary className="cursor-pointer text-sm text-accent">
        {summary} ({text.split("\n").length} lines)
      </summary>
      <div className="mt-2">{block}</div>
    </details>
  );
}
