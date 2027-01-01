/**
 * DF-57 (`docs/design/brains.md` (d)): Edit bot's Brain, then Model, then Reasoning, on one
 * screen. The Brain select lists every connected brain, each harness account and each API
 * provider (OB-89: there is no Hub default to offer). A harness offers its own model list and that model's
 * levels (`brain.list`); an API provider keeps the provider picker's model control, which
 * tests an untested provider (BUG-01, DF-56).
 *
 * Every label is text from the Hub: names, emails and model ids are rendered as text.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  type BrainView,
  type HarnessId,
  type ModelRef,
  normalizeBrain,
  type ProviderView,
  type ReasoningEffort,
} from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";
import { HARNESS_NAMES } from "./BrainCards.tsx";
import {
  ModelPicker,
  type ModelPickerClient,
  ModelSearch,
  SEARCH_FROM,
} from "./ModelPicker";
import { formatModelOptionLabel, ModelPriceBadge } from "./ModelPricing.tsx";
import { SharedByNote } from "./SharedBrains.tsx";
import { useProviderRead } from "./useProviderRead.ts";

const select =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60";

export type BrainPickerClient = ModelPickerClient &
  Partial<Pick<HubClient, "request">>;

type BrainList = { brains: BrainView[] };

/** The select's value for a brain: `harness:<runtime>:<account>`, `api:<provider>`, or "". */
export function brainKey(brain: BotBrain | null): string {
  if (!brain) return "";
  if (brain.kind === "api")
    return brain.providerId ? `api:${brain.providerId}` : "";
  return `harness:${brain.runtimeId}:${brain.accountId}`;
}

/**
 * The API model a brain names, or null.
 */
export function apiModelOf(
  brain: BotBrain | null | undefined,
): ModelRef | null {
  return brain?.kind === "api" && brain.providerId && brain.model
    ? { providerId: brain.providerId, model: brain.model }
    : null;
}

/** How a brain reads in the select: its name, its account, and "(API)" for a provider. */
export function brainLabel(b: BrainView): string {
  const name =
    b.ref.kind === "api"
      ? `${b.label} (API)`
      : b.account && !b.label.endsWith(b.account)
        ? `${b.label} – ${b.account}`
        : b.label;
  const named = b.sharedBy ? `${name} – from ${b.sharedBy.ownerName}` : name;
  return b.ready ? named : `${named} (${b.reason ?? "not ready"})`;
}

/**
 * OB-50: the brain a bot is on now, as the picker shows it; null is none of its own. An API
 * brain is rebuilt from the bot's model and effort, as storage does (DF-57). This is Edit
 * bot's own `initialBrain` (BotConfig reuses it), including a named-model bot: it has no
 * inline model, so it reads as null here, and the untouched draft is never sent
 * (`sameBrain` in ChatView), which keeps its preset.
 */
export function brainOfBot(bot: Bot | undefined): BotBrain | null {
  if (!bot) return null;
  if (bot.brain && bot.brain.kind !== "api") return bot.brain;
  if (bot.model)
    return {
      kind: "api",
      providerId: bot.model.providerId,
      model: bot.model.model,
      ...(bot.reasoningEffort ? { reasoning: bot.reasoningEffort } : {}),
    };
  return null;
}

/**
 * OB-50: two brains are the same when every field a run reads is the same (`null` is none). Used to tell an untouched draft from a changed one, so Save never rewrites
 * a choice the user did not make. The Hub's own `sameBrain` compares the same fields.
 */
export function sameBrain(a: BotBrain | null, b: BotBrain | null): boolean {
  const key = (brain: BotBrain | null): string => {
    if (!brain) return "";
    const n = normalizeBrain(brain);
    return n.kind === "api"
      ? `api\u0000${n.providerId ?? ""}\u0000${n.model ?? ""}\u0000${n.reasoning ?? ""}`
      : `harness\u0000${n.runtimeId}\u0000${n.accountId}\u0000${n.model ?? ""}\u0000${n.reasoning ?? ""}`;
  };
  return key(a) === key(b);
}

/**
 * True when two brains point at the exact same `(brain, model)` target regardless of reasoning
 * effort. Matches `sameBotBrain` in error recovery and the Hub's backup-clash check so a bot can
 * use a different model on the same multi-model brain as its backup, while blocking a no-op loop.
 */
export function sameBrainModel(
  a: BotBrain | null,
  b: BotBrain | null,
): boolean {
  const key = (brain: BotBrain | null): string => {
    if (!brain) return "";
    const n = normalizeBrain(brain);
    return n.kind === "api"
      ? `api\u0000${n.providerId ?? ""}\u0000${n.model ?? ""}`
      : `harness\u0000${n.runtimeId}\u0000${n.accountId}\u0000${n.model ?? ""}`;
  };
  return key(a) === key(b);
}

/** The level a model runs at when the bot has not picked one (OB-40). */
const fallbackLevel = (
  offered: readonly string[],
): ReasoningEffort | undefined =>
  offered[Math.floor(offered.length / 2)] as ReasoningEffort | undefined;

