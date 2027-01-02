/**
 * Global Command Palette (`Cmd+K` / `Ctrl+K`) command registry, fuzzy subsequence scorer,
 * and `bokybot:ui-mode` Basic/Advanced settings mode synchronization.
 *
 * Pure and dependency-free so unit tests exercise scoring, filtering, and mode persistence
 * directly without a DOM.
 */
import {
  type Bot,
  type BotBrain,
  type BrainView,
  type Conversation,
  enabledModels,
  formatModelPricingCompact,
  type ModelPricing,
  type ProviderView,
  type ReasoningEffort,
  type Routine,
  type Task,
} from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";
import { brainOfBot } from "../brains/BrainPicker.tsx";
import {
  isPendingScheduledTask,
  isQueuedTask,
} from "../projects/task-state.ts";
import { visible } from "../shared/text.ts";
import type { Theme, ThemeSchemeId } from "../theme.ts";
import { THEME_CATALOG } from "../themes/catalog.ts";

export const UI_MODE_STORAGE_KEY = "bokybot:ui-mode";
export const UI_MODE_EVENT = "bokybot:ui-mode";
export type UiMode = "basic" | "advanced";

export interface UiModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): UiModeStorage | undefined {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    return typeof globalThis.localStorage === "undefined"
      ? undefined
      : globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readUiMode(storage?: UiModeStorage | null): UiMode {
  const store =
    storage === undefined ? defaultStorage() : (storage ?? undefined);
  try {
    const raw = store?.getItem(UI_MODE_STORAGE_KEY);
    if (raw === "advanced" || raw === "basic") return raw;
    // Seamless interop if another component stored boolean/alternate mode keys.
    const alt =
      store?.getItem("boky.ui.mode") ?? store?.getItem("bokybot.settingsMode");
    if (alt === "advanced" || alt === "basic") return alt;
    if (store?.getItem("boky.ui.advanced") === "1") return "advanced";
  } catch {
    // Private browsing or locked storage falls back to basic.
  }
  return "basic";
}

export function writeUiMode(
  mode: UiMode,
  storage?: UiModeStorage | null,
): UiMode {
  const store =
    storage === undefined ? defaultStorage() : (storage ?? undefined);
  try {
    store?.setItem(UI_MODE_STORAGE_KEY, mode);
    store?.setItem("boky.ui.mode", mode);
  } catch {
    // Ignore storage quota / private-mode write errors.
  }
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function"
  ) {
    try {
      const EventCtor =
        (window as unknown as { CustomEvent?: typeof CustomEvent })
          .CustomEvent ?? globalThis.CustomEvent;
      if (typeof EventCtor === "function") {
        window.dispatchEvent(
          new EventCtor(UI_MODE_EVENT, { detail: { mode } }),
        );
      }
    } catch {
      // Ignore synthetic event errors in minimal test environments.
    }
  }
  return mode;
}

export function toggleUiMode(storage?: UiModeStorage | null): UiMode {
  const next: UiMode =
    readUiMode(storage) === "advanced" ? "basic" : "advanced";
  return writeUiMode(next, storage);
}

export function useUiMode(): {
  mode: UiMode;
  setMode: (next: UiMode) => void;
  toggle: () => UiMode;
} {
  const [mode, setModeState] = useState<UiMode>(() => readUiMode());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = (event?: Event) => {
      const detail = (event as CustomEvent<{ mode?: unknown }> | undefined)
        ?.detail;
      if (detail?.mode === "basic" || detail?.mode === "advanced") {
        setModeState(detail.mode);
        return;
      }
      setModeState(readUiMode());
    };
    window.addEventListener(UI_MODE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(UI_MODE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const setMode = useCallback((next: UiMode) => {
    setModeState(writeUiMode(next));
  }, []);

  const toggle = useCallback(() => {
    const next = toggleUiMode();
    setModeState(next);
    return next;
  }, []);

  return { mode, setMode, toggle };
}

// ── Fuzzy scoring ───────────────────────────────────────────────────────────────

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1] ?? "";
  const curr = text[index] ?? "";
  if (/[\s\-_./:()·]/.test(prev)) return true;
  return /[a-z0-9]/.test(prev) && /[A-Z]/.test(curr);
}

