/**
 * OB-79: the one card shape Settings > Brains uses (Sarel's reference image, 2026-11-14).
 * A logo, a bold title and its chips are the whole header, and the header is one button, so a
 * keyboard or screen reader user opens the actions with Enter or Space. The panel stays
 * mounted and `hidden`, so `aria-controls` never dangles and its controls are out of the tab
 * order while the card is closed.
 */
import type { ModelPricing } from "@bokybot/protocol";
import { type ReactNode, useEffect, useId, useState } from "react";
import { formatModelOptionLabel, ModelPriceBadge } from "./ModelPricing.tsx";

/**
 * Small chips beside a title: quiet by default, danger for a problem, and
 * green with a shield for the one brain that judges approvals.
 */
export function BrainChip({
  tone = "quiet",
  children,
}: {
  tone?: "quiet" | "ready" | "alert" | "approval" | "computerUse" | "swarm";
  children: ReactNode;
}) {
  const colors = {
    quiet: "border-border text-muted",
    ready: "border-border text-fg",
    alert: "border-danger text-danger",
    approval: "border-ok bg-ok/10 text-ok",
    computerUse: "border-accent bg-accent/10 text-accent",
    swarm: "border-accent/50 bg-accent/10 text-accent",
  } as const;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${colors[tone]}`}
    >
      {tone === "approval" ? <ShieldCheck /> : null}
      {tone === "computerUse" ? <MonitorCursor /> : null}
      {children}
    </span>
  );
}

/** A display with a pointer cursor: the Computer Use chip's mark. */
export function MonitorCursor({ size = 12 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
    >
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
      <path d="m11 8 4 3-2 .5-.5 2-1.5-5.5Z" />
    </svg>
  );
}

/** A shield with a tick: the Approvals chip's mark, drawn so it stays crisp at chip size. */
export function ShieldCheck({ size = 12 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
    >
      <path d="M12 3 4.5 6v5.5c0 4.4 3.1 8.2 7.5 9.5 4.4-1.3 7.5-5.1 7.5-9.5V6L12 3Z" />
      <path d="m8.8 12.2 2.3 2.3 4.3-4.6" />
    </svg>
  );
}

/**
 * The "Use for approvals" switch on a brain card. Pressed means this brain is the Hub's one
 * Approval brain; pressing another card's moves it there. The name stays the same either way,
 * so a screen reader hears one toggle whose pressed state changes.
 */
export function ApprovalToggle({
  active,
  disabled,
  className,
  onToggle,
}: {
  active: boolean;
  disabled: boolean;
  className: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={`${className} inline-flex items-center gap-1.5 ${active ? "border-ok font-medium text-ok" : ""}`}
      disabled={disabled}
      onClick={onToggle}
    >
      {active ? <ShieldCheck size={14} /> : null}
      Use for approvals
    </button>
  );
}

export interface ApprovalModelOption {
  id: string;
  label?: string;
  pricing?: ModelPricing | undefined;
}

const CUSTOM_MODEL_SENTINEL = "__boky_custom_approval_model__";

/**
 * Returns true when an upstream runtime model entry duplicates the picker's built-in
 * `Auto (recommended)` choice (for example Claude Code's `default` / `Default (recommended)`).
 */
export function isRedundantApprovalAutoOption(
  opt: ApprovalModelOption,
): boolean {
  const idLower = opt.id.trim().toLowerCase();
  if (idLower === "default" || idLower === "auto") return true;
  const labelLower = opt.label?.trim().toLowerCase();
  return (
    labelLower === "default (recommended)" ||
    labelLower === "auto (recommended)"
  );
}

/**
 * Clean, mobile-friendly Approval model selector shown inside an active Approval brain card.
 * Defaults to `Auto (recommended)` (`undefined`) and optionally lets the owner enter a custom
 * model ID for harness accounts whose CLI supports aliases or newly released models.
 */
export function ApprovalModelPicker({
  id,
  value,
  options,
  disabled,
  allowCustom = false,
  onSelect,
}: {
  id: string;
  value: string | undefined;
  options: readonly ApprovalModelOption[];
  disabled: boolean;
  allowCustom?: boolean;
  onSelect: (model: string | undefined) => void;
}) {
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState("");
  const visibleOptions = options.filter(
    (opt) => opt.id === value || !isRedundantApprovalAutoOption(opt),
  );
  const known = value ? visibleOptions.some((opt) => opt.id === value) : true;
  const controlClass =
    "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm disabled:opacity-60 sm:min-h-9";

  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-card border border-ok/30 bg-ok/5 p-2.5">
      <label htmlFor={id} className="text-xs font-medium text-fg">
        Approval model
      </label>
      <select
        id={id}
        aria-label="Approval model"
        disabled={disabled}
        value={customOpen ? CUSTOM_MODEL_SENTINEL : (value ?? "")}
        className="min-h-11 w-full min-w-0 max-w-full truncate rounded-card border border-border bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-60 sm:min-h-9"
        onChange={(e) => {
          const next = e.currentTarget.value;
          if (next === CUSTOM_MODEL_SENTINEL) {
            setCustomText(value ?? "");
            setCustomOpen(true);
            return;
          }
          setCustomOpen(false);
          onSelect(next === "" ? undefined : next);
        }}
      >
        <option value="">Auto (recommended)</option>
        {value && !known ? <option value={value}>{value}</option> : null}
        {visibleOptions.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {formatModelOptionLabel(opt.label ?? opt.id, opt.pricing)}
          </option>
        ))}
        {allowCustom ? (
          <option value={CUSTOM_MODEL_SENTINEL}>Custom model ID…</option>
        ) : null}
      </select>
      {!customOpen && value ? (
        <ModelPriceBadge
          pricing={visibleOptions.find((opt) => opt.id === value)?.pricing}
          showLabel
        />
      ) : null}
      {allowCustom && customOpen ? (
        <form
          className="flex min-w-0 flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = customText.trim();
            if (!trimmed) return;
            setCustomOpen(false);
            onSelect(trimmed);
          }}
        >
          <input
            type="text"
            aria-label="Custom approval model ID"
            placeholder="e.g. claude-sonnet-5-6"
            maxLength={128}
            disabled={disabled}
            value={customText}
            onChange={(e) => setCustomText(e.currentTarget.value)}
            className="min-h-11 min-w-0 flex-1 rounded-card border border-border bg-bg px-3 py-1.5 text-sm text-fg placeholder:text-muted disabled:opacity-60 sm:min-h-9"
          />
          <button
            type="submit"
            className={controlClass}
            disabled={disabled || customText.trim() === ""}
          >
            Save
          </button>
          <button
            type="button"
            className={controlClass}
            disabled={disabled}
            onClick={() => setCustomOpen(false)}
          >
            Cancel
          </button>
        </form>
      ) : null}
    </div>
  );
}

/**
 * The "Allow swarm" switch on a brain card. Pressed means background tasks running on this
 * brain may spawn a swarm of workers; the label stays the same either way so a screen reader
 * hears one toggle whose pressed state changes.
 */
export function SwarmToggle({
  active,
  disabled,
  className,
  onToggle,
}: {
  active: boolean;
  disabled: boolean;
  className: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={`${className} inline-flex items-center gap-1.5 ${active ? "border-accent/50 font-medium text-accent" : ""}`}
      disabled={disabled}
      onClick={onToggle}
    >
      Allow swarm
    </button>
  );
}

/**
 * Mobile-friendly per-brain subtask routing guardrail switches.
 * Both toggles default off so bots cannot silently spend quota on bigger/unknown models
 * or switch to another account without explicit approval; same-brain downgrades stay free.
 */
export function SubtaskGuardrailsSection({
  allowSubtaskModels,
  allowOtherBrains,
  disabled,
  onToggleModels,
  onToggleOtherBrains,
}: {
  allowSubtaskModels: boolean;
  allowOtherBrains: boolean;
  disabled: boolean;
  onToggleModels: (next: boolean) => void;
  onToggleOtherBrains: (next: boolean) => void;
}) {
  const baseId = useId();
  const modelsLabelId = `${baseId}-models-label`;
  const modelsDescId = `${baseId}-models-desc`;
  const brainsLabelId = `${baseId}-brains-label`;
  const brainsDescId = `${baseId}-brains-desc`;
  const rowClass =
    "flex min-h-11 w-full items-center justify-between gap-3 rounded-card border border-border bg-surface px-3 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60";
  const pill = (on: boolean) => (
    <span
      aria-hidden="true"
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
        on ? "border-accent bg-accent" : "border-border bg-surface-2"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full bg-surface shadow-sm transition-transform ${
          on ? "translate-x-6" : "translate-x-0.5"
        }`}
      />
    </span>
  );
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2/60 p-2.5">
      <div className="text-xs font-semibold text-fg">Subtask routing</div>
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
        <span className="min-w-0 flex-1 break-words">
          <span
            id={modelsLabelId}
            className="block text-sm font-medium text-fg"
          >
            Can use other models on this brain for subtasks
          </span>
          <span id={modelsDescId} className="mt-0.5 block text-xs text-muted">
            Cheaper or lower-effort downgrades are always free. Upgrades and
            unknown tiers ask first when off.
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
        <span className="min-w-0 flex-1 break-words">
          <span
            id={brainsLabelId}
            className="block text-sm font-medium text-fg"
          >
            Can use other brains for subtasks
          </span>
          <span id={brainsDescId} className="mt-0.5 block text-xs text-muted">
            Off by default so subtasks don&apos;t silently spend another
            account&apos;s quota. Asks approval when off.
          </span>
        </span>
        {pill(allowOtherBrains)}
      </button>
    </div>
  );
}

