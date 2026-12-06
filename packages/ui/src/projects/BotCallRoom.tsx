/**
 * The Live Room: a "Zoom call" with the project's bots, beside the Kanban board.
 *
 * - **Header**: a pulsing live dot with how many bots and subagents are active, or a calm
 *   "Standing by"; and a verbosity toggle, `Compact` by default (low noise first).
 * - **Tiles**: one per participant (`roomParticipants`), its pixel avatar posed by its live
 *   state (`participantActivity`), a glow and waveform while it works, thinks or talks, a
 *   nameplate (name, role, brain) and a one-line status. Live subagents show as pills.
 * - **Spotlight**: tapping a tile (or a pill) opens that bot's thinking, words, tools and swarm
 *   below the grid; every item expands to its full text, arguments or output.
 * - **Room chatter**: notes, what live bots say, subagent launches and milestones in one feed.
 * - **Composer**: the owner talks to the Project Lead (`project.leadAct`), re-plans or exports;
 *   the Lead's run lights up its tile as it streams.
 *
 * Every model-written or bot-owned string is rendered as text children through `visible`,
 * never as HTML, and nothing untrusted becomes an `<img>` or `<svg>` (INV-21).
 */
import {
  ClientError,
  ErrorCode,
  RpcError,
  type SubagentActivity,
} from "@bokybot/client";
import {
  type Bot,
  type BotId,
  CARD_ANSWER_MAX,
  type Card,
  type CardNote,
  type Project,
  type ProjectBoardExport,
  type ProjectUpdateNote,
  type Run,
  TERMINAL_RUN_STATUSES,
  type TraceStep,
} from "@bokybot/protocol";
import { type RefObject, useEffect, useRef, useState } from "react";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { visible } from "../shared/text.ts";
import {
  boardExportMarkdown,
  botById,
  clip,
  isEligibleProjectBot,
} from "./bot-board.ts";
import {
  type ChatterItem,
  callStatus,
  orderedSteps,
  participantActivity,
  type RoomActivity,
  type RoomParticipant,
  roomChatter,
  roomParticipants,
  stepLine,
} from "./bot-room.ts";
import type { ProjectBotTeamClient } from "./ProjectBotTeamPanel.tsx";
import { CONTROL_FAILED } from "./projects.ts";

const wraps = "min-w-0 wrap-anywhere";
const chip =
  "shrink-0 rounded-full border border-border px-1.5 py-px text-[10px] leading-4 text-muted";
const smallButton =
  "min-h-9 rounded-card border border-border px-2.5 text-xs text-fg disabled:opacity-60";
const primary =
  "min-h-9 rounded-card bg-accent px-3 text-xs font-medium text-accent-fg disabled:opacity-60";

export type Verbosity = "compact" | "detailed";
export type SpotTab = "thinking" | "tools" | "swarm";

const SPOT_TABS: readonly { id: SpotTab; label: string }[] = [
  { id: "thinking", label: "Thinking & Speech" },
  { id: "tools", label: "Tools" },
  { id: "swarm", label: "Swarm" },
];

export interface BotCallRoomProps {
  project: Project;
  cards: readonly Card[];
  notes: readonly CardNote[];
  updates?: readonly ProjectUpdateNote[] | undefined;
  bots: readonly Bot[];
  runOf?: ((runId: string) => Run | undefined) | undefined;
  traceOf?: ((runId: string) => readonly TraceStep[]) | undefined;
  subagentsOf?: ((runId: string) => readonly SubagentActivity[]) | undefined;
  /** The Lead's current run, kept by the host so either composer lights the Lead's tile. */
  leadRunId?: string | undefined;
  onLeadRun?: ((runId: string) => void) | undefined;
  /** Talk to the Lead, re-plan and export. Absent: no composer. */
  client?: ProjectBotTeamClient | undefined;
  onOpenCard?: ((cardId: string) => void) | undefined;
  /** Injected in tests; defaults to the wall clock. */
  now?: number | undefined;
}

