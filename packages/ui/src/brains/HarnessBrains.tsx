/**
 * OB-79: the harness half of Settings > Brains, one card per account.
 *
 * This is DF-50/DF-58/DF-59's scanning, install following and relayed sign-in moved out of
 * `BrainCards` so the page can put every brain in one ordered list (Sarel's reference image:
 * a logo card each, no runtime group headers). Nothing here selects or signs in a brain by
 * itself: every account and update comes from a click. A member sees only their own accounts,
 * without the controls that change the harness for the whole Hub. `BrainCards` keeps the
 * onboarding cards, which are a different, taller shape.
 */
import {
  type BotBrain,
  brainId,
  classifyBrainTosRisk,
  ErrorCode,
  type HarnessView,
  isApprovalChatModel,
  type ManagedRuntimeId,
  type RuntimeAccountView,
  type RuntimeLogin,
  type RuntimeView,
} from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  APPROVAL_RUNTIMES,
  type BrainClient,
  type BrainSettings,
  type CardState,
  CommandCodeInstallHint,
  HARNESS_NAMES,
  INSTALL_PROGRESS,
  installRefused,
  rpcFailure,
  SCAN_TIMEOUT_MS,
  SignInPanel,
  signInRunning,
  signInStartError,
  useRuntimeSignIn,
} from "./BrainCards.tsx";
import type { ShareableBrain } from "./BrainShareModal.tsx";
import { BrainUsage, brainUsers } from "./BrainUsage";
import {
  type ApprovalModelOption,
  ApprovalModelPicker,
  ApprovalToggle,
  BrainCard,
  BrainChip,
  botCount,
  ComputerUseToggle,
  ComputerUseTooltip,
  isRedundantApprovalAutoOption,
  SubtaskGuardrailsSection,
  SwarmToggle,
} from "./brain-card.tsx";
import { BrainLogo, harnessMark } from "./brain-logos.tsx";
import { useProviderRead } from "./useProviderRead";

const button =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm disabled:opacity-60 sm:min-h-9";

const FALLBACK_APPROVAL_MODELS: Partial<
  Record<ManagedRuntimeId, readonly ApprovalModelOption[]>
> = {
  "claude-code": [
    { id: "haiku", label: "Haiku" },
    { id: "sonnet", label: "Sonnet" },
    { id: "opus", label: "Opus" },
    { id: "fable", label: "Fable" },
  ],
  codex: [{ id: "gpt-5.6-luna", label: "gpt-5.6-luna" }],
  grok: [{ id: "grok-4.7", label: "grok-4.7" }],
};
const ENDED = new Set<RuntimeLogin["state"]>([
  "signed-in",
  "refused",
  "failed",
  "cancelled",
  "timed-out",
]);

/**
 * The runtimes the Hub installs, updates and repairs directly.
 */
export const installable = (id: string) =>
  id === "claude-code" ||
  id === "codex" ||
  id === "antigravity" ||
  id === "grok" ||
  id === "opencode";

/**
 * The accounts a harness shows. A single-account harness (Codex, say) may report no account
 * rows at all; it still gets one card, with nothing on the Hub to rename.
 */
export function accountsOf(
  harness: HarnessView,
  state: CardState,
  owner = true,
): RuntimeAccountView[] {
  // The stand-in card below is the Hub owner's `default` account, never a member's.
  if (!owner) return harness.accounts ?? [];
  if (harness.accounts?.length) return harness.accounts;
  return [
    {
      id: "default",
      label: harness.account ?? HARNESS_NAMES[harness.id],
      email: harness.account ?? null,
      createdAt: 0,
      signIn: harness.signIn,
      ready: state === "ready",
      refused: state === "refused",
    },
  ];
}

/**
 * Whether a harness account should be displayed in Settings -> AI Accounts (Brains).
 * Harnesses that are neither installed nor configured (and have no bots assigned) stay
 * hidden from the main list and remain available under "Add a brain".
 */
