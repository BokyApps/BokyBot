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
 *
 * Bot-collaborative Kanban: given `actions`, opening the detail reads the full card
 * (`card.get`: the `output` and `diff` the board leaves out) and its persisted notes
 * (`card.notes`). It shows the deliverable (plain text, with a copy button and its digest and
 * review state), the run's subagents (from its trace), the planner/lead/orchestrator/reviewer/
 * owner notes, and the owner's controls: assign or pin a bot, park or unpark, accept a
 * deliverable, edit and delete a never-started card. Each is offered only when the Hub would
 * take it; the Hub decides for real.
 */
import type { HubClient, SubagentActivity } from "@bokybot/client";
import {
  type Bot,
  type BotId,
  CARD_ANSWER_MAX,
  CARD_TEXT_MAX,
  type Card,
  type CardNote,
  CardTag,
  type Device,
  LIMITS,
  type Run,
} from "@bokybot/protocol";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import {
  formatUsage,
  TraceStepList,
  type TraceView,
} from "../chat/TracePanel.tsx";
import { visible } from "../shared/text.ts";
import {
  botById,
  canAccept,
  canAssign,
  canDelete,
  canEdit,
  canMove,
  clip,
  eligibleBots,
  NOTE_AUTHOR_LABEL,
  notesNewestFirst,
} from "./bot-board.ts";
import { botHint } from "./CreateProjectDialog.tsx";
import { COLUMN_LABEL, CONTROL_FAILED } from "./projects.ts";

/** The calls the detail's owner controls make (the real `HubClient` in the app). */
export type CardDetailActions = Pick<
  HubClient,
  | "cardGet"
  | "cardNotes"
  | "cardAssignBot"
  | "cardMove"
  | "cardAccept"
  | "cardUpdate"
  | "cardDelete"
> &
  Partial<Pick<HubClient, "cardComment" | "cardAnswer">>;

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
  /** The owner's bots, for names and the assign control. */
  bots?: readonly Bot[] | undefined;
  /** The project's cards, so Delete is refused for a card others depend on. */
  cards?: readonly Card[] | undefined;
  /** This card's notes from the store (live `card.note` events and hydrated pages). */
  notes?: readonly CardNote[] | undefined;
  /** This card's run's subagents, derived from its trace. */
  subagents?: readonly SubagentActivity[] | undefined;
  /** The owner's controls and hydration. Absent: a read-only detail. */
  actions?: CardDetailActions | undefined;
}

