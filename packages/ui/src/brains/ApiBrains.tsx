/**
 * OB-79: the API half of Settings > Brains, one card per provider.
 *
 * The flows are DF-59's and U-32's moved into the page's single card list (Sarel's reference
 * image): the Add form, the Approvals model, the model filter, Edit, Test and Remove.
 * OB-89: there is no Hub default brain, so no card is "Default" and none can be made it.
 * A key still never reaches this component: it lives in `KeyForm`'s reducer until
 * `provider.add` settles, then goes. The longer list view stays in `ProvidersPanel` for the
 * standalone Providers screen; this file is only the Brains page's shape.
 */
import {
  type BotBrain,
  capabilitySelectionSource,
  classifyProviderTosRisk,
  ErrorCode,
  isApprovalChatModel,
  isVercelAiGatewayUrl,
  isVercelTokenPassProvider,
  type ModelFilter,
  modelEnabled,
  PROVIDER_PRESETS,
  type ProviderView,
} from "@bokybot/protocol";
import { useCallback, useState } from "react";
import { KeyForm, SignInOption } from "../onboarding/OnboardingWizard";
import { codeOf, needsReauth, turnedOff } from "../onboarding/onboarding";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import type { BrainSettings } from "./BrainCards.tsx";
import { apiModelOf } from "./BrainPicker";
import type { ShareableBrain } from "./BrainShareModal.tsx";
import { BrainUsage, brainUsers } from "./BrainUsage";
import {
  ApprovalModelPicker,
  ApprovalToggle,
  BrainCard,
  BrainChip,
  botCount,
  ComputerUseToggle,
  ComputerUseTooltip,
  SwarmToggle,
} from "./brain-card.tsx";
import { BrainLogo, providerMark } from "./brain-logos.tsx";
import {
  formatModelOptionLabel,
  ModelPriceBadge,
  providerModelPricing,
} from "./ModelPricing.tsx";
import { ProviderModels } from "./ProviderModels";
import {
  defaultModel,
  kindLabel,
  type ProvidersClient,
  presetOf,
  providerState,
  RemovalImpact,
  type Subscription,
  subscriptionLabel,
} from "./ProvidersPanel";
import { useProviderRead } from "./useProviderRead";

const button =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm disabled:opacity-60 sm:min-h-9";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm text-danger disabled:opacity-60 sm:min-h-9";

type Use = { providerId: string; model: string; name: string };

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

/**
 * OB-79: one API brain's card. `onChanged` re-reads the page's providers and usage, so the
 * chips and the default marker follow a test, an edit or a removal at once.
 */