export function shouldShowHarnessAccount({
  runtimeId,
  harness,
  account,
  runtime,
  settings,
  installing = false,
  signingIn = false,
  restarting = false,
  revealed = false,
}: {
  runtimeId: ManagedRuntimeId;
  harness: HarnessView;
  account: RuntimeAccountView;
  runtime: RuntimeView | undefined;
  settings: BrainSettings;
  installing?: boolean;
  signingIn?: boolean;
  restarting?: boolean;
  revealed?: boolean;
}): boolean {
  if (harness.found !== "none") return true;
  if (revealed || installing || signingIn || restarting) return true;
  if (runtime?.progress || runtime?.error || runtime?.enabled === true) {
    return true;
  }
  if (account.id !== "default") return true;
  if (
    account.label !== "" &&
    account.label !== "default" &&
    account.label !== HARNESS_NAMES[runtimeId]
  ) {
    return true;
  }
  if (
    account.email ||
    account.ready ||
    account.refused ||
    account.signIn === "signed-in" ||
    account.signIn === "refused" ||
    harness.mode === "api-key" ||
    account.allowSwarm === true ||
    account.allowSubtaskModels === true ||
    account.allowOtherBrains === true
  ) {
    return true;
  }
  const key = `harness:${runtimeId}:${account.id}`;
  const approval = settings.approval;
  if (
    approval?.kind === "harness" &&
    approval.runtimeId === runtimeId &&
    approval.accountId === account.id
  ) {
    return true;
  }
  const computerUse = settings.computerUse;
  if (
    computerUse?.kind === "harness" &&
    computerUse.runtimeId === runtimeId &&
    computerUse.accountId === account.id
  ) {
    return true;
  }
  const backup = settings.backup;
  if (
    backup?.kind === "harness" &&
    backup.runtimeId === runtimeId &&
    backup.accountId === account.id
  ) {
    return true;
  }
  if (brainUsers(key, settings.bots, settings.presets).length > 0) return true;
  if (
    settings.bots.some(
      (b) =>
        b.backupBrain &&
        b.backupBrain.kind !== "api" &&
        brainId(b.backupBrain) === key,
    )
  ) {
    return true;
  }
  if ((runtime?.bots.length ?? 0) > 0) return true;
  return false;
}

/** OB-79: the short state a card's chip shows, and the longer line its panel adds. */
export function accountState(
  a: RuntimeAccountView,
  harness: HarnessView | undefined,
): { label: string; tone: "quiet" | "ready" | "alert"; detail?: string } {
  if (harness?.found === "none")
    return { label: "Not installed", tone: "quiet" };
  if (harness?.tooOld)
    return {
      label: "Version too old",
      tone: "alert",
      detail: "Error · Version too old; update the harness",
    };
  if (a.refused)
    return {
      label: "Refused",
      tone: "alert",
      detail: "Refused · This account can't be used here",
    };
  if (a.ready) return { label: "Ready", tone: "ready" };
  if (a.signIn === "signed-out") return { label: "Signed out", tone: "quiet" };
  return {
    label: "Error",
    tone: "alert",
    detail: `Error · ${a.reason ?? "Could not check sign-in"}`,
  };
}

/** The Update control's words, or none when there is nothing to install or update. */
export function updateLabel(
  harness: HarnessView | undefined,
  runtime: RuntimeView | undefined,
): string | undefined {
  if (!harness) return undefined;
  if (harness.found === "none") return "Install";
  if (harness.found === "system" && !harness.tooOld)
    return "Install managed copy";
  const from = runtime?.version ?? harness.version;
  if (harness.tooOld) {
    return runtime?.latest
      ? `Update (${from ?? "unknown"} → ${runtime.latest})`
      : "Update";
  }
  if (
    runtime?.latest &&
    (runtime.status !== "managed" || runtime.version !== runtime.latest)
  ) {
    return `Update (${from ?? "unknown"} → ${runtime.latest})`;
  }
  return undefined;
}

