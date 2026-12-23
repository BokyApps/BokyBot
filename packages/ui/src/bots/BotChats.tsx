/**
 * OB-86: a bot's topical chats, opened under its row in the bot list. Sarel 2026-11-17:
 * "Have bots 'expand' to show the conversation threads instead of another sidebar next to
 * it. Click a bot and it opens the main chat, and underneath the bot button it shows a list
 * of previous chats. Cap it at 5 lines and make it scrollable."
 *
 * The bot's row is its main chat (OB-61), so the list under it is only the topical chats,
 * newest first, plus "New topical chat". It replaces OB-61's separate chats column; the
 * phone's Chats button shows the bot list with the same list open (`ChatView`).
 */
import type { Bot, Conversation, ConversationId } from "@bokybot/protocol";
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  ExternalAppBadge,
  externalAppLabel,
} from "../chat/ExternalAppBadge.tsx";
import {
  DEFAULT_TOPIC_DAYS,
  expiryNote,
  relativeActivity,
  TOPIC_EXPIRY_CHOICES,
  topicExpiryDays,
  topicTitle,
} from "../chat/topics.ts";
import { STATE_DOT, StateBadge, stateLabel } from "./BotAvatar.tsx";
import type { State } from "./pixel-avatar.ts";

/** What Create or Save hands the Hub: an omitted title means the Hub's "New topic". */
export interface TopicInput {
  title?: string;
  expiryDays: number | null;
}

/**
 * Five rows, then the list scrolls (Sarel: "Cap it at 5 lines"). A row is 44px on a phone,
 * a touch target, and 36px on a desktop; the rows sit 2px apart: 5 × 44 + 4 × 2 = 228.
 */
const LIST_HEIGHT = "max-h-[228px] md:max-h-[188px]";

export interface BotChatsProps {
  bot: Bot;
  /** Its live topical chats, newest first. */
  topics: readonly Conversation[];
  selectedId: ConversationId | undefined;
  onSelect: (id: ConversationId) => void;
  onCreate: (
    input: TopicInput,
  ) => Promise<ConversationId | undefined> | Promise<void>;
  onUpdate: (id: ConversationId, input: TopicInput) => Promise<void>;
  /** OB-66: deletes one of the bot's topical chats; the caller confirms first. */
  onDelete?: ((id: ConversationId) => Promise<void>) | undefined;
  /** The "New topical chat" form, which the chat header's button also opens. */
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
  /** Progress state per topical chat, matching the bot avatar's states. */
  stateOf?: ((id: ConversationId) => State) | undefined;
  /** Run whose done state should play once on the currently open topic. */
  doneRunId?: string | undefined;
  onDone?: ((runId: string) => void) | undefined;
  /** A newly created topical chat to open in inline rename/edit mode immediately. */
  autoEditId?: ConversationId | undefined;
  onAutoEditHandled?: (() => void) | undefined;
  /** The clock the relative times read; injected so a test never depends on the wall. */
  now: number;
}

