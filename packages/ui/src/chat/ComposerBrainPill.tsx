/**
 * Instant inline model / effort / brain switcher pill for the chat composer
 * (`packages/ui/src/chat/ComposerBrainPill.tsx`).
 *
 * - Zero Cancel/Save modal ceremony: clicking any model or reasoning effort chip applies
 *   immediately via `onChangeBrain` (`bot.update`) with optimistic UI state and a quick Undo.
 * - Remembers optional per-conversation brain preferences locally (`bokybot:thread-brain`)
 *   without requiring any SQLite schema migration.
 * - Pure React text nodes (INV-21: zero `dangerouslySetInnerHTML`, zero `<svg>`/`<img>`).
 */
import type {
  Bot,
  BotBrain,
  BrainView,
  ConversationId,
  ProviderView,
  ReasoningEffort,
  Run,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type BrainPickerClient,
  brainOfBot,
  sameBrain,
} from "../brains/BrainPicker.tsx";
import { visible } from "../shared/text.ts";
import { brainLabel } from "./brain-label.ts";

export const THREAD_BRAIN_STORAGE_KEY = "bokybot:thread-brains";
const MAX_STORED_THREAD_BRAINS = 48;

function threadBrainStorage():
  | Pick<Storage, "getItem" | "setItem">
  | undefined {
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

export function readThreadBrainOverride(
  conversationId: ConversationId | string | undefined,
): BotBrain | undefined {
  if (!conversationId) return undefined;
  try {
    const raw = threadBrainStorage()?.getItem(THREAD_BRAIN_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, BotBrain>;
    return parsed && typeof parsed === "object"
      ? parsed[conversationId]
      : undefined;
  } catch {
    return undefined;
  }
}

export function writeThreadBrainOverride(
  conversationId: ConversationId | string | undefined,
  brain: BotBrain | null,
): void {
  if (!conversationId) return;
  try {
    const store = threadBrainStorage();
    const raw = store?.getItem(THREAD_BRAIN_STORAGE_KEY);
    const current: Record<string, BotBrain> =
      raw && typeof JSON.parse(raw) === "object" && JSON.parse(raw) !== null
        ? (JSON.parse(raw) as Record<string, BotBrain>)
        : {};
    delete current[conversationId];
    if (brain !== null) {
      current[conversationId] = brain;
    }
    const entries = Object.entries(current).slice(-MAX_STORED_THREAD_BRAINS);
    store?.setItem(
      THREAD_BRAIN_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch {
    // Ignore storage failures in private browsing.
  }
}

const DEFAULT_EFFORTS: readonly {
  id: ReasoningEffort;
  short: string;
  title: string;
}[] = [
  { id: "low", short: "low", title: "Low reasoning effort (fastest)" },
  { id: "medium", short: "med", title: "Medium reasoning effort (balanced)" },
  { id: "high", short: "high", title: "High reasoning effort (thorough)" },
  { id: "xhigh", short: "max", title: "Max reasoning effort (deepest)" },
];

export interface QuickModelChoice {
  readonly key: string;
  readonly group: string;
  readonly label: string;
  readonly modelId?: string | undefined;
  readonly supportedEfforts?: readonly string[] | undefined;
  readonly brain: BotBrain;
}

export function buildComposerModelChoices(
  brains: readonly BrainView[],
  providers: readonly ProviderView[],
  activeEffort: ReasoningEffort | undefined,
): QuickModelChoice[] {
  const choices: QuickModelChoice[] = [];

  for (const b of brains) {
    if (!b.ready || b.ref.kind !== "harness") continue;
    const groupName = b.account ? `${b.label} (${b.account})` : b.label;
    if (b.models && b.models.length > 0) {
      for (const m of b.models) {
        const levels = m.reasoning ?? [];
        const pickedEffort =
          activeEffort && levels.includes(activeEffort)
            ? activeEffort
            : (levels[Math.floor(levels.length / 2)] as
                | ReasoningEffort
                | undefined);
        choices.push({
          key: `${b.id}:${m.id}`,
          group: groupName,
          label: m.label ?? m.id,
          modelId: m.id,
          supportedEfforts: levels,
          brain: {
            kind: "harness",
            runtimeId: b.ref.runtimeId,
            accountId: b.ref.accountId,
            model: m.id,
            ...(pickedEffort ? { reasoning: pickedEffort } : {}),
          },
        });
      }
    } else {
      choices.push({
        key: `${b.id}:default`,
        group: groupName,
        label: `${b.label} default`,
        brain: {
          kind: "harness",
          runtimeId: b.ref.runtimeId,
          accountId: b.ref.accountId,
          ...(activeEffort ? { reasoning: activeEffort } : {}),
        },
      });
    }
  }

  for (const p of providers) {
    if (!p.enabled) continue;
    const groupName = `${p.name} API`;
    for (const modelId of p.models) {
      choices.push({
        key: `api:${p.id}:${modelId}`,
        group: groupName,
        label: modelId,
        modelId,
        brain: {
          kind: "api",
          providerId: p.id,
          model: modelId,
          ...(activeEffort ? { reasoning: activeEffort } : {}),
        },
      });
    }
  }

  return choices;
}

function matchesChoice(current: BotBrain | null, choice: BotBrain): boolean {
  if (!current) return false;
  if (current.kind === "api" && choice.kind === "api") {
    return (
      current.providerId === choice.providerId && current.model === choice.model
    );
  }
  if (current.kind !== "api" && choice.kind !== "api") {
    return (
      current.runtimeId === choice.runtimeId &&
      current.accountId === choice.accountId &&
      (current.model ?? "") === (choice.model ?? "")
    );
  }
  return false;
}

export interface ComposerBrainPillProps {
  bot: Bot | undefined;
  editable: boolean;
  conversationId?: ConversationId | string | undefined;
  isTopical?: boolean | undefined;
  lastRun?: Run | undefined;
  providers?: readonly ProviderView[] | undefined;
  initialBrains?: readonly BrainView[] | undefined;
  brainClient?: BrainPickerClient | undefined;
  onChangeBrain?:
    | ((botId: Bot["id"], brain: BotBrain | null) => Promise<void>)
    | undefined;
}

export function ComposerBrainPill({
  bot,
  editable,
  conversationId,
  isTopical = false,
  lastRun,
  providers: initialProviders,
  initialBrains,
  brainClient,
  onChangeBrain,
}: ComposerBrainPillProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [brains, setBrains] = useState<readonly BrainView[] | undefined>(
    initialBrains,
  );
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const [optimisticBrain, setOptimisticBrain] = useState<
    BotBrain | null | undefined
  >(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [undoBrain, setUndoBrain] = useState<BotBrain | null | undefined>(
    undefined,
  );
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);

  // Clear optimistic override once bot prop catches up.
  const propBrain = useMemo(() => brainOfBot(bot), [bot]);
  useEffect(() => {
    if (
      optimisticBrain !== undefined &&
      sameBrain(optimisticBrain, propBrain)
    ) {
      setOptimisticBrain(undefined);
    }
  }, [optimisticBrain, propBrain]);

  useEffect(() => {
    if (initialProviders !== undefined) setProviders(initialProviders);
  }, [initialProviders]);

  useEffect(() => {
    return () => clearTimeout(undoTimer.current);
  }, []);

  // Load connected brains & providers when popover opens.
  useEffect(() => {
    if (!open || !brainClient) return;
    let alive = true;
    if (typeof brainClient.request === "function") {
      void Promise.resolve(
        brainClient.request("brain.list", {}) as Promise<{
          brains?: BrainView[];
        }>,
      )
        .then((res) => {
          if (alive && Array.isArray(res?.brains)) setBrains(res.brains);
        })
        .catch(() => {});
    }
    if (
      providers === undefined &&
      typeof brainClient.providerList === "function"
    ) {
      void brainClient
        .providerList()
        .then((res) => {
          if (alive) setProviders(res.providers);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [brainClient, open, providers]);

  // Dismiss on outside pointerdown or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const effectiveBrain =
    optimisticBrain !== undefined ? optimisticBrain : propBrain;

  const effectiveBot = useMemo((): Bot | undefined => {
    if (!bot) return undefined;
    if (optimisticBrain === undefined || optimisticBrain === null) return bot;
    if (optimisticBrain.kind === "api") {
      return {
        ...bot,
        brain: optimisticBrain,
        ...(optimisticBrain.providerId && optimisticBrain.model
          ? {
              model: {
                providerId: optimisticBrain.providerId,
                model: optimisticBrain.model,
              },
            }
          : {}),
        ...(optimisticBrain.reasoning
          ? { reasoningEffort: optimisticBrain.reasoning }
          : { reasoningEffort: undefined }),
      };
    }
    return { ...bot, brain: optimisticBrain };
  }, [bot, optimisticBrain]);

  const activeEffort = effectiveBrain?.reasoning as ReasoningEffort | undefined;

  const choices = useMemo(
    () =>
      buildComposerModelChoices(brains ?? [], providers ?? [], activeEffort),
    [activeEffort, brains, providers],
  );

  const activeChoice = useMemo(
    () => choices.find((c) => matchesChoice(effectiveBrain, c.brain)),
    [choices, effectiveBrain],
  );

  const allowedEfforts = useMemo(() => {
    const supported = activeChoice?.supportedEfforts;
    if (!supported || supported.length === 0) return DEFAULT_EFFORTS;
    const filtered = DEFAULT_EFFORTS.filter((e) => supported.includes(e.id));
    return filtered.length > 0 ? filtered : DEFAULT_EFFORTS;
  }, [activeChoice]);

  const filteredChoices = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return choices;
    return choices.filter(
      (c) =>
        c.label.toLowerCase().includes(needle) ||
        c.group.toLowerCase().includes(needle),
    );
  }, [choices, filter]);

  const groupedChoices = useMemo(() => {
    const groups: { group: string; items: QuickModelChoice[] }[] = [];
    const byGroup = new Map<string, QuickModelChoice[]>();
    for (const item of filteredChoices) {
      let bucket = byGroup.get(item.group);
      if (!bucket) {
        bucket = [];
        byGroup.set(item.group, bucket);
        groups.push({ group: item.group, items: bucket });
      }
      bucket.push(item);
    }
    return groups;
  }, [filteredChoices]);

  const applyBrain = useCallback(
    async (next: BotBrain, closeAfter: boolean) => {
      if (!bot || !editable || !onChangeBrain) return;
      if (sameBrain(next, effectiveBrain)) {
        if (closeAfter) setOpen(false);
        return;
      }
      const previous = effectiveBrain;
      setError(undefined);
      setOptimisticBrain(next);
      setSaving(true);
      if (isTopical && conversationId) {
        writeThreadBrainOverride(conversationId, next);
      }
      if (closeAfter) {
        setOpen(false);
        setFilter("");
      }
      try {
        await onChangeBrain(bot.id, next);
        clearTimeout(undoTimer.current);
        setUndoBrain(previous);
        undoTimer.current = setTimeout(() => {
          setUndoBrain(undefined);
        }, 5_000);
      } catch {
        setOptimisticBrain(previous);
        setError("Couldn't switch model. Try again.");
      } finally {
        setSaving(false);
      }
    },
    [bot, conversationId, editable, effectiveBrain, isTopical, onChangeBrain],
  );

  const undo = useCallback(async () => {
    if (!bot || !onChangeBrain || undoBrain === undefined) return;
    const restore = undoBrain;
    clearTimeout(undoTimer.current);
    setUndoBrain(undefined);
    setOptimisticBrain(restore);
    setSaving(true);
    try {
      await onChangeBrain(bot.id, restore);
    } catch {
      setError("Couldn't undo model switch.");
    } finally {
      setSaving(false);
    }
  }, [bot, onChangeBrain, undoBrain]);

  if (!bot) return null;

  const displayLabel =
    brainLabel(
      optimisticBrain !== undefined ? undefined : lastRun,
      effectiveBot,
      { providers },
    ) ?? "Pick model";
  const threadOverride = isTopical
    ? readThreadBrainOverride(conversationId)
    : undefined;
  const canSwitch =
    editable && onChangeBrain !== undefined && brainClient !== undefined;

  if (!canSwitch) {
    return (
      <span
        data-testid="composer-brain-pill"
        className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-border bg-surface-2/70 px-2.5 py-1 font-mono text-xs text-muted"
      >
        <span className="truncate">{visible(displayLabel)}</span>
      </span>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative inline-flex items-center gap-1.5"
    >
      <button
        type="button"
        data-testid="composer-brain-pill"
        aria-label="Quick switch model and reasoning effort"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          const nextOpen = !open;
          setOpen(nextOpen);
          setError(undefined);
          if (nextOpen) {
            queueMicrotask(() => filterRef.current?.focus());
          }
        }}
        className={`inline-flex min-h-7 max-w-[19rem] items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-xs transition-colors sm:max-w-[24rem] ${
          open
            ? "border-accent bg-accent/12 text-fg"
            : "border-border bg-surface-2/70 text-muted hover:border-accent/60 hover:text-fg"
        }`}
      >
        <span className="truncate">{visible(displayLabel)}</span>
        {threadOverride && sameBrain(threadOverride, effectiveBrain) ? (
          <span className="shrink-0 rounded bg-accent/15 px-1 text-[10px] font-sans font-medium text-accent">
            topic
          </span>
        ) : null}
        <span aria-hidden="true" className="shrink-0 text-[10px] opacity-75">
          {saving ? "…" : "▾"}
        </span>
      </button>

      {undoBrain !== undefined && !open ? (
        <button
          type="button"
          onClick={() => void undo()}
          className="rounded-full border border-border bg-surface px-2 py-0.5 text-xs text-accent hover:bg-surface-2"
        >
          Undo
        </button>
      ) : null}

      {error && !open ? (
        <span role="alert" className="text-xs text-danger">
          {error}
        </span>
      ) : null}

      {open ? (
        <section
          role="dialog"
          aria-label="Quick model and effort switcher"
          data-testid="composer-brain-popover"
          className="absolute bottom-full left-0 z-30 mb-1.5 flex w-[min(22rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-card border border-border bg-surface shadow-xl"
        >
          {/* Instant 1-click Reasoning Effort selector */}
          {effectiveBrain ? (
            <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-2/50 px-3 py-2">
              <span className="text-xs font-medium text-muted">Effort</span>
              <fieldset
                aria-label="Reasoning effort"
                className="inline-flex rounded-card border border-border bg-bg p-0.5"
              >
                {allowedEfforts.map((level) => {
                  const active = activeEffort === level.id;
                  return (
                    <button
                      key={level.id}
                      type="button"
                      title={level.title}
                      aria-pressed={active}
                      disabled={saving}
                      onClick={() =>
                        void applyBrain(
                          { ...effectiveBrain, reasoning: level.id },
                          false,
                        )
                      }
                      className={`rounded px-2 py-0.5 font-mono text-xs transition-colors ${
                        active
                          ? "bg-accent font-medium text-accent-fg"
                          : "text-muted hover:text-fg"
                      }`}
                    >
                      {level.short}
                    </button>
                  );
                })}
              </fieldset>
            </div>
          ) : null}

          {choices.length > 5 ? (
            <div className="border-b border-border px-3 py-1.5">
              <input
                ref={filterRef}
                type="text"
                aria-label="Filter models"
                placeholder="Filter models…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="w-full bg-transparent text-xs text-fg placeholder:text-muted focus:outline-none"
              />
            </div>
          ) : null}

          <div className="max-h-64 overflow-y-auto p-1.5">
            {brains === undefined && choices.length === 0 ? (
              <p className="px-2.5 py-3 text-xs text-muted">
                Loading connected brains…
              </p>
            ) : groupedChoices.length === 0 ? (
              <p className="px-2.5 py-3 text-xs text-muted">
                {filter
                  ? `No models matching "${filter}".`
                  : "No ready brains found. Connect one in Settings → Brains."}
              </p>
            ) : (
              groupedChoices.map((g) => (
                <div key={g.group} className="mb-1.5 last:mb-0">
                  <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted">
                    {visible(g.group)}
                  </div>
                  {g.items.map((choice) => {
                    const active = matchesChoice(effectiveBrain, choice.brain);
                    return (
                      <button
                        key={choice.key}
                        type="button"
                        disabled={saving}
                        onClick={() => void applyBrain(choice.brain, true)}
                        className={`flex w-full items-center justify-between gap-2 rounded-card px-2.5 py-1.5 text-left text-xs transition-colors ${
                          active
                            ? "bg-accent/15 font-medium text-fg"
                            : "text-fg hover:bg-surface-2"
                        }`}
                      >
                        <span className="truncate font-mono">
                          {visible(choice.label)}
                        </span>
                        {active ? (
                          <span
                            aria-hidden="true"
                            className="shrink-0 font-mono text-accent"
                          >
                            ✓
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          {error ? (
            <p
              role="alert"
              className="border-t border-border bg-danger/10 px-3 py-1.5 text-xs text-danger"
            >
              {error}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
