import type {
  TaskAgentEntry,
  TaskAgentModelSummary,
  TaskAgentStatus,
  TaskAgentSummary,
  TaskId,
} from "@bokybot/protocol";
import { useId, useState } from "react";
import { ProgressLiveDot } from "../shared/ProgressBarTrack.tsx";
import { visible } from "../shared/text.ts";

function agentStatusLabel(status: TaskAgentStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "queued":
      return "Queued";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Stopped";
  }
}

function agentStatusToneClass(status: TaskAgentStatus): string {
  switch (status) {
    case "running":
      return "text-accent";
    case "queued":
      return "text-warning";
    case "completed":
      return "text-ok";
    case "failed":
      return "text-danger";
    case "cancelled":
      return "text-muted";
  }
}

function agentStatusDotClass(status: TaskAgentStatus): string {
  switch (status) {
    case "running":
      return "bg-accent animate-pulse motion-reduce:animate-none";
    case "queued":
      return "border border-warning bg-warning/25";
    case "completed":
      return "bg-ok";
    case "failed":
      return "bg-danger";
    case "cancelled":
      return "bg-muted";
  }
}

/**
 * Compact count label for task list cards and popovers:
 * - Running swarm/multi-agent: `"2/4 agents"`
 * - Running single subagent: `"1 subagent"`
 * - Completed multi-agent: `"4 agents"`
 * - Completed single subagent: `"1 subagent"`
 */
export function formatTaskAgentsCount(agents: TaskAgentSummary): string {
  if (agents.totalCount === 1) {
    return agents.isSwarm ? "1 agent" : "1 subagent";
  }
  if (agents.activeCount > 0) {
    return `${agents.activeCount}/${agents.totalCount} agents`;
  }
  return `${agents.totalCount} agents`;
}

/** Concise one-line model summary for compact cards (never overflows narrow phones). */
export function formatTaskModelsCompact(
  models: readonly TaskAgentModelSummary[],
): string | undefined {
  const first = models[0];
  if (!first) return undefined;
  const firstName = visible(first.model);
  if (models.length === 1) return firstName;
  return `${firstName} +${models.length - 1}`;
}

/** Full plain-text tooltip describing agent counts and grouped models. */
export function formatTaskAgentsTooltip(agents: TaskAgentSummary): string {
  const kindLabel = agents.isSwarm ? "Swarm" : "Subagent";
  const countPart =
    agents.activeCount > 0
      ? `${agents.activeCount} of ${agents.totalCount} active`
      : `${agents.totalCount} ${agents.totalCount === 1 ? "agent" : "agents"}`;
  if (agents.models.length === 0) {
    return `${kindLabel}: ${countPart}`;
  }
  const modelsPart = agents.models
    .map((m) =>
      m.totalCount > 1
        ? `${m.totalCount}× ${visible(m.model)}`
        : visible(m.model),
    )
    .join(", ");
  return `${kindLabel}: ${countPart} · ${modelsPart}`;
}

export interface TaskAgentsBadgeProps {
  readonly agents: TaskAgentSummary | undefined;
  readonly taskId?: TaskId | undefined;
  readonly showModels?: boolean | undefined;
  readonly compact?: boolean | undefined;
}

/**
 * Pure HTML/CSS (zero `<svg>`) compact indicator for task list cards and in-chat task popovers.
 * Renders nothing for ordinary single-agent tasks (`agents` absent or empty).
 */
export function TaskAgentsBadge({
  agents,
  taskId,
  showModels = false,
  compact = false,
}: TaskAgentsBadgeProps) {
  if (!agents || agents.totalCount <= 0) return null;

  const isRunning = agents.activeCount > 0;
  const countLabel = formatTaskAgentsCount(agents);
  const modelSummary = showModels
    ? formatTaskModelsCompact(agents.models)
    : undefined;
  const tooltip = formatTaskAgentsTooltip(agents);

  return (
    <span
      data-testid={taskId ? `task-agents-badge-${taskId}` : "task-agents-badge"}
      title={tooltip}
      className={`inline-flex max-w-full min-w-0 shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${
        isRunning ? "bg-accent/15 text-accent" : "bg-surface-2 text-muted"
      }`}
    >
      {isRunning ? (
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-accent animate-pulse motion-reduce:animate-none"
        />
      ) : null}
      <span className="shrink-0 whitespace-nowrap tabular-nums">
        {countLabel}
      </span>
      {modelSummary ? (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-60">
            ·
          </span>
          <span
            className={`min-w-0 truncate ${
              compact ? "max-w-[7.5rem]" : "max-w-[9.5rem]"
            }`}
          >
            {modelSummary}
          </span>
        </>
      ) : null}
    </span>
  );
}

export interface TaskAgentsPanelProps {
  readonly agents: TaskAgentSummary | undefined;
  readonly onSelectTask?: ((taskId: TaskId) => void) | undefined;
  readonly defaultExpanded?: boolean | undefined;
}

/**
 * Responsive swarm/subagent summary card inside the task detail view.
 * Shows live active/total counts, grouped model pills, and an expandable per-agent list.
 * Renders nothing on ordinary single-agent tasks (`agents` absent or empty).
 */
