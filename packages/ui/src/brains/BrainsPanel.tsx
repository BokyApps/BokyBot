/**
 * DF-59 (`docs/design/brains.md`, "Settings > Brains"): one page instead of Providers and
 * Runtimes. OB-79 turns it into Sarel's reference (2026-11-14): one left-aligned column of
 * logo cards, ordered like with like, each expanding to every action. There are no runtime
 * group headers any more: the harnesses come first in a fixed order, then the API brains,
 * each group by name. OB-89: there is no Hub default brain to put first.
 *
 * Harness accounts keep DF-50/DF-58's flows (`HarnessBrains`) and API brains keep U-32's
 * (`ApiBrains`), so every action is moved, not copied. Nothing here picks or signs in a brain
 * by itself: every account and key comes from a click.
 *
 * A member gets the same page for their own harness accounts, their own API brains,
 * brain sharing, spend breakdown, and brains shared with them. Installs, the on/off
 * switches and the Hub-wide Approval, Computer Use and backup brains stay with the owner.
 */
import type { HubClient } from "@bokybot/client";
import {
  type BotBrain,
  type BrainSpendSummary,
  type BrainView,
  capabilitySelectionSource,
  type HarnessId,
  type HarnessView,
  type ManagedRuntimeId,
  type ModelPresetView,
  type ProviderView,
} from "@bokybot/protocol";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { useFeature } from "../shared/features.tsx";
import { ApiBrainAdd, ApiBrainCard } from "./ApiBrains";
import {
  type BrainClient,
  type BrainSettings,
  cardState,
  HARNESS_NAMES,
  SCAN_FAILED,
} from "./BrainCards";
import { apiModelOf, BrainPicker } from "./BrainPicker";
import { BrainShareModal, type ShareableBrain } from "./BrainShareModal.tsx";
import { BrainSpendBreakdown } from "./BrainSpendBreakdown.tsx";
import { BrainCard, BrainChip, ComputerUseTooltip } from "./brain-card.tsx";
import { BrainLogo, BrainMarkGlyph, harnessMark } from "./brain-logos.tsx";
import {
  accountsOf,
  HarnessBrainCard,
  shouldShowHarnessAccount,
  useHarnessBrains,
} from "./HarnessBrains";
import { SharedWithYou } from "./SharedBrains.tsx";
import { useProviderRead } from "./useProviderRead";

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm disabled:opacity-60";

/** OB-79: the harness order Sarel's reference shows, then the API brains. */
const HARNESS_ORDER: readonly ManagedRuntimeId[] = [
  "claude-code",
  "codex",
  "grok",
  "antigravity",
  "opencode",
  "commandcode",
];
const API_GROUP = HARNESS_ORDER.length;

type Use = { providerId: string; model: string; name: string };

type BrainPage = {
  settings: BrainSettings;
  providers: readonly ProviderView[];
  extraModels: Record<string, string[]>;
  uses: Use[];
  presetRefs: Record<string, { providerId: string; model: string }>;
  /** Brains other people share with the owner. */
  received: readonly BrainView[];
};

/** One card in the ordered list. */
export type Entry = {
  key: string;
  group: number;
  name: string;
  node: ReactNode;
};

/** The name a sort uses: lower-cased so no locale decides the order. */
const sortName = (name: string) => name.toLowerCase();

/**
 * OB-79: the harnesses like with like, then the API brains.
 * A plain code-unit compare keeps the order the same on every machine.
 */
