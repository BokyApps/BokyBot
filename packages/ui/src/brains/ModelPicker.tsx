/**
 * A provider-then-model picker (BUG-01). It is the one control that lifts the "fresh install
 * cannot chat" bug: onboarding had a provider but never a model, and the bot form had no field.
 *
 * The model list comes from the Hub, not from a local guess: `provider.test` is the listing RPC
 * (H-16), and it also proves the key still works. A provider that was tested before carries its
 * list already (`provider.list`), so opening the picker usually makes no provider call; one that
 * has never been tested is asked once, and the answer is kept for the next open.
 *
 * The value is the schema's `ModelRef` ({ providerId, model }), never a bare model id: a model
 * only means something on the provider it came from. Text is rendered as text.
 */
import type { HubClient } from "@bokybot/client";
import type { ModelRef, ProviderId, ProviderView } from "@bokybot/protocol";
import {
  enabledModels,
  modelEnabled,
  type ReasoningEffort,
} from "@bokybot/protocol";
import {
  type FocusEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import {
  formatModelOptionLabel,
  ModelPriceBadge,
  providerModelPricing,
} from "./ModelPricing.tsx";
import { DisabledModelWarning } from "./ProviderModels";
import { type ProviderConnection, useProviderRead } from "./useProviderRead.ts";

const select =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted disabled:opacity-60";

/**
 * From how many models the model control becomes searchable (D-04). Below it a native select
 * is quicker to scan; above it (Nous lists 422) scrolling a select is the only way in.
 */
export const SEARCH_FROM = 20;

/** How many times a refused listing is tried, and how long the picker waits between tries. */
const LIST_ATTEMPTS = 3;
const LIST_RETRY_MS = 2000;

/** Connection notifications are optional for static renders and small test clients. */
export type ModelPickerClient = Pick<
  HubClient,
  "providerList" | "providerTest"
> &
  ProviderConnection;

/** A provider with a model list the picker fetched, plus the efforts and pricing that came with it. */
function withModels(
  p: ProviderView,
  models: string[],
  reasoning: ProviderView["reasoning"],
  pricing: ProviderView["pricing"],
): ProviderView {
  const { reasoning: _previous, pricing: _prevPricing, ...rest } = p;
  return {
    ...rest,
    models,
    ...(reasoning ? { reasoning } : {}),
    ...(pricing ? { pricing } : {}),
  };
}

export function ModelPicker({
  client,
  value,
  initialProviders,
  defaultProviderId,
  lockedProviderId,
  disabled = false,
  onChange,
  reasoningEffort,
  onReasoningChange,
  explicitReasoning = false,
}: {
  client: ModelPickerClient;
  /** The model already chosen, if any. */
  value?: ModelRef | undefined;
  /** Where the list starts, for a static render or a test (effects don't run there). */
  initialProviders?: readonly ProviderView[];
  /** The provider to start on when nothing is chosen yet: the one onboarding just added. */
  defaultProviderId?: string | undefined;
  /**
   * DF-57: Edit bot's Brain select already chose the provider, so only its models are
   * offered and the Provider select is not shown. Remount (a new `key`) to change it.
   */
  lockedProviderId?: string | undefined;
  disabled?: boolean;
  onChange: (model: ModelRef | undefined) => void;
  reasoningEffort?: ReasoningEffort | null | undefined;
  onReasoningChange?: (effort: ReasoningEffort | null) => void;
  /**
   * OB-40: the bot must carry its own level. No "Hub default" option is offered, a model
   * with levels always keeps one selected, and a model without levels hides the control.
   */
  explicitReasoning?: boolean;
}) {
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const [providerId, setProviderId] = useState<string>(
    lockedProviderId ?? value?.providerId ?? defaultProviderId ?? "",
  );
  const [model, setModel] = useState<string>(value?.model ?? "");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string>();
  // The listing request in flight, if any: which provider it is for and which try it is.
  const listing = useRef<{ id: string; attempt: number } | undefined>(
    undefined,
  );

  /**
   * Asks the Hub for one provider's models and keeps them. A refused call is tried again:
   * the Hub runs one provider test per user at a time (H-16), and the test that holds the
   * slot — the wizard's "Test it", say — ends by itself.
   */
  const list = useCallback(
    function listModels(id: ProviderId, attempt: number): void {
      listing.current = { id, attempt };
      setLoading(true);
      setMessage(undefined);

      /** The call was refused: read the models the Hub may already have, then try again. */
      const refused = () => {
        if (listing.current?.id !== id) return;
        const retry = () => {
          if (listing.current?.id !== id) return;
          if (attempt < LIST_ATTEMPTS) {
            setTimeout(() => {
              if (listing.current?.id === id) listModels(id, attempt + 1);
            }, LIST_RETRY_MS);
            return;
          }
          setMessage("Couldn't list this provider's models.");
          setLoading(false);
        };
        void client.providerList().then((r) => {
          if (listing.current?.id !== id) return;
          const found = r.providers.find((p) => p.id === id);
          if (found && found.models.length > 0) {
            setProviders((prev) =>
              prev?.map((p) =>
                p.id === id
                  ? withModels(p, found.models, found.reasoning, found.pricing)
                  : p,
              ),
            );
            setLoading(false);
            return;
          }
          retry();
        }, retry);
      };

      client.providerTest(id).then((r) => {
        if (listing.current?.id !== id) return;
        if (!r.ok) {
          refused();
          return;
        }
        setProviders((prev) =>
          prev?.map((p) =>
            p.id === id
              ? withModels(
                  {
                    ...p,
                    ...(r.modelFilter ? { modelFilter: r.modelFilter } : {}),
                  },
                  r.models,
                  r.reasoning,
                  r.pricing,
                )
              : p,
          ),
        );
        setLoading(false);
      }, refused);
    },
    [client],
  );

  const loadProviders = useCallback(() => client.providerList(), [client]);
  const acceptProviders = useCallback(
    (r: Awaited<ReturnType<HubClient["providerList"]>>, refresh: boolean) => {
      // Keep models fetched by provider.test if the initial database read arrives last
      // (U-10). A provider-models-changed event instead replaces the cached list.
      setProviders((prev) =>
        r.providers.map((p) => {
          const kept = prev?.find((q) => q.id === p.id);
          const fetched = kept?.models ?? [];
          return !refresh && p.models.length === 0 && fetched.length > 0
            ? withModels(p, fetched, kept?.reasoning, kept?.pricing)
            : p;
        }),
      );
    },
    [],
  );
  const providerRead = useProviderRead(client, loadProviders, acceptProviders);
  const provider = providers?.find((p) => p.id === providerId);
  const models = enabledModels(provider?.models ?? [], provider?.modelFilter);
  const modelDisabled =
    model !== "" && !modelEnabled(model, provider?.modelFilter);
  // DF-21: the Hub's levels for this model (its provider's live list, else its table).
  const reasoning = provider?.reasoning?.[model];
  const efforts = reasoning?.levels ?? [];
  // OB-40: a bot's own level is never "Hub default". The saved one wins, else the
  // provider's own default, else the middle level.
  const fallbackEffort: ReasoningEffort | undefined =
    reasoning?.default !== undefined &&
    efforts.includes(reasoning.default as ReasoningEffort)
      ? (reasoning.default as ReasoningEffort)
      : efforts[Math.floor(efforts.length / 2)];
  const shownEffort: ReasoningEffort | "" =
    efforts.length === 0
      ? ""
      : reasoningEffort && efforts.includes(reasoningEffort)
        ? reasoningEffort
        : explicitReasoning
          ? (fallbackEffort ?? "")
          : "";
  // Keep the parent's brain in step, so Save sends the level the select shows. Only once
  // the provider's levels for this model are known and offer some: before they load, an
  // empty list is "not read yet", and clearing or replacing a saved level then would save
  // the wrong one on an unrelated change (Sol, #437).
  useEffect(() => {
    if (!explicitReasoning || !onReasoningChange || model === "") return;
    // A provider whose list names the model and gives it no levels has none to keep.
    if (efforts.length === 0) {
      if (reasoningEffort && provider?.models.includes(model))
        onReasoningChange(null);
      return;
    }
    if (reasoningEffort && efforts.includes(reasoningEffort)) return;
    if (fallbackEffort !== undefined) onReasoningChange(fallbackEffort);
  }, [
    explicitReasoning,
    efforts,
    fallbackEffort,
    model,
    onReasoningChange,
    provider,
    reasoningEffort,
  ]);
  // A provider that has never been tested has no list yet: ask for one, and keep the answer in
  // the local copy so the select fills in and a second open costs nothing.
  //
  // The Hub runs one provider test per user at a time (H-16), so a call made while another
  // test is running is refused. The request therefore lives outside the effect: an effect
  // that ran again (the provider list arrived, the picker was disabled) must not start a
  // second call — the Hub would refuse it — and must not throw the first one's answer away,
  // or the model select stays empty and disabled with no way forward (U-10).
  useEffect(() => {
    // A request for this provider is already in flight: it will answer.
    if (listing.current?.id === providerId) return;
    const chosen = providers?.find((p) => p.id === providerId);
    if (
      disabled ||
      providerId === "" ||
      chosen === undefined ||
      chosen.models.length > 0
    ) {
      setLoading(false);
      return;
    }
    list(chosen.id, 1);
  }, [disabled, list, providerId, providers]);

  // A request that is over: nothing may set state after the picker is left.
  useEffect(
    () => () => {
      listing.current = undefined;
    },
    [],
  );

  // A model the Hub no longer lists stays on offer: opening the form must not silently change it.
  const offered =
    !modelDisabled && model !== "" && !models.includes(model)
      ? [model, ...models]
      : models;

  const choose = (next: string) => {
    setModel(next);
    onChange(
      next === ""
        ? undefined
        : { providerId: providerId as ModelRef["providerId"], model: next },
    );
  };

  return (
    <div className="flex flex-col gap-2">
      {lockedProviderId === undefined ? (
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Provider</span>
          <select
            className={select}
            aria-label="Provider"
            value={providerId}
            disabled={disabled || providers === undefined}
            onChange={(e) => {
              setProviderId(e.target.value);
              setModel("");
              onChange(undefined);
            }}
          >
            <option value="">Choose a provider</option>
            {providers?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {providerId !== "" ? (
        <div className="flex flex-col gap-2">
          {modelDisabled ? <DisabledModelWarning /> : null}
          {offered.length >= SEARCH_FROM && !modelDisabled ? (
            <ModelSearch
              models={offered}
              pricing={
                provider?.auth === "oauth" ||
                provider?.subscription !== undefined
                  ? undefined
                  : provider?.pricing
              }
              value={model}
              disabled={disabled}
              onPick={choose}
            />
          ) : (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Model</span>
              <select
                className={select}
                aria-label="Model"
                value={model}
                disabled={
                  disabled ||
                  loading ||
                  (offered.length === 0 && !modelDisabled)
                }
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">
                  {loading ? "Looking up models…" : "Choose a model"}
                </option>
                {modelDisabled ? (
                  <option value={model} disabled>
                    {model} (disabled)
                  </option>
                ) : null}
                {offered.map((m) => (
                  <option key={m} value={m}>
                    {formatModelOptionLabel(
                      m,
                      providerModelPricing(provider, m),
                    )}
                  </option>
                ))}
              </select>
            </label>
          )}
          {model !== "" && !modelDisabled ? (
            <ModelPriceBadge
              pricing={providerModelPricing(provider, model)}
              showLabel
            />
          ) : null}
          {onReasoningChange &&
          model !== "" &&
          !(explicitReasoning && efforts.length === 0) ? (
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Reasoning effort</span>
              <select
                className={select}
                aria-label="Reasoning effort"
                value={shownEffort}
                disabled={disabled || loading || efforts.length === 0}
                onChange={(e) =>
                  onReasoningChange(
                    e.target.value === ""
                      ? null
                      : (e.target.value as ReasoningEffort),
                  )
                }
              >
                {explicitReasoning ? null : (
                  <option value="">Hub default</option>
                )}
                {/* DF-21: named as the provider names them, its default marked. */}
                {efforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort === reasoning?.default
                      ? `${effort} (model default)`
                      : effort}
                  </option>
                ))}
              </select>
              {efforts.length === 0 ? (
                <span className="text-xs text-muted">
                  This provider/model has no supported effort setting.
                  {reasoningEffort
                    ? ` The saved effort (${reasoningEffort}) is not available on this model; the provider default is used.`
                    : ""}
                </span>
              ) : reasoningEffort && !efforts.includes(reasoningEffort) ? (
                <span className="text-xs text-muted">
                  The saved effort ({reasoningEffort}) is not available on this
                  model; the nearest level it takes is used.
                </span>
              ) : null}
            </label>
          ) : null}
        </div>
      ) : null}
      {providerRead.failed ? (
        <p role="alert" className="text-xs text-danger">
          Couldn't read the providers.{" "}
          <button
            type="button"
            className="underline"
            onClick={providerRead.retry}
          >
            Retry
          </button>
        </p>
      ) : null}
      {message ? (
        <p role="alert" className="text-xs text-danger">
          {message}
        </p>
      ) : null}
      {provider !== undefined && !loading && models.length === 0 && !message ? (
        <p className="text-xs text-muted">No models listed yet.</p>
      ) : null}
    </div>
  );
}

/**
 * The model control for a long list (D-04): one text field that filters the list as the person
 * types, in the ARIA combobox pattern so it works by keyboard, by touch and with a screen reader.
 * Only a listed model can be chosen; text that names none is dropped when the field is left.
 */
export function ModelSearch({
  models,
  pricing,
  value,
  disabled,
  onPick,
}: {
  models: readonly string[];
  pricing?: ProviderView["pricing"] | undefined;
  value: string;
  disabled: boolean;
  onPick: (model: string) => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  // While the list is closed the field shows the choice, including one made from outside.
  useEffect(() => {
    if (!open) setText(value);
  }, [open, value]);

  // The text is the filter only while the person is searching: opening it on the chosen model
  // shows the whole list, not that one entry.
  const query = open && text !== value ? text.trim().toLowerCase() : "";
  const matching =
    query === ""
      ? models
      : models.filter((m) => m.toLowerCase().includes(query));

  // Arrow keys move through hundreds of options: keep the active one on screen.
  useEffect(() => {
    if (open) {
      listRef.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
    }
  }, [active, open]);

  const close = () => {
    setOpen(false);
    setText(value);
  };
  // A tap on an option moves focus to it and the click that follows picks it; focus going
  // anywhere else closes the list.
  const leave = (e: FocusEvent) => {
    const to = e.relatedTarget as Node | null;
    if (to !== inputRef.current && !listRef.current?.contains(to)) close();
  };
  const pick = (m: string) => {
    onPick(m);
    setOpen(false);
    setText(m);
  };
  const show = (index: number) => {
    setOpen(true);
    setActive(Math.max(0, Math.min(index, matching.length - 1)));
  };

  return (
    <div className="relative flex flex-col gap-1 text-sm">
      <label htmlFor={id} className="text-muted">
        Model
      </label>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        className={select}
        aria-label="Model"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={
          open && matching[active] !== undefined ? `${id}-${active}` : undefined
        }
        value={text}
        placeholder="Type to search models…"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={(e) => e.target.select()}
        onClick={() => show(models.indexOf(value))}
        onBlur={leave}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const step = e.key === "ArrowDown" ? 1 : -1;
            if (open) show(active + step);
            else show(models.indexOf(value));
          } else if (e.key === "Enter") {
            // The picker sits inside the bot form: Enter must not save it mid-typing.
            e.preventDefault();
            const m = matching[active];
            if (open && m !== undefined) pick(m);
          } else if (e.key === "Escape" && open) {
            e.preventDefault();
            close();
          }
        }}
      />
      {open && matching.length === 0 ? (
        <p className="text-xs text-muted">No models match.</p>
      ) : open ? (
        <div
          ref={listRef}
          id={`${id}-list`}
          role="listbox"
          aria-label="Models"
          onBlur={leave}
          className="absolute top-full z-10 mt-1 max-h-64 w-full overflow-y-auto rounded-card border border-border bg-bg py-1 shadow-lg"
        >
          {matching.map((m, i) => (
            <div
              key={m}
              id={`${id}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={m === value}
              className={`flex min-h-11 min-w-0 cursor-pointer flex-wrap items-center justify-between gap-x-2 gap-y-0.5 px-3 py-1.5 ${
                i === active ? "bg-border" : ""
              }`}
              // Keep focus in the field on a mouse press, so the field stays the one control.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(m)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  pick(m);
                }
              }}
            >
              <span className="min-w-0 break-all">{m}</span>
              <ModelPriceBadge
                pricing={pricing?.[m]}
                compact
                tone={i === active ? "fg" : "muted"}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