export function TaskAgentsPanel({
  agents,
  onSelectTask,
  defaultExpanded = false,
}: TaskAgentsPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const listId = useId();

  if (!agents || agents.totalCount <= 0) return null;

  const isRunning = agents.activeCount > 0;
  const hasFailed = agents.agents.some((a) => a.status === "failed");
  const titleLabel = agents.isSwarm ? "Swarm" : "Subagent";
  const countLabel = isRunning
    ? agents.totalCount > 1
      ? `${agents.activeCount}/${agents.totalCount} active`
      : "1 active"
    : `${agents.totalCount} ${agents.totalCount === 1 ? "agent" : "agents"}`;
  const countAria = isRunning
    ? `${agents.activeCount} of ${agents.totalCount} ${agents.totalCount === 1 ? "agent" : "agents"} active`
    : `${agents.totalCount} ${agents.totalCount === 1 ? "agent" : "agents"} total`;

  const dotTone = isRunning ? "accent" : hasFailed ? "warning" : "ok";

  const renderAgentRow = (agent: TaskAgentEntry) => {
    const statusText = agentStatusLabel(agent.status);
    const agentName = visible(agent.name);
    const agentRole = agent.role ? visible(agent.role) : undefined;
    const agentModel = agent.model ? visible(agent.model) : undefined;
    const modelTooltip = agentModel
      ? agent.inheritedModel
        ? `${agentModel} (inherited from task)`
        : agent.modelId && agent.modelId !== agentModel
          ? `${agentModel} (${agent.modelId})`
          : agentModel
      : undefined;

    return (
      <li
        key={agent.id}
        data-testid={`task-agent-row-${agent.id}`}
        className="flex min-w-0 flex-col gap-1 rounded-md border border-border/60 bg-surface px-2 py-1.5 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-2"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${agentStatusDotClass(agent.status)}`}
          />
          <span className="sr-only">{statusText}: </span>
          {agent.taskId && onSelectTask ? (
            <button
              type="button"
              onClick={() => onSelectTask(agent.taskId as TaskId)}
              className="min-h-0 min-w-0 truncate text-left leading-4 font-medium text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              dir="auto"
              title={`Open subtask: ${agentName}`}
            >
              {agentName}
            </button>
          ) : (
            <span
              className="min-w-0 truncate font-medium text-fg"
              dir="auto"
              title={agentName}
            >
              {agentName}
            </span>
          )}
          {agentRole ? (
            <span
              className="max-w-[7rem] shrink-0 truncate text-[11px] text-muted"
              title={agentRole}
            >
              · {agentRole}
            </span>
          ) : null}
        </div>
        <div className="flex max-w-full min-w-0 shrink-0 items-center gap-1.5 pl-3.5 sm:pl-0">
          <span
            className={`shrink-0 whitespace-nowrap text-[10px] font-medium ${agentStatusToneClass(agent.status)}`}
          >
            {statusText}
          </span>
          {agentModel ? (
            <span
              title={modelTooltip}
              className="max-w-[11rem] min-w-0 truncate rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted"
            >
              {agentModel}
            </span>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <section
      aria-label="Swarm and subagent details"
      data-testid="task-agents-panel"
      className="mt-2 flex min-w-0 flex-col gap-2 rounded-card border border-border bg-bg/70 px-3 py-2 text-xs"
    >
      {/* Top row: Swarm/Subagent count + expand toggle */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProgressLiveDot tone={dotTone} pulsing={isRunning} size="sm" />
          <span className="shrink-0 font-semibold text-fg">{titleLabel}</span>
          <span
            title={countAria}
            data-testid="task-agents-count"
            className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 tabular-nums ${
              isRunning ? "bg-accent/15 text-accent" : "bg-surface-2 text-muted"
            }`}
          >
            {countLabel}
          </span>
        </div>

        {agents.agents.length > 0 ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? listId : undefined}
            onClick={() => setExpanded((open) => !open)}
            className="inline-flex min-h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span aria-hidden="true" className="text-[10px]">
              {expanded ? "▾" : "▸"}
            </span>
            <span className="tabular-nums">
              {expanded
                ? "Hide agents"
                : `Show agents (${agents.agents.length})`}
            </span>
          </button>
        ) : null}
      </div>

      {/* Grouped models summary strip */}
      {agents.models.length > 0 ? (
        <ul
          aria-label="Models used by agents"
          data-testid="task-agents-models"
          className="flex min-w-0 flex-wrap items-center gap-1.5"
        >
          {agents.models.map((m) => {
            const label = visible(m.model);
            const activePart =
              m.activeCount > 0 && m.activeCount < m.totalCount
                ? ` (${m.activeCount} active)`
                : "";
            const title =
              m.modelId && m.modelId !== label
                ? `${m.totalCount}× ${label} (${m.modelId})${activePart}`
                : `${m.totalCount}× ${label}${activePart}`;
            return (
              <li
                key={m.model}
                title={title}
                className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-border/80 bg-surface px-2 py-0.5 text-[11px] leading-4 text-fg"
              >
                {m.activeCount > 0 ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-accent animate-pulse motion-reduce:animate-none"
                  />
                ) : null}
                {m.totalCount > 1 ? (
                  <span className="shrink-0 font-semibold tabular-nums text-accent">
                    {m.totalCount}×
                  </span>
                ) : null}
                <span className="min-w-0 truncate">{label}</span>
                {m.activeCount > 0 && m.activeCount < m.totalCount ? (
                  <span className="shrink-0 whitespace-nowrap text-[10px] text-muted tabular-nums">
                    ({m.activeCount} active)
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {/* Expandable per-agent breakdown */}
      {expanded && agents.agents.length > 0 ? (
        <ul
          id={listId}
          aria-label="Task agents"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable agent list requires keyboard focus (WCAG 2.1.1)
          tabIndex={0}
          className="flex max-h-48 flex-col gap-1 overflow-y-auto overscroll-contain border-t border-border/70 pt-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {agents.agents.map(renderAgentRow)}
        </ul>
      ) : null}
    </section>
  );
}
