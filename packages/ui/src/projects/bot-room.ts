/**
 * The Live Room's view model (`BotCallRoom`): who is in the "call", what each of them is doing
 * right now, and the room's chatter — pure, so the rules are tested without a screen.
 *
 * Participants are the project's Bot Team (Lead, Planner, the Worker roster — or every eligible
 * bot when none is picked) plus any bot a card names. A dev-team project has no bots: the cards'
 * bots stand in, else the Hub's tiers.
 *
 * Every string here that came from a model or a bot (titles, thoughts, tool output, notes, bot
 * names) is untrusted text: the component renders it as text children through `visible`, never
 * as HTML (INV-21).
 */
import type { SubagentActivity } from "@bokybot/client";
import {
  type Bot,
  type Card,
  type CardNote,
  type DevTier,
  DevTier as DevTierSchema,
  type Project,
  type ProjectUpdateNote,
  type Run,
  TERMINAL_RUN_STATUSES,
  type TraceStep,
} from "@bokybot/protocol";
import type { State } from "../bots/pixel-avatar.ts";
import {
  botBrainLabel,
  botById,
  cardActive,
  clip,
  eligibleBots,
  isBotProject,
  NOTE_AUTHOR_LABEL,
} from "./bot-board.ts";

export type RoomRole = "Lead" | "Planner" | "Worker";

/** One tile in the call: a bot, or (dev-team project) one of the Hub's tiers. */
export interface RoomParticipant {
  /** The bot id, or `tier:<tier>`. */
  key: string;
  bot: Bot | undefined;
  /** Owner text: render through `visible`. */
  name: string;
  avatar: string | undefined;
  /** First is the one the nameplate shows. */
  roles: RoomRole[];
  /** "Claude Code", "API", a tier's model… */
  brain: string | undefined;
  tier?: DevTier | undefined;
}

/** A finished card or Lead answer still reads as "done" for this long. */
export const RECENT_MS = 5 * 60_000;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The room's participants, Lead first, then Planner, then the workers. */
export function roomParticipants(
  project: Project,
  cards: readonly Card[],
  bots: readonly Bot[],
): RoomParticipant[] {
  const list: RoomParticipant[] = [];
  /** `soft`: joins the room, but adds no role to someone already in it. */
  const add = (id: string, role: RoomRole, soft = false) => {
    const existing = list.find((p) => p.key === id);
    if (existing) {
      if (!soft && !existing.roles.includes(role)) existing.roles.push(role);
      return;
    }
    const bot = botById(bots, id);
    list.push({
      key: id,
      bot,
      name: bot?.name ?? "A bot",
      avatar: bot?.avatar,
      roles: [role],
      brain: bot ? botBrainLabel(bot) : undefined,
    });
  };
  if (isBotProject(project)) {
    const team = project.botTeam;
    if (team?.leadBotId) add(team.leadBotId, "Lead");
    if (team?.plannerBotId) add(team.plannerBotId, "Planner");
    const roster = team?.workerBotIds ?? [];
    if (roster.length > 0) {
      for (const id of roster) add(id, "Worker");
    } else {
      for (const b of eligibleBots(bots)) add(b.id, "Worker", true);
    }
  }
  // A pinned or assigned bot outside the roster still joins (and a dev team's bots do too).
  for (const c of cards) {
    const id = c.assigneeBotId ?? c.pinnedBotId;
    if (id) add(id, "Worker", true);
  }
  if (list.length === 0 && !isBotProject(project)) {
    const used = DevTierSchema.options.filter((t) =>
      cards.some((c) => c.tier === t),
    );
    const tiers: readonly DevTier[] =
      used.length > 0
        ? [...used].reverse()
        : project.team
          ? (["high", "medium", "low"] as const)
          : [];
    for (const tier of tiers) {
      list.push({
        key: `tier:${tier}`,
        bot: undefined,
        name: `${capital(tier)} tier`,
        avatar: undefined,
        roles: ["Worker"],
        brain: project.team?.tiers[tier]?.model,
        tier,
      });
    }
  }
  return list;
}