export function CardDetail({
  card: given,
  trace,
  devices,
  onClose,
  bots = [],
  cards = [],
  notes = [],
  subagents = [],
  actions,
}: CardDetailProps) {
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

  // `card.get`'s full card (with `output` and `diff`), kept while it is as new as the board's.
  const [full, setFull] = useState<Card | undefined>(undefined);
  const [fetchedNotes, setFetchedNotes] = useState<readonly CardNote[]>([]);
  const actionsRef = useRef(actions);
  useEffect(() => {
    actionsRef.current = actions;
  }, [actions]);
  useEffect(() => {
    const a = actionsRef.current;
    if (!a) return;
    void given.updatedAt;
    let live = true;
    a.cardGet(given.id).then(
      (r) => {
        if (live) setFull(r.card);
      },
      () => undefined,
    );
    a.cardNotes({ projectId: given.projectId, cardId: given.id }).then(
      (r) => {
        if (live) setFetchedNotes(r.notes);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [given.id, given.projectId, given.updatedAt]);
  const card: CardDetailView =
    full !== undefined &&
    full.id === given.id &&
    full.updatedAt >= given.updatedAt
      ? { ...given, ...full }
      : given;
  const allNotes = mergeNotes(notes, fetchedNotes, card.id);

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
            <BotLine card={card} bots={bots} />

            {actions ? (
              <OwnerControls
                card={card}
                cards={cards}
                bots={bots}
                run={trace?.run}
                actions={actions}
                onDeleted={onClose}
              />
            ) : null}

            {card.output !== undefined ||
            (card.outputPreview !== undefined && card.outputPreview !== "") ? (
              <Section title="Deliverable">
                <DeliverableView card={card} />
              </Section>
            ) : null}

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

            <details className="rounded-card border border-border bg-surface p-2 text-sm">
              <summary className="cursor-pointer font-medium">
                Technical diff
              </summary>
              <div className="mt-2">
                {card.diff !== undefined && card.diff !== "" ? (
                  <DiffView diff={card.diff} />
                ) : (
                  <p className="text-sm text-muted">
                    No diff recorded for this card yet.
                  </p>
                )}
              </div>
            </details>

            {subagents.length > 0 ? (
              <Section title="Subagents">
                <SubagentList subagents={subagents} />
              </Section>
            ) : null}

            {allNotes.length > 0 ? (
              <Section title="Activity">
                <NoteList notes={allNotes} bots={bots} />
              </Section>
            ) : null}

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

// ── Bot-collaborative Kanban pieces ─────────────────────────────────────────────

const ctrl =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const btn =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const btnPrimary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const btnDanger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";
const pill = "rounded-card bg-surface-2 px-2 py-0.5 text-xs";

/** One card's notes from the store and a fetched page, by id, newest first. */
export function mergeNotes(
  live: readonly CardNote[],
  fetched: readonly CardNote[],
  cardId: string,
): CardNote[] {
  const byId = new Map<string, CardNote>();
  for (const n of [...fetched, ...live]) {
    if (n.cardId === cardId) byId.set(n.id, n);
  }
  return notesNewestFirst([...byId.values()]);
}

/** Tags as typed ("research, writing"), kept only when each is a valid slug. */
export function parseTags(text: string): string[] | undefined {
  const tags = text
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t !== "");
  if (tags.length > 16) return undefined;
  for (const t of tags) if (!CardTag.safeParse(t).success) return undefined;
  return [...new Set(tags)];
}

/** Who works the card, who pinned it, who suggested it and who reviews it. */
function BotLine({ card, bots }: { card: Card; bots: readonly Bot[] }) {
  const named = (id: BotId | undefined) =>
    id === undefined ? undefined : (botById(bots, id)?.name ?? "A bot");
  const rows: [string, string | undefined][] = [
    ["Worker", named(card.assigneeBotId)],
    ["Pinned", named(card.pinnedBotId)],
    ["Suggested", named(card.preferredBotId)],
    ["Author", named(card.authorBotId)],
    ["Reviewer", named(card.reviewerBotId)],
  ];
  const shown = rows.filter((r): r is [string, string] => r[1] !== undefined);
  return (
    <div className="flex flex-wrap gap-2 text-xs">
      {shown.length === 0 ? (
        <span className={pill}>Unassigned</span>
      ) : (
        shown.map(([label, name]) => (
          <span key={label} className={pill}>
            {label}: {name}
          </span>
        ))
      )}
      {card.parked === true ? <span className={pill}>Parked</span> : null}
      {card.held === true ? (
        <span className={pill}>Waiting for plan approval</span>
      ) : null}
      {card.tags.map((tag) => (
        <span key={tag} className="rounded-card border border-border px-1.5">
          {tag}
        </span>
      ))}
    </div>
  );
}

/** The deliverable as plain text, with its digest and review state and a copy button. */
function DeliverableView({ card }: { card: Card }) {
  const [copied, setCopied] = useState<string | undefined>(undefined);
  const text = card.output ?? card.outputPreview ?? "";
  const reviewed =
    card.boardReview !== undefined &&
    card.outputDigest !== undefined &&
    card.boardReview.digest === card.outputDigest;
  const staleReview = card.boardReview !== undefined && !reviewed;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {reviewed ? (
          <span className={pill}>Reviewed: matches this deliverable</span>
        ) : staleReview ? (
          <span className={`${pill} text-danger`}>
            Review was for an earlier deliverable
          </span>
        ) : (
          <span className={pill}>Not reviewed yet</span>
        )}
        {card.output === undefined ? (
          <span className={pill}>Preview only</span>
        ) : null}
        <button
          type="button"
          className="min-h-9 rounded-card border border-border px-2 text-xs"
          onClick={() => {
            navigator.clipboard.writeText(text).then(
              () => setCopied("Copied."),
              () => setCopied("Couldn't copy."),
            );
          }}
        >
          Copy
        </button>
        {copied ? <span className="text-muted">{copied}</span> : null}
      </div>
      <section aria-label="Deliverable">
        <pre
          className="max-h-96 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-card bg-surface p-2 font-mono text-xs"
          dir="auto"
        >
          {text.split("\n").map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity beyond position
            <span key={i} className="block">
              {line === "" ? " " : visibleKeepingTabs(line)}
            </span>
          ))}
        </pre>
      </section>
    </div>
  );
}

