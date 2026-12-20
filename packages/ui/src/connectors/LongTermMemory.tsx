/**
 * OB-60: the long-term memory browser (Sarel 2026-11-13: "Long term memory also needs a
 * better UI. We don't want an endless list of stuff like this."). It is the caller's own
 * Mnemosyne bank; the Hub, never this screen, picks the bank from the authenticated user
 * (INV-03, INV-04) and does the searching and paging.
 *
 * Every memory came from a model, a user or a page, so it is rendered as text, never as
 * markup (INV-21). The rows are compact on purpose: the full text, source, date and the
 * edit/forget actions are one click away, and the list loads 50 at a time instead of
 * dumping an endless column.
 */
import type { HubClient } from "@bokybot/client";
import type { BotId, RecallMemoryView } from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

type Client = Pick<HubClient, "request">;

/** One page of `recall.list`: the Hub's answer, before and after OB-60's fields. */
export interface RecallListAnswer {
  provider: string | null;
  editable: boolean;
  memories: RecallMemoryView[];
  nextCursor?: string | undefined;
  total?: number | undefined;
  bots?: { id: BotId; name: string }[] | undefined;
}

const PAGE_SIZE = 50;

const input =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg";
const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const chip =
  "max-w-32 shrink-0 truncate rounded-full border border-border px-2 py-0.5 text-xs text-muted";
const memoryButton =
  "flex min-h-11 w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-sm transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

type Group = { label: string; memories: RecallMemoryView[] };