/** The cards a participant works: its bot's, or (a tier) the tier's cards no bot holds. */
export function participantCards(
  p: RoomParticipant,
  cards: readonly Card[],
): Card[] {
  if (p.tier !== undefined) {
    return cards.filter(
      (c) =>
        c.tier === p.tier &&
        c.assigneeBotId === undefined &&
        c.pinnedBotId === undefined,
    );
  }
  return cards.filter((c) => (c.assigneeBotId ?? c.pinnedBotId) === p.key);
}

/** What one participant is doing now, for its tile and the Spotlight. */
export interface RoomActivity {
  state: State;
  /** The one-line status (may hold a card title or tool name: render through `visible`). */
  summary: string;
  /** Detailed mode's extra line: the latest thought, words or tool step. */
  detail: string | undefined;
  /** The card it works or last worked, for "Open card". */
  card: Card | undefined;
  /** The run behind the activity (card run or the Lead's run). */
  runId: string | undefined;
  steps: readonly TraceStep[];
  subagents: readonly SubagentActivity[];
  /** Thinking, talking, working or listening: the tile glows and its waveform moves. */
  live: boolean;
}

export interface RoomInputs {
  project: Project;
  cards: readonly Card[];
  runOf?: ((runId: string) => Run | undefined) | undefined;
  traceOf?: ((runId: string) => readonly TraceStep[]) | undefined;
  subagentsOf?: ((runId: string) => readonly SubagentActivity[]) | undefined;
  /** The Project Lead's (or targeted room bot's) current run, from whichever composer asked. */
  leadRunId?: string | undefined;
  /** Explicit bot currently targeted by the room composer / active leadRunId. */
  leadTargetBotId?: string | undefined;
  /** The owner is typing in the room's composer. */
  typing?: boolean | undefined;
  now: number;
}

const LIVE_STATES: readonly State[] = [
  "thinking",
  "talking",
  "working",
  "listening",
];

/** A trace step in a line: "web_search", "Thought: …", "Said: …". */
export function stepLine(step: TraceStep): string {
  switch (step.kind) {
    case "reasoning":
      return `Thought: ${clip(step.text.replace(/\s+/g, " ").trim(), 160)}`;
    case "note":
      return `Said: ${clip(step.text.replace(/\s+/g, " ").trim(), 160)}`;
    case "tool_call":
      return `Tool: ${step.tool}`;
    case "tool_result":
      return `Result: ${step.status}`;
  }
}

/** Steps in run order. */
export function orderedSteps(steps: readonly TraceStep[]): TraceStep[] {
  return [...steps].sort(
    (a, b) => a.index - b.index || a.startedAt - b.startedAt,
  );
}

/** What a live run's trace says it is doing: a tool in flight, thinking, or talking. */
export function traceState(steps: readonly TraceStep[]): {
  state: State;
  tool: string | undefined;
  detail: string | undefined;
} {
  const ordered = orderedSteps(steps);
  const resulted = new Set(
    ordered.flatMap((s) => (s.kind === "tool_result" ? [s.callId] : [])),
  );
  const calls = ordered.filter(
    (s): s is Extract<TraceStep, { kind: "tool_call" }> =>
      s.kind === "tool_call",
  );
  const open = [...calls].reverse().find((c) => !resulted.has(c.callId));
  const lastTool = open ?? calls.at(-1);
  const last = ordered.at(-1);
  const spoken = [...ordered]
    .reverse()
    .find((s) => s.kind === "reasoning" || s.kind === "note");
  const detail = spoken ? stepLine(spoken) : last ? stepLine(last) : undefined;
  if (open) return { state: "working", tool: open.tool, detail };
  if (last?.kind === "note")
    return { state: "talking", tool: undefined, detail };
  return { state: "thinking", tool: lastTool?.tool, detail };
}

const running = (run: Run | undefined) =>
  run === undefined || !TERMINAL_RUN_STATUSES.includes(run.status);

