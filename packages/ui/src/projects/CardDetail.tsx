/**
 * U-40: the card detail — tapping a card on the project board opens its run (the U-04
 * trace: thinking thread and tool calls), the diff, the review notes and the done-when
 * result (PLAN.md §6, TASKS.md U-40).
 *
 * Presentational, like `TracePanel` and `ApprovalCard`: it takes the card, its run and a
 * close handler, so it renders and tests without a Hub. The board opens it (`App.tsx`'s
 * `ProjectsTab`); its controls (answer a "needs you", change tier) are U-41's.
 *
 * Everything here is untrusted text — a card's title, description, done-when line, review
 * notes and diff are model output (INV-21). It becomes a React text child and nothing else;
 * hidden characters are made visible (`visible`), the diff's included, and the diff is shown
 * as plain lines, never as markup.
 *
 * The diff is the contract's own field (P-11's `Card.diff`, H-72/H-75). The done-when
 * result is H-75's, which the contract does not carry yet: until it does it rides beside
 * `Card` here, and the board passes none.
 */
import type { Card, Device, Run } from "@bokybot/protocol";
import type { ReactNode } from "react";
import { useEffect, useId, useRef } from "react";
import {
  formatUsage,
  TraceStepList,
  type TraceView,
} from "../chat/TracePanel.tsx";
import { visible } from "../shared/text.ts";
import { COLUMN_LABEL } from "./projects.ts";

/** H-75's recorded result of the card's review against its done-when line. */
export interface DoneWhenResult {
  readonly passed: boolean;
  /** The reviewer's one-line result, when it gave one. Untrusted text. */
  readonly detail?: string | undefined;
}

/** P-11's `Card` (with its diff) plus H-75's review result, until the contract carries it. */
export type CardDetailView = Card & {
  /** H-75's result, once the card has been reviewed. */
  readonly doneWhenResult?: DoneWhenResult | undefined;
};

// ── Pure helpers (tested directly) ──────────────────────────────────────────────

/** How a diff line is drawn. Hunk headers and file headers are not +/- lines (H-75). */
export type DiffLineKind = "add" | "remove" | "hunk" | "meta" | "context";

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  /** Stable render key: its position and kind. Duplicate lines are common in a diff. */
  readonly key: string;
}

/**
 * A unified diff split into lines, each labelled so the view can tone it. The lines are
 * shown verbatim: nothing in the diff is interpreted, and the caller renders each as text.
 */
export function diffLines(diff: string): DiffLine[] {
  return diff
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line, i) => {
      const kind: DiffLineKind = line.startsWith("@@")
        ? "hunk"
        : line.startsWith("+++") || line.startsWith("---")
          ? "meta"
          : line.startsWith("+")
            ? "add"
            : line.startsWith("-")
              ? "remove"
              : "context";
      return { kind, text: line, key: `${i}:${kind}` };
    });
}

/** The one-line done-when result, or undefined until the card has been reviewed. */
export function doneWhenResultText(
  result: DoneWhenResult | undefined,
): string | undefined {
  if (result === undefined) return undefined;
  return result.passed ? "Passed." : "Not passed.";
}

// ── Component ───────────────────────────────────────────────────────────────────

export interface CardDetailProps {
  card: CardDetailView;
  /** The card's run and steps, when it has run. Absent: the detail says so. */
  trace?: TraceView | undefined;
  devices: readonly Device[];
  onClose: () => void;
}