/**
 * Scores a single non-empty query token against `candidate`.
 * Returns `null` when `token` is not a subsequence of `candidate`.
 */
export function fuzzyTokenScore(
  token: string,
  candidate: string,
): number | null {
  const needle = token.toLowerCase();
  if (needle.length === 0) return 0;
  const hay = candidate.toLowerCase();
  if (needle.length > hay.length) return null;

  // Fast path: contiguous substring match gets highest base score.
  const exactIdx = hay.indexOf(needle);
  if (exactIdx !== -1) {
    let score = 100 + needle.length * 12;
    if (exactIdx === 0) score += 80;
    else if (isWordBoundary(candidate, exactIdx)) score += 50;
    score -= Math.min(30, Math.floor(hay.length / 4));
    return score;
  }

  // Subsequence match with boundary and consecutive-run bonuses.
  let score = 0;
  let hayIdx = 0;
  let prevMatch = -2;
  for (let i = 0; i < needle.length; i++) {
    const ch = needle[i] ?? "";
    const found = hay.indexOf(ch, hayIdx);
    if (found === -1) return null;
    score += 10;
    if (found === prevMatch + 1) {
      score += 22;
    } else {
      const gap = prevMatch >= 0 ? found - prevMatch - 1 : found;
      score -= Math.min(18, gap);
    }
    if (isWordBoundary(candidate, found)) {
      score += found === 0 ? 35 : 24;
    }
    prevMatch = found;
    hayIdx = found + 1;
  }
  return score;
}

/**
 * Multi-token fuzzy score: splits `query` on whitespace and requires every token
 * to match `candidate`. Returns `null` if any token fails to match.
 */
export function fuzzyScore(query: string, candidate: string): number | null {
  const trimmed = query.trim();
  if (trimmed === "") return 0;
  const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
  let total = 0;
  for (const token of tokens) {
    const part = fuzzyTokenScore(token, candidate);
    if (part === null) return null;
    total += part;
  }
  return total;
}

export type PaletteSection =
  | "Triage & Supervision"
  | "Brain & Effort"
  | "Bots"
  | "Threads"
  | "Tasks & Routines"
  | "Navigation & Settings"
  | "Preferences";

export interface PaletteCommand {
  readonly id: string;
  readonly section: PaletteSection;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly badge?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly keywords?: readonly string[] | undefined;
  readonly danger?: boolean | undefined;
  readonly run: () => void | Promise<void>;
}

/**
 * Filters and ranks `commands` against `query`. Empty query preserves original order.
 */
export function filterCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const trimmed = query.trim();
  if (trimmed === "") return [...commands];

  const scored: { cmd: PaletteCommand; score: number; index: number }[] = [];
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    if (!cmd) continue;
    const corpus = [
      cmd.title,
      cmd.subtitle ?? "",
      cmd.section,
      cmd.badge ?? "",
      ...(cmd.keywords ?? []),
    ].join(" ");
    const fullScore = fuzzyScore(trimmed, corpus);
    if (fullScore === null) continue;
    const titleScore = fuzzyScore(trimmed, cmd.title);
    const score = fullScore + (titleScore !== null ? titleScore : 0);
    scored.push({ cmd, score, index: i });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.cmd);
}

// ── Command generation ──────────────────────────────────────────────────────────

export interface QuickBrainOption {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string | undefined;
  readonly pricing?: ModelPricing | undefined;
  readonly brain: BotBrain;
}

