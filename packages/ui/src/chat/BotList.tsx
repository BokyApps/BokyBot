/**
 * The side column's bot list (U-11, U-12, OB-86, OB-71), extracted from `ChatView.tsx`
 * (RF-16). Boss is a row like the others, starred and always first; a hold lifts any
 * other row to drag it to a new place.
 */
import type { Bot, Conversation } from "@bokybot/protocol";
import { type ReactNode, useState } from "react";
import { BotAvatar, STATE_DOT, stateLabel } from "../bots/BotAvatar.tsx";
import { useHoldToReorder } from "../bots/bot-order.ts";
import type { State } from "../bots/pixel-avatar.ts";
import {
  type Activity,
  botLiveConversations,
  dominantState,
  previewText,
} from "./activity.ts";

function botRowState(
  b: Bot,
  conversations: readonly Conversation[],
  activeBotId: Bot["id"] | undefined,
  unread: Readonly<Record<string, true>>,
  activity: Readonly<Record<string, Activity>>,
  stateOf: (
    botId: Bot["id"] | undefined,
    id: Conversation["id"] | undefined,
  ) => State,
  primaryId: Bot["id"] | undefined,
) {
  const botChats = conversations.filter((c) => c.botId === b.id);
  const liveChats = botLiveConversations(conversations, b.id);
  const mainChat = liveChats.find((c) => c.kind === "main") ?? botChats[0];
  const id = mainChat?.id;
  const open = b.id === activeBotId;
  const unreadCount =
    botChats.filter((c) => unread[c.id]).length +
    (liveChats.length === 0 && unread[b.id] ? 1 : 0);
  const state =
    !open && liveChats.length > 0
      ? dominantState(liveChats.map((c) => stateOf(b.id, c.id)))
      : stateOf(b.id, id);
  const star = b.id === primaryId;
  const preview = liveChats.reduce<string | undefined>(
    (found, c) => found ?? previewText(activity[c.id]?.preview),
    undefined,
  );
  const ariaLabel = `${b.name}${star ? ", primary bot" : ""}, ${stateLabel(state)}${
    unreadCount > 0 ? `, ${unreadCount} unread` : ""
  }${preview ? `: ${preview}` : ""}`;
  return { id, open, unreadCount, state, star, preview, ariaLabel };
}

/**
 * The bots (U-11, U-12): a search button, then a row per bot with its avatar, name, last
 * message and a status dot. OB-86 (Sarel 2026-11-17: "Don't make Boss one big icon as a
 * header ... Keep it the same size and look as the others. Left aligned, preview of the
 * chat. Keep the star showing that its the main bot, and always keep it at the top."): Boss
 * is a row like the others, starred, and always first. The row opens the bot's main chat
 * (OB-61) and the open bot's row expands to its topical chats (`chats`). A hold lifts any
 * other row to drag it to a new place. OB-66: only live bots appear.
 */