const SUBAGENT_STATUS: Readonly<Record<SubagentActivity["status"], string>> = {
  running: "working",
  ok: "done",
  error: "failed",
  cancelled: "cancelled",
  timeout: "timed out",
  denied: "denied",
};

function SubagentList({
  subagents,
}: {
  subagents: readonly SubagentActivity[];
}) {
  return (
    <ul className="flex flex-col gap-2">
      {subagents.map((s) => (
        <li
          key={s.callId}
          className="flex min-w-0 flex-col gap-1 rounded-card border border-border p-2 text-sm"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 wrap-anywhere font-medium" dir="auto">
              {visible(clip(s.label ?? s.task, 120))}
            </span>
            <span className={pill}>{SUBAGENT_STATUS[s.status]}</span>
          </span>
          {s.label !== undefined && s.task !== "" ? (
            <span
              className="min-w-0 wrap-anywhere text-xs text-muted"
              dir="auto"
            >
              {visible(clip(s.task, 240))}
            </span>
          ) : null}
          {s.output !== undefined && s.output !== "" ? (
            <span className="min-w-0 wrap-anywhere text-xs" dir="auto">
              {visible(clip(s.output.replace(/\s+/g, " "), 240))}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function NoteList({
  notes,
  bots,
}: {
  notes: readonly CardNote[];
  bots: readonly Bot[];
}) {
  return (
    <ul className="flex flex-col gap-2">
      {notes.map((note) => {
        const bot =
          note.botId !== undefined ? botById(bots, note.botId) : undefined;
        return (
          <li key={note.id} className="flex min-w-0 flex-col gap-0.5 text-sm">
            <span className="flex flex-wrap items-center gap-2 text-xs text-muted">
              <span className={pill}>{NOTE_AUTHOR_LABEL[note.author]}</span>
              {note.botId !== undefined ? (
                <span>{bot?.name ?? "A bot"}</span>
              ) : null}
              <time dateTime={new Date(note.createdAt).toISOString()}>
                {new Date(note.createdAt).toLocaleString()}
              </time>
            </span>
            <span className="min-w-0 wrap-anywhere" dir="auto">
              {visible(note.text)}
            </span>
            {note.reason !== "" ? (
              <span
                className="min-w-0 wrap-anywhere text-xs text-muted"
                dir="auto"
              >
                Because: {visible(note.reason)}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** The owner's controls, each offered only when the Hub would take it. */
function OwnerControls({
  card,
  cards,
  bots,
  run,
  actions,
  onDeleted,
}: {
  card: Card;
  cards: readonly Card[];
  bots: readonly Bot[];
  run: Run | undefined;
  actions: CardDetailActions;
  onDeleted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [assignTo, setAssignTo] = useState<string>(card.pinnedBotId ?? "");
  const [pin, setPin] = useState(true);
  const [acceptNotes, setAcceptNotes] = useState("");
  const [revisionText, setRevisionText] = useState("");
  const [commentText, setCommentText] = useState("");
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [title, setTitle] = useState(card.title);
  const [description, setDescription] = useState(card.description);
  const [doneWhen, setDoneWhen] = useState(card.doneWhen);
  const [tags, setTags] = useState(card.tags.join(", "));

  const act = async (call: () => Promise<unknown>, after?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await call();
      after?.();
    } catch {
      setError(CONTROL_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const assignable = canAssign(card, run);
  const park = canMove(card, "blocked", run);
  const unpark = canMove(card, "ready", run);
  const accept = canAccept(card, run);
  const editable = canEdit(card, run);
  const deletable = canDelete(card, cards, run);
  const commentable =
    actions.cardComment !== undefined && card.column !== "complete";
  const workers = eligibleBots(bots);
  const parsedTags = parseTags(tags);

  if (
    !assignable &&
    !park &&
    !unpark &&
    !accept &&
    !editable &&
    !deletable &&
    !commentable
  ) {
    return null;
  }

  const saveEdit = () => {
    if (parsedTags === undefined) return;
    const t = title.replace(/\s+/g, " ").trim();
    const w = doneWhen.replace(/\s+/g, " ").trim();
    const sameTags =
      parsedTags.length === card.tags.length &&
      parsedTags.every((x, i) => x === card.tags[i]);
    void act(
      () =>
        actions.cardUpdate({
          cardId: card.id,
          ...(t !== card.title && t !== "" ? { title: t } : {}),
          ...(description !== card.description ? { description } : {}),
          ...(w !== card.doneWhen && w !== "" ? { doneWhen: w } : {}),
          ...(sameTags ? {} : { tags: parsedTags }),
        }),
      () => setEditing(false),
    );
  };

  return (
    <Section title="Your controls">
      <div className="flex flex-col gap-3 rounded-card border border-border bg-surface p-3">
        {assignable ? (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Worker Bot</span>
              <select
                className={ctrl}
                value={assignTo}
                disabled={busy}
                onChange={(e) => setAssignTo(e.target.value)}
              >
                <option value="">Auto-match best bot</option>
                {workers.map((b) => {
                  const hint = botHint(b);
                  return (
                    <option key={b.id} value={b.id}>
                      {visible(hint === "" ? b.name : `${b.name} — ${hint}`)}
                    </option>
                  );
                })}
              </select>
            </label>
            {assignTo !== "" ? (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={pin}
                  disabled={busy}
                  onChange={(e) => setPin(e.target.checked)}
                />
                Pin: keep this bot on the card
              </label>
            ) : null}
            <button
              type="button"
              className={`${btn} self-start`}
              disabled={busy}
              onClick={() =>
                void act(() =>
                  actions.cardAssignBot(
                    assignTo === ""
                      ? { cardId: card.id, botId: null }
                      : { cardId: card.id, botId: assignTo as BotId, pin },
                  ),
                )
              }
            >
              {assignTo === "" ? "Auto-match" : "Assign"}
            </button>
          </div>
        ) : null}

        {park || unpark ? (
          <button
            type="button"
            className={`${btn} self-start`}
            disabled={busy}
            onClick={() =>
              void act(() =>
                actions.cardMove(card.id, park ? "blocked" : "ready"),
              )
            }
          >
            {park ? "Park in Blocked" : "Unpark to Ready"}
          </button>
        ) : null}

        {accept ? (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Notes (optional)</span>
              <input
                className={ctrl}
                value={acceptNotes}
                maxLength={CARD_ANSWER_MAX}
                disabled={busy}
                onChange={(e) => setAcceptNotes(e.target.value)}
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={`${btnPrimary} self-start`}
                disabled={busy}
                onClick={() => {
                  const n = acceptNotes.replace(/\s+/g, " ").trim();
                  void act(() =>
                    actions.cardAccept(card.id, n === "" ? undefined : n),
                  );
                }}
              >
                Accept deliverable
              </button>
            </div>
            {card.needsYou?.kind === "decision" && actions.cardAnswer ? (
              <form
                className="flex flex-wrap items-center gap-2 border-t border-border pt-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const next = revisionText.replace(/\s+/g, " ").trim();
                  if (next === "") {
                    setError("Describe what to change first.");
                    return;
                  }
                  const answer = actions.cardAnswer;
                  if (!answer) return;
                  void act(
                    () => answer({ cardId: card.id, answer: next }),
                    () => setRevisionText(""),
                  );
                }}
              >
                <input
                  aria-label="Request changes"
                  placeholder="Or tell the worker what to revise…"
                  className={`${ctrl} min-w-0 flex-1`}
                  value={revisionText}
                  maxLength={CARD_ANSWER_MAX}
                  disabled={busy}
                  onChange={(e) => setRevisionText(e.target.value)}
                />
                <button
                  type="submit"
                  className={btn}
                  disabled={
                    busy || revisionText.replace(/\s+/g, " ").trim() === ""
                  }
                >
                  Request changes
                </button>
              </form>
            ) : null}
          </div>
        ) : null}

        {editable && !editing ? (
          <button
            type="button"
            className={`${btn} self-start`}
            disabled={busy}
            onClick={() => {
              setTitle(card.title);
              setDescription(card.description);
              setDoneWhen(card.doneWhen);
              setTags(card.tags.join(", "));
              setEditing(true);
            }}
          >
            Edit card
          </button>
        ) : null}
        {editable && editing ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              saveEdit();
            }}
          >
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Title</span>
              <input
                className={ctrl}
                value={title}
                maxLength={LIMITS.name}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Description</span>
              <textarea
                className={`${ctrl} min-h-20`}
                value={description}
                maxLength={CARD_TEXT_MAX}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Done when</span>
              <input
                className={ctrl}
                value={doneWhen}
                maxLength={CARD_TEXT_MAX}
                onChange={(e) => setDoneWhen(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Tags (comma-separated)</span>
              <input
                className={ctrl}
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                aria-invalid={parsedTags === undefined}
              />
              {parsedTags === undefined ? (
                <span className="text-xs text-danger">
                  Tags are lowercase words or dashes, at most 16.
                </span>
              ) : null}
            </label>
            <div className="flex gap-2">
              <button
                type="submit"
                className={btnPrimary}
                disabled={busy || parsedTags === undefined}
              >
                Save card
              </button>
              <button
                type="button"
                className={btn}
                disabled={busy}
                onClick={() => setEditing(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        {deletable ? (
          confirmDelete ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>Delete this card for good?</span>
              <button
                type="button"
                className={btnDanger}
                disabled={busy}
                onClick={() =>
                  void act(() => actions.cardDelete(card.id), onDeleted)
                }
              >
                Delete
              </button>
              <button
                type="button"
                className={btn}
                disabled={busy}
                onClick={() => setConfirmDelete(false)}
              >
                Keep it
              </button>
            </div>
          ) : (
            <button
              type="button"
              className={`${btnDanger} self-start`}
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              Delete card
            </button>
          )
        ) : null}

        {commentable ? (
          <form
            className="flex flex-col gap-2 border-t border-border pt-2"
            onSubmit={(e) => {
              e.preventDefault();
              const next = commentText.replace(/\s+/g, " ").trim();
              if (next === "") {
                setError("Type a comment first.");
                return;
              }
              const send = actions.cardComment;
              if (!send) return;
              void act(
                () => send(card.id, next),
                () => setCommentText(""),
              );
            }}
          >
            <span className="text-sm text-muted">Comment / redirect</span>
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label="Comment / redirect"
                placeholder="Leave steering feedback for the next worker run…"
                className={`${ctrl} min-w-0 flex-1`}
                value={commentText}
                maxLength={CARD_ANSWER_MAX}
                disabled={busy}
                onChange={(e) => setCommentText(e.target.value)}
              />
              <button
                type="submit"
                className={btn}
                disabled={
                  busy || commentText.replace(/\s+/g, " ").trim() === ""
                }
              >
                Comment
              </button>
            </div>
          </form>
        ) : null}

        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </Section>
  );
}