const startOfDay = (at: number): number => {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const daysBefore = (at: number, days: number): number => {
  const d = new Date(at);
  d.setDate(d.getDate() - days);
  return startOfDay(d.getTime());
};

/** When a memory was stored, or undefined for a missing or unparseable timestamp. */
export function memoryTime(createdAt: string | undefined): number | undefined {
  if (!createdAt) return undefined;
  // Mnemosyne writes `YYYY-MM-DD HH:MM:SS`; an ISO string or a bare date is fine too. A
  // bare date is read as local midnight, so a group never shifts by a timezone.
  const text = createdAt.includes("T")
    ? createdAt
    : createdAt.includes(" ")
      ? createdAt.replace(" ", "T")
      : `${createdAt}T00:00:00`;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : undefined;
}

/** Today, Yesterday, This week, This month, Older: the newest group first. */
export function groupByDate(
  memories: readonly RecallMemoryView[],
  now: number,
): Group[] {
  const today = startOfDay(now);
  const yesterday = daysBefore(today, 1);
  const week = daysBefore(today, 6);
  const month = new Date(today);
  month.setDate(1);
  month.setHours(0, 0, 0, 0);
  const groups: Group[] = [
    { label: "Today", memories: [] },
    { label: "Yesterday", memories: [] },
    { label: "This week", memories: [] },
    { label: "This month", memories: [] },
    { label: "Older", memories: [] },
  ];
  for (const memory of memories) {
    const at = memoryTime(memory.createdAt);
    const index =
      at === undefined
        ? 4
        : at >= today
          ? 0
          : at >= yesterday
            ? 1
            : at >= week
              ? 2
              : at >= month.getTime()
                ? 3
                : 4;
    groups[index]?.memories.push(memory);
  }
  return groups.filter((g) => g.memories.length > 0);
}

/** A short, locale-independent age for a row. */
export function relativeTime(at: number | undefined, now: number): string {
  if (at === undefined) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(seconds / 3600);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(seconds / 86_400);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.round(days / 365)}y ago`;
}

/** `mnemosyne` → `Mnemosyne`, for the count line. */
const providerLabel = (name: string): string =>
  name.charAt(0).toUpperCase() + name.slice(1);

export function LongTermMemorySection({
  client,
  initial,
  initialExpanded,
  debounceMs = 300,
  now,
}: {
  client: Client;
  /** A first page for a static render (the proof) or a test; the socket may still answer. */
  initial?: RecallListAnswer;
  /** The proof opens one row, because a static page has no click. */
  initialExpanded?: string;
  /** How long typing settles before the Hub is asked. Tests pass 0. */
  debounceMs?: number;
  /** The clock behind the date groups and ages; tests pass a fixed value. */
  now?: number;
}) {
  const clock = now ?? Date.now();
  const [result, setResult] = useState<RecallListAnswer | undefined>(initial);
  const [memories, setMemories] = useState<RecallMemoryView[]>(
    initial?.memories ?? [],
  );
  const [bots, setBots] = useState<{ id: BotId; name: string }[]>(
    initial?.bots ?? [],
  );
  const [nextCursor, setNextCursor] = useState<string | undefined>(
    initial?.nextCursor,
  );
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [botId, setBotId] = useState("");
  const [expanded, setExpanded] = useState<string | undefined>(initialExpanded);
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [busy, setBusy] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string>();
  // A slow answer for an older search must never replace a newer one.
  const latest = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(draft.trim()), debounceMs);
    return () => clearTimeout(timer);
  }, [draft, debounceMs]);

  const load = useCallback(
    async (cursor?: string) => {
      const ticket = ++latest.current;
      // A new filter's first page must not leave the previous filter's Load more clickable.
      if (!cursor) setNextCursor(undefined);
      setLoading(true);
      try {
        const answer = await client.request("recall.list", {
          limit: PAGE_SIZE,
          ...(query ? { query } : {}),
          ...(botId ? { botId: botId as BotId } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (ticket !== latest.current) return;
        setResult(answer);
        setMemories((before) =>
          cursor ? [...before, ...answer.memories] : answer.memories,
        );
        setNextCursor(answer.nextCursor);
        setBots((before) => {
          const merged = cursor ? [...before] : [];
          for (const bot of answer.bots ?? []) {
            if (!merged.some((b) => b.id === bot.id)) merged.push(bot);
          }
          return merged;
        });
      } catch {
        if (ticket !== latest.current) return;
        if (cursor) {
          setMessage("That page of memories couldn't be read.");
        } else {
          setResult({ provider: null, editable: false, memories: [] });
          setMessage("Long-term memory couldn't be read.");
        }
      } finally {
        if (ticket === latest.current) setLoading(false);
      }
    },
    [client, query, botId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (id: string, run: () => Promise<unknown>, done: string) => {
    setBusy(id);
    try {
      await run();
      setEditing(undefined);
      setMessage(done);
      await load();
    } catch {
      setMessage("That change couldn't be made.");
    } finally {
      setBusy(undefined);
    }
  };

  const total = result?.total ?? memories.length;
  const filtered = query !== "" || botId !== "";
  const groups = groupByDate(memories, clock);
  const botName = (id: string | undefined) =>
    id ? bots.find((b) => b.id === id)?.name : undefined;

  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label="Long-term memory"
    >
      <div>
        <h2 className="text-lg font-semibold">Long-term memory</h2>
        <p className="text-sm text-muted">
          {result?.provider
            ? `${total} ${total === 1 ? "memory" : "memories"} · stored in ${providerLabel(result.provider)}`
            : "What your bots recall from past conversations."}
        </p>
      </div>
      {result === undefined ? (
        <p className="text-sm text-muted">Reading long-term memory…</p>
      ) : result.provider === null ? (
        <p className="text-sm text-muted">
          Long-term memory is off on this Hub.
        </p>
      ) : !result.editable ? (
        <p className="text-sm text-muted">
          This Hub's memory service ({result.provider}) can't show its memories
          here.
        </p>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
            <input
              className={input}
              type="search"
              placeholder="Search memories"
              aria-label="Search long-term memories"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <select
              className={`${input} sm:max-w-56`}
              aria-label="Filter by bot"
              value={botId}
              onChange={(e) => setBotId(e.target.value)}
            >
              <option value="">All bots</option>
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </div>
          {memories.length === 0 && !loading ? (
            <p className="text-sm text-muted">
              {filtered ? "No memories match." : "Nothing remembered yet."}
            </p>
          ) : (
            <div className="flex min-w-0 flex-col gap-4">
              {groups.map((group) => (
                <div key={group.label} className="flex min-w-0 flex-col gap-1">
                  <h3 className="px-1 text-xs font-semibold tracking-wide text-muted uppercase">
                    {group.label}
                  </h3>
                  <ul className="flex min-w-0 flex-col gap-1">
                    {group.memories.map((memory) => {
                      const open = expanded === memory.id;
                      const bot = botName(memory.botId);
                      const at = memoryTime(memory.createdAt);
                      return (
                        <li
                          key={memory.id}
                          className="min-w-0 rounded-card border border-border bg-surface"
                        >
                          <button
                            type="button"
                            aria-expanded={open}
                            aria-controls={`memory-${memory.id}`}
                            className={`${memoryButton} ${
                              open
                                ? "rounded-t-[calc(var(--radius)-1px)]"
                                : "rounded-[calc(var(--radius)-1px)]"
                            }`}
                            onClick={() =>
                              setExpanded(open ? undefined : memory.id)
                            }
                          >
                            <span
                              className="min-w-0 flex-1 truncate"
                              dir="auto"
                            >
                              {memory.content}
                            </span>
                            {bot ? (
                              <span className={chip} dir="auto">
                                {bot}
                              </span>
                            ) : null}
                            <time
                              className="shrink-0 text-xs text-muted"
                              dateTime={memory.createdAt}
                            >
                              {relativeTime(at, clock)}
                            </time>
                          </button>
                          {open ? (
                            <div
                              id={`memory-${memory.id}`}
                              className="flex min-w-0 flex-col gap-2 border-t border-border px-3 py-2"
                            >
                              {editing?.id === memory.id ? (
                                <textarea
                                  className="min-h-32 w-full rounded-card border border-border bg-bg px-3 py-2 font-mono text-sm text-fg"
                                  aria-label="Memory text"
                                  value={editing.text}
                                  maxLength={4000}
                                  disabled={busy === memory.id}
                                  onChange={(e) =>
                                    setEditing({
                                      id: memory.id,
                                      text: e.target.value,
                                    })
                                  }
                                />
                              ) : (
                                <p
                                  className="whitespace-pre-wrap text-sm"
                                  dir="auto"
                                >
                                  {memory.content}
                                </p>
                              )}
                              <p className="text-xs text-muted" dir="auto">
                                {[
                                  memory.source,
                                  // A readable date, not the stored timestamp.
                                  (() => {
                                    const at = memoryTime(memory.createdAt);
                                    return at === undefined
                                      ? memory.createdAt
                                      : new Date(at).toLocaleString(undefined, {
                                          dateStyle: "medium",
                                          timeStyle: "short",
                                        });
                                  })(),
                                  memory.importance !== undefined
                                    ? `importance ${Math.round(memory.importance * 100)}%`
                                    : undefined,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </p>
                              <div className="flex flex-wrap gap-2">
                                {editing?.id === memory.id ? (
                                  <>
                                    <button
                                      type="button"
                                      className={button}
                                      disabled={
                                        busy === memory.id ||
                                        !editing.text.trim()
                                      }
                                      onClick={() =>
                                        void act(
                                          memory.id,
                                          () =>
                                            client.request("recall.update", {
                                              id: memory.id,
                                              content: editing.text.trim(),
                                            }),
                                          "Memory corrected.",
                                        )
                                      }
                                    >
                                      Save
                                    </button>
                                    <button
                                      type="button"
                                      className={button}
                                      onClick={() => setEditing(undefined)}
                                    >
                                      Cancel
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    {/* Mnemosyne can't edit a consolidated (episodic)
                                      memory; it can only forget it (Sol, #409). */}
                                    {memory.kind === "working" ? (
                                      <button
                                        type="button"
                                        className={button}
                                        disabled={busy !== undefined}
                                        onClick={() =>
                                          setEditing({
                                            id: memory.id,
                                            text: memory.content,
                                          })
                                        }
                                      >
                                        Edit
                                      </button>
                                    ) : null}
                                    <button
                                      type="button"
                                      className={button}
                                      disabled={busy !== undefined}
                                      aria-label={`Forget: ${memory.content.slice(0, 60)}`}
                                      onClick={() => {
                                        if (
                                          !window.confirm(
                                            "Forget this memory for good?",
                                          )
                                        )
                                          return;
                                        void act(
                                          memory.id,
                                          () =>
                                            client.request("recall.forget", {
                                              id: memory.id,
                                            }),
                                          "Forgotten.",
                                        );
                                      }}
                                    >
                                      Forget
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
          {nextCursor ? (
            <button
              type="button"
              className={`${button} self-start`}
              disabled={loading}
              onClick={() => void load(nextCursor)}
            >
              Load more
            </button>
          ) : null}
        </>
      )}
      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}