export function orderBrains(entries: Entry[]): Entry[] {
  return [...entries].sort(
    (a, b) =>
      a.group - b.group ||
      (sortName(a.name) < sortName(b.name)
        ? -1
        : sortName(a.name) > sortName(b.name)
          ? 1
          : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

export function BrainsPanel({
  client,
  api,
  totp,
  owner = true,
  initialSettings,
  initialHarnesses,
  initialProviders,
  initialExpanded,
  initialApprovalBrain = null,
  initialComputerUseBrain = null,
  initialBackupBrain = null,
  initialReceived,
  initialSpend,
}: {
  client: HubClient;
  api: AuthApi;
  totp: boolean;
  /** The Hub owner. A member manages their own harness accounts and nothing Hub-wide. */
  owner?: boolean;
  /**
   * OB-76/OB-79: seeded reads for the visual proof. A static render runs no effects, so the
   * page a screenshot shows has to be handed its state (as `ProvidersPanel` is).
   */
  initialSettings?: BrainSettings;
  initialHarnesses?: HarnessView[];
  initialProviders?: readonly ProviderView[];
  /** OB-79: the card a proof opens, by `brainId` (`harness:<runtime>:<account>`, `api:<id>`). */
  initialExpanded?: string;
  initialApprovalBrain?: BotBrain | null;
  initialComputerUseBrain?: BotBrain | null;
  initialBackupBrain?: BotBrain | null;
  initialReceived?: readonly BrainView[];
  initialSpend?: BrainSpendSummary;
}) {
  const [data, setData] = useState<BrainPage | undefined>(
    initialSettings
      ? {
          settings: {
            approval: initialApprovalBrain,
            computerUse: initialComputerUseBrain,
            backup: initialBackupBrain,
            ...initialSettings,
          },
          providers: initialProviders ?? [],
          extraModels: {},
          uses: [],
          presetRefs: {},
          received: initialReceived ? [...initialReceived] : [],
        }
      : undefined,
  );
  const load = useCallback(async (): Promise<BrainPage> => {
    // The Hub refuses a member its Hub-wide choices, so theirs read as unset.
    const unset = Promise.resolve({ brain: null });
    const noCapabilities: Pick<
      Awaited<ReturnType<HubClient["capabilityList"]>>,
      "selections" | "offers"
    > = { selections: {}, offers: [] };
    const [
      bots,
      approval,
      computerUse,
      backup,
      runtimes,
      presets,
      providers,
      caps,
      brainList,
    ] = await Promise.all([
      client.botList(),
      owner ? client.request("brain.approval.get", {}) : unset,
      owner
        ? client
            .request("brain.computerUse.get", {})
            .catch(() => ({ brain: null }))
        : unset,
      owner
        ? client.request("brain.backup.get", {}).catch(() => ({ brain: null }))
        : unset,
      client.request("runtime.list", {}),
      client.request("modelPreset.list", {}),
      client.providerList(),
      owner ? client.capabilityList() : noCapabilities,
      client
        .request("brain.list", {})
        .catch(() => ({ brains: [] as BrainView[] })),
    ]);
    const modelPresets = presets.modelPresets;
    const approvalModel = apiModelOf(approval.brain);
    const computerUseModel = apiModelOf(computerUse.brain);
    const backupModel = apiModelOf(backup.brain);
    const uses: Use[] = [];
    if (approvalModel) uses.push({ ...approvalModel, name: "Approval brain" });
    if (computerUseModel)
      uses.push({ ...computerUseModel, name: "Computer use brain" });
    if (backupModel)
      uses.push({ ...backupModel, name: "Default backup brain" });
    for (const [slot, value] of Object.entries(caps.selections ?? {})) {
      if (!value) continue;
      const source = capabilitySelectionSource(value);
      if (source?.kind === "provider")
        uses.push({
          providerId: source.providerId,
          model: value.model,
          name: slot,
        });
    }
    for (const preset of modelPresets)
      uses.push({
        providerId: preset.providerId,
        model: preset.model,
        name: preset.name,
      });
    const extraModels: Record<string, string[]> = {};
    for (const offer of caps.offers ?? []) {
      const source =
        offer.source ??
        (offer.providerId
          ? { kind: "provider" as const, providerId: offer.providerId }
          : undefined);
      if (source?.kind !== "provider") continue;
      extraModels[source.providerId] = [
        ...new Set([
          ...(extraModels[source.providerId] ?? []),
          ...offer.models,
        ]),
      ];
    }
    return {
      settings: {
        bots: bots.bots,
        approval: approval.brain,
        computerUse: computerUse.brain,
        backup: backup.brain,
        runtimes: runtimes.runtimes,
        // A preset bot thinks with the preset's provider, so it counts there.
        presets: Object.fromEntries(
          modelPresets.map((p: ModelPresetView) => [p.id, p.providerId]),
        ),
        brainModels: Object.fromEntries(
          (brainList?.brains ?? []).map((b) => [b.id, b.models]),
        ),
      },
      providers: providers.providers,
      extraModels,
      uses,
      presetRefs: Object.fromEntries(
        modelPresets.map((p: ModelPresetView) => [
          p.id,
          { providerId: p.providerId, model: p.model },
        ]),
      ),
      received: (brainList?.brains ?? []).filter((b) => b.sharedBy),
    };
  }, [client, owner]);
  const accept = useCallback((value: BrainPage) => setData(value), []);
  const { failed, retry } = useProviderRead(client, load, accept);
  useEffect(() => {
    if (window.location.hash === "#settings/brains")
      document.getElementById("brains")?.scrollIntoView({ block: "start" });
  }, []);
  // DF-57/DF-56: a provider or usage change anywhere re-reads this page.
  const announce = () =>
    window.dispatchEvent(new window.Event("provider-models-changed"));
  const brains = useHarnessBrains({
    client: client as BrainClient,
    owner,
    settings: data?.settings,
    onChange: announce,
    initialHarnesses,
  });
  const sharingEnabled = useFeature("sharing");
  const [adding, setAdding] = useState(false);
  const [apiAdd, setApiAdd] = useState(false);
  const [account, setAccount] = useState<{ runtimeId: ManagedRuntimeId }>();
  const [revealed, setRevealed] = useState<ReadonlySet<ManagedRuntimeId>>(
    () => new Set(),
  );
  const [revealedOpen, setRevealedOpen] = useState<ManagedRuntimeId>();
  const [notice, setNotice] = useState<string>();
  const [sharing, setSharing] = useState<ShareableBrain>();
  const [editingBackup, setEditingBackup] = useState(false);
  const [backupDraft, setBackupDraft] = useState<BotBrain | null>(null);
  const [backupSaving, setBackupSaving] = useState(false);
  const [backupError, setBackupError] = useState<string>();
  // Only an explicit Add click starts login. Reconnects never repeat a mutation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each request object represents one owner click
  useEffect(() => {
    if (account) brains.startAccount(account.runtimeId, "", true);
  }, [account]);
  const added = (provider: ProviderView) => {
    setApiAdd(false);
    setNotice(`${provider.name} is added.`);
    // Best effort: a key that cannot list models now is tested again by its card.
    void client.providerTest(provider.id).then(
      () => {
        window.dispatchEvent(new window.Event("usage-changed"));
        announce();
      },
      () => announce(),
    );
  };
  // One Approval brain per Hub: a card that sets or clears it moves every card's badge at once,
  // before the re-read its `onChange` starts settles.
  const setApproval = (approval: BotBrain | null) =>
    setData((prev) =>
      prev ? { ...prev, settings: { ...prev.settings, approval } } : prev,
    );
  const setComputerUse = (computerUse: BotBrain | null) =>
    setData((prev) =>
      prev ? { ...prev, settings: { ...prev.settings, computerUse } } : prev,
    );
  const setBackup = (backup: BotBrain | null) =>
    setData((prev) =>
      prev ? { ...prev, settings: { ...prev.settings, backup } } : prev,
    );
  const entries: Entry[] = [];
  const hiddenHarnesses: ManagedRuntimeId[] = [];
  if (data) {
    const { settings } = data;
    if (!brains.hidden) {
      HARNESS_ORDER.forEach((id, group) => {
        const harness = brains.harnesses?.find((h) => h.id === id);
        if (harness?.adapter !== "ready") return;
        const runtime = settings.runtimes.find((r) => r.id === id);
        const state = cardState(harness);
        let shown = 0;
        for (const account of accountsOf(harness, state, owner)) {
          const key = `harness:${id}:${account.id}`;
          const signingIn =
            brains.signIn?.id === id &&
            (brains.signIn.accountId ?? "default") === account.id;
          const restarting =
            brains.restart?.id === id &&
            brains.restart.accountId === account.id;
          if (
            !shouldShowHarnessAccount({
              runtimeId: id,
              harness,
              account,
              runtime,
              settings,
              installing: brains.installing === id,
              signingIn,
              restarting,
              revealed: revealed.has(id) || initialExpanded === key,
            })
          ) {
            continue;
          }
          shown++;
          entries.push({
            key,
            group,
            name: account.label,
            node: (
              <HarnessBrainCard
                key={key}
                brains={brains}
                runtimeId={id}
                harness={harness}
                account={account}
                defaultOpen={
                  signingIn || revealedOpen === id || initialExpanded === key
                }
                onApproval={setApproval}
                onComputerUse={setComputerUse}
                {...(sharingEnabled ? { onShare: setSharing } : {})}
              />
            ),
          });
        }
        if (shown === 0 && owner) hiddenHarnesses.push(id);
      });
    }
    for (const provider of data.providers) {
      entries.push({
        key: `api:${provider.id}`,
        group: API_GROUP,
        name: provider.name,
        node: (
          <ApiBrainCard
            key={`api:${provider.id}`}
            client={client}
            api={api}
            totp={totp}
            owner={owner}
            provider={provider}
            brains={settings}
            extraModels={data.extraModels[provider.id] ?? []}
            uses={data.uses}
            presetRefs={data.presetRefs}
            usageReady={true}
            defaultOpen={initialExpanded === `api:${provider.id}`}
            onChanged={announce}
            onApproval={setApproval}
            onComputerUse={setComputerUse}
            {...(sharingEnabled ? { onShare: setSharing } : {})}
          />
        ),
      });
    }
    // OB-88: a removed Approval brain stays configured (Boss's own brain judges meanwhile);
    // surface it here as unavailable until the owner picks another brain or clears it.
    const approval = settings.approval;
    const missingApproval =
      approval?.kind === "api"
        ? !data.providers.some((p) => p.id === approval.providerId)
        : approval?.kind === "harness" &&
            brains.harnesses !== undefined &&
            !brains.hidden
          ? !entries.some(
              (e) =>
                e.key ===
                `harness:${approval.runtimeId}:${approval.accountId ?? "default"}`,
            )
          : false;
    if (approval && missingApproval) {
      const harnessName =
        approval.kind === "harness"
          ? (HARNESS_NAMES[approval.runtimeId as HarnessId] ??
            approval.runtimeId)
          : undefined;
      const title =
        approval.kind === "api"
          ? "Removed API brain"
          : `${harnessName} – removed account`;
      const mark =
        approval.kind === "harness"
          ? harnessMark(approval.runtimeId as HarnessId)
          : { name: "API" };
      entries.push({
        key: "approval:unavailable",
        group: -1,
        name: title,
        node: (
          <BrainCard
            key="approval:unavailable"
            id="brain-approval-unavailable"
            logo={<BrainLogo mark={mark} />}
            title={title}
            defaultOpen={true}
            accent={true}
            chips={
              <>
                <BrainChip tone="approval">Approvals</BrainChip>
                <BrainChip tone="alert">Unavailable</BrainChip>
              </>
            }
          >
            <div className="flex min-w-0 flex-col gap-2 text-sm">
              <p className="text-danger">
                This Approval brain is unavailable. Auto will try your other
                eligible brains.
              </p>
              {approval.model ? (
                <p className="text-xs text-muted">
                  Approvals model: {approval.model}.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={button}
                  disabled={brains.busy}
                  onClick={() =>
                    void brains.call(
                      async () => {
                        const r = await client.request("brain.approval.set", {
                          brain: null,
                        });
                        setApproval(r.brain);
                      },
                      () => "Couldn't clear the Approval brain.",
                    )
                  }
                >
                  Clear approval brain
                </button>
              </div>
            </div>
          </BrainCard>
        ),
      });
    }
    const computerUse = settings.computerUse;
    const missingComputerUse =
      computerUse?.kind === "api"
        ? !data.providers.some((p) => p.id === computerUse.providerId)
        : computerUse?.kind === "harness" &&
            brains.harnesses !== undefined &&
            !brains.hidden
          ? !entries.some(
              (e) =>
                e.key ===
                `harness:${computerUse.runtimeId}:${computerUse.accountId ?? "default"}`,
            )
          : false;
    if (computerUse && missingComputerUse) {
      const harnessName =
        computerUse.kind === "harness"
          ? (HARNESS_NAMES[computerUse.runtimeId as HarnessId] ??
            computerUse.runtimeId)
          : undefined;
      const title =
        computerUse.kind === "api"
          ? "Removed API brain"
          : `${harnessName} – removed account`;
      const mark =
        computerUse.kind === "harness"
          ? harnessMark(computerUse.runtimeId as HarnessId)
          : { name: "API" };
      entries.push({
        key: "computerUse:unavailable",
        group: -1,
        name: title,
        node: (
          <BrainCard
            key="computerUse:unavailable"
            id="brain-computer-use-unavailable"
            logo={<BrainLogo mark={mark} />}
            title={title}
            defaultOpen={true}
            accent={true}
            chips={
              <>
                <BrainChip tone="computerUse">Computer use</BrainChip>
                <BrainChip tone="alert">Unavailable</BrainChip>
              </>
            }
          >
            <div className="flex min-w-0 flex-col gap-2 text-sm">
              <p className="text-danger">
                This Computer Use brain is unavailable. Bots will use their own
                brain for screen grounding meanwhile.
              </p>
              {computerUse.kind === "api" && computerUse.model ? (
                <p className="text-xs text-muted">
                  Computer use model: {computerUse.model}.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={button}
                  disabled={brains.busy}
                  onClick={() =>
                    void brains.call(
                      async () => {
                        const r = await client.request(
                          "brain.computerUse.set",
                          { brain: null },
                        );
                        setComputerUse(r.brain);
                      },
                      () => "Couldn't clear the Computer Use brain.",
                    )
                  }
                >
                  Clear computer use brain
                </button>
              </div>
            </div>
          </BrainCard>
        ),
      });
    }
  }
  const ordered = orderBrains(entries);
  // Only the Hub owner installs a harness or turns one on, so a member adds to what is ready.
  const addable = (data?.settings.runtimes ?? []).filter(
    (r) => r.status !== "missing" && (owner || r.enabled === true),
  );
  const accountCounts = new Map(
    (brains.harnesses ?? []).map((h) => [h.id, h.accounts?.length ?? 0]),
  );

  return (
    <section
      id="brains"
      aria-label="Brains"
      className="flex min-w-0 flex-col gap-3"
    >
      <h2 className="text-lg font-semibold">Brains</h2>
      <p className="text-sm text-muted">
        Connect what your bots think with. Each bot picks its own brain in its
        settings.
        {owner
          ? null
          : " Accounts you sign in to here are yours alone: nobody else on this Hub can see or use them."}
      </p>
      {data && owner ? (
        <div className="flex flex-wrap items-center gap-1 rounded-card border border-border bg-surface px-3 py-1.5 text-sm">
          <span className="font-medium">Computer Use brain:</span>
          <span className="text-muted">
            {data.settings.computerUse
              ? data.settings.computerUse.kind === "api"
                ? (data.settings.computerUse.model ?? "API model")
                : `${HARNESS_NAMES[data.settings.computerUse.runtimeId as HarnessId] ?? data.settings.computerUse.runtimeId} (${data.settings.computerUse.accountId ?? "default"})`
              : "Automatic (each bot uses its own brain)"}
          </span>
          <ComputerUseTooltip id="brains-panel-summary" />
        </div>
      ) : null}
      {data && owner
        ? (() => {
            const backup = data.settings.backup;
            const backupUnavailable =
              backup?.kind === "api"
                ? !data.providers.some((p) => p.id === backup.providerId)
                : backup?.kind === "harness" &&
                    brains.harnesses !== undefined &&
                    !brains.hidden
                  ? !entries.some(
                      (e) =>
                        e.key ===
                        `harness:${backup.runtimeId}:${backup.accountId ?? "default"}`,
                    )
                  : false;
            const backupInvalidApi =
              backupDraft?.kind === "api" && !backupDraft.model;
            return (
              <div className="flex max-w-[45rem] flex-col gap-2 rounded-card border border-border bg-surface px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-medium">Default backup brain:</span>
                    <span className="text-muted">
                      {backup
                        ? backup.kind === "api"
                          ? (backup.model ?? "API model")
                          : `${HARNESS_NAMES[backup.runtimeId as HarnessId] ?? backup.runtimeId} (${backup.accountId ?? "default"})${backup.model ? ` · ${backup.model}` : ""}`
                        : "None (bots use their own backup brain only)"}
                    </span>
                    {backupUnavailable ? (
                      <BrainChip tone="alert">Unavailable</BrainChip>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="rounded-card border border-border px-2.5 py-1 text-xs disabled:opacity-60"
                    disabled={backupSaving || brains.busy}
                    onClick={() => {
                      setBackupError(undefined);
                      setBackupDraft(backup ?? null);
                      setEditingBackup((open) => !open);
                    }}
                  >
                    {editingBackup ? "Cancel" : "Change"}
                  </button>
                </div>
                {backupUnavailable ? (
                  <p className="text-xs text-danger">
                    This default backup brain is unavailable because its
                    provider or account was removed. Choose another backup brain
                    or clear it.
                  </p>
                ) : null}
                {editingBackup ? (
                  <div className="flex flex-col gap-2 pt-1">
                    <p className="text-xs text-muted">
                      Used automatically when a bot&apos;s primary brain fails
                      with a major error or exhausts retries and the bot has no
                      per-bot backup brain.
                    </p>
                    <BrainPicker
                      client={client}
                      value={backupDraft}
                      label="Default backup brain"
                      nullLabel="None"
                      explicitReasoning
                      initialProviders={data.providers}
                      disabled={backupSaving || brains.busy}
                      onChange={(next) => {
                        setBackupDraft(next);
                        setBackupError(undefined);
                      }}
                    />
                    {backupError ? (
                      <p role="alert" className="text-xs text-danger">
                        {backupError}
                      </p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className={button}
                        disabled={
                          backupSaving || brains.busy || backupInvalidApi
                        }
                        onClick={() => {
                          setBackupSaving(true);
                          setBackupError(undefined);
                          void brains
                            .call(
                              async () => {
                                const r = await client.request(
                                  "brain.backup.set",
                                  { brain: backupDraft },
                                );
                                setBackup(r.brain);
                                setEditingBackup(false);
                                announce();
                              },
                              (_code, message) => {
                                const msg =
                                  message?.trim() ||
                                  "Couldn't save the default backup brain.";
                                setBackupError(msg);
                                return undefined;
                              },
                            )
                            .finally(() => setBackupSaving(false));
                        }}
                      >
                        {backupSaving ? "Saving…" : "Save backup brain"}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })()
        : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={button}
          onClick={() => setAdding(!adding)}
          aria-expanded={adding}
        >
          Add a brain
        </button>
        {owner ? (
          <button
            type="button"
            className={button}
            disabled={brains.busy || !!brains.pending}
            onClick={brains.checkUpdates}
          >
            Check for updates
          </button>
        ) : null}
      </div>
      {adding ? (
        <fieldset
          aria-label="Add a brain"
          className="flex min-w-0 max-w-[45rem] flex-wrap gap-2 rounded-card border border-border p-3"
        >
          {addable.map((r) => {
            const mark = harnessMark(r.id);
            const another = owner || (accountCounts.get(r.id) ?? 0) > 0;
            return (
              <button
                key={r.id}
                type="button"
                className={`${button} inline-flex items-center gap-2`}
                onClick={() => {
                  setAccount({ runtimeId: r.id });
                  setAdding(false);
                }}
              >
                {mark.icon ? (
                  <BrainMarkGlyph icon={mark.icon} size={16} />
                ) : null}
                {another
                  ? `Another ${HARNESS_NAMES[r.id]} account`
                  : `${HARNESS_NAMES[r.id]} account`}
              </button>
            );
          })}
          {hiddenHarnesses.map((id) => {
            const mark = harnessMark(id);
            return (
              <button
                key={`add-${id}`}
                type="button"
                className={`${button} inline-flex items-center gap-2`}
                onClick={() => {
                  setRevealed((prev) => new Set(prev).add(id));
                  setRevealedOpen(id);
                  setAdding(false);
                }}
              >
                {mark.icon ? (
                  <BrainMarkGlyph icon={mark.icon} size={16} />
                ) : null}
                Add {HARNESS_NAMES[id]}
              </button>
            );
          })}
          <button
            type="button"
            className={button}
            onClick={() => {
              setApiAdd(true);
              setAdding(false);
            }}
          >
            API key
          </button>
          <p className="w-full text-sm text-muted">
            Sign in with a harness account or add your own API key. Nothing is
            selected automatically.
          </p>
        </fieldset>
      ) : null}
      {apiAdd ? (
        <div className="min-w-0 max-w-[45rem]">
          <ApiBrainAdd
            client={client}
            api={api}
            totp={totp}
            owner={owner}
            onAdded={added}
            onCancel={() => setApiAdd(false)}
          />
        </div>
      ) : null}
      {failed ? (
        <div role="alert">
          Couldn't read brains and bot usage.{" "}
          <button type="button" className={button} onClick={retry}>
            Retry
          </button>
        </div>
      ) : null}
      {brains.recovery.failed ? (
        <div role="alert">
          {SCAN_FAILED}{" "}
          <button
            type="button"
            className={button}
            onClick={brains.recovery.retry}
          >
            Retry
          </button>
        </div>
      ) : null}
      {!data ? (
        <p role="status">Reading brains…</p>
      ) : (
        <>
          {brains.harnesses === undefined && !brains.recovery.failed ? (
            <p role="status">Checking AI brains…</p>
          ) : null}
          {ordered.length === 0 &&
          brains.harnesses !== undefined &&
          data.providers.length === 0 ? (
            <p className="text-sm text-muted">No brains yet. Add one above.</p>
          ) : null}
          <ul
            aria-label="Brains"
            className="flex w-full max-w-[45rem] min-w-0 flex-col gap-3"
          >
            {ordered.map((entry) => entry.node)}
          </ul>
          <SharedWithYou brains={data.received} />
          {sharingEnabled ? (
            <BrainSpendBreakdown
              client={client}
              initialSummary={initialSpend}
            />
          ) : null}
        </>
      )}
      {notice ? (
        <p role="status" className="text-sm">
          {notice}
        </p>
      ) : null}
      {brains.message ? (
        <p role="alert" className="text-sm text-danger">
          {brains.message}
        </p>
      ) : null}
      {sharing ? (
        <BrainShareModal
          client={client}
          api={api}
          totp={totp}
          brain={sharing}
          onClose={() => setSharing(undefined)}
          onChanged={announce}
        />
      ) : null}
      {brains.pending ? (
        <Reauth
          api={api}
          totp={totp}
          reason="Connecting a brain needs a recent sign-in."
          onDone={async (ok) => {
            const retry = brains.pending;
            brains.setPending(undefined);
            if (ok) await retry?.();
          }}
        />
      ) : null}
    </section>
  );
}
