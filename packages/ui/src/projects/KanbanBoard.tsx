/**
 * The project board (U-39, Bot-collaborative Kanban): five columns — Blocked, Ready, In
 * Progress, For Review, Complete — with one card per chunk of work.
 *
 * The owner may drag a card only between Blocked and Ready (`card.move`: park and unpark). A
 * drag highlights the column that would take it; every other column refuses the drop, because
 * running, reviewing and completing are the Hub's (and `card.accept`'s), never a drag's. The
 * same move has a Park / Unpark button on the card for keyboard and touch.
 *
 * A card shows who works it (its Worker Bot, a pin, or the Planning Bot's suggestion), a Parked
 * badge, its specialty tags, how many cards it waits on, live subagents from its run's trace,
 * and a deliverable preview once it reaches For Review or Complete.
 *
 * Each column header carries a colour-coded status dot and a counter; a card whose run is live
 * gets a soft pulse ring (still under reduced motion), its bot's avatar with brain and role
 * chips, and a `⚡` swarm badge while subagents work.
 *
 * Every string on a card is model output and is rendered as text children (INV-21).
 */
import type { SubagentActivity } from "@bokybot/client";
import type { Bot, Card, CardColumn, DevTier, Run } from "@bokybot/protocol";
import { DevTier as DevTierSchema } from "@bokybot/protocol";
import { type DragEvent, useRef, useState } from "react";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { PROJECT_ROLE_LABEL } from "../bots/BotProjectFields.tsx";
import { visible } from "../shared/text.ts";
import {
  assigneeLabel,
  botBrainLabel,
  botById,
  canMove,
  cardActive,
  clip,
  isParkColumn,
  type ParkColumn,
} from "./bot-board.ts";
import { COLUMN_LABEL, COLUMNS, CONTROL_FAILED } from "./projects.ts";

const wraps = "min-w-0 wrap-anywhere";
const cardStyle =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-1 text-sm";
const tierSelect =
  "min-h-11 rounded-card border border-border bg-bg px-2 py-1 text-xs text-fg";
const badge = "rounded-card bg-surface-2 px-2 py-0.5";
const smallButton =
  "min-h-9 rounded-card border border-border px-2 text-xs text-fg disabled:opacity-60";
/** The five columns scroll sideways on a phone instead of squashing. */
const boardStyle = "flex gap-2 overflow-x-auto pb-2";
const columnStyle =
  "flex w-52 shrink-0 flex-col gap-1.5 rounded-card bg-surface-2/40 p-1.5";
const chip =
  "rounded-full border border-border px-1.5 py-px text-[10px] leading-4 text-muted";

/** Each column's status colour: a dot on its header and a stripe on its cards. */
const COLUMN_DOT: Readonly<Record<CardColumn, string>> = {
  blocked: "bg-danger",
  ready: "bg-muted",
  in_progress: "bg-accent",
  for_review: "bg-amber-500",
  complete: "bg-ok",
};

/** The drag payload's type: a card id, and nothing a drop from outside the page can fake. */
const DRAG_TYPE = "application/x-bokybot-card";

export interface KanbanBoardProps {
  cards: readonly Card[];
  /** The owner's bots, for names and avatars. Empty: cards say "A bot". */
  bots?: readonly Bot[] | undefined;
  onOpenCard?: ((cardId: string) => void) | undefined;
  onSetTier?: ((cardId: string, tier: DevTier) => void) | undefined;
  /** A tier change is in flight. */
  changing?: boolean | undefined;
  /** Parks (`blocked`) or unparks (`ready`) a card (`card.move`). Absent: no drag, no buttons. */
  onMove?:
    | ((cardId: string, column: ParkColumn) => void | Promise<void>)
    | undefined;
  /** A card run, when the store has it, so a live card is never offered a move. */
  runOf?: ((runId: string) => Run | undefined) | undefined;
  /** A card run's subagents, derived from its trace steps. */
  subagentsOf?: ((runId: string) => readonly SubagentActivity[]) | undefined;
}

