/**
 * OB-79: the one card shape Settings > Brains uses (Sarel's reference image, 2026-11-14).
 * A logo, a bold title and its chips are the whole header, and the header is one button, so a
 * keyboard or screen reader user opens the actions with Enter or Space. The panel stays
 * mounted and `hidden`, so `aria-controls` never dangles and its controls are out of the tab
 * order while the card is closed.
 */
import { type ReactNode, useEffect, useState } from "react";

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
    <span className="relative inline-flex items-center">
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
      {open ? (
        <div
          id={tipId}
          role="tooltip"
          className="z-20 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-card border border-border bg-surface p-3 text-xs leading-relaxed text-fg shadow-md"
        >
          Fast screen grounding &amp; visual checks (~150–400ms) for GUI and
          Desktop tools. Recommended: OpenRouter decision/grounding models (
          <code>~typesafe/jev-latest</code>,{" "}
          <code>~google/gemini-decision-latest</code>, UI-TARS) or fast vision
          models (Gemini Flash / Helium, Haiku). Any vision-capable API,
          harness, or local model works — when unset, each bot uses its own
          brain.
        </div>
      ) : null}
    </span>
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