function liveSummary(
  state: State,
  what: string | undefined,
  tool: string | undefined,
): string {
  const verb =
    state === "working"
      ? "Working"
      : state === "talking"
        ? "Talking"
        : "Thinking";
  if (what === undefined) {
    return state === "working" && tool ? `Working · ${tool}` : `${verb}…`;
  }
  return state === "working" && tool
    ? `${verb}: ${what} · ${tool}`
    : `${verb}: ${what}`;
}

/** One participant's live state, from the Lead's run, its card runs and the board. */
export function participantActivity(
  p: RoomParticipant,
  input: RoomInputs,
): RoomActivity {
  const {
    project,
    runOf,
    traceOf,
    subagentsOf,
    leadRunId,
    leadTargetBotId,
    now,
  } = input;
  const mine = participantCards(p, input.cards);
  const isPlanner = p.roles.includes("Planner");
  const isLead =
    p.roles.includes("Lead") ||
    (isPlanner && project.botTeam?.leadBotId === undefined);
  const isRoomTarget =
    leadTargetBotId !== undefined ? p.bot?.id === leadTargetBotId : isLead;
  const planRunId = isPlanner ? project.planRunId : undefined;
  const planRun = planRunId ? runOf?.(planRunId) : undefined;
  const idle = (
    state: State,
    summary: string,
    card?: Card,
    detail?: string,
    runId?: string,
  ): RoomActivity => ({
    state,
    summary,
    detail,
    card,
    runId,
    steps: runId ? (traceOf?.(runId) ?? []) : [],
    subagents: runId ? (subagentsOf?.(runId) ?? []) : [],
    live: LIVE_STATES.includes(state),
  });

  // 1. The owner asked the Lead (or a targeted room bot) and its turn is still going.
  const leadRun = isRoomTarget && leadRunId ? runOf?.(leadRunId) : undefined;
  if (isRoomTarget && leadRunId && running(leadRun)) {
    const steps = traceOf?.(leadRunId) ?? [];
    const t = traceState(steps);
    const waiting = leadRun?.status === "awaiting_approval";
    return {
      state: waiting ? "review" : t.state,
      summary: waiting
        ? "Waiting on you"
        : liveSummary(t.state, undefined, t.tool),
      detail: t.detail,
      card: undefined,
      runId: leadRunId,
      steps,
      subagents: subagentsOf?.(leadRunId) ?? [],
      live: !waiting,
    };
  }

  // 2. A card it works is running.
  const active = mine.find((c) =>
    cardActive(c, c.runId ? runOf?.(c.runId) : undefined),
  );
  if (active) {
    const run = active.runId ? runOf?.(active.runId) : undefined;
    const steps = active.runId ? (traceOf?.(active.runId) ?? []) : [];
    const subagents = active.runId ? (subagentsOf?.(active.runId) ?? []) : [];
    if (run?.status === "awaiting_approval" || active.needsYou) {
      return {
        state: "review",
        summary: "Waiting on you",
        detail: `On: ${active.title}`,
        card: active,
        runId: active.runId,
        steps,
        subagents,
        live: false,
      };
    }
    const t =
      steps.length > 0
        ? traceState(steps)
        : { state: "working" as State, tool: undefined, detail: undefined };
    return {
      state: t.state,
      summary: liveSummary(t.state, active.title, t.tool),
      detail: t.detail,
      card: active,
      runId: active.runId,
      steps,
      subagents,
      live: true,
    };
  }

  // 3. A card of its waits on the owner.
  const asks = mine.find((c) => c.needsYou !== undefined);
  if (asks) {
    return idle(
      "review",
      "Waiting on you",
      asks,
      `On: ${asks.title}`,
      asks.runId,
    );
  }
  const reviewing = mine.find((c) => c.column === "for_review");
  if (reviewing) {
    return idle(
      "review",
      `In review: ${reviewing.title}`,
      reviewing,
      undefined,
      reviewing.runId,
    );
  }

  // 4. The Planner is breaking the goal into cards (initial plan or live re-plan).
  if (
    isPlanner &&
    (project.status === "planning" ||
      (planRunId !== undefined && planRun !== undefined && running(planRun)))
  ) {
    const steps = planRunId ? (traceOf?.(planRunId) ?? []) : [];
    const subagents = planRunId ? (subagentsOf?.(planRunId) ?? []) : [];
    const t =
      steps.length > 0
        ? traceState(steps)
        : { state: "thinking" as State, tool: undefined, detail: undefined };
    return {
      state: t.state,
      summary: "Planning the board",
      detail: t.detail,
      card: undefined,
      runId: planRunId,
      steps,
      subagents,
      live: true,
    };
  }

  // 5. The owner is typing to this room participant.
  if (isRoomTarget && input.typing) return idle("listening", "Listening…");

  // 6. How its last piece of work ended.
  if (isRoomTarget && leadRunId && leadRun) {
    if (leadRun.status === "failed") {
      return idle(
        "error",
        "Hit an error answering you",
        undefined,
        leadRun.error?.message,
        leadRunId,
      );
    }
    if (
      leadRun.status === "succeeded" &&
      (leadRun.finishedAt ?? 0) >= now - RECENT_MS
    ) {
      return idle(
        "done",
        "Done: answered you",
        undefined,
        undefined,
        leadRunId,
      );
    }
  }
  const recent = [...mine].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (recent) {
    const run = recent.runId ? runOf?.(recent.runId) : undefined;
    if (run?.status === "failed" && recent.column !== "complete") {
      return idle(
        "error",
        `Error: ${recent.title}`,
        recent,
        run.error?.message,
        recent.runId,
      );
    }
    if (recent.column === "complete" && recent.updatedAt >= now - RECENT_MS) {
      return idle(
        "done",
        `Done: ${recent.title}`,
        recent,
        undefined,
        recent.runId,
      );
    }
  }
  if (isPlanner && planRunId && planRun) {
    if (planRun.status === "failed") {
      return idle(
        "error",
        "Planning failed",
        undefined,
        planRun.error?.message,
        planRunId,
      );
    }
    if (
      planRun.status === "succeeded" &&
      (planRun.finishedAt ?? 0) >= now - RECENT_MS
    ) {
      const planSteps = traceOf?.(planRunId) ?? [];
      return idle(
        "done",
        "Done: planned the board",
        undefined,
        traceState(planSteps).detail,
        planRunId,
      );
    }
  }
  return idle(
    "idle",
    "Standing by",
    recent,
    undefined,
    recent?.runId ?? planRunId,
  );
}

