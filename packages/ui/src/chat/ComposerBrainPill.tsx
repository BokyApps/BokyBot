/**
 * Compact inline per-thread model & reasoning effort switcher pill inside the chat composer.
 *
 * Synced with the active bot/thread brain and the `Cmd+K` Command Palette switcher: every
 * pick applies immediately through `onChangeBrain` (`bot.update`) without a modal Save step.
 * Uses pure text/CSS controls (zero `<svg>` tags) so the chat XSS corpus invariant stays clean.
 */
import type {
  Bot,
  BotBrain,
  BrainView,
  HarnessId,
  ProviderView,
  ReasoningEffort,
  Run,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTosBanRiskCancelled } from "../bots/TosSharingWarning.tsx";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import {
  type BrainPickerClient,
  brainOfBot,
  sameBrain,
} from "../brains/BrainPicker.tsx";
import { ModelPriceBadge } from "../brains/ModelPricing.tsx";
import {
  buildQuickBrainOptions,
  type QuickBrainOption,
} from "../palette/commands.ts";

const DEFAULT_API_EFFORTS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const EFFORT_SHORT: Record<string, string> = {
  off: "off",
  none: "none",
  minimal: "min",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort;
}

function effortShort(effort: string): string {
  return EFFORT_SHORT[effort] ?? effort;
}

export interface ComposerPillDisplay {
  readonly model: string;
  readonly effort?: string | undefined;
}

/**
 * Pure helper computing the compact pill label for the active thread/bot.
 * Prefers the bot's live configured model & effort so instant switches from the pill or `Cmd+K`
 * reflect immediately before the next run starts; falls back to `lastRun` for named presets.
 */
export function composerBrainPillLabel(
  bot: Bot,
  lastRun: Run | undefined,
  brains: readonly BrainView[] = [],
): ComposerPillDisplay {
  const runForBot = lastRun && lastRun.botId === bot.id ? lastRun : undefined;
  const brain = brainOfBot(bot);
  if (brain && brain.kind !== "api") {
    const matchedHarness = brains.find(
      (b) =>
        b.ref.kind === "harness" &&
        b.ref.runtimeId === brain.runtimeId &&
        b.ref.accountId === brain.accountId,
    );
    const matchedModel = brain.model
      ? matchedHarness?.models?.find((m) => m.id === brain.model)
      : undefined;
    const model =
      matchedModel?.label ??
      brain.model ??
      HARNESS_NAMES[brain.runtimeId as HarnessId] ??
      brain.runtimeId;
    return {
      model,
      ...(brain.reasoning ? { effort: brain.reasoning } : {}),
    };
  }
  if (brain?.kind === "api") {
    const model = brain.model ?? runForBot?.model?.model ?? "Model";
    const effort = brain.reasoning ?? runForBot?.reasoningEffort;
    return {
      model,
      ...(effort ? { effort } : {}),
    };
  }
  const model =
    runForBot?.model?.model ??
    (bot.modelPresetId ? "Named model" : "Pick model");
  const effort = bot.reasoningEffort ?? runForBot?.reasoningEffort;
  return {
    model,
    ...(effort ? { effort } : {}),
  };
}

/**
 * Supported reasoning effort levels for the current brain, matching `BrainPicker` and `Cmd+K`.
 */
export function supportedEffortsForBrain(
  brain: BotBrain | null,
  brains: readonly BrainView[],
  providers: readonly ProviderView[],
): readonly ReasoningEffort[] {
  if (!brain) return [];
  if (brain.kind !== "api") {
    const harness = brains.find(
      (b) =>
        b.ref.kind === "harness" &&
        b.ref.runtimeId === brain.runtimeId &&
        b.ref.accountId === brain.accountId,
    );
    if (!harness || !brain.model) return [];
    const model = harness.models?.find((m) => m.id === brain.model);
    return (model?.reasoning ?? []) as readonly ReasoningEffort[];
  }
  const lent = brains.find(
    (b) => b.sharedBy !== undefined && b.id === `api:${brain.providerId}`,
  );
  if (lent) {
    const model = lent.models.find((m) => m.id === brain.model);
    return (model?.reasoning ?? []) as readonly ReasoningEffort[];
  }
  const provider = providers.find((p) => p.id === brain.providerId);
  if (provider?.reasoning && brain.model) {
    if (Object.hasOwn(provider.reasoning, brain.model)) {
      return provider.reasoning[brain.model]?.levels ?? [];
    }
    if (Object.keys(provider.reasoning).length > 0) return [];
  }
  return DEFAULT_API_EFFORTS;
}