export function BotCallRoom({
  project,
  cards,
  notes,
  updates,
  bots,
  runOf,
  traceOf,
  subagentsOf,
  leadRunId,
  onLeadRun,
  client,
  onOpenCard,
  now = Date.now(),
}: BotCallRoomProps) {
  const [verbosity, setVerbosity] = useState<Verbosity>("compact");
  const [spot, setSpot] = useState<
    { key: string; tab: SpotTab; open: readonly string[] } | undefined
  >(undefined);
  const [typing, setTyping] = useState(false);
  const [replyTargetId, setReplyTargetId] = useState<BotId | undefined>(
    undefined,
  );
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const [ownLeadRun, setOwnLeadRun] = useState<
    { runId: string; startedAt: number; botId?: BotId | undefined } | undefined
  >(undefined);
  const [staleLeadRun, setStaleLeadRun] = useState(false);
  const leadRun = leadRunId ?? ownLeadRun?.runId;
  const detailed = verbosity === "detailed";

  const participants = roomParticipants(project, cards, bots);
  const targets = participants.flatMap((p) =>
    p.bot && isEligibleProjectBot(p.bot)
      ? [{ id: p.bot.id, name: p.name, role: p.roles[0] }]
      : [],
  );
  const leadId =
    project.botTeam?.leadBotId ??
    project.botTeam?.plannerBotId ??
    targets[0]?.id;
  const targetId =
    replyTargetId && targets.some((t) => t.id === replyTargetId)
      ? replyTargetId
      : leadId;
  const leadRunState = leadRun !== undefined ? runOf?.(leadRun) : undefined;
  useEffect(() => {
    if (!ownLeadRun || leadRunState !== undefined) {
      setStaleLeadRun(false);
      return;
    }
    const elapsed = Math.max(0, Date.now() - ownLeadRun.startedAt);
    const remaining = Math.max(0, 5_000 - elapsed);
    if (remaining === 0) {
      setStaleLeadRun(true);
      return;
    }
    setStaleLeadRun(false);
    const timer = setTimeout(() => setStaleLeadRun(true), remaining);
    return () => clearTimeout(timer);
  }, [ownLeadRun, leadRunState]);
  const leadRunning =
    leadRun !== undefined &&
    (leadRunState !== undefined
      ? !TERMINAL_RUN_STATUSES.includes(leadRunState.status)
      : ownLeadRun?.runId === leadRun &&
        !staleLeadRun &&
        now - ownLeadRun.startedAt < 5_000);
  const ownLeadBotId =
    ownLeadRun && ownLeadRun.runId === leadRun ? ownLeadRun.botId : undefined;
  const leadTargetBotId = leadRunning
    ? ownLeadBotId
    : typing
      ? targetId
      : ownLeadBotId;

  const activities = new Map<string, RoomActivity>(
    participants.map((p) => [
      p.key,
      participantActivity(p, {
        project,
        cards,
        runOf,
        traceOf,
        subagentsOf,
        leadRunId: leadRun,
        leadTargetBotId,
        typing,
        now,
      }),
    ]),
  );
  const status = callStatus([...activities.values()]);
  const chatter = roomChatter({
    notes,
    updates,
    cards,
    bots,
    participants,
    activities,
  });
  const spotted = spot
    ? participants.find((p) => p.key === spot.key)
    : undefined;
  const spottedActivity = spotted ? activities.get(spotted.key) : undefined;
  const lead = botById(bots, leadId);

  const toggleSpot = (key: string) =>
    setSpot((cur) =>
      cur?.key === key ? undefined : { key, tab: "thinking", open: [] },
    );
  const openSwarm = (key: string, callId: string) =>
    setSpot({ key, tab: "swarm", open: [`swarm:${callId}`] });

  return (
    <section
      aria-label="Live room"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3 text-sm"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="font-medium">Live Room</h3>
          {status.active > 0 || status.swarm > 0 ? (
            <span
              data-call-status="live"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 rounded-full border border-ok/40 bg-ok/10 px-2 py-0.5 text-xs text-ok"
            >
              <span aria-hidden="true" className="live-dot" />
              <span>
                Live · {status.active} active
                {status.swarm > 0 ? ` · ⚡ ${status.swarm} swarm` : ""}
              </span>
            </span>
          ) : (
            <span
              data-call-status="idle"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs text-muted"
            >
              <span
                aria-hidden="true"
                className="size-2 rounded-full bg-muted/60"
              />
              Standing by
            </span>
          )}
        </div>
        <fieldset className="inline-flex rounded-card border border-border p-0.5 text-xs">
          <legend className="sr-only">Verbosity</legend>
          {(["compact", "detailed"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={verbosity === v}
              onClick={() => setVerbosity(v)}
              className={`min-h-8 rounded-[10px] px-2.5 ${
                verbosity === v
                  ? "bg-surface-2 font-medium text-fg"
                  : "text-muted"
              }`}
            >
              {v === "compact" ? "Compact" : "Detailed"}
            </button>
          ))}
        </fieldset>
      </header>

      {participants.length === 0 ? (
        <p className="rounded-card border border-dashed border-border p-3 text-xs text-muted">
          Nobody is in the room yet. Pick a Bot Team, or give a bot a brain
          under Bots.
        </p>
      ) : (
        <ul
          aria-label="Participants"
          className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2 2xl:grid-cols-3"
        >
          {participants.map((p) => {
            const a = activities.get(p.key);
            if (!a) return null;
            return (
              <ParticipantTile
                key={p.key}
                participant={p}
                activity={a}
                detailed={detailed}
                selected={spot?.key === p.key}
                onSelect={() => toggleSpot(p.key)}
                onSwarm={(callId) => openSwarm(p.key, callId)}
              />
            );
          })}
        </ul>
      )}

      {spot && spotted && spottedActivity ? (
        <Spotlight
          participant={spotted}
          activity={spottedActivity}
          tab={spot.tab}
          open={spot.open}
          onTab={(tab) => setSpot({ ...spot, tab })}
          onToggle={(id) =>
            setSpot({
              ...spot,
              open: spot.open.includes(id)
                ? spot.open.filter((x) => x !== id)
                : [...spot.open, id],
            })
          }
          onClose={() => setSpot(undefined)}
          onOpenCard={onOpenCard}
          onMessage={
            client && spotted.bot && isEligibleProjectBot(spotted.bot)
              ? () => {
                  const id = spotted.bot?.id;
                  if (!id) return;
                  setReplyTargetId(id);
                  composerInputRef.current?.focus();
                }
              : undefined
          }
        />
      ) : null}

      <RoomChatter items={chatter} detailed={detailed} />

      {client ? (
        <RoomComposer
          client={client}
          project={project}
          bots={bots}
          targets={targets}
          defaultTargetId={leadId}
          targetId={targetId}
          onTargetChange={setReplyTargetId}
          inputRef={composerInputRef}
          leadName={lead?.name}
          hasLead={leadId !== undefined}
          leadBusy={leadRunning}
          onTyping={setTyping}
          onLeadRun={(runId, sentBotId) => {
            setOwnLeadRun({ runId, startedAt: Date.now(), botId: sentBotId });
            onLeadRun?.(runId);
          }}
        />
      ) : null}
    </section>
  );
}

