/**
 * Tappable bot-name switcher dropdown rendered directly beneath the chat header.
 *
 * Gives instant access to the active bot's Main chat, live topical chats (newest first,
 * scrollable with overscroll containment), and New chat creation. Tapping the bot name a
 * second time while this dropdown is open jumps straight to Main chat (handled in
 * `ConversationPane`).
 *
 * Conversation titles are untrusted text from the Hub (INV-21): rendered strictly as text.
 */
import type { Bot, Conversation, ConversationId } from "@bokybot/protocol";
import type { KeyboardEvent as ReactKeyboardEvent, Ref } from "react";
import { BotAvatar, STATE_DOT, stateLabel } from "../bots/BotAvatar.tsx";
import type { State } from "../bots/pixel-avatar.ts";
import { ExternalAppBadge, externalAppLabel } from "./ExternalAppBadge.tsx";
import {
  expiryNote,
  relativeActivity,
  topicExpiryDays,
  topicTitle,
} from "./topics.ts";

const CHECK_ICON = (
  <svg
    viewBox="0 0 16 16"
    aria-hidden="true"
    className="size-4 shrink-0 text-accent"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="m3.5 8.5 3 3 6-7" />
  </svg>
);

const PLUS_ICON = (
  <svg
    viewBox="0 0 16 16"
    aria-hidden="true"
    className="size-4 shrink-0"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M8 3v10M3 8h10" />
  </svg>
);

export interface BotSwitcherMenuProps {
  id: string;
  menuRef: Ref<HTMLDivElement>;
  bot: Bot;
  mainChat: Conversation | undefined;
  mainSelected: boolean;
  mainState: State;
  topics: readonly Conversation[];
  selectedId: ConversationId | undefined;
  topicStateOf?: ((id: ConversationId) => State) | undefined;
  unread?: Readonly<Record<string, true>> | undefined;
  now: number;
  onSelectMain: () => void;
  onSelectTopic: (id: ConversationId) => void;
  onNewTopic?: (() => void) | undefined;
  onClose: () => void;
}