/**
 * OB-79: the page's harness state. Everything a card does goes through `call`, which asks to
 * confirm it's you once (T1.02) and then retries the same click.
 */
export function useHarnessBrains({
  client,
  owner = true,
  settings,
  onChange,
  initialHarnesses,
}: {
  client: BrainClient;
  /** The Hub owner, who alone installs harnesses and sets Hub-wide switches. */
  owner?: boolean;
  settings: BrainSettings | undefined;
  /** After a card changed the Hub, so Settings' other reads follow it. */
  onChange?: () => void;
  /** OB-79: the visual proof seeds the scan a static render cannot run. */
  initialHarnesses?: HarnessView[] | undefined;
}) {
  const [harnesses, setHarnesses] = useState<HarnessView[] | undefined>(
    initialHarnesses,
  );
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [installing, setInstalling] = useState<ManagedRuntimeId>();
  const [following, setFollowing] = useState(false);
  const [progress, setProgress] = useState<RuntimeView["progress"]>();
  const { signIn, setSignIn, login, code, setCode, adopt, beginSignIn } =
    useRuntimeSignIn(client);
  // A start the Hub refused because another sign-in runs: its card offers "Restart sign-in".
  const [restart, setRestart] = useState<{
    id: ManagedRuntimeId;
    accountId: string;
    message: string;
  }>();
  const [pending, setPending] = useState<() => Promise<void>>();
  const scanTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A sign-in already running on the Hub (another tab or device, a reload) is followed.
  const accept = useCallback(
    (r: {
      harnesses: HarnessView[];
      activeLogin?: RuntimeLogin | undefined;
    }) => {
      setHarnesses(r.harnesses);
      adopt(r.activeLogin);
    },
    [adopt],
  );
  const loadHarnesses = useCallback(
    () =>
      Promise.race([
        client.request("runtime.scan", { fresh: false }),
        new Promise<never>((_, reject) => {
          scanTimer.current = setTimeout(
            () => reject(new Error("scan timed out")),
            SCAN_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(scanTimer.current)),
    [client],
  );
  // DF-55: a failed or timed-out scan ends the checking state and offers Retry; a dropped
  // connection re-reads it on reconnect.
  const recovery = useProviderRead(client, loadHarnesses, accept);

  const refresh = async () => {
    const r = await client.request("runtime.scan", { fresh: true });
    accept(r);
  };

  /**
   * A `failed` function words every refusal itself, from the Hub's code and message
   * (undefined: it showed the refusal itself).
   */
  const call = async (
    fn: () => Promise<void>,
    failed:
      | string
      | ((
          code: number | undefined,
          message: string | undefined,
        ) => string | undefined),
  ) => {
    setBusy(true);
    setMessage(undefined);
    setRestart(undefined);
    try {
      await fn();
      onChange?.();
    } catch (error) {
      const { code: rpc, message: said } = rpcFailure(error);
      if (rpc === ErrorCode.ReauthRequired)
        setPending(() => () => call(fn, failed));
      else if (typeof failed === "function") setMessage(failed(rpc, said));
      // A refused read (a disabled user, say) leaves no cards to act on (DF-50).
      else if (rpc === ErrorCode.Forbidden) setHidden(true);
      else setMessage(failed);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Adds an account (its sign-in starts on the Hub) or signs one in. `replace` stops the
   * owner's sign-in already running first: the "Restart sign-in" button.
   */
  const startAccount = (
    id: ManagedRuntimeId,
    accountId: string,
    add: boolean,
    replace = false,
  ) =>
    void call(
      async () => {
        await beginSignIn(id, accountId, replace, add);
        await refresh();
      },
      (code, said) => {
        const text = signInStartError(HARNESS_NAMES[id], code, said, add);
        if (signInRunning(code, said)) {
          if (add) {
            void refresh().catch(() => {});
            return text;
          }
          // Shown on the account's own card, beside the button that fixes it.
          setRestart({ id, accountId, message: text });
          return undefined;
        }
        return text;
      },
    );

  const install = (id: ManagedRuntimeId) =>
    void call(
      async () => {
        setInstalling(id);
        setProgress("waiting");
        try {
          await client.request("runtime.install", { runtimeId: id });
        } catch (e) {
          setInstalling(undefined);
          setProgress(undefined);
          throw e;
        }
        setFollowing(true);
      },
      (code) => installRefused(HARNESS_NAMES[id], code),
    );

  const cancelInstall = (id: ManagedRuntimeId) =>
    void call(async () => {
      await client.request("runtime.cancel", { runtimeId: id });
      await refresh();
    }, "Couldn't cancel installation.");

  // DF-33: an install reports progress through `runtime.list`; re-scan once it settles.
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows one install at a time
  useEffect(() => {
    if (!installing || !following) return;
    let active = true;
    const timer = setInterval(() => {
      void client.request("runtime.list", {}).then(
        (r) => {
          if (!active) return;
          const row = r.runtimes.find((x) => x.id === installing);
          if (row?.progress) {
            setProgress(row.progress);
            return;
          }
          setInstalling(undefined);
          setFollowing(false);
          setProgress(undefined);
          onChange?.();
          const error = row?.error;
          // DF-54: `refresh` clears the message first, so the reason goes on after it.
          void refresh()
            .catch(() => {})
            .finally(() => {
              if (error) setMessage(error);
            });
        },
        () => {
          if (active) setMessage("Couldn't follow the installation.");
        },
      );
    }, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [client, installing, following]);

  // DF-59: an install already running when Settings opens (another tab, a reload) is
  // followed like one started here, so its progress ends and the cards re-read.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each runtime.list read is checked once
  useEffect(() => {
    if (installing) return;
    const running = settings?.runtimes.find((r) => r.progress);
    if (!running) return;
    setInstalling(running.id);
    setProgress(running.progress);
    setFollowing(true);
  }, [settings?.runtimes]);

  // DF-48: the CLI exited, so the Hub has re-scanned; this page does too.
  const ended = login && ENDED.has(login.state) ? login.state : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per finished sign-in
  useEffect(() => {
    if (!ended) return;
    setSignIn(undefined);
    setCode("");
    void refresh().catch(() => {});
    if (ended === "failed" || ended === "timed-out")
      setMessage("Sign-in didn't finish. Try again.");
    // The Hub already signed a refused account out again (DF-48), so no card can say it.
    if (ended === "refused")
      setMessage("That account can't be used here. Sign in with another one.");
  }, [ended]);

  return {
    client,
    owner,
    settings,
    harnesses,
    hidden,
    busy,
    message,
    recovery,
    refresh,
    call,
    installing,
    progress,
    signIn,
    login,
    restart,
    code,
    setCode,
    pending,
    setPending,
    startAccount,
    endSignIn: () => setSignIn(undefined),
    install,
    cancelInstall,
    checkUpdates: () =>
      void call(async () => {
        await client.request("runtime.check", {});
        await refresh();
      }, "Couldn't check for updates."),
  };
}

export type HarnessBrains = ReturnType<typeof useHarnessBrains>;

/**
 * OB-79: one account's card. Its header is the title and chips; its panel holds the version
 * and source line, the usage, and every action the old per-account row had.
 */
export function HarnessBrainCard({
  brains,
  runtimeId,
  harness,
  account,
  defaultOpen = false,
  onApproval,
  onComputerUse,
  onShare,
}: {
  brains: HarnessBrains;
  runtimeId: ManagedRuntimeId;
  harness: HarnessView;
  account: RuntimeAccountView;
  defaultOpen?: boolean;
  /** The Hub's Approval brain after this card changed it, so every card's badge follows. */
  onApproval?: (brain: BotBrain | null) => void;
  /** The Hub's Computer Use brain after this card changed it, so every card's badge follows. */
  onComputerUse?: (brain: BotBrain | null) => void;
  /** Opens the page's share dialog on this brain. */
  onShare?: (brain: ShareableBrain) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(account.label);
  const [removal, setRemoval] = useState<{
    bots: { id: string; name: string }[];
  }>();
  const { owner, settings, client, call, refresh, startAccount, endSignIn } =
    brains;
  if (!settings) return null;
  const busy = brains.busy || !!brains.pending;
  const name = HARNESS_NAMES[runtimeId];
  const runtime = settings.runtimes.find((r) => r.id === runtimeId);
  const state = accountState(account, harness);
  const loginAccount =
    brains.signIn?.id === runtimeId
      ? (brains.signIn.accountId ?? "default")
      : undefined;
  // Sol's review of #497: a sign-in belongs to one account. Every card of the runtime used
  // to show it, and a code entered on the wrong card went to that card's account.
  const login = loginAccount === account.id ? brains.login : undefined;
  const canLogin = harness.found !== "none" && !harness.tooOld;
  const approval = settings.approval;
  const isApproval =
    approval?.kind === "harness" &&
    approval.runtimeId === runtimeId &&
    approval.accountId === account.id;
  const approvalModel = isApproval ? approval.model : undefined;
  const listedHarnessModels = (
    settings.brainModels?.[`harness:${runtimeId}:${account.id}`] ?? []
  )
    .filter((m) => isApprovalChatModel(m.id))
    .map(
      (m): ApprovalModelOption => ({
        id: m.id,
        ...(m.label ? { label: m.label } : {}),
      }),
    )
    .filter(
      (opt) => opt.id === approvalModel || !isRedundantApprovalAutoOption(opt),
    );
  const approvalOptions =
    listedHarnessModels.length > 0
      ? listedHarnessModels
      : (FALLBACK_APPROVAL_MODELS[runtimeId] ?? []);
  const approvalModelLabel = approvalModel
    ? (approvalOptions.find((m) => m.id === approvalModel)?.label ??
      approvalModel)
    : undefined;
  // The Hub takes only a ready Claude Code, Grok or Codex account as the Approval brain. A card
  // that already is one keeps its switch even if it stopped being ready, so it can be
  // turned off.
  const approvalReady =
    APPROVAL_RUNTIMES.has(runtimeId) &&
    // The Hub's judge refuses a disabled runtime (harness-judge.ts), so the card says so.
    runtime?.enabled === true &&
    account.ready &&
    !account.refused &&
    canLogin;
  const canApprove = owner && (isApproval || approvalReady);
  const approvalUnavailable = isApproval && !approvalReady;
  // Ready non-Antigravity harness accounts may be assigned to Computer Use
  // (Antigravity ToS forbids automated background sub-calls).
  const computerUse = settings.computerUse;
  const isComputerUse =
    computerUse?.kind === "harness" &&
    computerUse.runtimeId === runtimeId &&
    computerUse.accountId === account.id;
  const computerUseReady =
    runtimeId !== "antigravity" &&
    runtime?.enabled === true &&
    account.ready &&
    !account.refused &&
    canLogin;
  const canComputerUse = owner && (isComputerUse || computerUseReady);
  const computerUseUnavailable = isComputerUse && !computerUseReady;
  // A harness with no stored account rows has nothing on the Hub to rename.
  const stored = !!harness.accounts;
  const users = brainUsers(
    `harness:${runtimeId}:${account.id}`,
    settings.bots,
    settings.presets,
  );
  const action = (fn: () => Promise<unknown>, message: string) =>
    void call(async () => {
      await fn();
      await refresh();
    }, message);
  const update =
    owner && installable(runtimeId) ? updateLabel(harness, runtime) : undefined;
  const progressing = brains.installing === runtimeId || !!runtime?.progress;
  const source =
    harness.found === "none"
      ? undefined
      : harness.found === "managed"
        ? "Installed by BokyBot"
        : "On this machine";

  return (
    <BrainCard
      id={`brain-${runtimeId}-${account.id}`}
      logo={<BrainLogo mark={harnessMark(runtimeId)} />}
      title={`${name} – ${account.label}`}
      defaultOpen={loginAccount === account.id || defaultOpen}
      accent={isApproval || isComputerUse}
      chips={
        <>
          <BrainChip>
            {harness.mode === "api-key" ? "API" : "Subscription"}
          </BrainChip>
          <BrainChip tone={state.tone}>{state.label}</BrainChip>
          {isApproval ? <BrainChip tone="approval">Approvals</BrainChip> : null}
          {isComputerUse ? (
            <BrainChip tone="computerUse">Computer use</BrainChip>
          ) : null}
          {account.allowSwarm === true ? (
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
        {account.email && account.email !== account.label ? (
          <p className="break-words text-muted">{account.email}</p>
        ) : null}
        {source ? (
          <p className="text-xs text-muted">
            {source}
            {harness.version ? ` · ${harness.version}` : ""}
          </p>
        ) : null}
        {state.detail ? (
          <p className={state.tone === "alert" ? "text-danger" : undefined}>
            {state.detail}
          </p>
        ) : null}
        {owner && runtimeId === "antigravity" ? (
          <p className="text-xs text-muted">
            {
              "Antigravity can't be used as the Approval brain because automated approval checks risk breaching Google's Terms of Service. Pick Claude Code, Codex, Grok, or an API brain instead."
            }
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
        <BrainUsage
          id={`harness:${runtimeId}:${account.id}`}
          bots={settings.bots}
          presets={settings.presets}
        />
        {runtime?.error && !progressing ? (
          <p role="alert" className="text-danger">
            Error · {runtime.error}
          </p>
        ) : null}
        {update && progressing ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" aria-live="polite">
              {
                INSTALL_PROGRESS[
                  brains.progress ?? runtime?.progress ?? "waiting"
                ]
              }
            </p>
            <button
              type="button"
              className={button}
              disabled={busy || !runtime?.progress}
              onClick={() => brains.cancelInstall(runtimeId)}
            >
              Cancel installation
            </button>
          </div>
        ) : null}
        {runtimeId === "commandcode" && harness.found === "none" ? (
          <CommandCodeInstallHint />
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {stored ? (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => {
                setLabel(account.label);
                setRenaming(true);
              }}
            >
              Rename
            </button>
          ) : null}
          {canApprove ? (
            <ApprovalToggle
              active={isApproval}
              className={button}
              disabled={busy}
              onToggle={() =>
                void call(
                  async () => {
                    const r = await client.request("brain.approval.set", {
                      brain: isApproval
                        ? null
                        : { kind: "harness", runtimeId, accountId: account.id },
                    });
                    onApproval?.(r.brain);
                  },
                  // A function, so a refusal is said here rather than hiding every card.
                  (code) =>
                    code === ErrorCode.Conflict
                      ? "That account isn't ready to judge approvals."
                      : "Couldn't change the Approval brain.",
                )
              }
            />
          ) : null}
          {canComputerUse ? (
            <>
              <ComputerUseToggle
                active={isComputerUse}
                className={button}
                disabled={busy}
                onToggle={() =>
                  void call(
                    async () => {
                      const r = await client.request("brain.computerUse.set", {
                        brain: isComputerUse
                          ? null
                          : {
                              kind: "harness",
                              runtimeId,
                              accountId: account.id,
                            },
                      });
                      onComputerUse?.(r.brain);
                    },
                    (code) =>
                      code === ErrorCode.Conflict
                        ? "That account isn't ready for computer use."
                        : "Couldn't change the Computer Use brain.",
                  )
                }
              />
              <ComputerUseTooltip id={`harness-${runtimeId}-${account.id}`} />
            </>
          ) : null}
          {owner ? (
            <SwarmToggle
              active={account.allowSwarm === true}
              className={button}
              disabled={busy}
              onToggle={() =>
                action(
                  () =>
                    client.request("brain.swarm.set", {
                      brain: {
                        kind: "harness",
                        runtimeId,
                        accountId: account.id,
                      },
                      allowSwarm: account.allowSwarm !== true,
                    }),
                  "Couldn't change the swarm setting.",
                )
              }
            />
          ) : null}
          {onShare && account.ready ? (
            <button
              type="button"
              className={button}
              aria-label={`Share ${name} – ${account.label}`}
              disabled={busy}
              onClick={() => {
                const ref = {
                  kind: "harness" as const,
                  runtimeId,
                  accountId: account.id,
                };
                onShare({
                  ref,
                  label: `${name} – ${account.label}`,
                  models: null,
                  risk: classifyBrainTosRisk(ref, {
                    runtimeAuthMode: () => harness.mode,
                  }),
                });
              }}
            >
              Share brain
            </button>
          ) : null}
          {owner && runtime ? (
            <button
              type="button"
              aria-pressed={runtime.enabled === true}
              className={`${button} ${runtime.enabled === true ? "font-medium text-accent" : ""}`}
              disabled={busy}
              onClick={() =>
                action(
                  () =>
                    client.request("runtime.enable", {
                      runtimeId,
                      enabled: runtime.enabled !== true,
                    }),
                  "Couldn't change the switch.",
                )
              }
            >
              {runtime.enabled === true ? "Enabled" : "Disabled"}
            </button>
          ) : null}
          {update && !progressing ? (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => brains.install(runtimeId)}
            >
              {update}
            </button>
          ) : null}
          {canLogin && !account.ready && !account.refused && !login ? (
            <button
              type="button"
              className={button}
              disabled={busy || !!brains.signIn}
              onClick={() => startAccount(runtimeId, account.id, false)}
            >
              Sign in
            </button>
          ) : null}
          {runtimeId !== "opencode" &&
          (account.signIn === "signed-in" || account.refused) ? (
            <button
              type="button"
              className={button}
              disabled={busy || !!brains.signIn}
              onClick={() =>
                action(
                  () =>
                    client.request("runtime.login.signOut", {
                      runtimeId,
                      accountId: account.id,
                    }),
                  "Couldn't sign the account out.",
                )
              }
            >
              Sign out
            </button>
          ) : null}
          {account.id !== "default" ? (
            <button
              type="button"
              className={button}
              disabled={busy || !!brains.signIn}
              onClick={() =>
                void call(async () => {
                  const r = await client.request("runtime.account.remove", {
                    runtimeId,
                    accountId: account.id,
                  });
                  setRemoval({ bots: r.bots });
                }, "Couldn't preview account removal.")
              }
            >
              Remove
            </button>
          ) : null}
        </div>
        {owner ? (
          <SubtaskGuardrailsSection
            allowSubtaskModels={account.allowSubtaskModels === true}
            allowOtherBrains={account.allowOtherBrains === true}
            disabled={busy}
            onToggleModels={(next) =>
              action(
                () =>
                  client.request("brain.subtaskGuardrails.set", {
                    brain: {
                      kind: "harness",
                      runtimeId,
                      accountId: account.id,
                    },
                    allowSubtaskModels: next,
                  }),
                "Couldn't update the subtask model setting.",
              )
            }
            onToggleOtherBrains={(next) =>
              action(
                () =>
                  client.request("brain.subtaskGuardrails.set", {
                    brain: {
                      kind: "harness",
                      runtimeId,
                      accountId: account.id,
                    },
                    allowOtherBrains: next,
                  }),
                "Couldn't update the cross-brain subtask setting.",
              )
            }
          />
        ) : null}
        {isApproval && !approvalUnavailable ? (
          <ApprovalModelPicker
            id={`approval-model-harness-${runtimeId}-${account.id}`}
            value={approvalModel}
            options={approvalOptions}
            disabled={busy}
            allowCustom
            onSelect={(nextModel) =>
              void call(
                async () => {
                  const r = await client.request("brain.approval.set", {
                    brain: {
                      kind: "harness",
                      runtimeId,
                      accountId: account.id,
                      ...(nextModel ? { model: nextModel } : {}),
                    },
                  });
                  onApproval?.(r.brain);
                },
                (code) =>
                  code === ErrorCode.Conflict
                    ? "That account isn't ready to judge approvals."
                    : code === ErrorCode.InvalidParams
                      ? "That model can't be used for approvals. Pick a chat model or Auto."
                      : "Couldn't change the Approval model.",
              )
            }
          />
        ) : null}
        {isApproval ? (
          <p className="text-xs text-muted">
            Approvals use {approvalModelLabel ?? "Auto (recommended)"}.
          </p>
        ) : null}
        {owner && runtime ? (
          <p className="text-xs text-muted">
            Turns {name} on or off for all its accounts.
          </p>
        ) : null}
        {renaming ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              action(async () => {
                await client.request("runtime.account.rename", {
                  runtimeId,
                  accountId: account.id,
                  label,
                });
                setRenaming(false);
              }, "Couldn't rename the account.");
            }}
          >
            <label className="flex min-w-0 flex-col gap-1">
              Account label
              <input
                className="min-h-11 rounded-card border border-border bg-bg px-3"
                value={label}
                maxLength={128}
                onChange={(e) => setLabel(e.currentTarget.value)}
              />
            </label>
            <button type="submit" className={button} disabled={busy}>
              Save label
            </button>
            <button
              type="button"
              className={button}
              onClick={() => setRenaming(false)}
            >
              Cancel rename
            </button>
          </form>
        ) : null}
        {brains.restart?.id === runtimeId &&
        brains.restart.accountId === account.id &&
        !brains.signIn ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p role="alert" className="min-w-0 text-danger">
              {brains.restart.message}
            </p>
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => startAccount(runtimeId, account.id, false, true)}
            >
              Restart sign-in
            </button>
          </div>
        ) : null}
        {login ? (
          <SignInPanel
            name={name}
            login={login}
            code={brains.code}
            busy={busy}
            onCode={brains.setCode}
            onSubmit={() =>
              void call(
                async () => {
                  await client.request("runtime.login.submit", {
                    runtimeId,
                    accountId: account.id,
                    code: brains.code.trim(),
                  });
                  brains.setCode("");
                },
                runtimeId === "commandcode"
                  ? "Couldn't send the API key."
                  : "Couldn't send the code.",
              )
            }
            onCancel={() =>
              void call(async () => {
                await client.request("runtime.login.cancel", {
                  runtimeId,
                  accountId: account.id,
                });
                endSignIn();
              }, "Couldn't cancel sign-in.")
            }
          />
        ) : null}
        {removal ? (
          <div role="dialog" aria-label="Remove account">
            <p>
              Remove {account.label}?{" "}
              {owner
                ? `These bots will move to ${name}'s first account, or need a new brain if it can't be used:`
                : "These bots will need a new brain:"}
            </p>
            {removal.bots.length ? (
              <ul>
                {removal.bots.map((b) => (
                  <li key={b.id}>{b.name}</li>
                ))}
              </ul>
            ) : (
              <p>No bots use this account.</p>
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() =>
                  action(async () => {
                    await client.request("runtime.account.remove", {
                      runtimeId,
                      accountId: account.id,
                      confirm: true,
                    });
                    setRemoval(undefined);
                  }, "Couldn't remove the account. Preview it again and retry.")
                }
              >
                Confirm removal
              </button>
              <button
                type="button"
                className={button}
                onClick={() => setRemoval(undefined)}
              >
                Keep account
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </BrainCard>
  );
}