export function buildQuickBrainOptions(
  brains: readonly BrainView[],
  providers: readonly ProviderView[],
  currentEffort?: ReasoningEffort | undefined,
): QuickBrainOption[] {
  const options: QuickBrainOption[] = [];
  /** The current level when the model takes it, else its middle one. */
  const effortFor = (levels: readonly string[]): ReasoningEffort | undefined =>
    currentEffort && levels.includes(currentEffort)
      ? currentEffort
      : (levels[Math.floor(levels.length / 2)] as ReasoningEffort | undefined);
  for (const b of brains) {
    if (!b.ready || b.ref.kind !== "harness") continue;
    if (b.models && b.models.length > 0) {
      for (const m of b.models) {
        const effort = effortFor(m.reasoning ?? []);
        options.push({
          id: `${b.id}:${m.id}`,
          label: `${m.label ?? m.id}`,
          subtitle: b.label,
          brain: {
            kind: "harness",
            runtimeId: b.ref.runtimeId,
            accountId: b.ref.accountId,
            model: m.id,
            ...(effort ? { reasoning: effort } : {}),
          },
        });
      }
    } else {
      options.push({
        id: b.id,
        label: b.label,
        subtitle: b.account,
        brain: {
          kind: "harness",
          runtimeId: b.ref.runtimeId,
          accountId: b.ref.accountId,
        },
      });
    }
  }
  for (const b of brains) {
    if (!b.ready || b.ref.kind !== "api" || !b.sharedBy) continue;
    for (const m of b.models.slice(0, 12)) {
      const effort = effortFor(m.reasoning);
      options.push({
        id: `${b.id}:${m.id}`,
        label: m.label ?? m.id,
        subtitle: `${b.label} – from ${b.sharedBy.ownerName}`,
        ...(m.pricing ? { pricing: m.pricing } : {}),
        brain: {
          kind: "api",
          providerId: b.ref.providerId,
          model: m.id,
          ...(effort ? { reasoning: effort } : {}),
        },
      });
    }
  }
  for (const p of providers) {
    if (!p.enabled) continue;
    const available = enabledModels(p.models, p.modelFilter);
    for (const modelId of available.slice(0, 12)) {
      const modelEfforts =
        p.reasoning && Object.hasOwn(p.reasoning, modelId)
          ? (p.reasoning[modelId]?.levels ?? [])
          : p.reasoning && Object.keys(p.reasoning).length > 0
            ? []
            : undefined;
      const effort =
        modelEfforts === undefined ? currentEffort : effortFor(modelEfforts);
      const pricing =
        p.auth === "oauth" || p.subscription !== undefined
          ? undefined
          : p.pricing?.[modelId];
      options.push({
        id: `api:${p.id}:${modelId}`,
        label: modelId,
        subtitle: `${p.name} API`,
        ...(pricing ? { pricing } : {}),
        brain: {
          kind: "api",
          providerId: p.id,
          model: modelId,
          ...(effort ? { reasoning: effort } : {}),
        },
      });
    }
  }
  return options;
}

const EFFORT_LEVELS: readonly {
  id: ReasoningEffort;
  label: string;
  keywords: readonly string[];
}[] = [
  { id: "low", label: "Low", keywords: ["fast", "quick", "effort: low"] },
  {
    id: "medium",
    label: "Medium",
    keywords: ["balanced", "med", "effort: medium"],
  },
  { id: "high", label: "High", keywords: ["deep", "effort: high"] },
  {
    id: "xhigh",
    label: "Max (xhigh)",
    keywords: ["max", "xhigh", "ultra", "effort: xhigh"],
  },
];