/** One "video" tile: the avatar, its live state, the nameplate and the subagent pills. */
function ParticipantTile({
  participant: p,
  activity: a,
  detailed,
  selected,
  onSelect,
  onSwarm,
}: {
  participant: RoomParticipant;
  activity: RoomActivity;
  detailed: boolean;
  selected: boolean;
  onSelect: () => void;
  onSwarm: (callId: string) => void;
}) {
  const name = visible(p.name);
  return (
    <li
      data-participant={p.key}
      data-state={a.state}
      className={`flex min-w-0 flex-col gap-1.5 rounded-card border bg-bg p-2 transition-colors ${
        a.live
          ? "bot-tile-live border-ok/60"
          : selected
            ? "border-accent"
            : a.state === "review"
              ? "border-amber-500/60"
              : a.state === "error"
                ? "border-danger/60"
                : "border-border"
      }`}
    >
      <button
        type="button"
        aria-pressed={selected}
        aria-label={`Spotlight ${name}`}
        onClick={onSelect}
        className="flex min-w-0 flex-col gap-1.5 text-left"
      >
        <span className="relative flex items-center justify-center rounded-[10px] bg-surface-2 py-3">
          <BotAvatar avatar={p.avatar} state={a.state} className="size-14" />
          {a.live ? (
            <span
              aria-hidden="true"
              className="bot-speaking-bars absolute right-2 bottom-2"
            >
              <span />
              <span />
              <span />
              <span />
            </span>
          ) : null}
        </span>
        <span className="truncate text-xs font-medium text-fg" dir="auto">
          {name}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          <span className={chip}>{p.roles[0]}</span>
          {p.brain ? (
            <span className={`${chip} hidden sm:inline`}>
              {visible(p.brain)}
            </span>
          ) : null}
        </span>
        <span
          data-status-line
          className={`text-xs ${a.live ? "text-fg" : "text-muted"} ${
            detailed ? wraps : "truncate"
          }`}
          dir="auto"
        >
          {visible(a.summary)}
        </span>
        {detailed && a.detail ? (
          <span
            className={`line-clamp-3 text-[11px] text-muted ${wraps}`}
            dir="auto"
          >
            {visible(a.detail)}
          </span>
        ) : null}
      </button>
      {a.subagents.length > 0 ? (
        <ul aria-label={`${name}'s swarm`} className="flex flex-wrap gap-1">
          {a.subagents.map((s) => (
            <li key={s.callId} className="min-w-0">
              <button
                type="button"
                onClick={() => onSwarm(s.callId)}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-surface px-1.5 py-px text-[11px]"
              >
                <StatusDot status={s.status} />
                <span className="truncate" dir="auto">
                  ⚡ {visible(clip(s.label ?? s.task, 28))}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function StatusDot({ status }: { status: SubagentActivity["status"] }) {
  return (
    <span
      aria-hidden="true"
      className={`size-1.5 shrink-0 rounded-full ${
        status === "running"
          ? "live-dot"
          : status === "ok"
            ? "bg-ok"
            : "bg-danger"
      }`}
    />
  );
}

/** The bot in the Spotlight: its thinking and words, its tools, its swarm. */
function Spotlight({
  participant: p,
  activity: a,
  tab,
  open,
  onTab,
  onToggle,
  onClose,
  onOpenCard,
  onMessage,
}: {
  participant: RoomParticipant;
  activity: RoomActivity;
  tab: SpotTab;
  open: readonly string[];
  onTab: (tab: SpotTab) => void;
  onToggle: (id: string) => void;
  onClose: () => void;
  onOpenCard: ((cardId: string) => void) | undefined;
  onMessage: (() => void) | undefined;
}) {
  const name = visible(p.name);
  const steps = orderedSteps(a.steps);
  const results = new Map(
    steps.flatMap((s) => (s.kind === "tool_result" ? [[s.callId, s]] : [])),
  );
  const items: {
    id: string;
    head: string;
    body: string;
    reasoning?: boolean;
  }[] =
    tab === "thinking"
      ? steps
          .filter((s) => s.kind === "reasoning" || s.kind === "note")
          .map((s) => ({
            id: `step:${s.id}`,
            head: stepLine(s),
            body: s.kind === "reasoning" || s.kind === "note" ? s.text : "",
            reasoning: s.kind === "reasoning",
          }))
      : tab === "tools"
        ? steps.flatMap((s) => {
            if (s.kind !== "tool_call") return [];
            const r = results.get(s.callId);
            return [
              {
                id: `step:${s.id}`,
                head: `${s.tool} · ${r ? r.status : "running"}`,
                body: [
                  `Args: ${JSON.stringify(s.args, null, 2)}`,
                  r ? `Output:\n${r.output}` : "Output: still running…",
                ].join("\n\n"),
              },
            ];
          })
        : a.subagents.map((s) => ({
            id: `swarm:${s.callId}`,
            head: `⚡ ${s.label ?? clip(s.task, 60)} · ${s.status}`,
            body: [
              `Task: ${s.task}`,
              s.output !== undefined ? `Output:\n${s.output}` : "",
            ]
              .filter((x) => x !== "")
              .join("\n\n"),
          }));
  const latestThoughtId =
    tab === "thinking"
      ? [...items].reverse().find((item) => item.reasoning)?.id
      : undefined;
  return (
    <section
      aria-label={`Spotlight: ${name}`}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-accent/50 bg-bg p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <BotAvatar avatar={p.avatar} state={a.state} className="size-10" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className={`font-medium ${wraps}`} dir="auto">
            {name}
          </span>
          <span className={`text-xs text-muted ${wraps}`} dir="auto">
            {[p.roles.join(" · "), p.brain ? visible(p.brain) : undefined]
              .filter((x) => x !== undefined)
              .join(" · ")}
            {" — "}
            {visible(a.summary)}
          </span>
        </div>
        {onMessage ? (
          <button type="button" className={smallButton} onClick={onMessage}>
            Message
          </button>
        ) : null}
        {a.card && onOpenCard ? (
          <button
            type="button"
            className={smallButton}
            onClick={() => a.card && onOpenCard(a.card.id)}
          >
            Open card
          </button>
        ) : null}
        <button
          type="button"
          className={smallButton}
          aria-label="Close spotlight"
          onClick={onClose}
        >
          Close
        </button>
      </div>
      <div role="tablist" aria-label="Spotlight view" className="flex gap-1">
        {SPOT_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => onTab(t.id)}
            className={`min-h-8 rounded-full px-2.5 text-xs ${
              tab === t.id
                ? "bg-accent text-accent-fg"
                : "border border-border text-muted"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted">
          {a.live
            ? tab === "thinking"
              ? "Starting up — waiting for first thoughts…"
              : tab === "swarm"
                ? "No subagents launched yet."
                : "No tool calls yet."
            : a.runId === undefined
              ? "Nothing live yet: this bot is standing by."
              : tab === "swarm"
                ? "No subagents in this run."
                : tab === "tools"
                  ? "No tool calls in this run yet."
                  : "No thoughts or words in this run yet."}
        </p>
      ) : (
        <ol
          aria-label="Spotlight steps"
          className="flex max-h-80 flex-col gap-1 overflow-y-auto"
        >
          {items.map((item) => {
            const expanded =
              item.id === latestThoughtId
                ? !open.includes(item.id)
                : open.includes(item.id);
            return (
              <li key={item.id}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => onToggle(item.id)}
                  className="flex w-full min-w-0 flex-col gap-1 rounded-[10px] border border-border bg-surface px-2 py-1.5 text-left text-xs"
                >
                  <span
                    className={expanded ? `font-medium ${wraps}` : "truncate"}
                    dir="auto"
                  >
                    {visible(item.head)}
                  </span>
                  {expanded && item.body !== "" ? (
                    <pre
                      className={`max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-bg p-1.5 font-mono text-[11px] ${wraps}`}
                    >
                      {visibleKeepingLines(item.body)}
                    </pre>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** The feed: one line per item in Compact mode; owner/Lead chat stays untruncated. */
function RoomChatter({
  items,
  detailed,
}: {
  items: readonly ChatterItem[];
  detailed: boolean;
}) {
  const [open, setOpen] = useState<readonly string[]>([]);
  const listRef = useRef<HTMLOListElement | null>(null);
  const visibleItems = detailed
    ? items
    : items.filter((item) => !item.internal);
  useEffect(() => {
    if (visibleItems.length === 0) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleItems.length]);
  return (
    <section aria-label="Room chatter" className="flex min-w-0 flex-col gap-1">
      <h4 className="text-xs font-medium text-muted">Room chatter</h4>
      {visibleItems.length === 0 ? (
        <p className="text-xs text-muted">
          Quiet so far. Assignments, what the bots say and milestones show up
          here.
        </p>
      ) : (
        <ol
          ref={listRef}
          className="flex max-h-72 flex-col gap-1 overflow-y-auto"
        >
          {visibleItems.map((item) => {
            const expanded = detailed || open.includes(item.id);
            const ownerChat = item.chat && item.speaker === "You";
            return (
              <li key={item.id} data-chatter={item.kind}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen((cur) =>
                      cur.includes(item.id)
                        ? cur.filter((x) => x !== item.id)
                        : [...cur, item.id],
                    )
                  }
                  className={`flex w-full min-w-0 flex-col rounded-[10px] px-2 py-1 text-left text-xs ${
                    ownerChat
                      ? "border border-accent/20 bg-accent/10"
                      : item.chat
                        ? "border border-border bg-surface-2/80"
                        : item.kind === "milestone"
                          ? "bg-accent/10"
                          : item.kind === "swarm"
                            ? "bg-ok/10"
                            : item.kind === "thought"
                              ? "bg-surface-2/60 italic text-muted"
                              : "bg-bg"
                  }`}
                >
                  <span className="flex min-w-0 gap-1.5">
                    <span className="shrink-0 font-medium" dir="auto">
                      {visible(item.speaker)}
                    </span>
                    <span
                      className={
                        expanded || item.chat ? wraps : "min-w-0 truncate"
                      }
                      dir="auto"
                    >
                      {visible(item.text)}
                    </span>
                  </span>
                  {expanded ? (
                    <span
                      className={`text-[11px] text-muted ${wraps}`}
                      dir="auto"
                    >
                      {item.because !== undefined
                        ? `Because: ${visible(item.because)} · `
                        : ""}
                      {timeOf(item.at)}
                      {item.tag !== undefined ? ` · ${visible(item.tag)}` : ""}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** Talk to the room: the Lead or any chosen participant hears it; Re-plan and Export sit beside it. */
function RoomComposer({
  client,
  project,
  bots,
  targets,
  defaultTargetId,
  targetId,
  onTargetChange,
  inputRef,
  leadName,
  hasLead,
  leadBusy,
  onTyping,
  onLeadRun,
}: {
  client: ProjectBotTeamClient;
  project: Project;
  bots: readonly Bot[];
  targets: readonly { id: BotId; name: string; role: string | undefined }[];
  defaultTargetId: BotId | undefined;
  targetId: BotId | undefined;
  onTargetChange: (botId: BotId | undefined) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  leadName: string | undefined;
  hasLead: boolean;
  leadBusy: boolean;
  onTyping: (typing: boolean) => void;
  onLeadRun: (runId: string, botId?: BotId) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"lead" | "replan" | "export" | undefined>(
    undefined,
  );
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [exported, setExported] = useState<ProjectBoardExport | undefined>(
    undefined,
  );
  const clean = text.replace(/\s+/g, " ").trim();
  const selectedTarget = targets.find((t) => t.id === targetId);
  const isDefaultTarget =
    targetId === undefined || targetId === defaultTargetId;

  const run = async (
    kind: "lead" | "replan" | "export",
    call: () => Promise<void>,
  ) => {
    if (busy) return;
    setBusy(kind);
    setMessage(undefined);
    try {
      await call();
    } catch (err) {
      if (
        (err instanceof ClientError && err.kind === "invalid") ||
        (err instanceof RpcError && err.code === ErrorCode.InvalidParams)
      ) {
        setMessage("Keep your message plain text and under 1,000 characters.");
      } else if (err instanceof RpcError && err.code === ErrorCode.Conflict) {
        setMessage(
          "No eligible Project Lead Bot is available for this project.",
        );
      } else {
        setMessage(CONTROL_FAILED);
      }
    } finally {
      setBusy(undefined);
    }
  };

  const ask = () =>
    run("lead", async () => {
      if (clean === "" || !hasLead || leadBusy) return;
      const r =
        targetId && !isDefaultTarget
          ? await client.projectLeadAct(project.id, clean, targetId)
          : await client.projectLeadAct(project.id, clean);
      setText("");
      onTyping(false);
      onLeadRun(r.runId, targetId);
    });

  const markdown = exported ? boardExportMarkdown(exported, bots) : "";
  const activeSpeakerName = isDefaultTarget
    ? leadName
    : (selectedTarget?.name ?? leadName);

  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-border pt-3">
      <form
        className="flex min-w-0 flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        {targets.length > 1 ? (
          <select
            aria-label="Message target"
            className="min-h-9 max-w-40 rounded-card border border-border bg-bg px-2 text-xs text-fg"
            value={targetId ?? ""}
            disabled={!hasLead || leadBusy}
            onChange={(e) =>
              onTargetChange((e.target.value || undefined) as BotId | undefined)
            }
          >
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {visible(t.name)}
              </option>
            ))}
          </select>
        ) : null}
        <input
          ref={inputRef}
          aria-label="Talk to the room"
          className="min-h-9 min-w-0 flex-1 rounded-card border border-border bg-bg px-3 text-sm text-fg placeholder:text-muted"
          value={text}
          maxLength={CARD_ANSWER_MAX}
          disabled={!hasLead}
          placeholder={
            hasLead
              ? isDefaultTarget
                ? `Ask ${visible(leadName ?? "the Lead")} to steer the board…`
                : `Message ${visible(selectedTarget?.name ?? leadName ?? "the bot")}…`
              : "Pick a Project Lead Bot to talk to the room"
          }
          onChange={(e) => {
            setText(e.target.value);
            onTyping(e.target.value.trim() !== "");
          }}
          onBlur={() => onTyping(false)}
        />
        <button
          type="submit"
          className={primary}
          disabled={busy !== undefined || !hasLead || clean === "" || leadBusy}
        >
          {busy === "lead" ? "Asking…" : "Ask"}
        </button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={smallButton}
          disabled={busy !== undefined}
          onClick={() =>
            void run("replan", async () => {
              await client.projectReplan(
                project.id,
                clean === "" ? undefined : clean,
              );
              setMessage(
                "Re-planned. New or changed cards wait for your approval before they run.",
              );
            })
          }
        >
          {busy === "replan" ? "Re-planning…" : "Re-plan"}
        </button>
        {project.workspace.kind === "board" ? (
          <button
            type="button"
            className={smallButton}
            disabled={busy !== undefined}
            onClick={() =>
              void run("export", async () => {
                const r = await client.projectExportBoard(project.id);
                setExported(r.export);
              })
            }
          >
            {busy === "export" ? "Exporting…" : "Export"}
          </button>
        ) : null}
        {exported ? (
          <>
            <span className="text-xs text-muted">
              {exported.completedCount} of {exported.totalCount} cards complete
            </span>
            <button
              type="button"
              className={smallButton}
              onClick={() => {
                navigator.clipboard.writeText(markdown).then(
                  () => setMessage("Copied the board as Markdown."),
                  () =>
                    setMessage(
                      "Couldn't copy. Select the text in Export Board instead.",
                    ),
                );
              }}
            >
              Copy Markdown
            </button>
          </>
        ) : null}
      </div>
      {leadBusy ? (
        <p aria-live="polite" className="text-xs text-muted">
          {`${visible(activeSpeakerName ?? "Lead")} is replying…`}
        </p>
      ) : null}
      {message ? (
        <p aria-live="polite" className="text-xs text-muted">
          {message}
        </p>
      ) : null}
    </div>
  );
}

const timeOf = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Model text with line breaks and tabs kept, every other hidden character made visible. */
function visibleKeepingLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.split("\t").map(visible).join("\t"))
    .join("\n");
}
