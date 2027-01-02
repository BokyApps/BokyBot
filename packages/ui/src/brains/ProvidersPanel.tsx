/**
 * The providers section of Settings (U-32): the providers half of U-13, done first because
 * nothing else in Settings works without one.
 *
 * Adding one reuses U-10's two ways in, so a provider added here and one added during setup go
 * through exactly the same code:
 * - "Sign in with …" (`SignInOption`), only for the subscriptions the Hub says it offers
 *   (`provider.subscriptions`, H-17): the owner's kill switch and an unconfigured client id
 *   read as "not set up here" rather than as a broken button, and say so instead of hiding
 *   the subscription;
 * - the paste-a-key form (`KeyForm`), whose `provider.add` params come from `addParams` over
 *   the H-46 catalog. That function is run through the real Hub for every preset
 *   (`providers-add.test.ts`): the first version of this screen built its own params, and
 *   only `custom` could be added.
 *
 * A key never reaches this component's state: it lives in the form's reducer until
 * `provider.add` settles, then goes.
 *
 * Adding, sharing, removing and signing in change where prompts go and who pays, so the Hub
 * wants a recent sign-in for each (step-up, T1.02): a refusal asks to confirm it's you, then
 * retries once. Sharing with everyone is the Hub owner's alone (H-16), so a member never sees
 * the button. A subscription says what sharing it spends (H-17, S-02).
 *
 * DF-23: bot models are a read-only summary here. Each link opens the existing bot Edit
 * button, so model, reasoning, avatar and access all share that form and its Save.
 */

import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  capabilitySelectionSource,
  ErrorCode,
  isVercelAiGatewayUrl,
  isVercelTokenPassProvider,
  modelEnabled,
  PROVIDER_PRESETS,
  type ProviderView,
} from "@bokybot/protocol";
import { useCallback, useState } from "react";
import { requestBotEdit } from "../bots/bot-edit-request.ts";
import { KeyForm, SignInOption } from "../onboarding/OnboardingWizard";
import { codeOf, needsReauth, turnedOff } from "../onboarding/onboarding";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { useInlineEditor } from "../shared/inline-editor.ts";
import type { BrainSettings } from "./BrainCards";
import { apiModelOf } from "./BrainPicker";
import { brainUsers } from "./BrainUsage";
import { DisabledModelWarning, ProviderModels } from "./ProviderModels";
import { type ProviderConnection, useProviderRead } from "./useProviderRead";

const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";
const row =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-2 text-sm";

export type ProvidersClient = ProviderConnection &
  Pick<
    HubClient,
    | "providerList"
    | "providerAdd"
    | "providerUpdate"
    | "providerRemove"
    | "providerTest"
    | "providerSubscriptions"
    | "providerSignIn"
    | "providerSignInPoll"
    | "botList"
  > &
  Partial<Pick<HubClient, "capabilityList" | "request">>;

export type Subscription = Awaited<
  ReturnType<HubClient["providerSubscriptions"]>
>["subscriptions"][number];

/** The catalog's name for a subscription ("ChatGPT (Plus / Pro)"), or its id. */
export const subscriptionLabel = (s: string): string =>
  PROVIDER_PRESETS.find((p) => p.subscription === s)?.label ?? s;

/**
 * What a row speaks: a subscription row is stored as `openai-compatible` but runs on the
 * Responses API (D-01). Display only; the stored kind is unchanged.
 */
export const kindLabel = (p: ProviderView): string =>
  p.subscription === "openai"
    ? "ChatGPT subscription (Responses API)"
    : p.subscription === "xai"
      ? "Grok subscription (Responses API)"
      : p.subscription
        ? "Subscription (Responses API)"
        : isVercelTokenPassProvider(p)
          ? "Vercel Token Pass subscription"
          : p.kind;

/** A provider's one-line state, so a disabled one and one without a key read differently. */
export const stateOf = (p: ProviderView): string => {
  if (!p.enabled) return "off";
  if (p.subscription !== undefined || p.auth === "oauth") return "signed in";
  if (p.hasKey) return "key stored";
  return "no key";
};

