import { useId } from "react";

export interface BotSubtaskRoutingSectionProps {
  allowSubtaskModels: boolean;
  allowOtherBrains: boolean;
  disabled: boolean;
  onToggleModels: (next: boolean) => void;
  onToggleOtherBrains: (next: boolean) => void;
}

/**
 * Per-bot background task routing guardrail switches rendered inside Bot Settings
 * alongside Brain and Backup brain. Both default off so subtasks never silently spend
 * quota on bigger/unknown models or switch to another brain without approval.
 */
export function BotSubtaskRoutingSection({
  allowSubtaskModels,
  allowOtherBrains,
  disabled,
  onToggleModels,
  onToggleOtherBrains,
}: BotSubtaskRoutingSectionProps) {
  const baseId = useId();
  const modelsLabelId = `${baseId}-models-label`;
  const modelsDescId = `${baseId}-models-desc`;
  const brainsLabelId = `${baseId}-brains-label`;
  const brainsDescId = `${baseId}-brains-desc`;

  const rowClass =
    "flex min-h-11 w-full items-center justify-between gap-3 rounded-card border border-border bg-surface px-3 py-2 text-start transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60 motion-reduce:transition-none";

  const pill = (on: boolean) => (
    <span
      aria-hidden="true"
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors motion-reduce:transition-none ${
        on ? "border-accent bg-accent" : "border-border bg-surface-2"
      }`}
    >
      <span
        className={`inline-block size-4 rounded-full bg-surface shadow-sm transition-transform motion-reduce:transition-none ${
          on
            ? "translate-x-6 rtl:-translate-x-6"
            : "translate-x-0.5 rtl:-translate-x-0.5"
        }`}
      />
    </span>
  );

  return (
    <fieldset
      aria-label="Background task routing"
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2/60 p-2.5"
    >
      <legend className="px-1 text-xs font-semibold text-fg">
        Background task routing
      </legend>
      <button
        type="button"
        role="switch"
        aria-checked={allowSubtaskModels}
        aria-labelledby={modelsLabelId}
        aria-describedby={modelsDescId}
        disabled={disabled}
        onClick={() => onToggleModels(!allowSubtaskModels)}
        className={rowClass}
      >
        <span className="min-w-0 flex-1 wrap-anywhere">
          <span
            id={modelsLabelId}
            className="block text-sm font-medium text-fg"
          >
            Allow subtask models
          </span>
          <span id={modelsDescId} className="mt-0.5 block text-xs text-muted">
            Can pick other models on its brain for background tasks. Cheaper
            downgrades stay free; bigger or unknown tiers ask first when off.
          </span>
        </span>
        {pill(allowSubtaskModels)}
      </button>
      <button
        type="button"
        role="switch"
        aria-checked={allowOtherBrains}
        aria-labelledby={brainsLabelId}
        aria-describedby={brainsDescId}
        disabled={disabled}
        onClick={() => onToggleOtherBrains(!allowOtherBrains)}
        className={rowClass}
      >
        <span className="min-w-0 flex-1 wrap-anywhere">
          <span
            id={brainsLabelId}
            className="block text-sm font-medium text-fg"
          >
            Allow other brains
          </span>
          <span id={brainsDescId} className="mt-0.5 block text-xs text-muted">
            Can use other accessible brains for background tasks. Only reaches
            brains you have access to; asks first when off.
          </span>
        </span>
        {pill(allowOtherBrains)}
      </button>
    </fieldset>
  );
}
