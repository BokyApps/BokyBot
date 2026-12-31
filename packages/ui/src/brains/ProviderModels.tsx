import {
  enabledModels,
  type ModelFilter,
  modelEnabled,
  type ProviderView,
} from "@bokybot/protocol";
import { useState } from "react";
import { ModelPriceBadge, providerModelPricing } from "./ModelPricing.tsx";

export function DisabledModelWarning() {
  return (
    <p role="status" className="text-sm text-warning">
      model disabled in provider settings.{" "}
      <a
        href="#settings/brains"
        className="font-medium text-[var(--link)] underline underline-offset-2"
      >
        Re-enable in Brains
      </a>
    </p>
  );
}

export function ProviderModels({
  provider,
  busy,
  inUse,
  onFilter,
  open = false,
}: {
  provider: ProviderView;
  busy: boolean;
  inUse: Readonly<Record<string, readonly string[]>>;
  onFilter: (filter: ModelFilter, confirmed?: readonly string[]) => void;
  /** Open on first render only: enabling the first model must not fold it shut (DF-40). */
  open?: boolean;
}) {
  const [initiallyOpen] = useState(open);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [pending, setPending] = useState<{
    filter: ModelFilter;
    names: string[];
  }>();
  const models = provider.models;
  const filter = provider.modelFilter ?? { mode: "all_except", ids: [] };
  const matching = models.filter((m) =>
    m.toLowerCase().includes(query.toLowerCase()),
  );
  const pages = Math.max(1, Math.ceil(matching.length / 30));
  const current = Math.min(page, pages - 1);
  function change(ids: readonly string[], enabled: boolean) {
    const entries = new Set(filter.ids);
    for (const id of ids) {
      if (enabled === (filter.mode === "only")) entries.add(id);
      else entries.delete(id);
    }
    const next = { ...filter, ids: [...entries] };
    const names = [
      ...new Set(
        ids.flatMap((id) =>
          !enabled && modelEnabled(id, filter) ? (inUse[id] ?? []) : [],
        ),
      ),
    ];
    if (names.length) setPending({ filter: next, names });
    else onFilter(next);
  }
  return (
    <details
      open={initiallyOpen || undefined}
      className="min-w-0 rounded border border-border p-2"
    >
      <summary className="min-h-11 cursor-pointer py-2">
        Models ({enabledModels(models, filter).length} of {models.length}{" "}
        enabled)
      </summary>
      <div className="flex min-w-0 flex-col gap-2">
        {enabledModels(models, filter).length === 0 ? (
          <p>0 of {models.length} enabled, pick the ones you want</p>
        ) : null}
        <label>
          New upstream models
          <select
            aria-label="New upstream models"
            value={filter.mode}
            disabled={busy}
            onChange={(e) => {
              const mode = e.target.value as ModelFilter["mode"];
              onFilter({
                mode,
                ids: [...new Set([...models, ...filter.ids])].filter((m) =>
                  mode === "only"
                    ? modelEnabled(m, filter)
                    : !modelEnabled(m, filter),
                ),
              });
            }}
            className="ml-2 max-w-full rounded border border-border bg-bg p-2"
          >
            <option value="all_except">Enable automatically</option>
            <option value="only">Keep disabled</option>
          </select>
        </label>
        <input
          aria-label="Search models"
          placeholder="Search models"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
          className="min-h-11 min-w-0 rounded border border-border bg-bg p-2"
        />
        <div className="flex gap-2">
          {[true, false].map((on) => (
            <button
              key={String(on)}
              type="button"
              className="min-h-11 rounded border border-border px-3"
              disabled={busy || !matching.length}
              onClick={() => change(matching, on)}
            >
              {on ? "All" : "None"}
            </button>
          ))}
          <span className="self-center text-xs text-muted">
            In this search ({matching.length})
          </span>
        </div>
        {pending ? (
          <div role="alert" className="rounded border border-border p-2">
            <p>
              Disable models used by {pending.names.join(", ")}? Existing
              selections keep running.
            </p>
            <button
              type="button"
              disabled={busy}
              className="min-h-11 px-3"
              onClick={() => {
                onFilter(pending.filter, pending.names);
                setPending(undefined);
              }}
            >
              Disable models
            </button>
            <button
              type="button"
              className="min-h-11 px-3"
              onClick={() => setPending(undefined)}
            >
              Cancel
            </button>
          </div>
        ) : null}
        <ul className="flex min-w-0 flex-col divide-y divide-border">
          {matching.slice(current * 30, (current + 1) * 30).map((model) => {
            const pricing = providerModelPricing(provider, model);
            return (
              <li key={model} className="flex min-w-0 flex-col gap-1 py-2">
                <label className="flex min-h-11 min-w-0 items-center gap-2">
                  <input
                    type="checkbox"
                    className="shrink-0"
                    aria-label={`Enable ${model}`}
                    checked={modelEnabled(model, filter)}
                    disabled={busy}
                    onChange={(e) => change([model], e.target.checked)}
                  />
                  <span className="min-w-0 break-all">{model}</span>
                </label>
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="text-xs text-muted">
                    Reasoning:{" "}
                    {provider.reasoning?.[model]?.levels.join(", ") ||
                      "No effort setting"}
                  </span>
                  <ModelPriceBadge pricing={pricing} />
                </div>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="min-h-11 px-3"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            Previous
          </button>
          <span>
            Page {current + 1} of {pages}
          </span>
          <button
            type="button"
            className="min-h-11 px-3"
            disabled={current + 1 >= pages}
            onClick={() => setPage(current + 1)}
          >
            Next
          </button>
        </div>
      </div>
    </details>
  );
}