const SETTINGS_TARGETS: readonly {
  section: string;
  title: string;
  subtitle: string;
  keywords: readonly string[];
  ownerOnly?: boolean;
}[] = [
  {
    section: "bots",
    title: "Settings: Bots",
    subtitle: "Configure bots, tools, permissions, and avatars",
    keywords: ["bot config", "assistants", "instructions"],
  },
  {
    section: "brains",
    title: "Settings: Brains & Models",
    subtitle: "AI subscriptions, harnesses, and API keys",
    keywords: ["claude", "codex", "gemini", "grok", "openai", "providers"],
  },
  {
    section: "connectors",
    title: "Settings: Connectors, MCP & External Apps",
    subtitle: "Email, Calendar, MCP servers, External Bot Bridge, Git",
    keywords: ["email", "calendar", "composio", "integrations", "git"],
  },
  {
    section: "connectors",
    title: "Open MCP Servers",
    subtitle: "Manage remote Model Context Protocol servers in Connectors",
    keywords: ["mcp", "bokydo", "model context protocol", "tools"],
  },
  {
    section: "connectors",
    title: "Open External Apps & Bot Bridge",
    subtitle: "Webhooks, tokens, and external bot bridge apps",
    keywords: ["external apps", "bridge", "webhooks", "hermes", "grokbot"],
  },
  {
    section: "devices",
    title: "Settings: Devices",
    subtitle: "Paired Macs, PCs, servers, and mobile nodes",
    keywords: ["nodes", "machines", "ssh", "desktop"],
  },
  {
    section: "security",
    title: "Settings: Security and Approvals",
    subtitle: "Default approval mode and per-bot, per-device overrides",
    keywords: ["approvals", "paranoid", "auto", "yolo", "safety", "policy"],
  },
  {
    section: "vault",
    title: "Settings: Secret Vault",
    subtitle: "API keys, logins, passkeys, cards, and quarantined secrets",
    keywords: ["secrets", "passwords", "quarantine", "safety"],
  },
  {
    section: "memory",
    title: "Settings: Memory",
    subtitle: "Long-term bot memory and user preferences",
    keywords: ["remember", "facts"],
  },
  {
    section: "registry",
    title: "Settings: Registry",
    subtitle: "Install signed skills and extensions",
    keywords: ["skills", "plugins", "index"],
  },
  {
    section: "account",
    title: "Settings: My account",
    subtitle: "Profile, theme, sign-in, passkeys, and notifications",
    keywords: ["account", "profile", "password", "passkey", "notifications"],
  },
  {
    section: "users",
    title: "Settings: Users",
    subtitle: "Create accounts, reset passphrases, and manage Hub users",
    keywords: ["users", "people", "members", "invite", "passphrase"],
    ownerOnly: true,
  },
  {
    section: "advanced",
    title: "Settings: Advanced & Features",
    subtitle: "Feature flags, Hub updates, and drafted skills",
    keywords: ["labs", "flags", "updates", "skills"],
  },
];

export interface PaletteCommandContext {
  bots: readonly Bot[];
  activeBot?: Bot | undefined;
  canEditActiveBot?: boolean | undefined;
  conversations: readonly Conversation[];
  selectedConversation?: Conversation | undefined;
  tasks?: readonly Task[] | undefined;
  routines?: readonly Routine[] | undefined;
  brains?: readonly BrainView[] | undefined;
  providers?: readonly ProviderView[] | undefined;
  needsYouCount?: number | undefined;
  splitOpen?: boolean | undefined;
  activeRunId?: string | undefined;
  uiMode: UiMode;
  theme?: Theme | undefined;
  scheme?: ThemeSchemeId | undefined;
  routinesEnabled?: boolean | undefined;
  tasksEnabled?: boolean | undefined;
  isOwner?: boolean | undefined;
  onSelectBot: (botId: Bot["id"]) => void;
  onSelectConversation: (conversationId: Conversation["id"]) => void;
  onCreateTopic?: ((botId: Bot["id"]) => void | Promise<void>) | undefined;
  onRestartConversation?:
    | ((conversationId: Conversation["id"]) => void | Promise<void>)
    | undefined;
  onStopRun?: ((runId: string) => void | Promise<void>) | undefined;
  onChangeBrain?:
    | ((botId: Bot["id"], brain: BotBrain) => void | Promise<void>)
    | undefined;
  onOpenNeedsYou: () => void;
  onToggleSplitPane: () => void;
  onOpenWorktreeDiff: () => void;
  onOpenSupervision: () => void;
  onOpenTasks?: (() => void) | undefined;
  onSelectTask?: ((taskId: Task["id"]) => void) | undefined;
  onOpenRoutines?: (() => void) | undefined;
  onOpenWiki: () => void;
  onOpenSettingsSection: (section: string) => void;
  onToggleUiMode: () => void;
  onSetTheme?: ((theme: Theme) => void) | undefined;
  onSetScheme?: ((scheme: ThemeSchemeId) => void) | undefined;
}