export function BrainPicker({
  client,
  value,
  onChange,
  initialProviders,
  initialBrains,
  disabled = false,
  explicitReasoning = false,
  label = "Brain",
  nullLabel,
  excludeRuntimes,
}: {
  client: BrainPickerClient;
  /** null: no brain picked yet (OB-89), or "none" where `nullLabel` says so. */
  value: BotBrain | null;
  onChange: (brain: BotBrain | null) => void;
  /** The providers to start from, for a static render or a test. */
  initialProviders?: readonly ProviderView[] | undefined;
  /** `brain.list` to start from, for a static render or a test. */
  initialBrains?: BrainList | undefined;
  disabled?: boolean;
  /**
   * OB-40: a bot must carry its own reasoning level. No "default" choice is offered, and a
   * model with levels always keeps one selected (the saved one, else its default, else the
   * middle level). Onboarding and the providers screen leave this off.
   */
  explicitReasoning?: boolean;
  /** OB-41b: what the select is called, for the second picker ("Backup brain"). */
  label?: string;
  /**
   * OB-41b: what the empty choice reads as, and makes it a choice ("None" for a backup).
   * Absent, it is only the "Pick a brain" prompt: a bot is never moved back to no brain.
   */
  nullLabel?: string | undefined;
  /** Optional harness runtime IDs to hide from this picker. */
  excludeRuntimes?: readonly string[] | undefined;
}) {
  const [list, setList] = useState<BrainList | undefined>(initialBrains);
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const loadBrains = useCallback(
    () => client.request?.("brain.list", {}),
    [client],
  );
  const acceptBrains = useCallback((r: BrainList) => setList(r), []);
  const brainRead = useProviderRead(client, loadBrains, acceptBrains);
  const loadProviders = useCallback(() => client.providerList(), [client]);
  const acceptProviders = useCallback(
    (r: Awaited<ReturnType<HubClient["providerList"]>>) =>
      setProviders(r.providers),
    [],
  );
  const providerRead = useProviderRead(client, loadProviders, acceptProviders);

  const harnesses = (list?.brains ?? []).filter(
    (b) =>
      b.ref.kind === "harness" && !excludeRuntimes?.includes(b.ref.runtimeId),
  );
  // API brains are the providers the model control can use, tested or not: it tests one when
  // it is picked. Only enabled ones: a disabled provider runs nothing.
  const apis = (providers ?? []).filter((p) => p.enabled);
  // A brain someone shares isn't in `provider.list`: its models and budget come with it.
  const lentBrains = (list?.brains ?? []).filter(
    (b) => b.ref.kind === "api" && b.sharedBy !== undefined,
  );
  const key = brainKey(value);
  const harness = harnesses.find((b) => b.id === key);
  const lent = lentBrains.find((b) => b.id === key);
  const picked = harness ?? lent;
  // The user's own API provider picks its model in `ModelPicker`, which can test it.
  const ownApi = value?.kind === "api" && lent === undefined;
  const notShared =
    ownApi &&
    value.providerId !== undefined &&
    list !== undefined &&
    providers !== undefined &&
    !providers.some((p) => p.id === value.providerId);
  const models = picked?.models ?? [];
  const model = value && !ownApi ? value.model : undefined;
  const levels = models.find((m) => m.id === model)?.reasoning ?? [];
  const failed = brainRead.failed || providerRead.failed;

  // OB-40: a bot's own reasoning is never "default": once the model's levels are known and
  // the bot has none of them, the fallback is picked. Until the brain list has arrived and
  // names the model, nothing changes: an unknown list is not an empty one, and clearing a
  // saved level then would mark the brain touched and save the wrong one (Sol, #437).
  // Switching to a model without levels drops the level in the Model select's own handler.
  const known = models.some((m) => m.id === model);
  useEffect(() => {
    if (!explicitReasoning || !value || ownApi || !known) return;
    if (levels.length === 0) {
      // The list names the model and gives it no levels: there is none to keep.
      if (value.reasoning !== undefined) {
        const { reasoning: _r, ...rest } = value;
        onChange(rest);
      }
      return;
    }
    if (value.reasoning && levels.includes(value.reasoning)) return;
    const fallback = fallbackLevel(levels);
    if (fallback !== undefined) onChange({ ...value, reasoning: fallback });
  }, [explicitReasoning, known, levels, onChange, ownApi, value]);

  const shownReasoning =
    explicitReasoning && levels.length > 0
      ? value?.reasoning && levels.includes(value.reasoning as ReasoningEffort)
        ? value.reasoning
        : fallbackLevel(levels)
      : value?.reasoning;

  const pick = (next: string) => {
    if (next === "") return onChange(null);
    if (next.startsWith("api:")) {
      return onChange({
        kind: "api",
        providerId: next.slice(4) as ModelRef["providerId"],
      });
    }
    const b = harnesses.find((x) => x.id === next);
    if (b?.ref.kind === "harness")
      onChange({
        kind: "harness",
        runtimeId: b.ref.runtimeId,
        accountId: b.ref.accountId,
      });
  };

  const pickModel = (next: string) => {
    if (!value) return;
    const { model: _m, reasoning, ...rest } = value;
    if (next === "") return onChange(rest);
    const nextLevels = models.find((m) => m.id === next)?.reasoning ?? [];
    // A level the new model doesn't take is dropped, not sent to a CLI that would refuse
    // it. OB-40: a bot always keeps one when the model has levels.
    const kept =
      reasoning && nextLevels.includes(reasoning)
        ? reasoning
        : explicitReasoning
          ? fallbackLevel(nextLevels)
          : undefined;
    onChange({
      ...rest,
      model: next,
      ...(kept === undefined ? {} : { reasoning: kept as ReasoningEffort }),
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">{label}</span>
        <select
          className={select}
          aria-label={label}
          value={key}
          disabled={disabled}
          onChange={(e) => pick(e.target.value)}
        >
          <option value="" disabled={nullLabel === undefined && value !== null}>
            {nullLabel ?? "Pick a brain"}
          </option>
          {harnesses.map((b) => (
            <option key={b.id} value={b.id} disabled={!b.ready && b.id !== key}>
              {brainLabel(b)}
            </option>
          ))}
          {/* OB-58: a harness the list doesn't show yet is loading, not missing. */}
          {value && value.kind !== "api" && !harness ? (
            <option value={key}>
              {HARNESS_NAMES[value.runtimeId as HarnessId] ?? value.runtimeId}{" "}
              {list === undefined && !brainRead.failed
                ? "(loading…)"
                : "(not available now)"}
            </option>
          ) : null}
          {apis.map((p) => (
            <option key={p.id} value={`api:${p.id}`}>
              {p.name} (API)
            </option>
          ))}
          {lentBrains.map((b) => (
            <option key={b.id} value={b.id} disabled={!b.ready && b.id !== key}>
              {brainLabel(b)}
            </option>
          ))}
          {notShared ? (
            <option value={key}>API brain (not available now)</option>
          ) : null}
        </select>
      </label>
      {failed ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-danger">
            Couldn't read the brains.
          </p>
          <button
            type="button"
            className="min-h-11 rounded-card border border-border px-3 py-2 text-sm"
            onClick={() => {
              brainRead.retry();
              providerRead.retry();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
      {lent?.sharedBy ? <SharedByNote sharedBy={lent.sharedBy} /> : null}
      {notShared ? (
        <p role="alert" className="text-sm text-danger">
          You can't use this brain any more. Pick another one.
        </p>
      ) : null}
      {value && !ownApi ? (
        <>
          {lent && models.length >= SEARCH_FROM ? (
            <ModelSearch
              models={models.map((m) => m.id)}
              pricing={Object.fromEntries(
                models.flatMap((m) => (m.pricing ? [[m.id, m.pricing]] : [])),
              )}
              value={model ?? ""}
              disabled={disabled}
              onPick={pickModel}
            />
          ) : (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Model</span>
              <select
                className={select}
                aria-label="Model"
                value={model ?? ""}
                disabled={disabled}
                onChange={(e) => pickModel(e.target.value)}
              >
                <option value="">
                  {lent ? "Choose a model" : "Brain's default"}
                </option>
                {model && !known ? (
                  <option value={model}>{model}</option>
                ) : null}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {formatModelOptionLabel(m.label ?? m.id, m.pricing)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <ModelPriceBadge
            pricing={models.find((m) => m.id === model)?.pricing}
            showLabel
          />
          {levels.length > 0 ||
          (!explicitReasoning &&
            value.reasoning !== undefined &&
            model !== undefined) ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Reasoning</span>
              <select
                className={select}
                aria-label="Reasoning"
                value={shownReasoning ?? ""}
                disabled={disabled}
                onChange={(e) => {
                  const { reasoning: _r, ...rest } = value;
                  onChange(
                    e.target.value === ""
                      ? rest
                      : {
                          ...rest,
                          reasoning: e.target.value as ReasoningEffort,
                        },
                  );
                }}
              >
                {explicitReasoning ? null : (
                  <option value="">Model's default</option>
                )}
                {value.reasoning && !levels.includes(value.reasoning) ? (
                  <option value={value.reasoning}>{value.reasoning}</option>
                ) : null}
                {levels.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </>
      ) : null}
      {ownApi && !notShared && value.providerId ? (
        <ModelPicker
          key={value.providerId}
          client={client}
          lockedProviderId={value.providerId}
          value={
            value.model
              ? { providerId: value.providerId, model: value.model }
              : undefined
          }
          reasoningEffort={value.reasoning ?? null}
          explicitReasoning={explicitReasoning}
          onReasoningChange={(effort: ReasoningEffort | null) => {
            const { reasoning: _r, ...rest } = value;
            onChange(effort ? { ...rest, reasoning: effort } : rest);
          }}
          {...(providers ? { initialProviders: providers } : {})}
          disabled={disabled}
          onChange={(next) => {
            const { model: _m, ...rest } = value;
            onChange(next ? { ...rest, model: next.model } : rest);
          }}
        />
      ) : null}
    </div>
  );
}