/**
 * OB-79: the short state an API brain's card shows in Settings > Brains, and the longer line
 * its expanded panel adds. A ready provider needs no line; everything else says why.
 */
export function providerState(
  p: ProviderView,
  tested: boolean | undefined,
): { label: string; tone: "quiet" | "ready" | "alert"; detail?: string } {
  if (!p.enabled)
    return {
      label: "Error",
      tone: "alert",
      detail: "Error · Provider is disabled",
    };
  if (tested === false)
    return {
      label: "Error",
      tone: "alert",
      detail: "Error · Test refused; check the key and address",
    };
  if (!p.hasKey && p.auth === "api_key")
    return {
      label: "Signed out",
      tone: "quiet",
      detail: "Signed out · Add an API key",
    };
  if (p.models.length === 0)
    return {
      label: "Error",
      tone: "alert",
      detail: "Error · Test the provider first",
    };
  return { label: "Ready", tone: "ready" };
}

/** The preset a provider came from, so its own note can be shown beside it. */
export const presetOf = (p: ProviderView) =>
  PROVIDER_PRESETS.find((preset) => preset.label === p.name) ??
  PROVIDER_PRESETS.find(
    (preset) => preset.baseUrl !== undefined && preset.baseUrl === p.baseUrl,
  );

export function ProvidersPanel({
  client,
  api,
  totp,
  owner,
  initialProviders,
  initialBots,
  initialAdding = false,
  initialSubscriptions,
}: {
  client: ProvidersClient;
  api: AuthApi;
  /** Whether the user has TOTP on, for the re-auth prompt. */
  totp: boolean;
  /**
   * Whether the signed-in user owns the Hub; only the owner manages providers.
   */
  owner: boolean;
  /**
   * Where the list starts. Absent, it is fetched — but a list only an effect can produce can
   * be neither rendered to static HTML nor asserted against, which is why `DeviceApprove`
   * takes `initialCode` and `SkillsPanel` takes `initialProposals`.
   */
  initialProviders?: readonly ProviderView[];
  /** The bots whose model this screen picks, for the same reason. */
  initialBots?: readonly Bot[];
  /** Whether the add section starts open, for the same reason. */
  initialAdding?: boolean;
  /** The Hub's sign-in list before it has been asked, for the same reason. */
  initialSubscriptions?: readonly Subscription[];
}) {
  const [providers, setProviders] = useState<
    readonly ProviderView[] | undefined
  >(initialProviders);
  const [bots, setBots] = useState<readonly Bot[] | undefined>(initialBots);
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [reauth, setReauth] = useState<() => Promise<void>>();
  // D-07, DF-18: the form opens where its button is, takes focus, and hands it back to the
  // button when it closes.
  const editor = useInlineEditor<"new">(initialAdding ? "new" : undefined);
  const adding = editor.editing !== undefined;
  const [selector, setSelector] = useState<string>();
  const [usageReady, setUsageReady] = useState(false);
  const [presetRefs, setPresetRefs] = useState<
    Record<string, { providerId: string; model: string }>
  >({});
  const [extraModels, setExtraModels] = useState<Record<string, string[]>>({});
  const [uses, setUses] = useState<
    { providerId: string; model: string; name: string }[]
  >([]);
  const loadUsage = useCallback(async () => {
    const [approval, computerUse, caps, presets] = await Promise.all([
      client.request?.("brain.approval.get", {}),
      client.request?.("brain.computerUse.get", {})?.catch(() => undefined),
      client.capabilityList?.(),
      client.request?.("modelPreset.list", {}),
    ]);
    return { approval, computerUse, caps, presets };
  }, [client]);
  const acceptUsage = useCallback(
    ({
      approval,
      computerUse,
      caps,
      presets,
    }: Awaited<ReturnType<typeof loadUsage>>) => {
      setPresetRefs(
        Object.fromEntries(
          (presets?.modelPresets ?? []).map((p) => [
            p.id,
            { providerId: p.providerId, model: p.model },
          ]),
        ),
      );
      setUsageReady(true);
      const entries: { providerId: string; model: string; name: string }[] = [];
      // OB-89: no Hub default any more; the Approval brain is the one Hub-wide model use.
      const approvalModel = apiModelOf(approval?.brain);
      if (approvalModel)
        entries.push({ ...approvalModel, name: "Approval brain" });
      const computerUseModel = apiModelOf(computerUse?.brain);
      if (computerUseModel)
        entries.push({ ...computerUseModel, name: "Computer use brain" });
      for (const [slot, value] of Object.entries(caps?.selections ?? {})) {
        if (!value) continue;
        const source = capabilitySelectionSource(value);
        if (source?.kind === "provider")
          entries.push({
            providerId: source.providerId,
            model: value.model,
            name: slot,
          });
      }
      for (const preset of presets?.modelPresets ?? [])
        entries.push({
          providerId: preset.providerId,
          model: preset.model,
          name: preset.name,
        });
      setUses(entries);
      const extra: Record<string, string[]> = {};
      for (const offer of caps?.offers ?? []) {
        const source =
          offer.source ??
          (offer.providerId
            ? { kind: "provider" as const, providerId: offer.providerId }
            : undefined);
        if (source?.kind !== "provider") continue;
        extra[source.providerId] = [
          ...new Set([...(extra[source.providerId] ?? []), ...offer.models]),
        ];
      }
      setExtraModels(extra);
    },
    [],
  );
  const usageRead = useProviderRead(client, loadUsage, acceptUsage);
  const [confirmRemove, setConfirmRemove] = useState<string>();

  const load = useCallback(async () => {
    const r = await client.providerList();
    setProviders(r.providers);
  }, [client]);
  const loadProviders = useCallback(() => client.providerList(), [client]);
  const acceptProviders = useCallback(
    (r: Awaited<ReturnType<typeof client.providerList>>) =>
      setProviders(r.providers),
    [],
  );
  const providersRead = useProviderRead(client, loadProviders, acceptProviders);
  const loadBots = useCallback(() => client.botList(), [client]);
  const acceptBots = useCallback(
    (r: Awaited<ReturnType<typeof client.botList>>) => setBots(r.bots),
    [],
  );
  const botsRead = useProviderRead(client, loadBots, acceptBots);
  const [offered, setOffered] = useState<readonly Subscription[] | undefined>(
    initialSubscriptions,
  );
  const loadOffered = useCallback(
    () => client.providerSubscriptions(),
    [client],
  );
  const acceptOffered = useCallback(
    (r: Awaited<ReturnType<typeof client.providerSubscriptions>>) =>
      setOffered(r.subscriptions),
    [],
  );
  const offeredRead = useProviderRead(client, loadOffered, acceptOffered);
  const offeredFailed = offeredRead.failed;

  /**
   * Runs a step-up-gated call: on `ReauthRequired`, confirm it's you, then retry once.
   * `label` is what the person would call the action: an id never reaches a message.
   */
  const guarded = async (
    key: string,
    label: string,
    run: () => Promise<void>,
  ) => {
    setBusy(key);
    setMessage(undefined);
    try {
      await run();
    } catch (e) {
      if (needsReauth(e)) {
        setReauth(() => async () => {
          setBusy(key);
          setMessage(undefined);
          try {
            await run();
          } catch (again) {
            setMessage(why(again, label));
          } finally {
            setBusy(undefined);
          }
        });
        return;
      }
      setMessage(why(e, label));
    } finally {
      setBusy(undefined);
    }
  };

  // DF-57 (review 368): a provider added, tested or removed here changes which models the
  // rest of Settings offers (the API brain card, capabilities), so they re-read them now
  // rather than on the next visit, as a model filter change already makes them.
  const announce = () =>
    window.dispatchEvent(new window.Event("provider-models-changed"));

  const added = (provider: ProviderView) => {
    editor.close();
    void guarded(`models:${provider.id}`, "listing models", async () => {
      const result = await client.providerTest(provider.id);
      if (!result.ok)
        setMessage("Provider added. Test it again to list its models.");
      else setMessage(`${provider.name} is added.`);
      await load();
      announce();
      setSelector(provider.id);
    });
  };

  const test = (p: ProviderView) =>
    guarded(`test:${p.id}`, `testing "${p.name}"`, async () => {
      const r = await client.providerTest(p.id);
      // F1: only the status number of the Hub's reason, never its text.
      const status = /\bHTTP (\d{3})\b/.exec(r.error?.message ?? "")?.[1];
      // A key that passed can still have its test chat refused (rate limited, no credit).
      const chatStatus = r.chat?.ok
        ? undefined
        : /\bHTTP (\d{3})\b/.exec(r.chat?.error?.message ?? "")?.[1];
      setMessage(
        r.ok
          ? `"${p.name}" answered with ${r.models.length} model${r.models.length === 1 ? "" : "s"}.${chatStatus ? ` A test chat was refused (HTTP ${chatStatus}).` : ""}`
          : `"${p.name}" was refused${status ? ` (HTTP ${status})` : ""}: check its key and address.`,
      );
      await load();
      announce();
    });

  const remove = (p: ProviderView) =>
    guarded(`remove:${p.id}`, `removing "${p.name}"`, async () => {
      await client.providerRemove(p.id);
      setConfirmRemove(undefined);
      setMessage(`"${p.name}" is removed.`);
      await load();
      announce();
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

  return (
    <section id="provider-models" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Providers</h2>
          <p className="text-sm text-muted">
            Where models come from: a subscription you already pay for, or an
            API key.
          </p>
        </div>
        <button
          type="button"
          className={secondary}
          disabled={busy !== undefined || adding}
          onClick={(e) => {
            setMessage(undefined);
            editor.open("new", e.currentTarget);
          }}
        >
          Add provider
        </button>
      </div>

      {/* D-07: the form opens where its button is, above the providers and the bots. */}
      {adding ? (
        <div
          ref={editor.ref}
          tabIndex={-1}
          className="flex flex-col gap-4 rounded-card border border-border bg-surface-2 p-3"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-medium">Add a provider</h3>
            <button type="button" className={secondary} onClick={editor.close}>
              Cancel
            </button>
          </div>

          {offeredFailed || offered === undefined || offered.length > 0 ? (
            <div className="flex flex-col gap-2">
              <h4 className="text-sm font-semibold">Sign in</h4>
              {offeredFailed ? (
                <p className="text-sm text-muted">
                  The sign-in options couldn't be loaded. You can paste a key
                  below.
                </p>
              ) : offered === undefined ? (
                <p className="text-sm text-muted">Loading sign-in options…</p>
              ) : (
                <ul className="flex flex-col gap-3">
                  {offered.map((s) => {
                    const note = PROVIDER_PRESETS.find(
                      (p) => p.subscription === s.subscription,
                    )?.note;
                    if (s.availability !== "available") {
                      return (
                        <li key={s.subscription} className="text-xs text-muted">
                          {s.label} is {turnedOff(s.availability)} on this Hub.
                        </li>
                      );
                    }
                    return (
                      <li key={s.subscription} className="flex flex-col gap-1">
                        <SignInOption
                          client={client}
                          api={api}
                          totp={totp}
                          label={s.label}
                          subscription={s.subscription}
                          onAdded={added}
                        />
                        {note ? (
                          <p className="text-xs text-muted">{note}</p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          <div className="flex flex-col">
            <h4 className="text-sm font-semibold">Paste a key</h4>
            <KeyForm
              client={client}
              api={api}
              totp={totp}
              onAdded={added}
              owner={owner}
            />
          </div>
        </div>
      ) : null}

      {[providersRead, botsRead, usageRead, offeredRead].some(
        (r) => r.failed,
      ) ? (
        <div role="alert">
          Couldn't read API brains.{" "}
          <button
            type="button"
            className={secondary}
            onClick={() => {
              providersRead.retry();
              botsRead.retry();
              usageRead.retry();
              offeredRead.retry();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
      {providers === undefined ? (
        <p className="text-sm text-muted">Reading providers…</p>
      ) : providers.length === 0 ? (
        <p className="text-sm text-muted">
          No providers yet. Add one and its key stays on the Hub, never in your
          browser.
        </p>
      ) : (
        <ul className="flex flex-col gap-3">
          {providers.map((p) => {
            const body = (
              <div
                // Biome reads a JSX value built inside `map` as an iterable child; React
                // ignores the key here, and the real rows below carry their own.
                key={p.id}
                className="flex min-w-0 flex-col gap-2 text-sm"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="break-all font-medium">{p.name}</h3>
                  <span className="text-xs text-muted">
                    {stateOf(p)}
                    {p.models.length > 0
                      ? ` · ${p.models.length} model${p.models.length === 1 ? "" : "s"}`
                      : ""}
                  </span>
                </div>
                <dl className="grid grid-cols-1 gap-1 text-xs text-muted md:grid-cols-2">
                  <div className="flex gap-1">
                    <dt>Kind</dt>
                    <dd className="text-fg">{kindLabel(p)}</dd>
                  </div>
                  {p.baseUrl ? (
                    <div className="flex gap-1 md:col-span-2">
                      <dt>Address</dt>
                      <dd className="break-all text-fg">{p.baseUrl}</dd>
                    </div>
                  ) : null}
                  {p.subscription ? (
                    <div className="flex gap-1 md:col-span-2">
                      <dt>Subscription</dt>
                      <dd className="text-fg">
                        {subscriptionLabel(p.subscription)}
                      </dd>
                    </div>
                  ) : null}
                </dl>
                {presetOf(p)?.note ? (
                  <p className="text-xs text-muted">{presetOf(p)?.note}</p>
                ) : null}
                {isVercelAiGatewayUrl(p.baseUrl) && p.mine ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      aria-pressed={isVercelTokenPassProvider(p)}
                      className={`${secondary} ${isVercelTokenPassProvider(p) ? "border-accent font-medium text-accent" : ""}`}
                      disabled={busy !== undefined}
                      onClick={() =>
                        void guarded(
                          `tokenPass:${p.id}`,
                          isVercelTokenPassProvider(p)
                            ? "turning off Token Pass"
                            : "turning on Token Pass",
                          async () => {
                            await client.providerUpdate({
                              providerId: p.id,
                              tokenPass: !isVercelTokenPassProvider(p),
                            });
                            await load();
                            announce();
                            window.dispatchEvent(
                              new window.Event("usage-changed"),
                            );
                          },
                        )
                      }
                    >
                      {isVercelTokenPassProvider(p)
                        ? "Token Pass: On"
                        : "Token Pass: Off"}
                    </button>
                  </div>
                ) : null}
                {owner ? (
                  <ProviderModels
                    key={`${p.id}:${selector === p.id}`}
                    provider={{
                      ...p,
                      models: [
                        ...new Set([...p.models, ...(extraModels[p.id] ?? [])]),
                      ],
                    }}
                    open={selector === p.id}
                    busy={
                      busy !== undefined || bots === undefined || !usageReady
                    }
                    inUse={Object.fromEntries(
                      [
                        ...new Set([
                          ...p.models,
                          ...(extraModels[p.id] ?? []),
                          ...uses
                            .filter((u) => u.providerId === p.id)
                            .map((u) => u.model),
                        ]),
                      ].map((id) => [
                        id,
                        [
                          ...(bots ?? [])
                            .filter(
                              (b) =>
                                (b.model ?? presetRefs[b.modelPresetId ?? ""])
                                  ?.providerId === p.id &&
                                (b.model ?? presetRefs[b.modelPresetId ?? ""])
                                  ?.model === id,
                            )
                            .map((b) => b.name),
                          ...(bots ?? [])
                            .filter((b) =>
                              Object.values(b.capabilities ?? {}).some(
                                (v) => v?.providerId === p.id && v.model === id,
                              ),
                            )
                            .map((b) => b.name),
                          ...uses
                            .filter(
                              (u) => u.providerId === p.id && u.model === id,
                            )
                            .map((u) => u.name),
                        ],
                      ]),
                    )}
                    onFilter={(modelFilter, confirmed = []) =>
                      void guarded(
                        `models:${p.id}`,
                        "saving model selection",
                        async () => {
                          // DF-29: the bot editor can change usage while this selector stays open.
                          const [
                            currentBots,
                            currentApproval,
                            currentCaps,
                            currentPresets,
                          ] = await Promise.all([
                            client.botList(),
                            client.request?.("brain.approval.get", {}),
                            client.capabilityList?.(),
                            client.request?.("modelPreset.list", {}),
                          ]);
                          const refs = new Map(
                            (currentPresets?.modelPresets ?? []).map(
                              (preset) => [preset.id, preset],
                            ),
                          );
                          const affected = new Set<string>();
                          const check = (
                            ref:
                              | { providerId: string; model: string }
                              | undefined,
                            name: string,
                          ) => {
                            if (
                              ref?.providerId === p.id &&
                              modelEnabled(ref.model, p.modelFilter) &&
                              !modelEnabled(ref.model, modelFilter)
                            )
                              affected.add(name);
                          };
                          for (const bot of currentBots.bots) {
                            check(
                              bot.model ??
                                (bot.modelPresetId
                                  ? refs.get(bot.modelPresetId)
                                  : undefined),
                              bot.name,
                            );
                            for (const slot of Object.values(
                              bot.capabilities ?? {},
                            )) {
                              const source = slot
                                ? capabilitySelectionSource(slot)
                                : undefined;
                              check(
                                slot && source?.kind === "provider"
                                  ? {
                                      providerId: source.providerId,
                                      model: slot.model,
                                    }
                                  : undefined,
                                bot.name,
                              );
                            }
                          }
                          check(
                            apiModelOf(currentApproval?.brain) ?? undefined,
                            "Approval brain",
                          );
                          for (const [slot, ref] of Object.entries(
                            currentCaps?.selections ?? {},
                          )) {
                            const source = ref
                              ? capabilitySelectionSource(ref)
                              : undefined;
                            check(
                              ref && source?.kind === "provider"
                                ? {
                                    providerId: source.providerId,
                                    model: ref.model,
                                  }
                                : undefined,
                              slot,
                            );
                          }
                          const names = [...affected];
                          if (
                            names.some((name) => !confirmed.includes(name)) &&
                            !window.confirm(
                              `Disable models used by ${names.join(", ")}? Existing selections keep running.`,
                            )
                          )
                            return;
                          await client.providerUpdate({
                            providerId: p.id,
                            modelFilter,
                          });
                          await load();
                          announce();
                        },
                      )
                    }
                  />
                ) : null}
                {confirmRemove === p.id ? (
                  <div className="flex flex-col gap-2 rounded-card border border-border bg-surface-2 p-3">
                    <p>
                      Remove "{p.name}"? Its key is deleted from the Hub too.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={danger}
                        aria-label={`Yes, remove ${p.name}`}
                        disabled={busy !== undefined}
                        onClick={() => void remove(p)}
                      >
                        {busy === `remove:${p.id}`
                          ? "Removing…"
                          : "Yes, remove"}
                      </button>
                      <button
                        type="button"
                        className={secondary}
                        disabled={busy !== undefined}
                        onClick={() => setConfirmRemove(undefined)}
                      >
                        Keep it
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={secondary}
                      aria-label={`Test ${p.name}`}
                      disabled={busy !== undefined}
                      onClick={() => void test(p)}
                    >
                      {busy === `test:${p.id}` ? "Testing…" : "Test"}
                    </button>
                    {p.mine ? (
                      <button
                        type="button"
                        className={danger}
                        aria-label={`Remove ${p.name}`}
                        disabled={busy !== undefined}
                        onClick={() => setConfirmRemove(p.id)}
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                )}
              </div>
            );
            return (
              <li key={p.id} className={row}>
                {body}
              </li>
            );
          })}
        </ul>
      )}

      {bots && bots.length > 0 && (
        <section className="flex flex-col gap-2" aria-label="Bot model summary">
          <h3 className="text-sm font-semibold">
            Which model each bot runs on
          </h3>
          <ul className="flex flex-col gap-3">
            {bots.map((b) => (
              <li key={b.id} className={row}>
                {b.model &&
                !modelEnabled(
                  b.model.model,
                  providers?.find((p) => p.id === b.model?.providerId)
                    ?.modelFilter,
                ) ? (
                  <DisabledModelWarning />
                ) : null}
                <a
                  href={`#bot-edit-${b.id}`}
                  className="flex min-h-11 min-w-0 items-center font-medium text-accent underline wrap-anywhere"
                  aria-label={`Edit ${b.name}`}
                  onClick={(e) => {
                    // DF-23: use the same opener and focus handling as the bot's Edit.
                    e.preventDefault();
                    requestBotEdit(b.id);
                  }}
                >
                  {b.name}
                </a>
                <dl className="flex flex-col gap-1 text-xs text-muted wrap-anywhere">
                  <div className="flex gap-1">
                    <dt>Provider</dt>
                    <dd className="min-w-0 text-fg">
                      {b.model
                        ? (providers?.find((p) => p.id === b.model?.providerId)
                            ?.name ?? "Provider unavailable")
                        : "not picked"}
                    </dd>
                  </div>
                  <div className="flex gap-1">
                    <dt>Model</dt>
                    <dd className="min-w-0 text-fg">
                      {b.model?.model ?? "no model picked"}
                    </dd>
                  </div>
                  <div className="flex gap-1">
                    <dt>Reasoning effort</dt>
                    <dd className="text-fg">
                      {b.reasoningEffort ?? "Hub default"}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        </section>
      )}

      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}

/**
 * DF-59: the bots a removed API brain leaves without one. The Hub keeps their choice, so they
 * stop answering until the owner picks another brain for them.
 */
export function RemovalImpact({
  provider,
  brains,
}: {
  provider: ProviderView;
  brains: BrainSettings;
}) {
  const affected = brainUsers(
    `api:${provider.id}`,
    brains.bots,
    brains.presets,
  );
  const approvals =
    brains.approval?.kind === "api" &&
    brains.approval.providerId === provider.id;
  const computerUse =
    brains.computerUse?.kind === "api" &&
    brains.computerUse.providerId === provider.id;
  if (!approvals && !computerUse && affected.length === 0)
    return <p>No bot uses it.</p>;
  return (
    <>
      {affected.length > 0 ? (
        <>
          <p>These bots stop answering until you pick another brain:</p>
          <ul
            aria-label={`Bots using ${provider.name}`}
            className="list-disc pl-5"
          >
            {affected.map((b) => (
              <li key={b.id}>{b.name}</li>
            ))}
          </ul>
        </>
      ) : null}
      {approvals ? (
        <p>It is the Approval brain: pick another brain for approvals.</p>
      ) : null}
      {computerUse ? (
        <p>
          It is the Computer Use brain: pick another brain for computer use, or
          bots will fall back to their own brain.
        </p>
      ) : null}
    </>
  );
}

/**
 * DF-59: the model a provider card's select shows: the owner's pick, then the given brain's
 * (OB-89: the Approval brain's, or the Computer Use brain's, where it is on this provider),
 * then the first enabled one. A pick the model filter has since hidden is skipped,
 * so the select and the request never disagree (the Hub refuses a disabled model).
 */
export function defaultModel(
  p: ProviderView,
  picked: string | undefined,
  current: BotBrain | null,
  secondary?: BotBrain | null,
): string | undefined {
  const enabled = p.models.filter((m) => modelEnabled(m, p.modelFilter));
  const own =
    current?.kind === "api" && current.providerId === p.id
      ? current.model
      : undefined;
  const second =
    secondary?.kind === "api" && secondary.providerId === p.id
      ? secondary.model
      : undefined;
  return (
    [picked, own, second].find((m) => m && enabled.includes(m)) ?? enabled[0]
  );
}

/** A failed call, in one sentence that names the action, never an id or the Hub's words. */
function why(e: unknown, label: string): string {
  if (needsReauth(e)) {
    return `That still needs you to confirm it's you (${label}). Try again.`;
  }
  switch (codeOf(e)) {
    case ErrorCode.Forbidden:
      return `Only the Hub's owner can do that (${label}).`;
    case ErrorCode.InvalidParams:
      return `The Hub refused that (${label}).`;
    case ErrorCode.NotFound:
      return "That provider is gone. Refresh.";
    case ErrorCode.RateLimited:
      return "Too many at once. Wait a moment.";
    default:
      return `That didn't work (${label}).`;
  }
}