export function buildPaletteCommands(
  ctx: PaletteCommandContext,
): PaletteCommand[] {
  const cmds: PaletteCommand[] = [];
  const needsCount = ctx.needsYouCount ?? 0;

  // 1. Triage & Supervision (Needs You first when pending > 0!)
  cmds.push({
    id: "triage:needs-you",
    section: "Triage & Supervision",
    title: 'Open "Needs You" Inbox',
    subtitle:
      needsCount > 0
        ? `${needsCount} pending ${needsCount === 1 ? "item awaits" : "items await"} your decision`
        : "Approvals, blocked tasks, external app requests, and failed routines",
    ...(needsCount > 0 ? { badge: `${needsCount} pending` } : {}),
    keywords: [
      "inbox",
      "triage",
      "approvals",
      "waiting",
      "blocked",
      "failed",
      "attention",
    ],
    run: ctx.onOpenNeedsYou,
  });

  if (ctx.activeRunId && ctx.onStopRun) {
    const runId = ctx.activeRunId;
    const stop = ctx.onStopRun;
    cmds.push({
      id: "run:stop",
      section: "Triage & Supervision",
      title: "Stop Active Run",
      subtitle: ctx.activeBot
        ? `Cancel ${visible(ctx.activeBot.name)}'s in-flight turn`
        : "Cancel the current run immediately",
      shortcut: "Esc",
      danger: true,
      keywords: ["cancel", "abort", "halt", "kill"],
      run: () => stop(runId),
    });
  }

  cmds.push({
    id: "supervision:toggle-split",
    section: "Triage & Supervision",
    title: ctx.splitOpen
      ? "Close Desktop Split-Pane Drawer"
      : "Open Desktop Split-Pane Drawer",
    subtitle:
      "Dock Live Supervision, Needs You, and Worktree Diff side-by-side",
    keywords: ["split", "drawer", "dock", "pane", "side-by-side"],
    run: ctx.onToggleSplitPane,
  });

  cmds.push({
    id: "supervision:worktree-diff",
    section: "Triage & Supervision",
    title: "Inspect Git Worktree Diff",
    subtitle: ctx.activeBot
      ? `View live unified git diff for ${visible(ctx.activeBot.name)}'s workspace`
      : "View live unified git diff in the split pane",
    keywords: ["git", "diff", "worktree", "changes", "patch", "repo"],
    run: ctx.onOpenWorktreeDiff,
  });

  cmds.push({
    id: "supervision:live-tools",
    section: "Triage & Supervision",
    title: "Inspect Live Tool Calls & Run Diffs",
    subtitle: "Watch streaming tool calls, elapsed times, and file edits",
    keywords: ["trace", "supervision", "tools", "live", "stream"],
    run: ctx.onOpenSupervision,
  });

  // 2. Active Bot Brain / Model / Effort Quick Switch
  if (ctx.activeBot && ctx.canEditActiveBot && ctx.onChangeBrain) {
    const bot = ctx.activeBot;
    const changeBrain = ctx.onChangeBrain;
    const current = brainOfBot(bot);
    if (current) {
      for (const level of EFFORT_LEVELS) {
        const isCurrent = current.reasoning === level.id;
        cmds.push({
          id: `effort:${level.id}`,
          section: "Brain & Effort",
          title: `Reasoning Effort: ${level.label}`,
          subtitle: `Apply immediately to ${visible(bot.name)}`,
          ...(isCurrent ? { badge: "Current" } : {}),
          keywords: ["effort", "reasoning", "thinking", ...level.keywords],
          run: () => changeBrain(bot.id, { ...current, reasoning: level.id }),
        });
      }
    }

    const quickOptions = buildQuickBrainOptions(
      ctx.brains ?? [],
      ctx.providers ?? [],
      current?.reasoning as ReasoningEffort | undefined,
    );
    for (const opt of quickOptions) {
      const isCurrent =
        current !== null &&
        ((current.kind === "api" &&
          opt.brain.kind === "api" &&
          current.providerId === opt.brain.providerId &&
          current.model === opt.brain.model) ||
          (current.kind !== "api" &&
            opt.brain.kind !== "api" &&
            current.runtimeId === opt.brain.runtimeId &&
            current.accountId === opt.brain.accountId &&
            (current.model ?? "") === (opt.brain.model ?? "")));
      const priceLabel = opt.pricing
        ? formatModelPricingCompact(opt.pricing)
        : undefined;
      const subtitleParts = [
        opt.subtitle ? visible(opt.subtitle) : undefined,
        priceLabel,
        visible(bot.name),
      ].filter((part): part is string => Boolean(part));
      cmds.push({
        id: `model:${opt.id}`,
        section: "Brain & Effort",
        title: `Switch Model: ${visible(opt.label)}`,
        subtitle:
          subtitleParts.length > 1
            ? subtitleParts.join(" · ")
            : `For ${visible(bot.name)}`,
        ...(isCurrent ? { badge: "Current" } : {}),
        keywords: ["model", "brain", "switch", opt.label, opt.subtitle ?? ""],
        run: () => changeBrain(bot.id, opt.brain),
      });
    }
  }

  // 3. Bots & Session Actions
  for (const bot of ctx.bots) {
    const isActive = ctx.activeBot?.id === bot.id;
    const summaryLine = bot.instructions.trim().split("\n")[0]?.slice(0, 80);
    cmds.push({
      id: `bot:${bot.id}`,
      section: "Bots",
      title: `Switch to ${visible(bot.name)}`,
      subtitle: summaryLine ? visible(summaryLine) : "Open main chat",
      ...(isActive ? { badge: "Active" } : {}),
      keywords: ["bot", "assistant", "chat", bot.name],
      run: () => ctx.onSelectBot(bot.id),
    });
  }

  if (ctx.activeBot && ctx.onCreateTopic) {
    const bot = ctx.activeBot;
    const create = ctx.onCreateTopic;
    cmds.push({
      id: `topic:new:${bot.id}`,
      section: "Threads",
      title: `New Topical Chat with ${visible(bot.name)}`,
      subtitle: "Start a fresh, focused thread",
      keywords: ["new chat", "new thread", "topic", bot.name],
      run: () => create(bot.id),
    });
  }

  if (ctx.selectedConversation && ctx.onRestartConversation) {
    const conv = ctx.selectedConversation;
    const restart = ctx.onRestartConversation;
    cmds.push({
      id: `session:restart:${conv.id}`,
      section: "Threads",
      title: "Restart Current Session",
      subtitle: "Start a fresh AI context while keeping chat history",
      keywords: ["/restart", "reset", "clear context", "session"],
      run: () => restart(conv.id),
    });
  }

  // 4. Threads (Conversations)
  const botNames = new Map(ctx.bots.map((b) => [b.id, b.name]));
  const sortedConvs = [...ctx.conversations]
    .filter((c) => c.archivedAt === undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 25);

  for (const conv of sortedConvs) {
    const botName = botNames.get(conv.botId);
    const title = conv.title?.trim() || botName || "Untitled conversation";
    const isSelected = ctx.selectedConversation?.id === conv.id;
    cmds.push({
      id: `thread:${conv.id}`,
      section: "Threads",
      title: `Thread: ${visible(title)}`,
      subtitle: [
        botName ? visible(botName) : undefined,
        conv.externalApp ? `App: ${visible(conv.externalApp.name)}` : undefined,
        conv.kind === "main" ? "Main chat" : "Topic",
      ]
        .filter(Boolean)
        .join(" · "),
      ...(isSelected ? { badge: "Open" } : {}),
      keywords: [
        "chat",
        "thread",
        "conversation",
        title,
        botName ?? "",
        conv.externalApp?.name ?? "",
      ],
      run: () => ctx.onSelectConversation(conv.id),
    });
  }

  // 5. Tasks, Routines & Wiki
  if (ctx.tasksEnabled !== false && ctx.isOwner !== false && ctx.onOpenTasks) {
    cmds.push({
      id: "nav:tasks",
      section: "Tasks & Routines",
      title: "Go to Background Tasks",
      subtitle: "Inspect working and settled autonomous tasks",
      keywords: ["tasks", "projects", "background", "kanban"],
      run: ctx.onOpenTasks,
    });
    for (const task of (ctx.tasks ?? []).slice(0, 15)) {
      if (!ctx.onSelectTask) break;
      const selectTask = ctx.onSelectTask;
      const stateLabel = isQueuedTask(task)
        ? task.queuePosition !== undefined
          ? `queued #${task.queuePosition}`
          : "queued"
        : isPendingScheduledTask(task)
          ? "scheduled"
          : task.state;
      cmds.push({
        id: `task:${task.id}`,
        section: "Tasks & Routines",
        title: `Task: ${visible(task.title)}`,
        subtitle: `${stateLabel}${task.lastRunStatus ? ` · ${task.lastRunStatus}` : ""}`,
        ...(task.lastRunStatus === "awaiting_approval" ||
        task.lastRunStatus === "failed"
          ? { badge: "Needs You" }
          : {}),
        keywords: ["task", task.title, stateLabel],
        run: () => selectTask(task.id),
      });
    }
  }

  if (ctx.routinesEnabled !== false && ctx.onOpenRoutines) {
    const openRoutines = ctx.onOpenRoutines;
    cmds.push({
      id: "nav:routines",
      section: "Tasks & Routines",
      title: "Go to Routines",
      subtitle: "Scheduled jobs and recurring automations",
      keywords: ["routines", "schedules", "cron", "automations"],
      run: openRoutines,
    });
    for (const routine of (ctx.routines ?? []).slice(0, 15)) {
      const routineLabel = routine.title || "Routine";
      cmds.push({
        id: `routine:${routine.id}`,
        section: "Tasks & Routines",
        title: `Routine: ${visible(routineLabel)}`,
        subtitle: `${routine.enabled ? "Enabled" : "Paused"}${routine.lastStatus ? ` · last: ${routine.lastStatus}` : ""}`,
        ...(routine.lastStatus === "failed" ? { badge: "Failed" } : {}),
        keywords: ["routine", "schedule", routineLabel],
        run: openRoutines,
      });
    }
  }

  cmds.push({
    id: "nav:wiki",
    section: "Tasks & Routines",
    title: "Go to Wiki",
    subtitle: "Shared knowledge base and linked notes",
    keywords: ["wiki", "notes", "knowledge", "pages", "docs"],
    run: ctx.onOpenWiki,
  });

  // 6. Navigation & Settings (including MCP & External Apps)
  for (const target of SETTINGS_TARGETS) {
    if (target.ownerOnly && ctx.isOwner === false) continue;
    cmds.push({
      id: `settings:${target.section}:${target.title}`,
      section: "Navigation & Settings",
      title: target.title,
      subtitle: target.subtitle,
      keywords: ["settings", target.section, ...target.keywords],
      run: () => ctx.onOpenSettingsSection(target.section),
    });
  }

  // 7. Preferences (Basic vs Advanced mode toggle & Theme)
  const nextMode: UiMode = ctx.uiMode === "advanced" ? "basic" : "advanced";
  cmds.push({
    id: "prefs:ui-mode",
    section: "Preferences",
    title:
      nextMode === "advanced"
        ? "Switch to Advanced Settings Mode"
        : "Switch to Basic Settings Mode",
    subtitle: `Currently in ${ctx.uiMode === "advanced" ? "Advanced" : "Basic"} mode (syncs across Settings & tools)`,
    badge: ctx.uiMode === "advanced" ? "Advanced ON" : "Basic ON",
    keywords: [
      "basic",
      "advanced",
      "ui mode",
      "power user",
      "developer mode",
      "bokybot:ui-mode",
    ],
    run: ctx.onToggleUiMode,
  });

  if (ctx.onSetTheme) {
    const setTheme = ctx.onSetTheme;
    for (const choice of [
      { id: "dark" as const, label: "Dark Theme" },
      { id: "light" as const, label: "Light Theme" },
      { id: "system" as const, label: "System Theme" },
    ]) {
      cmds.push({
        id: `prefs:theme:${choice.id}`,
        section: "Preferences",
        title: `Appearance: ${choice.label}`,
        ...(ctx.theme === choice.id ? { badge: "Active" } : {}),
        keywords: ["theme", "dark mode", "light mode", "appearance"],
        run: () => setTheme(choice.id),
      });
    }
  }

  if (ctx.onSetScheme) {
    const setScheme = ctx.onSetScheme;
    for (const item of THEME_CATALOG) {
      cmds.push({
        id: `prefs:scheme:${item.id}`,
        section: "Preferences",
        title: `Color scheme: ${item.name}`,
        subtitle: item.subtitle,
        ...(ctx.scheme === item.id ? { badge: "Active" } : {}),
        keywords: [
          "theme",
          "color scheme",
          "palette",
          "appearance",
          ...item.keywords,
        ],
        run: () => setScheme(item.id),
      });
    }
  }

  return cmds;
}