export function KanbanBoard({
  cards,
  bots = [],
  onOpenCard,
  onSetTier,
  changing = false,
  onMove,
  runOf,
  subagentsOf,
}: KanbanBoardProps) {
  const [dragging, setDragging] = useState<Card | undefined>(undefined);
  const [over, setOver] = useState<CardColumn | undefined>(undefined);
  const [moveError, setMoveError] = useState<string | undefined>(undefined);
  const [moving, setMoving] = useState(false);
  const inFlight = useRef(false);

  const runFor = (card: Card) =>
    card.runId !== undefined ? runOf?.(card.runId) : undefined;

  const move = async (card: Card, to: ParkColumn) => {
    if (!onMove || inFlight.current || !canMove(card, to, runFor(card))) {
      return;
    }
    inFlight.current = true;
    setMoving(true);
    setMoveError(undefined);
    try {
      await onMove(card.id, to);
    } catch {
      // A fixed sentence, never the Hub's error text (AGENTS.md §4).
      setMoveError(CONTROL_FAILED);
    } finally {
      inFlight.current = false;
      setMoving(false);
    }
  };

  const accepts = (column: CardColumn): column is ParkColumn =>
    dragging !== undefined &&
    isParkColumn(column) &&
    canMove(dragging, column, runFor(dragging));

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Board</h3>
        <span className="text-xs tabular-nums text-muted">
          {cards.length} {cards.length === 1 ? "card" : "cards"}
        </span>
      </div>
      {moveError ? (
        <p role="alert" className="text-sm text-danger">
          {moveError}
        </p>
      ) : null}
      <div className={boardStyle}>
        {COLUMNS.map((c) => {
          const inColumn = cards.filter((item) => item.column === c.id);
          const target = accepts(c.id);
          const refused = dragging !== undefined && !target;
          return (
            <section
              key={c.id}
              aria-label={COLUMN_LABEL[c.id]}
              data-drop-target={target ? "true" : undefined}
              className={`${columnStyle} ${
                target
                  ? over === c.id
                    ? "bg-surface-2 ring-2 ring-accent"
                    : "ring-2 ring-accent/50"
                  : refused
                    ? "opacity-60"
                    : ""
              }`}
              onDragOver={(e: DragEvent) => {
                // Only a valid target calls preventDefault: every other column refuses the drop.
                if (!target) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (over !== c.id) setOver(c.id);
              }}
              onDragLeave={() => {
                if (over === c.id) setOver(undefined);
              }}
              onDrop={(e: DragEvent) => {
                e.preventDefault();
                const id = e.dataTransfer.getData(DRAG_TYPE);
                const card = cards.find((x) => x.id === id) ?? dragging;
                setDragging(undefined);
                setOver(undefined);
                if (card && isParkColumn(c.id)) void move(card, c.id);
              }}
            >
              <h4 className="flex items-center gap-2 px-1 text-sm font-medium">
                <span
                  aria-hidden="true"
                  className={`size-2 shrink-0 rounded-full ${COLUMN_DOT[c.id]}`}
                />
                <span className="min-w-0 flex-1 truncate">{c.label}</span>
                <span className="sr-only">({inColumn.length})</span>
                <span
                  aria-hidden="true"
                  className="rounded-full bg-surface px-2 text-xs tabular-nums text-muted"
                >
                  {inColumn.length}
                </span>
              </h4>
              <ul className="flex flex-col gap-2">
                {inColumn.map((item) => {
                  const run = runFor(item);
                  const subagents =
                    item.runId !== undefined
                      ? (subagentsOf?.(item.runId) ?? [])
                      : [];
                  const parkable = onMove
                    ? canMove(item, "blocked", run)
                      ? ("blocked" as const)
                      : canMove(item, "ready", run)
                        ? ("ready" as const)
                        : undefined
                    : undefined;
                  return (
                    <KanbanCard
                      key={item.id}
                      card={item}
                      bots={bots}
                      run={run}
                      subagents={subagents}
                      onOpen={onOpenCard}
                      onSetTier={onSetTier}
                      changing={changing}
                      parkTo={parkable}
                      moving={moving}
                      onPark={(to) => void move(item, to)}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(DRAG_TYPE, item.id);
                        e.dataTransfer.effectAllowed = "move";
                        setMoveError(undefined);
                        setDragging(item);
                      }}
                      onDragEnd={() => {
                        setDragging(undefined);
                        setOver(undefined);
                      }}
                    />
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** One card on the board. Its title opens the detail; the rest are badges and one move. */
function KanbanCard({
  card,
  bots,
  run,
  subagents,
  onOpen,
  onSetTier,
  changing,
  parkTo,
  moving,
  onPark,
  onDragStart,
  onDragEnd,
}: {
  card: Card;
  bots: readonly Bot[];
  run: Run | undefined;
  subagents: readonly SubagentActivity[];
  onOpen: ((cardId: string) => void) | undefined;
  onSetTier: ((cardId: string, tier: DevTier) => void) | undefined;
  changing: boolean;
  /** Where the owner may move this card, if anywhere. */
  parkTo: ParkColumn | undefined;
  moving: boolean;
  onPark: (to: ParkColumn) => void;
  onDragStart: (e: DragEvent<HTMLLIElement>) => void;
  onDragEnd: () => void;
}) {
  const bot = botById(bots, card.assigneeBotId ?? card.pinnedBotId);
  const running = subagents.filter((s) => s.status === "running").length;
  const live = card.column === "in_progress" && cardActive(card, run);
  const brain = bot ? botBrainLabel(bot) : undefined;
  const showOutput =
    (card.column === "for_review" || card.column === "complete") &&
    card.outputPreview !== undefined &&
    card.outputPreview !== "";
  return (
    <li
      className={`${cardStyle} ${parkTo ? "cursor-grab" : ""} ${
        live ? "kanban-card-live" : ""
      }`}
      data-live={live ? "true" : undefined}
      draggable={parkTo !== undefined}
      onDragStart={parkTo ? onDragStart : undefined}
      onDragEnd={parkTo ? onDragEnd : undefined}
      data-card-id={card.id}
    >
      {onOpen ? (
        <button
          type="button"
          onClick={() => onOpen(card.id)}
          className={`text-left font-medium ${wraps}`}
          dir="auto"
        >
          {visible(card.title)}
        </button>
      ) : (
        <span className={`font-medium ${wraps}`} dir="auto">
          {visible(card.title)}
        </span>
      )}

      <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted">
        {bot ? (
          <BotAvatar
            avatar={bot.avatar}
            state={live ? "working" : "idle"}
            className="size-6"
          />
        ) : null}
        <span className={wraps}>{visible(assigneeLabel(card, bots))}</span>
        {brain ? <span className={chip}>{brain}</span> : null}
        {bot?.projectRole ? (
          <span className={chip}>{PROJECT_ROLE_LABEL[bot.projectRole]}</span>
        ) : null}
        {card.pinnedBotId !== undefined ? (
          <span role="img" aria-label="Pinned by you" title="Pinned by you">
            📌
          </span>
        ) : null}
      </span>

      {!showOutput && card.description !== "" ? (
        <p className={`line-clamp-2 text-xs text-muted ${wraps}`} dir="auto">
          {visible(card.description)}
        </p>
      ) : null}

      {card.held === true && card.doneWhen !== "" ? (
        <p
          className={`line-clamp-2 text-[11px] text-muted ${wraps}`}
          dir="auto"
        >
          <span className="font-medium text-fg/80">Done when:</span>{" "}
          {visible(card.doneWhen)}
        </p>
      ) : null}

      {showOutput ? (
        <p
          className={`line-clamp-3 rounded-card bg-bg p-1.5 text-xs text-fg ${wraps}`}
          dir="auto"
        >
          {visible(clip(card.outputPreview ?? "", 280))}
        </p>
      ) : null}

      <span className="flex flex-wrap items-center gap-1 text-xs text-muted">
        {onSetTier && card.column !== "complete" ? (
          <select
            aria-label={`Tier of ${card.title}`}
            className={tierSelect}
            value={card.tier}
            disabled={changing}
            onChange={(e) => {
              const tier = DevTierSchema.parse(e.target.value);
              void onSetTier(card.id, tier);
            }}
          >
            {DevTierSchema.options.map((tier) => (
              <option key={tier} value={tier}>
                {tier}
              </option>
            ))}
          </select>
        ) : (
          <span className={badge}>{card.tier}</span>
        )}
        {card.parked === true ? <span className={badge}>Parked</span> : null}
        {card.held === true ? (
          <span className={badge}>Waiting for plan approval</span>
        ) : null}
        {card.deps.length > 0 ? (
          <span
            className={badge}
            title="Cards this one waits on"
          >{`${card.deps.length} dep${card.deps.length === 1 ? "" : "s"}`}</span>
        ) : null}
        {subagents.length > 0 ? (
          <span
            className={`${badge} inline-flex items-center gap-1 ${
              running > 0 ? "text-ok" : ""
            }`}
          >
            {running > 0 ? (
              <span aria-hidden="true" className="live-dot" />
            ) : null}
            ⚡{" "}
            {running > 0
              ? `${running} subagent${running === 1 ? "" : "s"} working`
              : `${subagents.length} subagent${subagents.length === 1 ? "" : "s"}`}
          </span>
        ) : null}
        {card.needsYou ? (
          <span className="rounded-card bg-danger px-2 py-0.5 text-accent-fg">
            Needs you
          </span>
        ) : null}
      </span>

      {card.tags.length > 0 ? (
        <ul aria-label="Tags" className="flex flex-wrap gap-1 text-xs">
          {card.tags.map((tag) => (
            <li key={tag} className="rounded-card border border-border px-1.5">
              {tag}
            </li>
          ))}
        </ul>
      ) : null}

      {parkTo ? (
        <button
          type="button"
          className={`${smallButton} self-start`}
          disabled={moving}
          onClick={() => onPark(parkTo)}
        >
          {parkTo === "blocked" ? "Park" : "Unpark"}
        </button>
      ) : null}
    </li>
  );
}