function isSameOptionModel(
  current: BotBrain | null,
  option: BotBrain,
): boolean {
  if (!current) return false;
  if (current.kind === "api" && option.kind === "api") {
    return (
      current.providerId === option.providerId && current.model === option.model
    );
  }
  if (current.kind !== "api" && option.kind !== "api") {
    return (
      current.runtimeId === option.runtimeId &&
      current.accountId === option.accountId &&
      (current.model ?? "") === (option.model ?? "")
    );
  }
  return false;
}

export function ComposerBrainPill({
  bot,
  lastRun,
  client,
  providers: initialProviders,
  onChangeBrain,
  onOpenFullPicker,
  disabled = false,
}: {
  bot: Bot;
  lastRun?: Run | undefined;
  client: BrainPickerClient;
  providers?: readonly ProviderView[] | undefined;
  onChangeBrain: (botId: Bot["id"], brain: BotBrain | null) => Promise<void>;
  onOpenFullPicker?: (() => void) | undefined;
  disabled?: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [brains, setBrains] = useState<readonly BrainView[]>([]);
  const [providers, setProviders] = useState<readonly ProviderView[]>(
    initialProviders ?? [],
  );
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (initialProviders !== undefined) {
      setProviders(initialProviders);
    }
  }, [initialProviders]);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const [brainRes, providerRes] = await Promise.all([
        typeof client.request === "function"
          ? (client.request("brain.list", {}) as Promise<{
              brains?: BrainView[];
            }>)
          : Promise.resolve({ brains: [] as BrainView[] }),
        typeof client.providerList === "function"
          ? client.providerList()
          : Promise.resolve({ providers: initialProviders ?? [] }),
      ]);
      if (Array.isArray(brainRes?.brains)) {
        setBrains(brainRes.brains);
      }
      if (Array.isArray(providerRes?.providers)) {
        setProviders(providerRes.providers);
      }
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [client, initialProviders]);

  // Close popover when switching bots.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset popover on bot change
  useEffect(() => {
    setOpen(false);
    setSaveFailed(false);
  }, [bot.id]);

  // Close on Escape (capture phase so ConversationPane's global Escape never cancels a run)
  // or pointerdown outside the popover.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const currentBrain = brainOfBot(bot);
  const pill = useMemo(
    () => composerBrainPillLabel(bot, lastRun, brains),
    [bot, lastRun, brains],
  );
  const efforts = useMemo(
    () => supportedEffortsForBrain(currentBrain, brains, providers),
    [brains, currentBrain, providers],
  );
  const options = useMemo(
    () =>
      buildQuickBrainOptions(
        brains,
        providers,
        currentBrain?.reasoning as ReasoningEffort | undefined,
      ),
    [brains, currentBrain?.reasoning, providers],
  );
  const groups = useMemo(() => {
    const map = new Map<string, QuickBrainOption[]>();
    for (const opt of options) {
      const group = opt.subtitle ?? "Models";
      const list = map.get(group);
      if (list) list.push(opt);
      else map.set(group, [opt]);
    }
    return [...map.entries()];
  }, [options]);

  const toggleOpen = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setSaveFailed(false);
    setOpen(true);
    void loadCatalog();
  };

  const applyBrain = async (next: BotBrain, closeOnSuccess: boolean) => {
    if (saving) return;
    if (sameBrain(next, currentBrain)) {
      if (closeOnSuccess) setOpen(false);
      return;
    }
    setSaving(true);
    setSaveFailed(false);
    try {
      await onChangeBrain(bot.id, next);
      if (closeOnSuccess) {
        setOpen(false);
      }
    } catch (err) {
      if (!isTosBanRiskCancelled(err)) {
        setSaveFailed(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const ariaLabel = pill.effort
    ? `Model and effort: ${pill.model}, ${effortLabel(pill.effort)}`
    : `Model: ${pill.model}`;

  return (
    <div ref={rootRef} className="relative min-w-0 max-w-full">
      <button
        ref={buttonRef}
        type="button"
        data-testid="composer-brain-pill"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Switch model or reasoning effort (⌘K)"
        disabled={disabled || saving}
        onClick={toggleOpen}
        className="chat-composer-pill inline-flex h-9 min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-surface px-2.5 text-xs text-fg transition-colors hover:border-accent/60 hover:bg-surface-2 disabled:opacity-50"
      >
        <span className="min-w-0 truncate font-medium">{pill.model}</span>
        {pill.effort ? (
          <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[11px] font-medium text-muted">
            {effortShort(pill.effort)}
          </span>
        ) : null}
        <span aria-hidden="true" className="shrink-0 text-[10px] text-muted">
          ▾
        </span>
      </button>

      {open ? (
        <div
          role="dialog"
          data-testid="composer-brain-popover"
          aria-label="Switch model and reasoning effort"
          className="absolute bottom-full -left-11 z-30 mb-2 flex w-[min(21rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-card border border-border bg-surface p-2.5 shadow-lg sm:left-0"
        >
          {efforts.length > 0 && currentBrain ? (
            <div className="flex flex-col gap-1">
              <span className="px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
                Reasoning effort
              </span>
              <fieldset
                aria-label="Reasoning effort"
                className="m-0 flex flex-wrap gap-1 border-0 p-0"
              >
                {efforts.map((level) => {
                  const active = currentBrain.reasoning === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      aria-pressed={active}
                      disabled={saving}
                      onClick={() =>
                        void applyBrain(
                          { ...currentBrain, reasoning: level },
                          false,
                        )
                      }
                      className={`min-h-8 flex-1 cursor-pointer rounded-card border px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                        active
                          ? "border-accent bg-accent/15 text-accent"
                          : "border-border bg-bg text-fg hover:bg-surface-2"
                      }`}
                    >
                      {EFFORT_LABELS[level]}
                    </button>
                  );
                })}
              </fieldset>
            </div>
          ) : null}

          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                Model
              </span>
              {saving ? (
                <span role="status" className="text-[11px] text-muted">
                  Switching…
                </span>
              ) : null}
            </div>
            {loading && options.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted">Loading models…</p>
            ) : loadFailed && options.length === 0 ? (
              <div className="flex items-center justify-between gap-2 px-1 py-1">
                <p role="alert" className="text-xs text-danger">
                  Couldn&apos;t load models.
                </p>
                <button
                  type="button"
                  onClick={() => void loadCatalog()}
                  className="min-h-8 cursor-pointer rounded-card border border-border px-2.5 text-xs text-fg hover:bg-surface-2"
                >
                  Retry
                </button>
              </div>
            ) : groups.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted">
                No ready models available.
              </p>
            ) : (
              <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto overscroll-contain pr-0.5">
                {groups.map(([group, items]) => (
                  <div key={group} className="flex flex-col gap-0.5">
                    <span className="px-2 pt-1 text-[11px] font-medium text-muted">
                      {group}
                    </span>
                    {items.map((opt) => {
                      const active = isSameOptionModel(currentBrain, opt.brain);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          disabled={saving}
                          onClick={() => void applyBrain(opt.brain, true)}
                          className={`flex min-h-9 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-card px-2 py-1.5 text-start text-xs transition-colors disabled:opacity-50 ${
                            active
                              ? "bg-accent/15 font-medium text-accent"
                              : "text-fg hover:bg-surface-2"
                          }`}
                        >
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="min-w-0 truncate">
                              {opt.label}
                            </span>
                            {opt.pricing ? (
                              <ModelPriceBadge pricing={opt.pricing} compact />
                            ) : null}
                          </span>
                          {active ? (
                            <span
                              aria-hidden="true"
                              className="shrink-0 text-accent"
                            >
                              ✓
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>

          {saveFailed ? (
            <p role="alert" className="px-1 text-xs text-danger">
              Couldn&apos;t switch model. Try again.
            </p>
          ) : null}

          {onOpenFullPicker ? (
            <div className="flex items-center justify-between border-t border-border/70 pt-1.5">
              <span className="px-1 text-[11px] text-muted">⌘K to search</span>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setOpen(false);
                  onOpenFullPicker();
                }}
                className="min-h-8 cursor-pointer rounded-card px-2 text-xs text-muted hover:bg-surface-2 hover:text-fg"
              >
                More options…
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