/**
 * The "Use for computer use" switch on a brain card. Zero gatekeeping: any ready API provider
 * model or any ready harness account can be assigned.
 */
export function ComputerUseToggle({
  active,
  disabled,
  className,
  onToggle,
}: {
  active: boolean;
  disabled: boolean;
  className: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={`${className} inline-flex items-center gap-1.5 ${active ? "border-accent font-medium text-accent" : ""}`}
      disabled={disabled}
      onClick={onToggle}
    >
      {active ? <MonitorCursor size={14} /> : null}
      Use for computer use
    </button>
  );
}

/**
 * Accessible touch/keyboard-friendly helper tooltip explaining the Computer Use brain slot
 * and recommending fast decision/grounding models while emphasizing ANY model works.
 */
export function ComputerUseTooltip({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const tipId = `${id}-cu-tip`;
  return (
    <>
      <button
        type="button"
        aria-label="About the Computer Use brain"
        aria-expanded={open}
        aria-controls={tipId}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) setOpen(false);
        }}
        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-xs font-semibold text-muted hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <span
          aria-hidden="true"
          className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-border"
        >
          ?
        </span>
      </button>
      <div
        id={tipId}
        role="note"
        hidden={!open}
        className="mt-1 w-full min-w-0 basis-full rounded-card border border-border bg-surface p-3 text-xs leading-relaxed text-fg shadow-sm"
      >
        Fast screen grounding &amp; visual checks (~150–400ms) for GUI and
        Desktop tools. Recommended: OpenRouter decision/grounding models (
        <code>~typesafe/jev-latest</code>,{" "}
        <code>~google/gemini-decision-latest</code>, UI-TARS) or fast vision
        models (Gemini Flash / Helium, Haiku). Any vision-capable API, harness,
        or local model works — when unset, each bot uses its own brain.
      </div>
    </>
  );
}

