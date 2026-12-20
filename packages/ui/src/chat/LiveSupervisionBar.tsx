/**
 * Live Tool-Call & Diff Supervision Strip (`packages/ui/src/chat/LiveSupervisionBar.tsx`).
 *
 * Shown during active runs right above the composer (and inside the Desktop Split-Pane
 * Supervision tab), pairing streaming `tool_call` and `tool_result` steps with live elapsed
 * timers, collapsible arguments/results, inline unified file diffs, and 1-click Stop.
 *
 * Pure React text nodes (INV-21: zero `dangerouslySetInnerHTML`, zero `<svg>`/`<img>`).
 */
import type {
  Device,
  Run,
  ToolResultStatus,
  TraceStep,
} from "@bokybot/protocol";
import { useEffect, useMemo, useState } from "react";
import { visible } from "../shared/text.ts";
import {
  DeviceChipView,
  deviceChip,
  formatDuration,
  prettyArgs,
  sortedSteps,
  statusLabel,
} from "./TracePanel.tsx";
import {
  extractToolStepDiffs,
  type ParsedDiffFile,
  UnifiedDiffView,
} from "./UnifiedDiffView.tsx";

export interface PairedToolCall {
  readonly callId: string;
  readonly tool: string;
  readonly risk: string;
  readonly deviceId?: string | undefined;
  readonly args: Readonly<Record<string, unknown>>;
  readonly startedAt: number;
  readonly endedAt?: number | undefined;
  readonly status: "running" | ToolResultStatus;
  readonly output?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly diffs: readonly ParsedDiffFile[];
}

export function pairRunToolCalls(
  steps: readonly TraceStep[],
  runStatus?: Run["status"],
): PairedToolCall[] {
  const ordered = sortedSteps(steps);
  const resultsByCallId = new Map<
    string,
    Extract<TraceStep, { kind: "tool_result" }>
  >();
  for (const step of ordered) {
    if (step.kind === "tool_result") {
      resultsByCallId.set(step.callId, step);
    }
  }

  const fallbackStatus: PairedToolCall["status"] =
    runStatus === "cancelled"
      ? "cancelled"
      : runStatus === "failed"
        ? "error"
        : runStatus === "succeeded"
          ? "ok"
          : "running";

  const paired: PairedToolCall[] = [];
  for (const step of ordered) {
    if (step.kind !== "tool_call") continue;
    const result = resultsByCallId.get(step.callId);
    const endedAt = result?.endedAt ?? result?.startedAt ?? step.endedAt;
    const diffs = extractToolStepDiffs(step.tool, step.args, result?.output, {
      includeWrites: true,
    });
    paired.push({
      callId: step.callId,
      tool: step.tool,
      risk: step.risk,
      deviceId: result?.deviceId ?? step.deviceId,
      args: step.args,
      startedAt: step.startedAt,
      endedAt,
      status: result ? result.status : fallbackStatus,
      output: result?.output,
      errorMessage: result?.error?.message,
      exitCode: result?.exitCode,
      truncated: result?.truncated,
      diffs,
    });
  }
  return paired;
}

export function aggregateRunDiffs(
  calls: readonly PairedToolCall[],
): ParsedDiffFile[] {
  const out: ParsedDiffFile[] = [];
  for (const call of calls) {
    out.push(...call.diffs);
  }
  return out;
}

