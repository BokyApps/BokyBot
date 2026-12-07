/**
 * OB-79: the harness half of Settings > Brains, one card per account.
 *
 * This is DF-50/DF-58/DF-59's scanning, install following and relayed sign-in moved out of
 * `BrainCards` so the page can put every brain in one ordered list (Sarel's reference image:
 * a logo card each, no runtime group headers). Nothing here selects or signs in a brain by
 * itself: every account and update comes from an owner click. `BrainCards` keeps the
 * onboarding cards, which are a different, taller shape.
 */
import {
  type BotBrain,
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
  type RuntimeAccountView,
  type RuntimeLogin,
  type RuntimeView,
} from "@bokybot/protocol";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  APPROVAL_RUNTIMES,
  type BrainClient,
  type BrainSettings,
  type CardState,
  CommandCodeInstallHint,
  HARNESS_NAMES,
  INSTALL_PROGRESS,
  installRefused,
  SCAN_TIMEOUT_MS,
  SignInPanel,
} from "./BrainCards.tsx";
import { BrainUsage, brainUsers } from "./BrainUsage";
import {
  ApprovalToggle,
  BrainCard,
  BrainChip,
  botCount,
  SwarmToggle,
} from "./brain-card.tsx";
import { BrainLogo, harnessMark } from "./brain-logos.tsx";
import { useProviderRead } from "./useProviderRead";

const button =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm disabled:opacity-60 sm:min-h-9";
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
): RuntimeAccountView[] {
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
  settings,
  onChange,
  initialHarnesses,
}: {
  client: BrainClient;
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
  const [signIn, setSignIn] = useState<{
    id: ManagedRuntimeId;
    accountId?: string;
    since: RuntimeLogin | undefined;
  }>();
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<() => Promise<void>>();
  const scanTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const getLogins = () => client.store.getState().runtimeLogins;
  const logins = useSyncExternalStore(
    client.store.subscribe,
    getLogins,
    getLogins,
  );
  const loginKey = (id: string, accountId = "default") =>
    accountId === "default" ? id : `${id}:${accountId}`;
  const latest = signIn
    ? logins[loginKey(signIn.id, signIn.accountId)]
    : undefined;
  const login: RuntimeLogin | undefined = signIn
    ? latest && latest !== signIn.since
      ? latest
      : { runtimeId: signIn.id, state: "starting" }
    : undefined;

  const accept = useCallback((r: { harnesses: HarnessView[] }) => {
    setHarnesses(r.harnesses);
  }, []);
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

  const call = async (
    fn: () => Promise<void>,
    failed: string | ((code: number | undefined) => string),
  ) => {
    setBusy(true);
    setMessage(undefined);
    try {
      await fn();
      onChange?.();
    } catch (error) {
      const rpc = (error as { code?: number } | null)?.code;
      if (rpc === ErrorCode.ReauthRequired)
        setPending(() => () => call(fn, failed));
      else if (typeof failed === "function") setMessage(failed(rpc));
      // Harness cards are the owner's: anyone else sees none (DF-50).
      else if (rpc === ErrorCode.Forbidden) setHidden(true);
      else setMessage(failed);
    } finally {
      setBusy(false);
    }
  };

  const startAccount = (
    id: ManagedRuntimeId,
    accountId: string,
    add: boolean,
  ) =>
    void call(async () => {
      if (add) {
        const r = await client.request("runtime.account.add", {
          runtimeId: id,
        });
        setSignIn({ id, accountId: r.accountId, since: undefined });
      } else {
        setSignIn({ id, accountId, since: logins[loginKey(id, accountId)] });
        try {
          await client.request("runtime.login.start", {
            runtimeId: id,
            accountId,
          });
        } catch (e) {
          setSignIn(undefined);
          throw e;
        }
      }
      await refresh();
    }, "Couldn't start account sign-in.");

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
}: {
  brains: HarnessBrains;
  runtimeId: ManagedRuntimeId;
  harness: HarnessView;
  account: RuntimeAccountView;
  defaultOpen?: boolean;
  /** The Hub's Approval brain after this card changed it, so every card's badge follows. */
  onApproval?: (brain: BotBrain | null) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(account.label);
  const [moving, setMoving] = useState(false);
  const [moveNote, setMoveNote] = useState<string>();
  const [removal, setRemoval] = useState<{
    bots: { id: string; name: string }[];
  }>();
  const { settings, client, call, refresh, startAccount, endSignIn } = brains;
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
  // The Hub takes only a ready Claude Code or Codex account as the Approval brain. A card
  // that already is one keeps its switch even if it stopped being ready, so it can be
  // turned off.
  const approvalReady =
    APPROVAL_RUNTIMES.has(runtimeId) &&
    // The Hub's judge refuses a disabled runtime (harness-judge.ts), so the card says so.
    runtime?.enabled === true &&
    account.ready &&
    !account.refused &&
    canLogin;
  const canApprove = isApproval || approvalReady;
  const approvalUnavailable = isApproval && !approvalReady;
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
  const update = installable(runtimeId)
    ? updateLabel(harness, runtime)
    : undefined;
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
      accent={isApproval}
      chips={
        <>
          <BrainChip>
            {harness.mode === "api-key" ? "API" : "Subscription"}
          </BrainChip>
          {account.pooled ? (
            <BrainChip tone="quiet">
              {runtimeId === "claude-code" || runtimeId === "codex"
                ? // OB-85: a pooled brain is pinned to this account's credential, so say so
                  // rather than leaving "in the pool" to imply any account may answer.
                  `Uses ${(account.email ?? account.label) || "this account"} only`
                : "In the pool"}
            </BrainChip>
          ) : null}
          <BrainChip tone={state.tone}>{state.label}</BrainChip>
          {isApproval ? <BrainChip tone="approval">Approvals</BrainChip> : null}
          {account.allowSwarm === true ? (
            <BrainChip tone="swarm">Swarm</BrainChip>
          ) : null}
          {approvalUnavailable ? (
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
        {approvalUnavailable ? (
          <p className="text-danger">
            This Approval brain is unavailable. Every call that needs judging
            will ask a person until it is ready or you pick another brain.
          </p>
        ) : null}
        {moveNote ? (
          <p role="status" className="text-sm">
            {moveNote}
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
          {/* OB-69d: a direct Grok login is moved only when its owner clicks. */}
          {runtimeId === "grok" &&
          account.signIn === "signed-in" &&
          account.pooled !== true &&
          !account.refused ? (
            <button
              type="button"
              className={button}
              disabled={busy || moving}
              onClick={() => {
                setMoving(true);
                setMoveNote(undefined);
                void brains
                  .call(async () => {
                    const r = await client.request("runtime.pool.move", {
                      runtimeId,
                      accountId: account.id,
                    });
                    if (!r.ok) {
                      setMoveNote(
                        r.reason ??
                          "The account could not be moved; it is unchanged.",
                      );
                      return;
                    }
                    setMoveNote("This account is in the pool now.");
                    await refresh();
                  }, "Couldn't move the account; it is unchanged.")
                  .finally(() => setMoving(false));
              }}
            >
              {moving ? "Moving…" : "Move to the pool"}
            </button>
          ) : null}
          {runtime ? (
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
        {runtime ? (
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
              Remove {account.label}? These bots will move to{" "}
              {HARNESS_NAMES[runtimeId]}'s first account, or need a new brain if
              it can't be used:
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