export function CardDetail({ card, trace, devices, onClose }: CardDetailProps) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<Element | null>(null);
  // Keep the latest handler in a ref so a parent that passes a fresh callback each render
  // does not re-subscribe the document listener.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Remember what had focus before the sheet opened and restore it on close, so keyboard
  // users land back on the card they tapped. Declared before the focus
  // effect below so it captures the opener, not the sheet's own Close button.
  useEffect(() => {
    openerRef.current = document.activeElement;
    return () => {
      const opener = openerRef.current;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const result = doneWhenResultText(card.doneWhenResult);
  const tokens = formatUsage(trace?.run);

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
        className="relative flex max-h-[85dvh] w-full flex-col rounded-t-card border border-border bg-bg md:h-full md:max-h-none md:w-[32rem] md:rounded-none md:border-l"
      >
        <header className="flex items-start gap-3 border-b border-border bg-surface px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="break-words text-base font-semibold">
              {visible(card.title)}
            </h2>
            <p className="mt-0.5 text-sm text-muted">
              {COLUMN_LABEL[card.column]} · {card.tier} tier
            </p>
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
          <div className="flex flex-col gap-5">
            <Section title="Done when">
              <p className="break-words text-sm text-fg" dir="auto">
                {visible(card.doneWhen)}
              </p>
              <p
                className={`mt-1 text-sm ${card.doneWhenResult?.passed ? "text-accent" : "text-muted"}`}
              >
                {result ?? "Not reviewed yet."}
                {card.doneWhenResult?.detail !== undefined
                  ? ` ${visible(card.doneWhenResult.detail)}`
                  : ""}
              </p>
            </Section>

            {card.description !== "" ? (
              <Section title="Description">
                <p
                  className="whitespace-pre-wrap break-words text-sm text-fg"
                  dir="auto"
                >
                  <VisibleLines text={card.description} />
                </p>
              </Section>
            ) : null}

            {card.reviewNotes !== undefined ? (
              <Section title="Review notes">
                <p
                  className="whitespace-pre-wrap break-words text-sm text-fg"
                  dir="auto"
                >
                  <VisibleLines text={card.reviewNotes} />
                </p>
              </Section>
            ) : null}

            <Section title="Diff">
              {card.diff !== undefined && card.diff !== "" ? (
                <DiffView diff={card.diff} />
              ) : (
                <p className="text-sm text-muted">
                  No diff recorded for this card yet.
                </p>
              )}
            </Section>

            <Section title="Run">
              {trace !== undefined ? (
                <>
                  <p className="mb-2 text-xs text-muted">
                    {runSummary(trace.run, tokens)}
                  </p>
                  <TraceStepList steps={trace.steps} devices={devices} />
                </>
              ) : (
                <p className="text-sm text-muted">This card has not run yet.</p>
              )}
            </Section>
          </div>
        </div>
      </section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </section>
  );
}

/**
 * Model text with its line breaks kept: each line goes through `visible` on its own, so a
 * newline is a line break rather than `\u{000a}` while every other hidden character still
 * shows (INV-21). Same per-line pattern as `DiffView`.
 */
function VisibleLines({ text }: { text: string }) {
  return text.split("\n").map((line, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity beyond position
    <span key={i} className="block">
      {line === "" ? " " : visible(line)}
    </span>
  ));
}

/** "Run running · 1,200 in · 180 out tokens", or a plain fallback for a run not yet read. */
function runSummary(run: Run | undefined, tokens: string | undefined): string {
  if (!run) return "Run details have not arrived yet.";
  const status = `Run ${run.status.replaceAll("_", " ")}`;
  return [status, tokens ? `${tokens} tokens` : undefined]
    .filter(Boolean)
    .join(" · ");
}

const DIFF_TONE: Readonly<Record<DiffLineKind, string>> = {
  add: "text-accent",
  remove: "text-danger",
  hunk: "text-muted",
  meta: "text-muted",
  context: "text-fg",
};

/**
 * A Trojan Source change (a bidi override, a zero-width character) must show in the diff the
 * owner approves (INV-21, H-72); tabs stay tabs so indentation still reads.
 */
function visibleKeepingTabs(text: string): string {
  return text.split("\t").map(visible).join("\t");
}

function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-card bg-surface p-2 text-xs">
      {diffLines(diff).map((line) => (
        <span key={line.key} className={`block ${DIFF_TONE[line.kind]}`}>
          {line.text === "" ? " " : visibleKeepingTabs(line.text)}
        </span>
      ))}
    </pre>
  );
}