export function BotList({
  bots,
  conversations,
  selectedId,
  activeBotId,
  onSelectBot,
  activity,
  doneAnimationRunId,
  onDoneAnimationComplete,
  unread,
  stateOf,
  rail = false,
  onExpand,
  onReorder,
  holdMs,
  mainSelected,
  chats,
}: {
  bots: readonly Bot[];
  /** Newest first, so a bot's first one is its row. */
  conversations: readonly Conversation[];
  selectedId: Conversation["id"] | undefined;
  activeBotId: Bot["id"] | undefined;
  onSelectBot: (botId: Bot["id"]) => void;
  activity: Readonly<Record<string, Activity>>;
  doneAnimationRunId: string | undefined;
  onDoneAnimationComplete: ((runId: string) => void) | undefined;
  unread: Readonly<Record<string, true>>;
  stateOf: (
    botId: Bot["id"] | undefined,
    id: Conversation["id"] | undefined,
  ) => State;
  /** OB-71: the narrow icon rail: avatars only, each still named for a screen reader. */
  rail?: boolean;
  /** OB-71: widen the rail back to its default width. */
  onExpand?: (() => void) | undefined;
  /** OB-86: the whole new order, Boss first. Absent: rows don't move. */
  onReorder?: ((botIds: Bot["id"][]) => void) | undefined;
  holdMs?: number | undefined;
  /** OB-86: the open bot's main chat is the open pane (its row, not a topic, is current). */
  mainSelected: boolean;
  /** OB-86: the open bot's topical chats, shown under its row. */
  chats?: ReactNode;
}) {
  const [query, setQuery] = useState<string>();
  // D-03: Boss by its flag, never its name. `bot.list` puts the caller's own bots first,
  // then in the caller's own order (OB-86); Boss is pinned first whatever that says.
  const primary = bots.find((b) => b.primary) ?? bots[0];
  const q = query?.trim().toLowerCase() ?? "";
  const ordered = [
    ...bots.filter((b) => b === primary),
    ...bots.filter((b) => b !== primary),
  ];
  const shown = ordered.filter((b) => b.name.toLowerCase().includes(q));
  const movable = ordered
    .filter((b) => b !== primary)
    .map((b) => b.id as string);
  // A filtered list has gaps, so a drop's place would be ambiguous: no drag while searching.
  const drag = useHoldToReorder({
    ids: movable,
    enabled: onReorder !== undefined && q === "",
    holdMs,
    onMove: (ids) =>
      onReorder?.([...(primary ? [primary.id] : []), ...(ids as Bot["id"][])]),
  });
  const round =
    "grid size-11 place-items-center rounded-full border border-border text-lg text-fg hover:bg-surface-2";
  const hint = onReorder
    ? "Press and hold to move it, or Alt+Up and Alt+Down"
    : undefined;
  // OB-71: the rail keeps the avatars, their state dot, the unread mark and the primary's
  // star; the name and preview live in the row's title and its accessible name.
  if (rail) {
    return (
      <>
        {onExpand ? (
          <div className="flex shrink-0 justify-center border-b border-border p-1">
            <button
              type="button"
              aria-label="Show bot names"
              title="Widen the bot list"
              onClick={onExpand}
              className="grid size-11 place-items-center rounded-card text-muted hover:bg-surface-2"
            >
              ›
            </button>
          </div>
        ) : null}
        <ul
          ref={drag.listRef}
          aria-label="Bots"
          className="flex flex-col items-center gap-2 p-1"
        >
          {shown.map((b) => {
            const { id, open, unreadCount, state, star, ariaLabel } =
              botRowState(
                b,
                conversations,
                activeBotId,
                unread,
                activity,
                stateOf,
                primary?.id,
              );
            const row = drag.rowDrag(b.id);
            return (
              <li
                key={b.id}
                ref={row.ref}
                data-bot-row={b.id}
                style={row.style}
                className={`relative ${row.lifted ? "rounded-card bg-surface shadow-lg" : ""}`}
              >
                <button
                  type="button"
                  aria-current={open ? "true" : undefined}
                  aria-label={ariaLabel}
                  title={
                    open && !mainSelected
                      ? `${b.name} · Open main chat`
                      : b.name
                  }
                  onClick={() => onSelectBot(b.id)}
                  {...(star ? {} : row.handlers)}
                  className="relative grid size-12 touch-manipulation select-none place-items-center rounded-card p-1 [-webkit-touch-callout:none] hover:bg-surface-2 aria-[current=true]:bg-surface-2"
                >
                  <BotAvatar
                    avatar={b.avatar}
                    state={state}
                    {...(id === selectedId && doneAnimationRunId
                      ? {
                          doneRunId: doneAnimationRunId,
                          onDone: onDoneAnimationComplete,
                        }
                      : {})}
                    className="size-10"
                  />
                  <span
                    aria-hidden="true"
                    className={`absolute bottom-0 left-0 size-3.5 rounded-full border-2 border-surface ${STATE_DOT[state]}`}
                  />
                  {star ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full border-2 border-surface bg-warning text-[8px] text-warning-fg"
                    >
                      ★
                    </span>
                  ) : null}
                  {unreadCount > 0 ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-0 right-0 size-2 rounded-full bg-accent"
                    />
                  ) : null}
                </button>
                {b.id === activeBotId ? chats : null}
              </li>
            );
          })}
        </ul>
      </>
    );
  }
  return (
    <>
      {bots.length > 0 ? (
        <div className="flex flex-col gap-2 border-b border-border p-2">
          <div className="flex justify-end gap-2">
            <button
              type="button"
              aria-label="Search bots"
              aria-expanded={query !== undefined}
              onClick={() =>
                setQuery((v) => (v === undefined ? "" : undefined))
              }
              className={round}
            >
              🔍
            </button>
          </div>
          {query !== undefined ? (
            <input
              type="search"
              aria-label="Bot name"
              placeholder="Search bots"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-h-11 rounded-card border border-border bg-bg px-3 text-sm text-fg"
            />
          ) : null}
          <ul
            ref={drag.listRef}
            aria-label="Bots"
            className="flex flex-col gap-1"
          >
            {shown.map((b) => {
              const { id, open, unreadCount, state, star, preview, ariaLabel } =
                botRowState(
                  b,
                  conversations,
                  activeBotId,
                  unread,
                  activity,
                  stateOf,
                  primary?.id,
                );
              const row = drag.rowDrag(b.id);
              const rowTitle =
                open && !mainSelected
                  ? !star && hint
                    ? `Open main chat · ${hint}`
                    : "Open main chat"
                  : !star && hint
                    ? hint
                    : undefined;
              return (
                <li
                  key={b.id}
                  ref={row.ref}
                  data-bot-row={b.id}
                  style={row.style}
                  // "It pops up like a card": lifted, the row floats over the others.
                  className={`relative rounded-card ${
                    row.lifted ? "bg-surface shadow-lg ring-1 ring-border" : ""
                  }`}
                >
                  <button
                    type="button"
                    aria-current={open ? "true" : undefined}
                    // The name, the state and the preview, in one sentence for a screen reader.
                    aria-label={ariaLabel}
                    {...(open ? { "aria-expanded": true } : {})}
                    {...(rowTitle ? { title: rowTitle } : {})}
                    {...(!star && onReorder
                      ? { "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown" }
                      : {})}
                    onClick={() => onSelectBot(b.id)}
                    {...(star ? {} : row.handlers)}
                    // OB-86: the open bot's row is strong while its main chat is open and
                    // light while one of its topical chats is (that chat's row is strong).
                    className={`flex w-full min-w-0 touch-manipulation select-none items-center gap-3 rounded-card p-2 text-left [-webkit-touch-callout:none] hover:bg-surface-2 ${
                      open
                        ? mainSelected
                          ? "bg-surface-2"
                          : "bg-surface-2/50"
                        : ""
                    }`}
                  >
                    <span className="relative shrink-0">
                      <BotAvatar
                        avatar={b.avatar}
                        state={state}
                        {...(id === selectedId && doneAnimationRunId
                          ? {
                              doneRunId: doneAnimationRunId,
                              onDone: onDoneAnimationComplete,
                            }
                          : {})}
                        className="size-16"
                      />
                      <span
                        aria-hidden="true"
                        className={`absolute -bottom-1 -left-1 size-4 rounded-full border-2 border-surface ${STATE_DOT[state]}`}
                      />
                      {star ? (
                        <span
                          aria-hidden="true"
                          data-testid="primary-star"
                          className="absolute -right-1 -bottom-1 grid size-5 place-items-center rounded-full border-2 border-surface bg-warning text-[10px] text-warning-fg"
                        >
                          ★
                        </span>
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-bold" dir="auto">
                        {b.name}
                      </span>
                      <span
                        className="block truncate text-sm text-muted"
                        dir="auto"
                      >
                        {preview ?? "No messages yet"}
                      </span>
                    </span>
                    {unreadCount > 0 ? (
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full bg-accent"
                      />
                    ) : null}
                  </button>
                  {open ? chats : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </>
  );
}