export function BotSwitcherMenu({
  id,
  menuRef,
  bot,
  mainChat,
  mainSelected,
  mainState,
  topics,
  selectedId,
  topicStateOf,
  unread,
  now,
  onSelectMain,
  onSelectTopic,
  onNewTopic,
  onClose,
}: BotSwitcherMenuProps) {
  const mainStateText = mainState === "idle" ? "" : stateLabel(mainState);
  const mainUnread = Boolean(mainChat && unread?.[mainChat.id]);
  const mainWhen = mainChat ? relativeActivity(mainChat.updatedAt, now) : "";
  const mainAriaLabel = [
    "Main chat",
    mainStateText,
    mainUnread ? "unread" : "",
    mainWhen,
  ]
    .filter(Boolean)
    .join(", ");

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      onClose();
      return;
    }
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    if (items.length === 0) return;
    event.preventDefault();
    if (event.key === "Home") {
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1]?.focus();
      return;
    }
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "ArrowDown"
        ? (at + 1) % items.length
        : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <div
      id={id}
      ref={menuRef}
      role="menu"
      data-testid="bot-switcher-menu"
      aria-label={`${bot.name} chats`}
      onKeyDown={handleMenuKeyDown}
      className="bot-switcher-popover absolute inset-x-2 top-full z-30 mt-1 flex max-w-[calc(100vw-1rem)] flex-col rounded-card border border-border bg-surface p-1.5 shadow-lg sm:inset-x-auto sm:start-2 sm:w-80 md:start-3"
    >
      <div className="mb-1 flex min-w-0 items-center gap-2 border-b border-border px-2 pt-1 pb-2">
        <BotAvatar
          avatar={bot.avatar}
          state={mainState}
          className="size-6 shrink-0"
        />
        <span
          data-testid="bot-switcher-bot-name"
          className="min-w-0 flex-1 truncate text-sm font-semibold text-fg"
          dir="auto"
          title={bot.name}
        >
          {bot.name}
        </span>
      </div>
      <button
        type="button"
        role="menuitem"
        data-testid="bot-switcher-main"
        aria-current={mainSelected ? "page" : undefined}
        aria-label={mainAriaLabel}
        title={
          mainSelected
            ? `Main chat with ${bot.name}`
            : `Switch to ${bot.name} main chat`
        }
        onClick={onSelectMain}
        className={`flex min-h-11 w-full items-center gap-2 rounded-[8px] px-2 text-start text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent active:scale-[0.99] motion-reduce:transition-none md:min-h-9 ${
          mainSelected
            ? "bg-accent/10 font-semibold text-fg"
            : "text-fg hover:bg-surface-2"
        }`}
      >
        <span
          aria-hidden="true"
          data-switcher-state={mainState}
          className={`size-2 shrink-0 rounded-full ${STATE_DOT[mainState]}`}
        />
        <span className="min-w-0 flex-1 truncate">Main chat</span>
        {mainUnread ? (
          <span
            data-testid="bot-switcher-unread"
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full bg-accent"
          />
        ) : null}
        {mainWhen ? (
          <span className="shrink-0 text-xs font-normal text-muted">
            {mainWhen}
          </span>
        ) : null}
        {mainSelected ? CHECK_ICON : null}
      </button>

      <div className="my-1 border-t border-border" />
      <p className="px-2 pt-0.5 pb-1 text-[11px] font-medium tracking-wide text-muted uppercase">
        Topics
      </p>

      {topics.length > 0 ? (
        <div
          data-testid="bot-switcher-topics"
          className="flex max-h-[min(17.5rem,45dvh)] flex-col gap-0.5 overflow-y-auto overscroll-contain"
        >
          {topics.map((conversation) => {
            const name = topicTitle(conversation);
            const when = relativeActivity(conversation.updatedAt, now);
            const expiry = expiryNote(topicExpiryDays(conversation));
            const current = conversation.id === selectedId;
            const state = topicStateOf?.(conversation.id) ?? "idle";
            const stateText = state === "idle" ? "" : stateLabel(state);
            const isUnread = Boolean(unread?.[conversation.id]);
            const bridge = conversation.externalApp
              ? externalAppLabel(conversation.externalApp)
              : "";
            const label = [
              name,
              bridge,
              stateText,
              isUnread ? "unread" : "",
              when,
              expiry,
            ]
              .filter(Boolean)
              .join(", ");
            const tooltip = [name, bridge, stateText, when, expiry]
              .filter(Boolean)
              .join(" · ");

            return (
              <button
                key={conversation.id}
                type="button"
                role="menuitem"
                data-testid="bot-switcher-topic"
                data-conversation-id={conversation.id}
                aria-current={current ? "page" : undefined}
                aria-label={label}
                title={tooltip}
                onClick={() => onSelectTopic(conversation.id)}
                className={`flex min-h-11 w-full shrink-0 items-center gap-2 rounded-[8px] px-2 text-start text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent active:scale-[0.99] motion-reduce:transition-none md:min-h-9 ${
                  current
                    ? "bg-accent/10 font-semibold text-fg"
                    : "text-fg hover:bg-surface-2"
                }`}
              >
                <span
                  aria-hidden="true"
                  data-switcher-state={state}
                  className={`size-2 shrink-0 rounded-full ${STATE_DOT[state]}`}
                />
                <span className="min-w-0 flex-1 truncate" dir="auto">
                  {name}
                </span>
                {conversation.externalApp ? (
                  <ExternalAppBadge app={conversation.externalApp} />
                ) : null}
                {isUnread ? (
                  <span
                    data-testid="bot-switcher-unread"
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full bg-accent"
                  />
                ) : null}
                <span className="shrink-0 text-xs font-normal text-muted">
                  {when}
                </span>
                {current ? CHECK_ICON : null}
              </button>
            );
          })}
        </div>
      ) : (
        <p
          data-testid="bot-switcher-empty"
          className="px-2 py-2 text-xs text-muted"
        >
          No topical chats yet.
        </p>
      )}

      {onNewTopic ? (
        <div className="mt-1 border-t border-border pt-1">
          <button
            type="button"
            role="menuitem"
            data-testid="bot-switcher-new"
            title={`Start a new chat with ${bot.name}`}
            onClick={onNewTopic}
            className="flex min-h-11 w-full items-center gap-2 rounded-[8px] px-2 text-start text-sm font-medium text-accent transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent active:scale-[0.99] motion-reduce:transition-none md:min-h-9"
          >
            {PLUS_ICON}
            <span>New chat</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