export function ApiBrainCard({
  client,
  api,
  totp,
  owner,
  provider: p,
  brains,
  extraModels,
  uses,
  presetRefs,
  usageReady,
  defaultOpen = false,
  onChanged,
  onApproval,
  onComputerUse,
  onShare,
}: {
  client: ProvidersClient;
  api: AuthApi;
  totp: boolean;
  /** The caller owns the Hub: only they set Hub-wide roles like the Approval brain. */
  owner: boolean;
  provider: ProviderView;
  brains: BrainSettings;
  extraModels: readonly string[];
  uses: readonly Use[];
  /** Model preset id → the provider it names, so a preset bot counts as a user. */
  presetRefs: Readonly<Record<string, { providerId: string; model: string }>>;
  usageReady: boolean;
  defaultOpen?: boolean;
  onChanged: () => void;
  /** The Hub's Approval brain after this card changed it, so every card's badge follows. */
  onApproval?: (brain: BotBrain | null) => void;
  /** The Hub's Computer Use brain after this card changed it, so every card's badge follows. */
  onComputerUse?: (brain: BotBrain | null) => void;
  /** Opens the page's share dialog on this brain. */
  onShare?: (brain: ShareableBrain) => void;
}) {
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [reauth, setReauth] = useState<() => Promise<void>>();
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [model, setModel] = useState<string>();
  const [tested, setTested] = useState<boolean>();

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

  const state = providerState(p, tested);
  const users = brainUsers(`api:${p.id}`, brains.bots, brains.presets);
  // The select starts on the model approvals or computer use uses on this provider.
  const picked = defaultModel(
    p,
    model,
    brains.approval ?? null,
    brains.computerUse ?? null,
  );
  const approval = brains.approval;
  const isApproval = approval?.kind === "api" && approval.providerId === p.id;
  const approvalModel = isApproval ? approval.model : undefined;
  const setApproval = (brain: BotBrain | null, label: string) =>
    void guarded(`approval:${p.id}`, label, async () => {
      if (!client.request) throw new Error("approval unavailable");
      const r = await client.request("brain.approval.set", { brain });
      onApproval?.(r.brain);
      onChanged();
    });
  const computerUse = brains.computerUse;
  const computerUseModel =
    computerUse?.kind === "api" && computerUse.providerId === p.id
      ? computerUse.model
      : undefined;
  const isComputerUse = computerUseModel !== undefined;
  const setComputerUse = (brain: BotBrain | null, label: string) =>
    void guarded(`computerUse:${p.id}`, label, async () => {
      if (!client.request) throw new Error("computer use unavailable");
      const r = await client.request("brain.computerUse.set", { brain });
      onComputerUse?.(r.brain);
      onChanged();
    });
  const isVercel = isVercelAiGatewayUrl(p.baseUrl);
  const isTokenPass = isVercelTokenPassProvider(p);
  const setTokenPass = (next: boolean) =>
    void guarded(
      `tokenPass:${p.id}`,
      next ? "turning on Token Pass" : "turning off Token Pass",
      async () => {
        const r = await client.providerUpdate({
          providerId: p.id,
          tokenPass: next,
        });
        setMessage(
          next
            ? `Token Pass is on for "${r.provider.name}" (${r.provider.models.length} featured model${r.provider.models.length === 1 ? "" : "s"}).`
            : `Token Pass is off for "${r.provider.name}". Showing all Vercel AI Gateway models.`,
        );
        window.dispatchEvent(new window.Event("usage-changed"));
        onChanged();
      },
    );
  const setSwarm = (allowSwarm: boolean) =>
    void guarded(
      `swarm:${p.id}`,
      allowSwarm ? "allowing swarm" : "turning off swarm",
      async () => {
        if (!client.request) throw new Error("swarm unavailable");
        await client.request("brain.swarm.set", {
          brain: { kind: "api", providerId: p.id },
          allowSwarm,
        });
        onChanged();
      },
    );
  const enabled = p.models.filter((m) => modelEnabled(m, p.modelFilter));
  const approvalEligibleModels = enabled.filter(isApprovalChatModel);
  const approvalUnavailable =
    isApproval &&
    (!p.enabled ||
      tested === false ||
      (!p.hasKey && p.auth === "api_key") ||
      (approvalModel !== undefined
        ? !enabled.includes(approvalModel) ||
          !isApprovalChatModel(approvalModel)
        : approvalEligibleModels.length === 0));
  const computerUseUnavailable =
    isComputerUse &&
    (!p.enabled ||
      tested === false ||
      (!p.hasKey && p.auth === "api_key") ||
      !enabled.includes(computerUseModel));
  const merged = [...new Set([...p.models, ...extraModels])];
  const note = presetOf(p)?.note;

  const test = () =>
    void guarded(`test:${p.id}`, `testing "${p.name}"`, async () => {
      const r = await client.providerTest(p.id);
      setTested(r.ok);
      // F1: only the status number of the Hub's reason, never its text.
      const status = /\bHTTP (\d{3})\b/.exec(r.error?.message ?? "")?.[1];
      // A key that passed can still have its test chat refused (rate limited, no credit).
      const chatStatus = r.chat?.ok
        ? undefined
        : /\bHTTP (\d{3})\b/.exec(r.chat?.error?.message ?? "")?.[1];
      setMessage(
        r.ok
          ? `"${p.name}" answered with ${r.models.length} model${r.models.length === 1 ? "" : "s"}.${r.tokenPass === true && !isTokenPass ? " Vercel Token Pass detected." : ""}${chatStatus ? ` A test chat was refused (HTTP ${chatStatus}).` : ""}`
          : `"${p.name}" was refused${status ? ` (HTTP ${status})` : ""}: check its key and address.`,
      );
      if (r.ok && r.tokenPass !== p.tokenPass) {
        window.dispatchEvent(new window.Event("usage-changed"));
      }
      onChanged();
    });

  const remove = () =>
    void guarded(`remove:${p.id}`, `removing "${p.name}"`, async () => {
      await client.providerRemove(p.id);
      setConfirmRemove(false);
      setMessage(`"${p.name}" is removed.`);
      onChanged();
    });

  if (reauth) {
    return (
      <BrainCard
        id={`brain-api-${p.id}`}
        logo={<BrainLogo mark={providerMark(p)} />}
        title={p.name}
        defaultOpen
      >
        <Reauth
          api={api}
          totp={totp}
          onDone={async (ok) => {
            const again = reauth;
            setReauth(undefined);
            if (ok) await again();
          }}
        />
      </BrainCard>
    );
  }

  return (
    <BrainCard
      id={`brain-api-${p.id}`}
      logo={<BrainLogo mark={providerMark(p)} />}
      title={p.name}
      defaultOpen={defaultOpen}
      accent={isApproval || isComputerUse}
      chips={
        <>
          {isTokenPass ? (
            <BrainChip tone="ready">Token Pass</BrainChip>
          ) : (
            <BrainChip>API</BrainChip>
          )}
          <BrainChip tone={state.tone}>{state.label}</BrainChip>
          {isApproval ? <BrainChip tone="approval">Approvals</BrainChip> : null}
          {isComputerUse ? (
            <BrainChip tone="computerUse">Computer use</BrainChip>
          ) : null}
          {p.allowSwarm === true ? (
            <BrainChip tone="swarm">Swarm</BrainChip>
          ) : null}
          {approvalUnavailable || computerUseUnavailable ? (
            <BrainChip tone="alert">Unavailable</BrainChip>
          ) : null}
          <BrainChip>{botCount(users.length)}</BrainChip>
        </>
      }
    >
      <div className="flex min-w-0 flex-col gap-2 text-sm">
        <BrainUsage
          id={`api:${p.id}`}
          bots={brains.bots}
          presets={brains.presets}
        />
        {state.detail ? (
          <p className={state.tone === "alert" ? "text-danger" : undefined}>
            {state.detail}
          </p>
        ) : null}
        <p className="break-all text-xs text-muted">
          {kindLabel(p)}
          {p.baseUrl ? ` · ${p.baseUrl}` : ""}
          {` · ${p.models.length} model${p.models.length === 1 ? "" : "s"}`}
        </p>
        {p.subscription ? (
          <p className="text-xs text-muted">
            Subscription · {subscriptionLabel(p.subscription)}
          </p>
        ) : null}
        {isVercel && p.mine ? (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={isTokenPass}
                className={`${button} inline-flex items-center gap-1.5 ${isTokenPass ? "border-accent font-medium text-accent" : ""}`}
                disabled={busy !== undefined}
                onClick={() => setTokenPass(!isTokenPass)}
              >
                {busy === `tokenPass:${p.id}`
                  ? isTokenPass
                    ? "Turning off Token Pass…"
                    : "Turning on Token Pass…"
                  : isTokenPass
                    ? "Token Pass: On"
                    : "Token Pass: Off"}
              </button>
            </div>
            <p className="text-xs text-muted">
              {isTokenPass
                ? "Subscription mode · showing Token Pass featured models only · tracked under Usage."
                : "Pay-as-you-go API mode · turn on Token Pass if this key uses a Vercel Token Pass subscription."}
            </p>
          </div>
        ) : null}
        {note ? <p className="text-xs text-muted">{note}</p> : null}
        {owner && p.enabled && enabled.length > 0 && tested !== false ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-0 max-w-full flex-col gap-1">
                Model for {p.name}
                <select
                  className={`${button} w-full min-w-0 max-w-full truncate`}
                  value={picked ?? ""}
                  onChange={(e) => setModel(e.currentTarget.value)}
                >
                  {enabled.map((m) => (
                    <option key={m} value={m}>
                      {formatModelOptionLabel(m, providerModelPricing(p, m))}
                    </option>
                  ))}
                </select>
              </label>
              {/* The Approval brain judges with the model picked above (or Auto when a non-chat model is selected for Computer Use). */}
              <ApprovalToggle
                active={isApproval}
                className={button}
                disabled={
                  busy !== undefined ||
                  (!isApproval && approvalEligibleModels.length === 0)
                }
                onToggle={() => {
                  if (isApproval) {
                    setApproval(null, "turning off approvals");
                  } else if (picked && isApprovalChatModel(picked)) {
                    setApproval(
                      { kind: "api", providerId: p.id, model: picked },
                      "using it for approvals",
                    );
                  } else if (approvalEligibleModels.length > 0) {
                    setApproval(
                      { kind: "api", providerId: p.id },
                      "using it for approvals",
                    );
                  }
                }}
              />
              {isApproval &&
              picked &&
              isApprovalChatModel(picked) &&
              picked !== approvalModel ? (
                <button
                  type="button"
                  className={button}
                  disabled={busy !== undefined}
                  onClick={() =>
                    setApproval(
                      { kind: "api", providerId: p.id, model: picked },
                      "changing the approvals model",
                    )
                  }
                >
                  Use {picked} for approvals
                </button>
              ) : null}
              <ComputerUseToggle
                active={isComputerUse}
                className={button}
                disabled={busy !== undefined || (!isComputerUse && !picked)}
                onToggle={() => {
                  if (isComputerUse) {
                    setComputerUse(null, "turning off computer use");
                  } else if (picked) {
                    setComputerUse(
                      { kind: "api", providerId: p.id, model: picked },
                      "using it for computer use",
                    );
                  }
                }}
              />
              <ComputerUseTooltip id={`api-${p.id}`} />
              {isComputerUse && picked && picked !== computerUseModel ? (
                <button
                  type="button"
                  className={button}
                  disabled={busy !== undefined}
                  onClick={() =>
                    setComputerUse(
                      { kind: "api", providerId: p.id, model: picked },
                      "changing the computer use model",
                    )
                  }
                >
                  Use {picked} for computer use
                </button>
              ) : null}
            </div>
            {picked ? (
              <ModelPriceBadge
                pricing={providerModelPricing(p, picked)}
                showLabel
              />
            ) : null}
          </div>
        ) : isApproval || isComputerUse ? (
          // A provider that stopped offering a model keeps its switches, so they can be turned off.
          <div className="flex flex-wrap items-center gap-2">
            {isApproval ? (
              <ApprovalToggle
                active
                className={button}
                disabled={busy !== undefined}
                onToggle={() => setApproval(null, "turning off approvals")}
              />
            ) : null}
            {isComputerUse ? (
              <ComputerUseToggle
                active
                className={button}
                disabled={busy !== undefined}
                onToggle={() =>
                  setComputerUse(null, "turning off computer use")
                }
              />
            ) : null}
          </div>
        ) : null}
        {isApproval &&
        p.enabled &&
        approvalEligibleModels.length > 0 &&
        tested !== false ? (
          <ApprovalModelPicker
            id={`approval-model-api-${p.id}`}
            value={approvalModel}
            options={approvalEligibleModels.map((m) => {
              const pricing = providerModelPricing(p, m);
              return {
                id: m,
                ...(pricing ? { pricing } : {}),
              };
            })}
            disabled={busy !== undefined}
            onSelect={(nextModel) =>
              setApproval(
                nextModel
                  ? { kind: "api", providerId: p.id, model: nextModel }
                  : { kind: "api", providerId: p.id },
                "changing the approvals model",
              )
            }
          />
        ) : null}
        {isApproval ? (
          <p className="text-xs text-muted">
            Approvals use {approvalModel ?? "Auto (recommended)"}.
          </p>
        ) : null}
        {isComputerUse ? (
          <p className="text-xs text-muted">
            Computer use uses {computerUseModel}.
          </p>
        ) : null}
        {approvalUnavailable ? (
          <p className="text-danger">
            This Approval brain is unavailable. Auto will try your other
            eligible brains.
          </p>
        ) : null}
        {computerUseUnavailable ? (
          <p className="text-danger">
            This Computer Use brain is unavailable. Bots will use their own
            brain meanwhile.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {owner ? (
            <SwarmToggle
              active={p.allowSwarm === true}
              className={button}
              disabled={busy !== undefined}
              onToggle={() => setSwarm(p.allowSwarm !== true)}
            />
          ) : null}
          {p.mine && onShare ? (
            <button
              type="button"
              className={button}
              aria-label={`Share ${p.name}`}
              disabled={busy !== undefined}
              onClick={() =>
                onShare({
                  ref: { kind: "api", providerId: p.id },
                  label: p.name,
                  models: enabled,
                  risk: classifyProviderTosRisk(p),
                })
              }
            >
              Share brain
            </button>
          ) : null}
          {p.mine ? (
            <button
              type="button"
              className={button}
              disabled={busy !== undefined}
              onClick={() => setEditing(true)}
            >
              Edit
            </button>
          ) : null}
          <button
            type="button"
            className={button}
            aria-label={`Test ${p.name}`}
            disabled={busy !== undefined}
            onClick={test}
          >
            {busy === `test:${p.id}` ? "Testing…" : "Test"}
          </button>
          {p.mine ? (
            <button
              type="button"
              className={danger}
              aria-label={`Remove ${p.name}`}
              disabled={busy !== undefined}
              onClick={() => setConfirmRemove(true)}
            >
              Remove
            </button>
          ) : null}
        </div>
        {editing ? (
          <div className="flex flex-col gap-2 rounded-card border border-border p-3">
            <KeyForm
              client={client}
              api={api}
              totp={totp}
              owner={owner}
              editing={p}
              onAdded={() => {
                setEditing(false);
                onChanged();
              }}
            />
            <button
              type="button"
              className={`${button} self-start`}
              onClick={() => setEditing(false)}
            >
              Cancel edit
            </button>
          </div>
        ) : null}
        {p.mine ? (
          <ProviderModels
            provider={{ ...p, models: merged }}
            open={false}
            busy={busy !== undefined || !usageReady}
            inUse={Object.fromEntries(
              merged.map((id) => [
                id,
                [
                  ...brains.bots
                    .filter(
                      (b) =>
                        (b.model ?? presetRefs[b.modelPresetId ?? ""])
                          ?.providerId === p.id &&
                        (b.model ?? presetRefs[b.modelPresetId ?? ""])
                          ?.model === id,
                    )
                    .map((b) => b.name),
                  ...brains.bots
                    .filter((b) =>
                      Object.values(b.capabilities ?? {}).some(
                        (v) => v?.providerId === p.id && v.model === id,
                      ),
                    )
                    .map((b) => b.name),
                  ...uses
                    .filter((u) => u.providerId === p.id && u.model === id)
                    .map((u) => u.name),
                ],
              ]),
            )}
            onFilter={(modelFilter: ModelFilter, confirmed = []) =>
              void guarded(
                `models:${p.id}`,
                "saving model selection",
                async () => {
                  // DF-29: the bot editor can change usage while this selector stays open.
                  const [
                    currentBots,
                    currentApproval,
                    currentComputerUse,
                    currentCaps,
                    currentPresets,
                  ] = await Promise.all([
                    client.botList(),
                    // Hub-wide roles are the Hub owner's, and never use a member's brain.
                    owner
                      ? client.request?.("brain.approval.get", {})
                      : undefined,
                    owner
                      ? client.request?.("brain.computerUse.get", {})
                      : undefined,
                    owner ? client.capabilityList?.() : undefined,
                    client.request?.("modelPreset.list", {}),
                  ]);
                  const refs = new Map(
                    (currentPresets?.modelPresets ?? []).map((preset) => [
                      preset.id,
                      preset,
                    ]),
                  );
                  const affected = new Set<string>();
                  const check = (
                    ref: { providerId: string; model: string } | undefined,
                    name2: string,
                  ) => {
                    if (
                      ref?.providerId === p.id &&
                      modelEnabled(ref.model, p.modelFilter) &&
                      !modelEnabled(ref.model, modelFilter)
                    )
                      affected.add(name2);
                  };
                  for (const bot of currentBots.bots) {
                    check(
                      bot.model ??
                        (bot.modelPresetId
                          ? refs.get(bot.modelPresetId)
                          : undefined),
                      bot.name,
                    );
                    for (const slot of Object.values(bot.capabilities ?? {})) {
                      const source = slot
                        ? capabilitySelectionSource(slot)
                        : undefined;
                      check(
                        slot && source?.kind === "provider"
                          ? { providerId: source.providerId, model: slot.model }
                          : undefined,
                        bot.name,
                      );
                    }
                  }
                  check(
                    apiModelOf(currentApproval?.brain) ?? undefined,
                    "Approval brain",
                  );
                  check(
                    apiModelOf(currentComputerUse?.brain) ?? undefined,
                    "Computer use brain",
                  );
                  for (const [slot, ref] of Object.entries(
                    currentCaps?.selections ?? {},
                  )) {
                    const source = ref
                      ? capabilitySelectionSource(ref)
                      : undefined;
                    check(
                      ref && source?.kind === "provider"
                        ? { providerId: source.providerId, model: ref.model }
                        : undefined,
                      slot,
                    );
                  }
                  const names = [...affected];
                  if (
                    names.some((name2) => !confirmed.includes(name2)) &&
                    !window.confirm(
                      `Disable models used by ${names.join(", ")}? Existing selections keep running.`,
                    )
                  )
                    return;
                  await client.providerUpdate({
                    providerId: p.id,
                    modelFilter,
                  });
                  onChanged();
                },
              )
            }
          />
        ) : null}
        {confirmRemove ? (
          <div className="flex flex-col gap-2 rounded-card border border-border bg-surface-2 p-3">
            <p>Remove "{p.name}"? Its key is deleted from the Hub too.</p>
            <RemovalImpact provider={p} brains={brains} />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={danger}
                aria-label={`Yes, remove ${p.name}`}
                disabled={busy !== undefined}
                onClick={remove}
              >
                {busy === `remove:${p.id}` ? "Removing…" : "Yes, remove"}
              </button>
              <button
                type="button"
                className={button}
                disabled={busy !== undefined}
                onClick={() => setConfirmRemove(false)}
              >
                Keep it
              </button>
            </div>
          </div>
        ) : null}
        <p role="status" className="text-sm text-muted">
          {message}
        </p>
      </div>
    </BrainCard>
  );
}

/**
 * OB-79: "Add a brain" > API key. U-32's two ways in are kept exactly: a subscription the
 * Hub offers, or a pasted key whose params come from the catalog (`KeyForm`).
 */
export function ApiBrainAdd({
  client,
  api,
  totp,
  owner,
  onAdded,
  onCancel,
}: {
  client: ProvidersClient;
  api: AuthApi;
  totp: boolean;
  owner: boolean;
  onAdded: (provider: ProviderView) => void;
  onCancel: () => void;
}) {
  const [offered, setOffered] = useState<readonly Subscription[]>();
  const loadOffered = useCallback(
    () => client.providerSubscriptions(),
    [client],
  );
  const acceptOffered = useCallback(
    (r: Awaited<ReturnType<typeof client.providerSubscriptions>>) => {
      setOffered(r.subscriptions);
    },
    [],
  );
  const offeredRead = useProviderRead(client, loadOffered, acceptOffered);

  return (
    <div className="flex flex-col gap-4 rounded-card border border-border bg-surface-2 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-medium">Add an API brain</h3>
        <button type="button" className={button} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {owner &&
      (offeredRead.failed || offered === undefined || offered.length > 0) ? (
        <div className="flex flex-col gap-2">
          <h4 className="text-sm font-semibold">Sign in</h4>
          {offeredRead.failed ? (
            <p className="text-sm text-muted">
              The sign-in options couldn't be loaded. You can paste a key below.
            </p>
          ) : offered === undefined ? (
            <p className="text-sm text-muted">Loading sign-in options…</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {offered.map((s) => {
                const note = PROVIDER_PRESETS.find(
                  (preset) => preset.subscription === s.subscription,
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
                      onAdded={onAdded}
                    />
                    {note ? <p className="text-xs text-muted">{note}</p> : null}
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
          onAdded={onAdded}
          owner={owner}
        />
      </div>
    </div>
  );
}