export const botCount = (n: number) => `${n} bot${n === 1 ? "" : "s"}`;

/** The card's chevron; a glyph would render as an empty box on some phones. */
export function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/**
 * One brain card. `logo` is the decorative mark, `title` and `chips` are the header's text,
 * and `children` are the actions its panel reveals.
 */
export function BrainCard({
  id,
  logo,
  title,
  chips,
  defaultOpen = false,
  accent = false,
  children,
}: {
  /** Unique per brain: it names the panel the header controls. */
  id: string;
  logo: ReactNode;
  title: string;
  chips?: ReactNode;
  /** A card that appears with its sign-in already running starts open. */
  defaultOpen?: boolean;
  /** The Approval brain's card: a green edge, so it stands out in the list even closed. */
  accent?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // A sign-in found running after the card first rendered (the scan answered later) opens it;
  // the owner can still close it.
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);
  const panel = `${id}-panel`;
  return (
    <li
      className={`min-w-0 rounded-card border bg-surface ${accent ? "border-ok" : "border-border"}`}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
        className={`flex min-h-11 w-full items-center gap-3 p-3 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          open
            ? "rounded-t-[calc(var(--radius)-1px)]"
            : "rounded-[calc(var(--radius)-1px)]"
        }`}
      >
        {logo}
        <span className="min-w-0 flex-1">
          <span className="block break-words font-semibold">{title}</span>
          {chips ? (
            <span className="mt-1 flex flex-wrap items-center gap-1">
              {chips}
            </span>
          ) : null}
        </span>
        <Chevron open={open} />
      </button>
      <div id={panel} hidden={!open} className="border-t border-border p-3">
        {children}
      </div>
    </li>
  );
}
