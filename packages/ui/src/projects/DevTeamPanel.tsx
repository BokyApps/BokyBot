/**
 * The Project Mode section of Settings (U-35): the owner's **dev team**.
 *
 * P-11 settled the Project Mode contract (`packages/protocol/src/projects.ts`), so this
 * screen talks its `devTeam.get` / `devTeam.set` shapes rather than the earlier draft seam:
 * `DevTeam` is `{ tiers: { high, medium, low, trivial? }, orchestrator }`, each a `ModelRef`
 * the owner may use (H-16). The Hub refuses a team whose worker tiers use fewer than two
 * distinct models (H-69), because review needs a different model (H-75), so the screen
 * blocks that save before it leaves the page and says why.
 *
 * Project Mode is owner-only in V1 (H-60), so the screen is shown to the owner alone.
 * Per-project overrides (the concurrency cap and run budget) live on each project's screen
 * through `project.setLimits`, not here.
 *
 * Only the providers the signed-in user may use (U-32, H-16) are offered, because a run acts
 * as that user and can reach nothing else. A model id is rendered as text, never as markup.
 */
import type { HubClient } from "@bokybot/client";
import {
  type DevTeam,
  type DevTier,
  ErrorCode,
  enabledModels,
  type ModelRef,
  modelEnabled,
  type ProviderId,
  type ProviderView,
} from "@bokybot/protocol";
import { useEffect, useMemo, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { TIER_LABEL, TIERS_HIGH_FIRST } from "./projects.ts";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";

/** The tiers cheapest first, the order the router considers (H-71). */
const TIERS: readonly DevTier[] = [...TIERS_HIGH_FIRST].reverse();

/** A team part-picked in the form: `DevTeam` once every required role is chosen. */
export type PickedTiers = Partial<Record<DevTier, ModelRef | undefined>>;

export type DevTeamClient = Pick<
  HubClient,
  "devTeamGet" | "devTeamSet" | "providerList"
>;

/**
 * The models a picker offers: the provider's own, plus the picked one if it isn't listed
 * (a model the provider has stopped advertising must stay visible, not vanish).
 */
export function modelOptions(
  provider: ProviderView | undefined,
  picked: ModelRef | undefined,
): readonly string[] {
  if (!provider) return [];
  const models = enabledModels(provider.models, provider.modelFilter);
  if (picked && !models.includes(picked.model))
    return [...models, picked.model];
  return models;
}

/**
 * The form as a wire team, or `undefined` while a required role is still unpicked. `trivial`
 * is optional (`DevTeam`); high, medium, low and the orchestrator are not.
 */
export function toTeam(
  tiers: PickedTiers,
  orchestrator: ModelRef | undefined,
): DevTeam | undefined {
  const { high, medium, low } = tiers;
  if (!high || !medium || !low || !orchestrator) return undefined;
  return {
    tiers: {
      high,
      medium,
      low,
      ...(tiers.trivial ? { trivial: tiers.trivial } : {}),
    },
    orchestrator,
  };
}

/**
 * Why the form can't be saved yet, in one sentence, or `undefined` when it can. H-69: the
 * worker tiers must use at least two distinct models, since review needs a different one;
 * the orchestrator doesn't count. The Hub enforces this too; this only saves the round trip.
 */
export function teamProblem(
  tiers: PickedTiers,
  orchestrator: ModelRef | undefined,
): string | undefined {
  if (!toTeam(tiers, orchestrator))
    return "Pick a model for the high, medium and low tiers and the orchestrator.";
  // "Two distinct models" is the model itself, not the route to it: the same model id behind
  // two providers would share the writer's blind spots, which is what H-75 exists to avoid.
  const distinct = new Set<string>();
  for (const tier of TIERS) {
    const ref = tiers[tier];
    if (ref) distinct.add(ref.model);
  }
  if (distinct.size < 2)
    return "Pick at least two different models: review needs a different one.";
  return undefined;
}

/**
 * The ref to select when the provider changes: the same model when the new provider also
 * lists it (a still-valid pick survives the switch), else the provider's first model.
 */
export function modelForProvider(
  chosen: ProviderView,
  picked: ModelRef | undefined,
): ModelRef | undefined {
  const model =
    picked &&
    enabledModels(chosen.models, chosen.modelFilter).includes(picked.model)
      ? picked.model
      : enabledModels(chosen.models, chosen.modelFilter)[0];
  return model ? { providerId: chosen.id, model } : undefined;
}

export function DevTeamPanel({
  client,
  api,
  totp = false,
  initialTeam,
  initialProviders,
}: {
  client: DevTeamClient;
  api: AuthApi;
  /** Whether the user has TOTP on, for the re-auth prompt. */
  totp?: boolean;
  /**
   * What the panel starts with. `undefined` means fetch; `null` is a Hub with no team yet.
   * A list only an effect can produce can be neither rendered to static HTML nor asserted
   * against, which is why the other panels take `initial*` props too.
   */
  initialTeam?: DevTeam | null;
  initialProviders?: readonly ProviderView[];
}) {
  const [tiers, setTiers] = useState<PickedTiers>(() => ({
    ...(initialTeam?.tiers ?? {}),
  }));
  const [orchestrator, setOrchestrator] = useState<ModelRef | undefined>(
    initialTeam?.orchestrator,
  );
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [reauth, setReauth] = useState<() => Promise<void>>();

  useEffect(() => {
    if (initialTeam !== undefined) return;
    let live = true;
    void (async () => {
      try {
        const r = await client.devTeamGet();
        if (!live) return;
        setTiers({ ...(r.team?.tiers ?? {}) });
        setOrchestrator(r.team?.orchestrator);
      } catch {
        if (live) setMessage("Your dev team couldn't be read.");
      }
    })();
    return () => {
      live = false;
    };
  }, [client, initialTeam]);

  useEffect(() => {
    if (initialProviders !== undefined) return;
    let live = true;
    void (async () => {
      try {
        const r = await client.providerList();
        if (live) setProviders(r.providers);
      } catch {
        // Clear the loading state on failure, or the panel reads "Reading your providers…"
        // forever behind an enabled Save; the empty list shows how to fix it instead.
        if (live) {
          setProviders([]);
          setMessage("Your providers couldn't be read.");
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [client, initialProviders]);

  // Only providers that are on and can run something are offered (a provider with no models
  // has not passed Test yet, so there is no model to pick).
  const offered = useMemo(
    () => (providers ?? []).filter((p) => p.enabled && p.models.length > 0),
    [providers],
  );
  const byId = useMemo(
    () => new Map((providers ?? []).map((p) => [p.id, p])),
    [providers],
  );

  const problem = teamProblem(tiers, orchestrator);

  const pick = (tier: DevTier, ref: ModelRef | undefined) => {
    setTiers((t) => {
      const next = { ...t };
      if (ref) next[tier] = ref;
      else delete next[tier];
      return next;
    });
  };

  const guarded = async (run: () => Promise<void>) => {
    setBusy(true);
    setMessage(undefined);
    try {
      await run();
    } catch (e) {
      if (codeOf(e) === ErrorCode.ReauthRequired) {
        setReauth(() => async () => {
          setBusy(true);
          setMessage(undefined);
          try {
            await run();
            setReauth(undefined);
          } catch (again) {
            setReauth(undefined);
            setMessage(why(again));
          } finally {
            setBusy(false);
          }
        });
        return;
      }
      setMessage(why(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    guarded(async () => {
      const team = toTeam(tiers, orchestrator);
      if (!team) return;
      const r = await client.devTeamSet({ team });
      setTiers({ ...r.team.tiers });
      setOrchestrator(r.team.orchestrator);
      setMessage("Dev team saved.");
    });

  if (reauth) {
    return (
      <Reauth
        api={api}
        totp={totp}
        onDone={async (ok) => {
          const again = reauth;
          setReauth(undefined);
          if (ok) await again();
        }}
      />
    );
  }

  const ready = providers !== undefined;
  const anyOffered = offered.length > 0;

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-lg font-semibold">Project Mode</h2>
        <p className="text-sm text-muted">
          A team of models builds a project card by card. Pick the model for
          each tier and the orchestrator that routes and plans. Per-project caps
          are on each project's screen.
        </p>
      </div>

      {!ready ? (
        <p className="text-sm text-muted">Reading your providers…</p>
      ) : !anyOffered ? (
        <p className="text-sm text-muted">
          No provider is ready to run a project. Add one in Settings → Brains
          and test it to load its models.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {TIERS_HIGH_FIRST.map((tier) => (
            <li key={tier}>
              <ModelPicker
                label={TIER_LABEL[tier]}
                description={`Cards the orchestrator routes to the ${TIER_LABEL[
                  tier
                ].toLowerCase()} tier.`}
                picked={tiers[tier]}
                providers={offered}
                byId={byId}
                disabled={busy}
                onChange={(ref) => pick(tier, ref)}
              />
            </li>
          ))}
          <li>
            <ModelPicker
              label="Orchestrator"
              description="A cheap, fast model that plans and routes; it doesn't write the code."
              picked={orchestrator}
              providers={offered}
              byId={byId}
              disabled={busy}
              onChange={setOrchestrator}
            />
          </li>
        </ul>
      )}

      {ready && anyOffered && problem ? (
        <p role="status" className="text-sm text-muted">
          {problem}
        </p>
      ) : null}

      <button
        type="button"
        className={primary}
        disabled={busy || !ready || problem !== undefined}
        onClick={() => void save()}
      >
        {busy ? "Saving…" : "Save dev team"}
      </button>

      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}

/** One tier's two selects: the provider, then the model it offers. */
function ModelPicker({
  label,
  description,
  picked,
  providers,
  byId,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  picked: ModelRef | undefined;
  providers: readonly ProviderView[];
  byId: ReadonlyMap<ProviderId, ProviderView>;
  disabled: boolean;
  onChange: (ref: ModelRef | undefined) => void;
}) {
  const provider = picked ? byId.get(picked.providerId) : undefined;
  // The picker offers only providers ready to run, but a saved pick must stay visible if its
  // provider is gone: one that is switched off (or advertises no models) is still in `byId`, so
  // it is appended below; one the Hub no longer lists at all keeps its id as a synthetic option
  // and its model in the list. Either way the controls are never blank.
  const models = provider
    ? modelOptions(provider, picked)
    : picked
      ? [picked.model]
      : [];
  const options =
    provider && !providers.some((p) => p.id === provider.id)
      ? [...providers, provider]
      : providers;

  return (
    <fieldset className="flex flex-col gap-2 rounded-card border border-border bg-surface p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      <p className="text-xs text-muted">{description}</p>
      <div className="flex flex-col gap-2 md:flex-row">
        <label className="flex flex-1 flex-col gap-1 text-sm">
          <span className="text-muted">Provider</span>
          <select
            className={input}
            value={picked?.providerId ?? ""}
            disabled={disabled}
            aria-label={`${label} provider`}
            onChange={(e) => {
              const chosen = byId.get(e.target.value as ProviderId);
              if (!chosen) {
                onChange(undefined);
                return;
              }
              onChange(modelForProvider(chosen, picked));
            }}
          >
            <option value="">None</option>
            {picked && !provider ? (
              // Its provider row is gone from the list, so there is no name to show; the id
              // is the one stable label, and it keeps the select from rendering blank. Say it
              // is unavailable and name the value, rather than showing a bare opaque id.
              <option value={picked.providerId}>
                {`Unavailable provider (${picked.providerId})`}
              </option>
            ) : null}
            {options.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-1 flex-col gap-1 text-sm">
          <span className="text-muted">Model</span>
          <select
            className={input}
            value={picked?.model ?? ""}
            disabled={disabled || !provider || models.length === 0}
            aria-label={`${label} model`}
            onChange={(e) => {
              if (!provider || e.target.value === "") {
                onChange(undefined);
                return;
              }
              onChange({ providerId: provider.id, model: e.target.value });
            }}
          >
            <option value="">None</option>
            {models.map((m) => (
              <option
                key={m}
                value={m}
                disabled={!modelEnabled(m, provider?.modelFilter)}
              >
                {m}
              </option>
            ))}
          </select>
        </label>
      </div>
    </fieldset>
  );
}

const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

/** A failed call, in one sentence; the Hub's own wording is never shown. */
function why(e: unknown): string {
  switch (codeOf(e)) {
    case ErrorCode.Forbidden:
      return "Only the Hub's owner can do that.";
    case ErrorCode.InvalidParams:
      return "The Hub refused that team: check each model still exists.";
    case ErrorCode.RateLimited:
      return "Too many at once. Wait a moment.";
    default:
      return "That didn't work. Try again.";
  }
}