/** The header's call status. */
export function callStatus(activities: readonly RoomActivity[]): {
  active: number;
  swarm: number;
} {
  return {
    active: activities.filter((a) => a.live).length,
    swarm: activities.reduce(
      (n, a) => n + a.subagents.filter((s) => s.status === "running").length,
      0,
    ),
  };
}

/** One line of the room's chatter. Every string is untrusted: render through `visible`. */
export interface ChatterItem {
  id: string;
  at: number;
  kind: "note" | "say" | "thought" | "swarm" | "milestone";
  speaker: string;
  text: string;
  because?: string | undefined;
  /** True for conversational owner/Lead/bot chat messages rendered untruncated in Compact mode. */
  chat?: true | undefined;
  /** True for low-signal orchestrator heartbeats hidden in Compact mode and visible in Detailed mode. */
  internal?: true | undefined;
  /** The model or status behind it, for Detailed mode. */
  tag?: string | undefined;
  cardId?: string | undefined;
}

/** The newest this many lines are kept. */
export const CHATTER_MAX = 60;

const ROOM_CHAT_REASONS = new Set([
  "Plan ready",
  "Room message",
  "Lead reply",
  "Lead error",
  "Bot message",
  "Bot reply",
  "Owner comment",
  "Lead comment",
]);

const chatterKey = (speaker: string, text: string) =>
  `${speaker}\0${text.replace(/\s+/g, " ").trim()}`;