export function BotChats({
  bot,
  topics,
  selectedId,
  onSelect,
  onCreate,
  onUpdate,
  onDelete,
  creating,
  onCreatingChange,
  stateOf,
  doneRunId,
  onDone,
  autoEditId,
  onAutoEditHandled,
  now,
}: BotChatsProps) {
  const [title, setTitle] = useState("");
  const [days, setDays] = useState<number | null>(DEFAULT_TOPIC_DAYS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // One row's editor at a time, in the row itself (DF-18).
  const [editing, setEditing] = useState<ConversationId>();
  const [editTitle, setEditTitle] = useState("");
  const [editDays, setEditDays] = useState<number | null>(DEFAULT_TOPIC_DAYS);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string>();
  const editInput = useRef<HTMLInputElement>(null);
  // OB-66: the row's trash button; the browser's confirm is the whole dialog.
  const [deleting, setDeleting] = useState<ConversationId>();
  const [deleteError, setDeleteError] = useState<string>();

  const resetCreate = () => {
    setTitle("");
    setDays(DEFAULT_TOPIC_DAYS);
    setError(undefined);
    onCreatingChange(false);
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const trimmed = title.trim();
      await onCreate({
        ...(trimmed === "" ? {} : { title: trimmed }),
        expiryDays: days,
      });
      setTitle("");
      setDays(DEFAULT_TOPIC_DAYS);
      onCreatingChange(false);
    } catch {
      setError("Couldn't create the chat. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const startEdit = (conversation: Conversation) => {
    setEditing(conversation.id);
    setEditTitle(topicTitle(conversation));
    setEditDays(topicExpiryDays(conversation));
    setEditError(undefined);
  };
  useEffect(() => {
    if (autoEditId === undefined) return;
    const created = topics.find((c) => c.id === autoEditId);
    if (!created) return;
    setEditing(created.id);
    setEditTitle(topicTitle(created));
    setEditDays(topicExpiryDays(created));
    setEditError(undefined);
    onAutoEditHandled?.();
  }, [autoEditId, onAutoEditHandled, topics]);
  useEffect(() => {
    if (editing === undefined) return;
    const input = editInput.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);
  const saveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (editing === undefined || editBusy) return;
    setEditBusy(true);
    setEditError(undefined);
    try {
      const trimmed = editTitle.trim();
      await onUpdate(editing, {
        ...(trimmed === "" ? {} : { title: trimmed }),
        expiryDays: editDays,
      });
      setEditing(undefined);
    } catch {
      setEditError("Couldn't save the chat. Try again.");
    } finally {
      setEditBusy(false);
    }
  };
  /** OB-66: the row's trash button. Sarel: "just delete outright", after the confirm. */
  const remove = async (conversation: Conversation) => {
    if (!onDelete || deleting !== undefined) return;
    if (!window.confirm("Delete this chat? This can't be undone.")) return;
    setDeleting(conversation.id);
    setDeleteError(undefined);
    try {
      await onDelete(conversation.id);
    } catch {
      setDeleteError("Couldn't delete the chat. Try again.");
    } finally {
      setDeleting(undefined);
    }
  };

  const quickCreate = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onCreate({ expiryDays: DEFAULT_TOPIC_DAYS });
    } catch {
      setError("Couldn't create the chat. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    // Indented under the bot's avatar, with a rule, so the list reads as the bot's own.
    <div
      data-testid="bot-chats"
      className="ml-8 flex flex-col gap-1 border-l border-border py-1 pl-2"
    >
      <button
        type="button"
        disabled={busy}
        onClick={() => void quickCreate()}
        className="sidebar-topic-btn flex h-11 w-full items-center rounded-card px-2 text-left text-sm text-accent hover:bg-surface-2 disabled:opacity-50 md:h-9"
      >
        + New chat
      </button>
      {creating ? (
        <form
          aria-label="New chat"
          onSubmit={create}
          className="flex flex-col gap-2 rounded-card border border-border bg-bg p-2"
        >
          <label className="flex flex-col gap-1 text-xs text-muted">
            Title (optional)
            <input
              value={title}
              maxLength={200}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11 rounded-card border border-border bg-bg px-2 text-sm text-fg"
            />
          </label>
          <ExpirySelect value={days} onChange={setDays} />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={resetCreate}
              className="min-h-11 rounded-card px-3 text-sm text-muted hover:bg-surface-2"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="min-h-11 rounded-card bg-accent px-3 text-sm text-accent-fg disabled:opacity-50"
            >
              {busy ? "Creating…" : "Create chat"}
            </button>
          </div>
          {error ? (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}
      {topics.length > 0 ? (
        <ul
          aria-label={`Chats with ${bot.name}`}
          className={`flex flex-col gap-0.5 overflow-y-auto overscroll-contain ${LIST_HEIGHT}`}
        >
          {topics.map((conversation) => {
            const name = topicTitle(conversation);
            const when = relativeActivity(conversation.updatedAt, now);
            const expiry = expiryNote(topicExpiryDays(conversation));
            const current = conversation.id === selectedId;
            const state = stateOf?.(conversation.id) ?? "idle";
            const stateText = state === "idle" ? "" : stateLabel(state);
            const bridge = conversation.externalApp
              ? externalAppLabel(conversation.externalApp)
              : "";
            if (editing === conversation.id) {
              return (
                <li key={conversation.id}>
                  <form
                    aria-label={`Edit ${name}`}
                    onSubmit={saveEdit}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setEditing(undefined);
                      }
                    }}
                    className="flex flex-col gap-2 rounded-card border border-border bg-bg p-2"
                  >
                    <label className="flex flex-col gap-1 text-xs text-muted">
                      Title
                      <input
                        ref={editInput}
                        value={editTitle}
                        maxLength={200}
                        onChange={(e) => setEditTitle(e.target.value)}
                        className="min-h-11 rounded-card border border-border bg-bg px-2 text-sm text-fg"
                      />
                    </label>
                    <ExpirySelect value={editDays} onChange={setEditDays} />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditing(undefined)}
                        className="min-h-11 rounded-card px-3 text-sm text-muted hover:bg-surface-2"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={editBusy}
                        className="min-h-11 rounded-card bg-accent px-3 text-sm text-accent-fg disabled:opacity-50"
                      >
                        {editBusy ? "Saving…" : "Save"}
                      </button>
                    </div>
                    {editError ? (
                      <p role="alert" className="text-xs text-danger">
                        {editError}
                      </p>
                    ) : null}
                  </form>
                </li>
              );
            }
            // One line per chat; the expiry is in the tooltip and the accessible name, and
            // the edit form shows it too. The ✎ and 🗑 buttons show on the open chat, and on
            // hover or focus for the rest, so a five-line list stays five lines of titles.
            const tools = current
              ? "grid"
              : "hidden group-hover:grid group-focus-within:grid";
            return (
              <li
                key={conversation.id}
                className="group flex shrink-0 items-center gap-0.5"
              >
                <button
                  type="button"
                  onClick={() => onSelect(conversation.id)}
                  aria-current={current ? "page" : undefined}
                  aria-label={`${name}${bridge ? `, ${bridge}` : ""}${stateText ? `, ${stateText}` : ""}, ${when}, ${expiry}`}
                  title={`${name}${bridge ? ` · ${bridge}` : ""}${stateText ? ` · ${stateText}` : ""} · ${when} · ${expiry}`}
                  className="sidebar-topic-btn flex h-11 min-w-0 flex-1 items-center gap-2 rounded-card px-2 text-left text-sm text-fg hover:bg-surface-2 aria-[current=page]:bg-surface-2 aria-[current=page]:font-semibold md:h-9"
                >
                  <span
                    aria-hidden="true"
                    data-topic-state={state}
                    className={`size-2 shrink-0 rounded-full ${STATE_DOT[state]}`}
                  />
                  <span className="min-w-0 flex-1 truncate" dir="auto">
                    {name}
                  </span>
                  {conversation.externalApp ? (
                    <ExternalAppBadge app={conversation.externalApp} />
                  ) : null}
                  <StateBadge
                    state={state}
                    {...(current && doneRunId ? { doneRunId, onDone } : {})}
                    className="size-4"
                  />
                  <span className="shrink-0 text-xs font-normal text-muted">
                    {when}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`Edit ${name}`}
                  title="Rename or change when it expires"
                  onClick={() => startEdit(conversation)}
                  className={`${tools} sidebar-topic-action size-11 shrink-0 place-items-center rounded-card text-muted hover:bg-surface-2 md:size-9`}
                >
                  <svg
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                    className="size-4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M10.5 2.5l3 3-8 8H2.5v-3z" />
                  </svg>
                </button>
                {onDelete ? (
                  <button
                    type="button"
                    aria-label={`Delete ${name}`}
                    title="Delete this chat for good"
                    disabled={deleting === conversation.id}
                    onClick={() => void remove(conversation)}
                    className={`${tools} sidebar-topic-action size-11 shrink-0 place-items-center rounded-card text-muted hover:bg-surface-2 hover:text-danger disabled:opacity-50 md:size-9`}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                      className="size-4"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 8.5h6.6l.7-8.5" />
                    </svg>
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : creating ? null : (
        <p className="px-2 py-1 text-xs text-muted">
          No topical chats yet. Make one for a one-off question.
        </p>
      )}
      {deleteError ? (
        <p role="alert" className="px-2 py-1 text-xs text-danger">
          {deleteError}
        </p>
      ) : null}
    </div>
  );
}

/**
 * OB-71/OB-86: the bot rail's version, under the open bot's avatar: an initial per chat,
 * each named in full for a screen reader and in its tooltip, capped at five like the list.
 * "+" widens the bot list with the New topical chat form open.
 */
export function BotChatsRail({
  bot,
  topics,
  selectedId,
  onSelect,
  onNewTopic,
  stateOf,
  doneRunId,
  onDone,
  now,
}: {
  bot: Bot;
  topics: readonly Conversation[];
  selectedId: ConversationId | undefined;
  onSelect: (id: ConversationId) => void;
  onNewTopic?: (() => void) | undefined;
  stateOf?: ((id: ConversationId) => State) | undefined;
  doneRunId?: string | undefined;
  onDone?: ((runId: string) => void) | undefined;
  now: number;
}) {
  return (
    <div className="mt-1 flex flex-col items-center gap-1">
      {topics.length > 0 ? (
        <ul
          aria-label={`Chats with ${bot.name}`}
          className="flex max-h-[188px] flex-col items-center gap-0.5 overflow-y-auto overscroll-contain"
        >
          {topics.map((conversation) => {
            const state = stateOf?.(conversation.id) ?? "idle";
            const stateText = state === "idle" ? "" : stateLabel(state);
            const name = topicTitle(conversation);
            const bridge = conversation.externalApp
              ? externalAppLabel(conversation.externalApp)
              : "";
            return (
              <li key={conversation.id} className="shrink-0">
                <button
                  type="button"
                  onClick={() => onSelect(conversation.id)}
                  aria-current={
                    conversation.id === selectedId ? "page" : undefined
                  }
                  aria-label={`${name}${bridge ? `, ${bridge}` : ""}${stateText ? `, ${stateText}` : ""}, ${relativeActivity(
                    conversation.updatedAt,
                    now,
                  )}`}
                  title={`${name}${bridge ? ` · ${bridge}` : ""}${stateText ? ` · ${stateText}` : ""}`}
                  data-external-app={bridge ? "true" : undefined}
                  className={`relative grid size-9 place-items-center rounded-card text-sm font-semibold text-fg hover:bg-surface-2 aria-[current=page]:bg-surface-2 ${bridge ? "border border-dashed border-border" : ""}`}
                >
                  {Array.from(name)[0]?.toUpperCase()}
                  <span
                    aria-hidden="true"
                    data-topic-state={state}
                    className={`absolute bottom-0.5 left-0.5 size-2 rounded-full border border-surface ${STATE_DOT[state]}`}
                  />
                  <StateBadge
                    state={state}
                    {...(conversation.id === selectedId && doneRunId
                      ? { doneRunId, onDone }
                      : {})}
                    className="pointer-events-none absolute -top-0.5 -right-0.5 size-3.5"
                  />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {onNewTopic ? (
        <button
          type="button"
          aria-label="New chat"
          title={`Start a new chat with ${bot.name}`}
          onClick={onNewTopic}
          className="grid size-9 place-items-center rounded-card text-accent hover:bg-surface-2"
        >
          +
        </button>
      ) : null}
    </div>
  );
}

/** The expiry picker, shared by the create form and a row's editor. */
export function ExpirySelect({
  value,
  onChange,
}: {
  value: number | null;
  onChange: (days: number | null) => void;
}) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted">
      Expires after no activity
      <select
        value={value === null ? "never" : String(value)}
        onChange={(e) =>
          onChange(e.target.value === "never" ? null : Number(e.target.value))
        }
        className="min-h-11 rounded-card border border-border bg-bg px-2 text-sm text-fg"
      >
        {TOPIC_EXPIRY_CHOICES.map((choice) => (
          <option
            key={choice.label}
            value={choice.days === null ? "never" : String(choice.days)}
          >
            {choice.label}
          </option>
        ))}
      </select>
    </label>
  );
}