function formatLiveElapsed(startedAt: number, nowMs: number): string {
  const ms = Math.max(0, nowMs - startedAt);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const sec = Math.floor(ms / 1000);
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

export function ToolSupervisionList({
  calls,
  devices = [],
  nowMs,
}: {
  calls: readonly PairedToolCall[];
  devices?: readonly Device[];
  nowMs: number;
}) {
  if (calls.length === 0) {
    return (
      <p className="py-2 text-xs text-muted">Waiting for first tool call…</p>
    );
  }

  return (
    <ol aria-label="Live tool calls" className="flex flex-col gap-2">
      {calls.map((call) => {
        const duration =
          call.status === "running"
            ? formatLiveElapsed(call.startedAt, nowMs)
            : (formatDuration(call.startedAt, call.endedAt) ?? "done");
        const chip = deviceChip(devices, call.deviceId);
        const argsText = prettyArgs(call.args);

        return (
          <li
            key={call.callId}
            className="rounded-card border border-border bg-bg p-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {call.status === "running" ? (
                  <span aria-hidden="true" className="live-dot" />
                ) : (
                  <span
                    className={`font-mono font-semibold ${
                      call.status === "ok" ? "text-ok" : "text-danger"
                    }`}
                  >
                    {call.status === "ok" ? "✓" : "✕"}
                  </span>
                )}
                <code className="truncate font-mono font-semibold text-fg">
                  {visible(call.tool)}
                </code>
                <DeviceChipView chip={chip} />
              </div>
              <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted">
                <span>
                  {call.status === "running"
                    ? "running"
                    : statusLabel(call.status)}
                </span>
                <span>{duration}</span>
              </div>
            </div>

            {call.errorMessage ? (
              <p className="mt-1.5 text-xs text-danger">
                {visible(call.errorMessage)}
              </p>
            ) : null}

            {call.diffs.length > 0 ? (
              <div className="mt-2">
                <UnifiedDiffView files={call.diffs} />
              </div>
            ) : null}

            <div className="mt-1.5 flex flex-col gap-1">
              {argsText !== "{}" ? (
                <details className="min-w-0">
                  <summary className="cursor-pointer text-[11px] text-muted hover:text-fg">
                    Arguments
                  </summary>
                  <pre className="mt-1 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-surface p-2 font-mono text-[11px] text-fg">
                    {argsText}
                  </pre>
                </details>
              ) : null}
              {call.output !== undefined && call.output !== "" ? (
                <details className="min-w-0">
                  <summary className="cursor-pointer text-[11px] text-muted hover:text-fg">
                    Result ({call.output.split("\n").length} lines
                    {call.exitCode !== undefined
                      ? ` · exit ${call.exitCode}`
                      : ""}
                    )
                  </summary>
                  <pre className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-surface p-2 font-mono text-[11px] text-fg">
                    {call.output}
                  </pre>
                </details>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export interface LiveSupervisionBarProps {
  run: Run;
  steps: readonly TraceStep[];
  devices?: readonly Device[];
  stopping?: boolean | undefined;
  onStopRun?: ((runId: string) => void) | undefined;
  onOpenTrace?: ((runId: string) => void) | undefined;
  onOpenSplitPane?: (() => void) | undefined;
}

export function LiveSupervisionBar({
  run,
  steps,
  devices = [],
  stopping = false,
  onStopRun,
  onOpenTrace,
  onOpenSplitPane,
}: LiveSupervisionBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const calls = useMemo(
    () => pairRunToolCalls(steps, run.status),
    [run.status, steps],
  );
  const diffs = useMemo(() => aggregateRunDiffs(calls), [calls]);
  const runningCall = useMemo(
    () => calls.findLast((c) => c.status === "running"),
    [calls],
  );
  const latestCall = runningCall ?? calls.at(-1);

  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 250);
    return () => clearInterval(id);
  }, []);

  const totalAdditions = diffs.reduce((s, d) => s + d.additions, 0);
  const totalDeletions = diffs.reduce((s, d) => s + d.deletions, 0);
  const runElapsed = formatLiveElapsed(run.startedAt, nowMs);

  const headline = runningCall
    ? `${visible(runningCall.tool)} · ${formatLiveElapsed(runningCall.startedAt, nowMs)}`
    : latestCall
      ? `${visible(latestCall.tool)} (${statusLabel(latestCall.status as ToolResultStatus)})`
      : run.status === "awaiting_approval"
        ? "Waiting for your approval…"
        : "Thinking…";

  return (
    <section
      aria-label="Live run supervision"
      data-testid="live-supervision-bar"
      className="shrink-0 border-t border-border bg-surface-2/75 px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span aria-hidden="true" className="live-dot" />
          <span className="truncate font-mono text-xs font-medium text-fg">
            {headline}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-muted">
            · {runElapsed}
          </span>
          {calls.length > 0 ? (
            <span className="hidden shrink-0 rounded-full border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-muted sm:inline-block">
              {calls.length} {calls.length === 1 ? "tool" : "tools"}
            </span>
          ) : null}
          {diffs.length > 0 ? (
            <span className="hidden shrink-0 items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 font-mono text-[11px] sm:inline-flex">
              <span className="text-ok">+{totalAdditions}</span>
              <span className="text-danger">-{totalDeletions}</span>
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {calls.length > 0 ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="rounded-card border border-border bg-surface px-2.5 py-1 text-xs text-fg hover:bg-bg"
            >
              {expanded ? "Hide tools ▴" : "Inspect tools ▾"}
            </button>
          ) : null}
          {onOpenSplitPane ? (
            <button
              type="button"
              onClick={onOpenSplitPane}
              className="hidden rounded-card border border-border bg-surface px-2.5 py-1 text-xs text-accent hover:bg-bg lg:inline-block"
            >
              Split pane
            </button>
          ) : onOpenTrace ? (
            <button
              type="button"
              onClick={() => onOpenTrace(run.id)}
              className="rounded-card border border-border bg-surface px-2.5 py-1 text-xs text-accent hover:bg-bg"
            >
              Full trace
            </button>
          ) : null}
          {onStopRun ? (
            <button
              type="button"
              disabled={stopping}
              onClick={() => onStopRun(run.id)}
              className="rounded-card border border-danger/50 bg-danger/10 px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/20 disabled:opacity-50"
            >
              {stopping ? "Stopping…" : "■ Stop"}
            </button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div className="mt-2 max-h-72 overflow-y-auto pr-1">
          <ToolSupervisionList calls={calls} devices={devices} nowMs={nowMs} />
        </div>
      ) : null}
    </section>
  );
}