/**
 * Notes (Lead assignments, orchestrator matches, reviewer verdicts), live bot thoughts and
 * speech, card deliverables, subagent launches and milestones, oldest first.
 */
export function roomChatter(input: {
  notes: readonly CardNote[];
  updates?: readonly ProjectUpdateNote[] | undefined;
  cards?: readonly Card[] | undefined;
  bots: readonly Bot[];
  participants: readonly RoomParticipant[];
  activities: ReadonlyMap<string, RoomActivity>;
}): ChatterItem[] {
  const items = new Map<string, ChatterItem>();
  const seenNoteSignatures = new Set<string>();
  for (const note of input.notes) {
    const speaker =
      (note.botId ? botById(input.bots, note.botId)?.name : undefined) ??
      NOTE_AUTHOR_LABEL[note.author];
    const isChat = ROOM_CHAT_REASONS.has(note.reason);
    const isInternal =
      note.author === "orchestrator" &&
      (note.text.startsWith("watchdog:") || note.text === "Worker matched");
    seenNoteSignatures.add(chatterKey(speaker, note.text));
    items.set(`note:${note.id}`, {
      id: `note:${note.id}`,
      at: note.createdAt,
      kind: "note",
      speaker,
      text: note.text,
      because: isChat ? undefined : note.reason,
      ...(isChat ? { chat: true as const } : {}),
      ...(isInternal ? { internal: true as const } : {}),
      tag: note.model?.model,
      cardId: note.cardId,
    });
  }
  for (const p of input.participants) {
    const a = input.activities.get(p.key);
    if (!a) continue;
    for (const step of a.steps) {
      if (step.kind === "reasoning") {
        const clean = step.text.replace(/\s+/g, " ").trim();
        if (clean === "") continue;
        items.set(`thought:${step.id}`, {
          id: `thought:${step.id}`,
          at: step.startedAt,
          kind: "thought",
          speaker: p.name,
          text: clean,
          tag: "thinking",
          cardId: a.card?.id,
        });
        continue;
      }
      if (step.kind !== "note") continue;
      if (seenNoteSignatures.has(chatterKey(p.name, step.text))) continue;
      items.set(`say:${step.id}`, {
        id: `say:${step.id}`,
        at: step.startedAt,
        kind: "say",
        speaker: p.name,
        text: step.text,
        tag: step.level === "info" ? undefined : step.level,
        cardId: a.card?.id,
      });
    }
    for (const s of a.subagents) {
      const id = `swarm:${a.runId ?? p.key}:${s.callId}`;
      items.set(id, {
        id,
        at: s.startedAt,
        kind: "swarm",
        speaker: p.name,
        text: `⚡ launched ${s.label ?? s.task}`,
        because: s.label !== undefined ? s.task : undefined,
        tag: s.status,
        cardId: a.card?.id,
      });
    }
  }
  for (const card of input.cards ?? []) {
    if (card.column !== "for_review" && card.column !== "complete") continue;
    const preview = card.outputPreview?.trim();
    if (!preview) continue;
    const botName =
      (card.assigneeBotId
        ? botById(input.bots, card.assigneeBotId)?.name
        : undefined) ?? "Worker";
    items.set(`deliverable:${card.id}`, {
      id: `deliverable:${card.id}`,
      at: card.updatedAt,
      kind: "say",
      speaker: botName,
      text: preview,
      because: card.title,
      tag: card.column === "complete" ? "completed" : "for review",
      cardId: card.id,
    });
  }
  (input.updates ?? []).forEach((u, i) => {
    const id = `update:${u.createdAt}:${i}`;
    items.set(id, {
      id,
      at: u.createdAt,
      kind: "milestone",
      speaker: u.kind === "urgent" ? "Needs you" : "Milestone",
      text: u.text,
    });
  });
  return [...items.values()]
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
    .slice(-CHATTER_MAX);
}
