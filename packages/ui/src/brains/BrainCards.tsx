/**
 * DF-50: Connect a brain (`docs/design/connect-a-brain.md`). One card per DF-47 harness, each
 * in exactly one state with at most one button: Install/Update (DF-33), Sign in (DF-48's
 * relayed login), Use for my bots (OB-89: the brain setup gives the starter bots; there is no
 * Hub default), or Sign out for an account the Hub refuses. Shown in setup step 2.
 *
 * OB-79 moved Settings > Brains' per-account cards out (`HarnessBrains.tsx`), so this file is
 * the onboarding shape only: a taller card with every state spelled out. `HARNESS_NAMES` and
 * the scan helpers stay here because the chat, the brain picker and Settings all use them.
 *
 * Everything shown comes from the Hub as text: paths, versions, account emails, the sign-in
 * link (https only, through `httpsLink`) and the device code.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  type BotId,
  type BrainModel,
  ErrorCode,
  type HarnessBrain,
  type HarnessId,
  HarnessId as HarnessIds,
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
import { httpsLink } from "../onboarding/onboarding";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import type { PresetProviders } from "./BrainUsage";
import { BrainLogo, BrainMarkGlyph, harnessMark } from "./brain-logos.tsx";
import type { ProviderConnection } from "./useProviderRead";

export type BrainClient = Pick<HubClient, "request" | "store"> &
  ProviderConnection;
export type BrainSettings = {
  bots: readonly Bot[];
  runtimes: RuntimeView[];
  presets: PresetProviders;
  /**
   * The one brain that judges actions in Auto mode (`brain.approval.get`); null is Automatic
   * (Boss's own brain).
   * Optional so callers that never show approvals (onboarding, proofs) need not read it.
   */
  approval?: BotBrain | null;
  /**
   * The optional Hub-wide Computer Use brain (`brain.computerUse.get`); null means each bot
   * uses its own brain for screen grounding and visual checks.
   */
  computerUse?: BotBrain | null;
  /** Hub-wide default Backup brain (`brain.backup.get`); used when a bot has no per-bot backupBrain. */
  backup?: BotBrain | null;
  /** Available models per brain id (`harness:<runtime>:<account>` or `api:<provider>`) from `brain.list`. */
  brainModels?: Readonly<Record<string, readonly BrainModel[]>>;
};

/** The harnesses the Hub accepts as the Approval brain (`brain.approval.set` refuses the rest). */
export const APPROVAL_RUNTIMES: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "grok",
]);

export const HARNESS_NAMES: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  pi: "Pi",
  commandcode: "Command Code",
};

/** Friendly subscription labels so non-technical users immediately recognize what they pay for. */
export const HARNESS_CONSUMER_LABELS: Partial<Record<HarnessId, string>> = {
  codex: "ChatGPT Plus / Pro",
  "claude-code": "Claude Pro / Max",
  antigravity: "Gemini / Google AI",
  grok: "Grok / SuperGrok",
  opencode: "OpenCode",
  gemini: "Gemini",
  commandcode: "Command Code",
};

/**
 * OB-67: the subscription a harness runs on, for the chat header's source label. Only the
 * harnesses whose sign-in is one named subscription are here: OpenCode and Command Code can
 * sit on a subscription or an API key, and the client cannot tell which, so they claim
 * neither (Sarel 2026-11-13: "if using a sub, list the sub. If straight API, then the
 * provider.").
 */
export const HARNESS_SUBSCRIPTIONS: Partial<Record<HarnessId, string>> = {
  "claude-code": "Claude sub",
  codex: "ChatGPT sub",
  grok: "SuperGrok sub",
  antigravity: "Antigravity sub",
};

export type CardState =
  | "checking"
  | "unknown"
  | "install"
  | "update"
  | "signIn"
  | "ready"
  | "refused"
  | "comingSoon"
  | "unsupported";

/** The one state a card is in. A parked adapter wins: nothing can be done with it yet. */
export function cardState(h: HarnessView | undefined): CardState {
  if (!h) return "checking";
  if (h.adapter === "coming-soon") return "comingSoon";
  if (h.adapter === "unsupported") return "unsupported";
  if (h.found === "none") return "install";
  if (h.tooOld) return "update";
  if (h.signIn === "refused") return "refused";
  if (h.signIn === "signed-in") return "ready";
  return "signIn";
}

/**
 * Whether a harness should appear in the main Onboarding Step 2 list.
 * Matches Settings -> AI Accounts (`shouldShowHarnessAccount`) and Onboarding Step 3 (`brain.list`):
 * uninstalled, unconfigured placeholder harnesses stay hidden behind "Add a brain", while
 * installed, ready, configured, or active harnesses stay visible.
 */
export function shouldShowOnboardingHarness({
  harness,
  installing = false,
  signingIn = false,
  restarting = false,
  chosen = false,
  revealed = false,
}: {
  harness: HarnessView | undefined;
  installing?: boolean;
  signingIn?: boolean;
  restarting?: boolean;
  chosen?: boolean;
  revealed?: boolean;
}): boolean {
  if (!harness) return true;
  if (harness.adapter !== "ready") return false;
  if (harness.found !== "none") return true;
  if (revealed || installing || signingIn || restarting || chosen) return true;
  if (
    harness.mode === "api-key" ||
    harness.signIn === "signed-in" ||
    harness.signIn === "refused" ||
    harness.account
  ) {
    return true;
  }
  if (harness.accounts && harness.accounts.length > 0) {
    return harness.accounts.some(
      (a) =>
        a.id !== "default" ||
        (a.label !== "" &&
          a.label !== "default" &&
          a.label !== HARNESS_NAMES[harness.id]) ||
        Boolean(a.email) ||
        a.ready ||
        a.refused ||
        a.signIn === "signed-in" ||
        a.signIn === "refused" ||
        a.allowSwarm === true ||
        a.allowSubtaskModels === true ||
        a.allowOtherBrains === true,
    );
  }
  return false;
}

/** DF-54: what an install is doing, shown from the click on. */
export const INSTALL_PROGRESS: Record<
  NonNullable<RuntimeView["progress"]>,
  string
> = {
  waiting: "Waiting…",
  downloading: "Downloading…",
  installing: "Installing…",
  verifying: "Verifying…",
};

/** DF-54: why `runtime.install` itself was refused; the install's own reasons come from the Hub. */
export function installRefused(name: string, code: number | undefined) {
  if (code === ErrorCode.Conflict)
    return `${name} is already being installed. Wait for it to finish.`;
  if (code === ErrorCode.Forbidden)
    return `Only the Hub's owner can install ${name}.`;
  return `Couldn't start installing ${name}. Check your connection and try again.`;
}

/** The Hub refused `runtime.login.start` because another sign-in holds its one slot. */
export const signInRunning = (
  code: number | undefined,
  message: string | undefined,
) => code === ErrorCode.Conflict && /already running/i.test(message ?? "");

/**
 * Why `runtime.login.start` (or adding an account) was refused, in plain words. Only the
 * Hub's known refusals are recognised; anything else gets a fixed line, never its raw text.
 */
export function signInStartError(
  name: string,
  code: number | undefined,
  message: string | undefined,
  add = false,
): string {
  if (add && signInRunning(code, message))
    return "Finish or cancel the sign-in already in progress before adding another account.";
  const m = message ?? "";
  if (code === ErrorCode.Conflict) {
    if (/already running/i.test(m))
      return "Another sign-in is already in progress (in another tab, on another device, or from before a reload). Restart sign-in to stop it and start again here.";
    if (/not installed|not ready for sign-in/i.test(m))
      return `${name} needs to be installed before you can sign in.`;
    if (/harness is off/i.test(m))
      return `${name} is turned off on this Hub. Ask the Hub owner to turn it on.`;
    if (/bubblewrap/i.test(m))
      return `${name} accounts need a process sandbox on the Hub that isn't set up. Ask the Hub owner to install bubblewrap.`;
    if (/no sign-in/i.test(m))
      return `${name} doesn't need a sign-in: its free models work without an account.`;
    if (/not available/i.test(m))
      return `Sign-in for ${name} isn't available on this Hub yet.`;
    if (/at most 5 accounts/i.test(m))
      return `${name} already has 5 accounts. Remove one before adding another.`;
  }
  if (code === ErrorCode.NotFound)
    return "That account wasn't found. Refresh and try again.";
  if (code === ErrorCode.Forbidden)
    return `You can't sign in to that ${name} account.`;
  return `Couldn't start signing in to ${name}. Check your connection and try again.`;
}

/** What a failed Hub call said: its code and message, for `signInStartError`. */
export function rpcFailure(error: unknown): {
  code: number | undefined;
  message: string | undefined;
} {
  const e = error as { code?: unknown; message?: unknown } | null;
  return {
    code: typeof e?.code === "number" ? e.code : undefined,
    message:
      error instanceof Error
        ? error.message
        : typeof e?.message === "string"
          ? e.message
          : undefined,
  };
}

/** Older Hubs omit attemptId. For those, ignore the store snapshot from before the click. */
type SignInState = {
  id: ManagedRuntimeId;
  accountId?: string;
  attemptId?: string | undefined;
  since?: RuntimeLogin | undefined;
  seed?: RuntimeLogin;
  pending?: boolean;
};

const loginKey = (id: string, accountId = "default") =>
  accountId === "default" ? id : `${id}:${accountId}`;

const LIVE = new Set<RuntimeLogin["state"]>(["starting", "waiting"]);
type Logins = Readonly<Record<string, RuntimeLogin>>;

function followedLogin(
  signIn: SignInState | undefined,
  logins: Logins,
): RuntimeLogin | undefined {
  if (!signIn) return undefined;
  const latest = logins[loginKey(signIn.id, signIn.accountId)];
  // While starting, wait for the reply to identify which events belong to this attempt.
  if (
    !signIn.pending &&
    latest &&
    latest !== signIn.since &&
    (!signIn.attemptId || latest.attemptId === signIn.attemptId)
  )
    return latest;
  return (
    signIn.seed ?? {
      runtimeId: signIn.id,
      ...(signIn.accountId ? { accountId: signIn.accountId } : {}),
      state: "starting",
    }
  );
}

function adoptActiveLogin(
  prev: SignInState | undefined,
  active: RuntimeLogin | undefined,
  logins: Logins,
): SignInState | undefined {
  // A scan can retire or replace an adopted view. A local click owns its own response.
  if (prev?.pending) return prev;
  if (
    prev &&
    !prev.seed &&
    (!active?.attemptId || prev.attemptId !== active.attemptId)
  )
    return prev;
  if (!active || !LIVE.has(active.state)) return undefined;
  const accountId = active.accountId ?? "default";
  const stored = logins[loginKey(active.runtimeId, accountId)];
  if (
    active.attemptId &&
    stored?.attemptId === active.attemptId &&
    !LIVE.has(stored.state)
  )
    return prev?.attemptId === active.attemptId ? prev : undefined;
  // A cached "starting" must never replace a scan that already has the link.
  const useStored =
    stored &&
    LIVE.has(stored.state) &&
    (active.state === "starting" ||
      (stored.state === "waiting" &&
        (active.attemptId
          ? !!stored.url || !active.url
          : stored.url === active.url)));
  return {
    id: active.runtimeId,
    accountId,
    attemptId: active.attemptId,
    since: useStored ? undefined : stored,
    seed: active,
  };
}

/** Settings and onboarding follow the same attempt, including events delivered before RPC replies. */
export function useRuntimeSignIn(client: BrainClient) {
  const [signIn, setSignIn] = useState<SignInState>();
  const [code, setCode] = useState("");
  const getLogins = () => client.store.getState().runtimeLogins;
  const logins = useSyncExternalStore(
    client.store.subscribe,
    getLogins,
    getLogins,
  );
  const login = followedLogin(signIn, logins);
  // The store keeps just one event per account. Keep the last matching link if a
  // delayed cancellation for an older attempt overwrites that entry.
  useEffect(() => {
    if (!login?.attemptId || login.state !== "waiting") return;
    setSignIn((prev) =>
      prev && prev.attemptId === login.attemptId && prev.seed !== login
        ? { ...prev, seed: login }
        : prev,
    );
  }, [login]);
  const adopt = useCallback(
    (active: RuntimeLogin | undefined) => {
      setSignIn((prev) =>
        adoptActiveLogin(prev, active, client.store.getState().runtimeLogins),
      );
    },
    [client],
  );

  // Never carry a pasted code across attempts, including a replacement discovered on scan.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the followed attempt changes
  useEffect(
    () => setCode(""),
    [signIn?.id, signIn?.accountId, signIn?.attemptId],
  );

  const beginSignIn = async (
    id: ManagedRuntimeId,
    accountId: string | undefined,
    replace: boolean,
    add = false,
  ) => {
    if (add) {
      const r = await client.request("runtime.account.add", { runtimeId: id });
      setSignIn({ id, accountId: r.accountId });
      return;
    }
    const key = loginKey(id, accountId);
    const pending: SignInState = {
      id,
      ...(accountId !== undefined ? { accountId } : {}),
      since: getLogins()[key],
      pending: true,
    };
    setSignIn(pending);
    try {
      const { attemptId } = await client.request("runtime.login.start", {
        runtimeId: id,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(replace ? { replace: true } : {}),
      });
      const latest = getLogins()[key];
      // Only a legacy restart lacks the id needed to distinguish the old cancellation.
      const since =
        !attemptId && replace && latest?.state === "cancelled"
          ? latest
          : pending.since;
      setSignIn((prev) =>
        prev === pending
          ? { ...pending, pending: false, attemptId, since }
          : prev,
      );
    } catch (e) {
      setSignIn((prev) => (prev === pending ? undefined : prev));
      throw e;
    }
  };
  return { signIn, setSignIn, login, code, setCode, adopt, beginSignIn };
}

/**
 * DF-55: how long the cards wait for `runtime.scan` before they say it failed, whatever the
 * client's own request timeout is. The Hub's `--version` checks time out after 5 s each.
 */
export const SCAN_TIMEOUT_MS = 20_000;
export const SCAN_FAILED = "Couldn't check for brains on this Hub.";

/** Only managed harness ids can be installed or signed in; the rest are only reported. */
const managed = (id: HarnessId): id is ManagedRuntimeId =>
  id === "claude-code" ||
  id === "codex" ||
  id === "grok" ||
  id === "antigravity" ||
  id === "opencode" ||
  id === "commandcode";
/**
 * OB-11: Grok is found on the machine and updates itself; the Hub installs only these
 * (OB-99: agy from Google's manifest, SHA-512-checked, its own auto-update off).
 */
const installable = (id: HarnessId) =>
  id === "claude-code" ||
  id === "codex" ||
  id === "antigravity" ||
  id === "grok" ||
  id === "opencode";

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm disabled:opacity-60";
const ENDED = new Set<RuntimeLogin["state"]>([
  "signed-in",
  "refused",
  "failed",
  "cancelled",
  "timed-out",
]);

export function BrainCards({
  client,
  api,
  totp,
  chosen,
  onChoose,
  rescan,
}: {
  client: BrainClient;
  api: AuthApi;
  totp: boolean;
  /** OB-89: the brain setup picked for the starter bots, if it is one of these harnesses. */
  chosen?: BotBrain | undefined;
  /** OB-89: "Use for my bots". Only setup's own choice: nothing is saved on the Hub. */
  onChoose?: (brain: HarnessBrain) => void;
  /** DF-54: bumped when setup finished an install, so the cards re-scan. */
  rescan?: number;
}) {
  const [harnesses, setHarnesses] = useState<HarnessView[]>();
  const chosenRuntime =
    chosen?.kind === "harness" ? chosen.runtimeId : undefined;
  const chosenAccount =
    chosen?.kind === "harness" ? chosen.accountId : undefined;
  const choose = (runtimeId: ManagedRuntimeId, accountId: string) =>
    onChoose?.({ kind: "harness", runtimeId, accountId });
  const [hidden, setHidden] = useState(false);
  // DF-55: the last scan failed or ran out of time, so no card may stay "Checking…".
  const [scanFailed, setScanFailed] = useState(false);
  // Only the latest scan may answer: one that timed out or was re-tried is dropped.
  const scanSeq = useRef(0);
  const scanTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [installing, setInstalling] = useState<ManagedRuntimeId>();
  // Polled only once the Hub has the install: before that, `runtime.list` shows none.
  const [following, setFollowing] = useState(false);
  const [progress, setProgress] = useState<RuntimeView["progress"]>();
  const { signIn, setSignIn, login, code, setCode, adopt, beginSignIn } =
    useRuntimeSignIn(client);
  // A start the Hub refused because another sign-in runs: the one "Restart sign-in" retries.
  const [restart, setRestart] = useState<{
    id: ManagedRuntimeId;
    accountId?: string;
  }>();
  const [pending, setPending] = useState<() => Promise<void>>();
  const [adding, setAdding] = useState(false);
  const [revealed, setRevealed] = useState<ReadonlySet<HarnessId>>(
    () => new Set(),
  );

  /**
   * Runs one Hub call; a stale session asks to re-confirm, then retries it. A `failed`
   * function words every refusal itself (undefined: it showed it); otherwise a Forbidden
   * means a non-owner and hides the cards.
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
    } catch (error) {
      const { code: rpc, message: said } = rpcFailure(error);
      if (rpc === ErrorCode.ReauthRequired)
        setPending(() => () => call(fn, failed));
      else if (typeof failed === "function") setMessage(failed(rpc, said));
      // Harness cards are the owner's: anyone else sees none (DF-50).
      else if (rpc === ErrorCode.Forbidden) setHidden(true);
      else setMessage(failed);
    } finally {
      setBusy(false);
    }
  };
  const refresh = async () => {
    const r = await client.request("runtime.scan", { fresh: true });
    setHarnesses(r.harnesses);
    adopt(r.activeLogin);
  };
  /**
   * DF-55: the scan only reads, so it never waits on the "Confirm it's you" prompt: any
   * failure, a refused step-up included, or no answer within `SCAN_TIMEOUT_MS`, ends the
   * checking state and offers Check again. Forbidden still means a non-owner (DF-50).
   */
  const scan = async (fresh = false) => {
    const seq = ++scanSeq.current;
    setBusy(true);
    setMessage(undefined);
    setScanFailed(false);
    clearTimeout(scanTimer.current);
    try {
      const r = await Promise.race([
        client.request("runtime.scan", { fresh }),
        new Promise<never>((_, reject) => {
          scanTimer.current = setTimeout(
            () => reject(new Error("scan timed out")),
            SCAN_TIMEOUT_MS,
          );
        }),
      ]);
      if (seq !== scanSeq.current) return;
      setHarnesses(r.harnesses);
      adopt(r.activeLogin);
    } catch (error) {
      if (seq !== scanSeq.current) return;
      if ((error as { code?: number } | null)?.code === ErrorCode.Forbidden)
        setHidden(true);
      else {
        setScanFailed(true);
        setMessage(SCAN_FAILED);
      }
    } finally {
      if (seq === scanSeq.current) {
        clearTimeout(scanTimer.current);
        setBusy(false);
      }
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: scan once per client, on page open
  useEffect(() => {
    void scan(false);
    // A closed page drops the scan's answer and its time bound.
    return () => {
      scanSeq.current++;
      clearTimeout(scanTimer.current);
    };
  }, [client]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new `rescan` re-scans
  useEffect(() => {
    // Keeps any message: the reason an install failed outlives the re-scan (DF-54).
    if (rescan) void refresh().catch(() => {});
  }, [rescan]);

  /** Words a refused start; one refused for a running sign-in offers "Restart sign-in". */
  const startFailed =
    (id: ManagedRuntimeId, accountId: string | undefined) =>
    (code: number | undefined, said: string | undefined) => {
      if (signInRunning(code, said))
        setRestart({ id, ...(accountId !== undefined ? { accountId } : {}) });
      return signInStartError(HARNESS_NAMES[id], code, said);
    };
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
      add
        ? (code, said) => {
            if (signInRunning(code, said)) void refresh().catch(() => {});
            return signInStartError(HARNESS_NAMES[id], code, said, add);
          }
        : startFailed(id, accountId),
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

  const autoPickRef = useRef<
    { id: ManagedRuntimeId; accountId: string } | undefined
  >(undefined);

  // DF-33: an install reports progress through `runtime.list`; re-scan once it settles.
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows one install at a time
  useEffect(() => {
    if (!installing || !following) return;
    let active = true;
    const finishedId = installing;
    const timer = setInterval(() => {
      void client.request("runtime.list", {}).then(
        (r) => {
          if (!active) return;
          const row = r.runtimes.find((x) => x.id === finishedId);
          if (row?.progress) {
            setProgress(row.progress);
            return;
          }
          setInstalling(undefined);
          setFollowing(false);
          setProgress(undefined);
          const error = row?.error;
          if (!error) {
            if (finishedId === "opencode")
              autoPickRef.current = { id: "opencode", accountId: "default" };
            void scan(true);
            return;
          }
          // DF-54: `scan` clears the message first, so the reason went with it. Re-scan
          // without it, then show the reason, which stays until the next action.
          void refresh()
            .catch(() => {})
            .finally(() => setMessage(error));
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

  // DF-48: the CLI exited, so the Hub has re-scanned; this page does too.
  const ended = login && ENDED.has(login.state) ? login.state : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per finished sign-in
  useEffect(() => {
    if (!ended) return;
    if (ended === "signed-in" && signIn) {
      autoPickRef.current = {
        id: signIn.id,
        accountId: signIn.accountId ?? "default",
      };
    }
    setSignIn(undefined);
    setCode("");
    // After the scan starts: it clears the last message first.
    void scan(true);
    if (ended === "failed" || ended === "timed-out")
      setMessage("Sign-in didn't finish. Try again.");
    // The Hub already signed a refused account out again (DF-48), so the card can't say it.
    if (ended === "refused")
      setMessage("That account can't be used here. Sign in with another one.");
  }, [ended]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: auto-picks newly ready harness once scan updates
  useEffect(() => {
    const pendingPick = autoPickRef.current;
    if (!pendingPick || !harnesses || !onChoose) return;
    const h = harnesses.find((x) => x.id === pendingPick.id);
    if (!h) return;
    const acc = h.accounts?.find((a) => a.id === pendingPick.accountId);
    const isReady = acc ? acc.ready && !acc.refused : cardState(h) === "ready";
    if (isReady) {
      autoPickRef.current = undefined;
      choose(pendingPick.id, pendingPick.accountId);
    }
  }, [harnesses]);

  if (hidden) return null;

  const visibleIds = HarnessIds.options.filter((id) => {
    const h = harnesses?.find((x) => x.id === id);
    return !(harnesses && h?.adapter !== "ready");
  });

  const shownIds = harnesses
    ? visibleIds.filter((id) =>
        shouldShowOnboardingHarness({
          harness: harnesses.find((x) => x.id === id),
          installing: installing === id,
          signingIn: signIn?.id === id,
          restarting: restart?.id === id,
          chosen: chosenRuntime === id,
          revealed: revealed.has(id),
        }),
      )
    : visibleIds;
  const hiddenIds = harnesses
    ? visibleIds.filter((id) => !shownIds.includes(id))
    : [];

  const isHarnessReady = (id: HarnessId): boolean => {
    if (!harnesses) return false;
    const h = harnesses.find((x) => x.id === id);
    if (!h) return false;
    if (h.accounts && h.accounts.length > 0) {
      return h.accounts.some((a) => a.ready && !a.refused);
    }
    return cardState(h) === "ready";
  };

  const readyIds = harnesses ? shownIds.filter(isHarnessReady) : [];
  const otherIds = harnesses
    ? shownIds.filter((id) => !isHarnessReady(id))
    : visibleIds;

  const renderCard = (id: HarnessId) => {
    const h = harnesses?.find((x) => x.id === id);
    const state: CardState = harnesses
      ? cardState(h)
      : scanFailed
        ? "unknown"
        : "checking";
    const name = HARNESS_NAMES[id];
    const consumerLabel = HARNESS_CONSUMER_LABELS[id];
    const heading = `brain-${id}`;
    const isReadyCard = isHarnessReady(id);
    return (
      <li
        key={id}
        aria-labelledby={heading}
        className={`min-w-0 rounded-card border p-3 text-sm ${
          isReadyCard ? "border-accent/40 bg-accent/5" : "border-border"
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-3">
            <BrainLogo mark={harnessMark(id)} />
            <div className="min-w-0">
              <h3 id={heading} className="font-semibold">
                {name}
              </h3>
              {consumerLabel && consumerLabel !== name ? (
                <p className="text-xs text-muted">{consumerLabel}</p>
              ) : null}
              {h && h.found !== "none" ? (
                <p className="text-xs text-muted">
                  {h.found === "managed"
                    ? "Installed by BokyBot"
                    : "On this machine"}
                  {h.version ? ` · ${h.version}` : ""}
                </p>
              ) : null}
            </div>
          </div>
        </div>
        <p className="mt-1">
          <StateText state={state} harness={h} />
        </p>
        {id === "antigravity" ? (
          <p className="mt-1 text-xs text-muted">
            Works for direct chat; doesn&apos;t support background routines or
            delegation to other bots yet.
          </p>
        ) : null}
        {!h?.accounts &&
        id === chosenRuntime &&
        chosenAccount === "default" &&
        state === "ready" ? (
          <p className="mt-1 font-medium">✓ Selected for your assistant</p>
        ) : null}
        {state === "install" && !installable(id) && id === "commandcode" ? (
          <CommandCodeInstallHint />
        ) : null}
        {(state === "install" || state === "update") && installable(id) ? (
          installing === id ? (
            <p role="status" aria-live="polite" className="mt-2">
              {INSTALL_PROGRESS[progress ?? "waiting"]}
            </p>
          ) : (
            <button
              type="button"
              className={`${button} mt-2`}
              aria-describedby={heading}
              disabled={busy || !!installing || !!pending}
              onClick={() => install(id)}
            >
              {state === "install" ? "Install" : "Update"}
            </button>
          )
        ) : null}
        {!h?.accounts && state === "signIn" && managed(id) ? (
          signIn?.id === id && login ? (
            <SignInPanel
              name={name}
              login={login}
              code={code}
              busy={busy}
              onCode={setCode}
              onSubmit={() =>
                void call(
                  async () => {
                    await client.request("runtime.login.submit", {
                      runtimeId: id,
                      code: code.trim(),
                    });
                    setCode("");
                  },
                  id === "commandcode"
                    ? "Couldn't send the API key. Try again."
                    : "Couldn't send the code. Try again.",
                )
              }
              onCancel={() =>
                void call(async () => {
                  await client.request("runtime.login.cancel", {
                    runtimeId: id,
                  });
                  setSignIn(undefined);
                }, "Couldn't cancel the sign-in.")
              }
            />
          ) : (
            <button
              type="button"
              className={`${button} mt-2`}
              aria-describedby={heading}
              disabled={busy || !!signIn || !!pending}
              onClick={() =>
                void call(
                  () => beginSignIn(id, undefined, false),
                  startFailed(id, undefined),
                )
              }
            >
              Sign in
            </button>
          )
        ) : null}
        {!h?.accounts &&
        onChoose &&
        state === "ready" &&
        managed(id) &&
        !(id === chosenRuntime && chosenAccount === "default") ? (
          <button
            type="button"
            className="mt-2 min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60"
            aria-describedby={heading}
            disabled={busy || !!pending}
            // The harness's first account; the Hub checks it again when the bots are made.
            onClick={() => choose(id, "default")}
          >
            Use for my bots
          </button>
        ) : null}
        {!h?.accounts &&
        state === "refused" &&
        managed(id) &&
        id !== "opencode" ? (
          <button
            type="button"
            className={`${button} mt-2`}
            aria-describedby={heading}
            disabled={busy || !!pending}
            onClick={() =>
              void call(async () => {
                await client.request("runtime.login.signOut", {
                  runtimeId: id,
                });
                await refresh();
              }, `Couldn't sign ${name} out.`)
            }
          >
            Sign out
          </button>
        ) : null}
        {h?.accounts && managed(id) && h.found !== "none" && !h.tooOld ? (
          <AccountRows
            client={client}
            runtimeId={id}
            accounts={h.accounts}
            selected={id === chosenRuntime ? chosenAccount : undefined}
            {...(onChoose
              ? { choose: (accountId: string) => choose(id, accountId) }
              : {})}
            busy={busy || !!pending}
            signingIn={!!signIn}
            login={signIn?.id === id ? login : undefined}
            loginAccount={
              signIn?.id === id ? (signIn.accountId ?? "default") : undefined
            }
            code={code}
            onCode={setCode}
            call={call}
            refresh={refresh}
            start={(accountId, add) => startAccount(id, accountId, add)}
            end={() => setSignIn(undefined)}
          />
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {readyIds.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-accent">
            Ready to use
          </h3>
          <ul aria-label="Ready to use" className="flex min-w-0 flex-col gap-3">
            {readyIds.map(renderCard)}
          </ul>
        </div>
      ) : null}
      {otherIds.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          {readyIds.length > 0 ? (
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Connect another AI
            </h3>
          ) : null}
          <ul aria-label="Brains" className="flex min-w-0 flex-col gap-3">
            {otherIds.map(renderCard)}
          </ul>
        </div>
      ) : null}
      {hiddenIds.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          {readyIds.length === 0 && otherIds.length === 0 ? (
            <p className="text-sm text-muted">
              No installed AI tools found on this Hub yet. Install one below or
              use an API key.
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={button}
              aria-expanded={adding}
              onClick={() => setAdding((open) => !open)}
            >
              Add a brain
            </button>
          </div>
          {adding ? (
            <fieldset
              aria-label="Add a brain"
              className="flex min-w-0 flex-wrap gap-2 rounded-card border border-border p-3"
            >
              {hiddenIds.map((id) => {
                const mark = harnessMark(id);
                return (
                  <button
                    key={`add-${id}`}
                    type="button"
                    className={`${button} inline-flex items-center gap-2`}
                    onClick={() => {
                      setRevealed((prev) => new Set(prev).add(id));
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
            </fieldset>
          ) : null}
        </div>
      ) : null}
      {message ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="min-w-0 text-sm text-danger">
            {message}
          </p>
          {restart && !signIn ? (
            <button
              type="button"
              className={button}
              disabled={busy || !!pending}
              onClick={() => {
                const { id, accountId } = restart;
                if (accountId === undefined)
                  void call(
                    () => beginSignIn(id, undefined, true),
                    startFailed(id, undefined),
                  );
                else startAccount(id, accountId, false, true);
              }}
            >
              Restart sign-in
            </button>
          ) : null}
          {scanFailed ? (
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => void scan(true)}
            >
              Check again
            </button>
          ) : null}
        </div>
      ) : null}
      {pending ? (
        <Reauth
          api={api}
          totp={totp}
          reason="Connecting a brain needs a recent sign-in."
          onDone={async (ok) => {
            const retry = pending;
            setPending(undefined);
            if (ok) await retry();
          }}
        />
      ) : null}
    </div>
  );
}

function StateText({
  state,
  harness,
}: {
  state: CardState;
  harness: HarnessView | undefined;
}) {
  switch (state) {
    case "checking":
      return "Checking…";
    case "unknown":
      return "Couldn't check";
    case "install":
      return "Not installed";
    case "update":
      return `Version ${harness?.version ?? "unknown"} is too old`;
    case "signIn":
      return "Installed, not signed in";
    case "ready":
      return harness?.mode === "api-key"
        ? "Ready · API key"
        : `Ready · Subscription${harness?.account ? ` (${harness.account})` : ""}`;
    case "refused":
      return `This account can't be used here${harness?.account ? ` (${harness.account})` : ""}`;
    case "comingSoon":
      return "Coming soon";
    case "unsupported":
      return "Not supported yet";
  }
}

export function CommandCodeInstallHint() {
  const [copied, setCopied] = useState(false);
  const cmd = "npm install -g command-code";
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-card border border-border bg-bg p-2 text-xs">
      <code className="break-all font-mono">{cmd}</code>
      <button
        type="button"
        className="rounded-card border border-border px-2 py-1 text-xs"
        onClick={() => {
          void navigator.clipboard?.writeText(cmd);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** DF-48's relayed login: the CLI's own link, its device code, and a box for the pasted code. */
export function SignInPanel({
  name,
  login,
  code,
  busy,
  onCode,
  onSubmit,
  onCancel,
}: {
  name: string;
  login: RuntimeLogin;
  code: string;
  busy: boolean;
  onCode: (code: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const link = login.url ? httpsLink(login.url) : undefined;
  const isCommandCode = login.runtimeId === "commandcode";
  const panelRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<"yes" | "no">();
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    panelRef.current?.scrollIntoView?.({ block: "nearest" });
    return () => clearTimeout(copiedTimer.current);
  }, []);
  /** The link, for the browser profile the owner wants (or a phone's other browser). */
  const copy = async () => {
    if (!link) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setCopied(ok ? "yes" : "no");
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(undefined), 1500);
  };
  return (
    <div ref={panelRef} className="mt-2 flex min-w-0 flex-col gap-2">
      {!link && !login.deviceCode ? (
        <p role="status">Starting {name} sign-in…</p>
      ) : null}
      {link ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <a
            href={link}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex min-h-11 min-w-0 items-center break-all rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg"
          >
            {isCommandCode
              ? "Open Command Code sign-in"
              : `Open the ${name} sign-in page`}
          </a>
          <button type="button" className={button} onClick={() => void copy()}>
            {copied === "yes" ? "Copied" : "Copy link"}
          </button>
          {copied === "no" ? (
            <span role="status" className="min-w-0 text-xs text-muted">
              Couldn&apos;t copy: press and hold the link to copy it.
            </span>
          ) : null}
        </div>
      ) : null}
      {link && login.paste && !isCommandCode ? (
        <p className="text-xs text-muted">
          Open the link (or copy it into the browser profile you want), sign in,
          and paste the code below.
        </p>
      ) : null}
      {isCommandCode && link ? (
        <p className="text-xs text-muted">
          Sign in and click Authorize. If your browser shows the Manual
          Authentication page, copy the key and paste it below (local browsers
          finish automatically).
        </p>
      ) : null}
      {login.deviceCode ? (
        <p className="break-words">
          Enter this code on that page:{" "}
          <code className="font-mono font-semibold">{login.deviceCode}</code>
        </p>
      ) : null}
      {login.error ? (
        <p role="alert" className="text-sm text-danger">
          {login.error}
        </p>
      ) : null}
      {login.paste ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (code.trim()) onSubmit();
          }}
        >
          <label className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
            {isCommandCode
              ? "Paste your Command Code key"
              : "Paste the code the page shows"}
            <input
              type={isCommandCode ? "password" : "text"}
              className="min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm"
              autoComplete="off"
              spellCheck={false}
              maxLength={1024}
              {...(isCommandCode
                ? { placeholder: "Paste the key shown after authorizing" }
                : {})}
              value={code}
              disabled={busy}
              onChange={(e) => onCode(e.currentTarget.value)}
            />
          </label>
          <button
            type="submit"
            className={button}
            disabled={busy || !code.trim()}
          >
            {isCommandCode ? "Submit key" : "Submit code"}
          </button>
        </form>
      ) : null}
      <button
        type="button"
        className={`${button} self-start`}
        disabled={busy}
        onClick={onCancel}
      >
        Cancel sign-in
      </button>
    </div>
  );
}

/** DF-58: minimal controls in the existing onboarding cards (OB-79 keeps this taller shape). */
function AccountRows({
  client,
  runtimeId,
  accounts,
  selected,
  busy,
  signingIn,
  login,
  loginAccount,
  code,
  onCode,
  call,
  refresh,
  start,
  end,
  harness,
  choose,
}: {
  client: BrainClient;
  runtimeId: ManagedRuntimeId;
  accounts: RuntimeAccountView[];
  selected: string | undefined;
  busy: boolean;
  signingIn: boolean;
  login: RuntimeLogin | undefined;
  loginAccount: string | undefined;
  code: string;
  onCode(code: string): void;
  call(fn: () => Promise<void>, failed: string): Promise<void>;
  refresh(): Promise<void>;
  start(accountId: string, add: boolean): void;
  end(): void;
  harness?: HarnessView;
  /** OB-89: setup's "Use for my bots" for one account; absent, no such button. */
  choose?: (accountId: string) => void;
}) {
  const canLogin = !harness || (harness.found !== "none" && !harness.tooOld);
  // A harness with no account rows yet shows one stand-in row: nothing to rename on the Hub.
  const stored = !harness || !!harness.accounts;
  const name = HARNESS_NAMES[runtimeId];

  return (
    <div className="mt-3 flex min-w-0 flex-col gap-2">
      <ul
        aria-label={`${name} accounts`}
        className="flex min-w-0 flex-col gap-2"
      >
        {accounts.map((a) => (
          <li
            key={a.id}
            className="min-w-0 rounded-card border border-border p-2"
          >
            <p className="break-words font-medium">{a.label}</p>
            {a.email && a.email !== a.label ? (
              <p className="break-words text-muted">{a.email}</p>
            ) : null}
            <p>
              {harness?.found === "none"
                ? "Not installed"
                : harness?.tooOld
                  ? "Error · Version too old; update the harness"
                  : a.refused
                    ? "Refused · This account can't be used here"
                    : a.ready
                      ? "Ready"
                      : a.signIn === "signed-out"
                        ? "Signed out"
                        : `Error · ${a.reason ?? "Could not check sign-in"}`}
            </p>
            {selected === a.id && a.ready ? <p>✓ Your bots' brain</p> : null}
            <AccountActions
              client={client}
              runtimeId={runtimeId}
              account={a}
              selected={selected}
              busy={busy}
              signingIn={signingIn}
              login={loginAccount === a.id ? login : undefined}
              code={code}
              onCode={onCode}
              call={call}
              refresh={refresh}
              start={start}
              end={end}
              canLogin={canLogin}
              stored={stored}
              {...(choose ? { choose } : {})}
            />
          </li>
        ))}
      </ul>
      {!["antigravity", "opencode"].includes(runtimeId) ? (
        <button
          type="button"
          className={`${button} self-start`}
          disabled={busy || signingIn || accounts.length >= 5}
          onClick={() => start("", true)}
        >
          Add account
        </button>
      ) : null}
    </div>
  );
}

/**
 * DF-58's per-account controls. OB-76: they live in the account's expanded panel, but are the
 * same requests as before. The rename, sign-in and removal states are the account's own, so a
 * re-read that keeps the row's key never loses the one the owner is using.
 */
function AccountActions({
  client,
  runtimeId,
  account: a,
  selected,
  busy,
  signingIn,
  login,
  code,
  onCode,
  call,
  refresh,
  start,
  end,
  canLogin,
  stored,
  choose,
}: {
  client: BrainClient;
  runtimeId: ManagedRuntimeId;
  account: RuntimeAccountView;
  selected: string | undefined;
  busy: boolean;
  signingIn: boolean;
  login: RuntimeLogin | undefined;
  code: string;
  onCode(code: string): void;
  call(fn: () => Promise<void>, failed: string): Promise<void>;
  refresh(): Promise<void>;
  start(accountId: string, add: boolean): void;
  end(): void;
  canLogin: boolean;
  stored: boolean;
  choose?: ((accountId: string) => void) | undefined;
}) {
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(a.label);
  const [removal, setRemoval] = useState<{
    bots: { id: BotId; name: string }[];
  }>();
  const cls = button;
  const action = (fn: () => Promise<unknown>, message: string) =>
    void call(async () => {
      await fn();
      await refresh();
    }, message);
  return (
    <>
      <div className="mt-2 flex flex-wrap gap-2">
        {choose && a.ready && !a.refused && canLogin && selected !== a.id ? (
          <button
            type="button"
            className={cls}
            disabled={busy}
            onClick={() => choose(a.id)}
          >
            Use for my bots
          </button>
        ) : null}
        {canLogin && !a.ready && !a.refused && login === undefined ? (
          <button
            type="button"
            className={cls}
            disabled={busy || signingIn}
            onClick={() => start(a.id, false)}
          >
            Sign in
          </button>
        ) : null}
        {runtimeId !== "opencode" && (a.signIn === "signed-in" || a.refused) ? (
          <button
            type="button"
            className={cls}
            disabled={busy || signingIn}
            onClick={() =>
              action(
                () =>
                  client.request("runtime.login.signOut", {
                    runtimeId,
                    accountId: a.id,
                  }),
                "Couldn't sign the account out.",
              )
            }
          >
            Sign out
          </button>
        ) : null}
        {stored ? (
          <button
            type="button"
            className={cls}
            disabled={busy}
            onClick={() => {
              setLabel(a.label);
              setRenaming(true);
            }}
          >
            Rename
          </button>
        ) : null}
        {a.id !== "default" ? (
          <button
            type="button"
            className={cls}
            disabled={busy || signingIn}
            onClick={() =>
              void call(async () => {
                const r = await client.request("runtime.account.remove", {
                  runtimeId,
                  accountId: a.id,
                });
                setRemoval({ bots: r.bots });
              }, "Couldn't preview account removal.")
            }
          >
            Remove
          </button>
        ) : null}
      </div>
      {renaming ? (
        <form
          className="mt-2 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            action(async () => {
              await client.request("runtime.account.rename", {
                runtimeId,
                accountId: a.id,
                label,
              });
              setRenaming(false);
            }, "Couldn't rename the account.");
          }}
        >
          <label>
            Account label
            <input
              className="min-h-11 w-full rounded-card border border-border bg-bg px-3"
              value={label}
              maxLength={128}
              onChange={(e) => setLabel(e.currentTarget.value)}
            />
          </label>
          <button type="submit" className={cls} disabled={busy}>
            Save label
          </button>
          <button
            type="button"
            className={cls}
            onClick={() => setRenaming(false)}
          >
            Cancel rename
          </button>
        </form>
      ) : null}
      {login ? (
        <SignInPanel
          name={HARNESS_NAMES[runtimeId]}
          login={login}
          code={code}
          busy={busy}
          onCode={onCode}
          onSubmit={() =>
            void call(
              async () => {
                await client.request("runtime.login.submit", {
                  runtimeId,
                  accountId: a.id,
                  code: code.trim(),
                });
                onCode("");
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
                accountId: a.id,
              });
              end();
            }, "Couldn't cancel sign-in.")
          }
        />
      ) : null}
      {removal ? (
        <div role="dialog" aria-label="Remove account" className="mt-2">
          <p>
            Remove {a.label}? These bots will move to {HARNESS_NAMES[runtimeId]}
            's first account, or need a new brain if it can't be used:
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
          <button
            type="button"
            className={cls}
            disabled={busy}
            onClick={() =>
              action(async () => {
                await client.request("runtime.account.remove", {
                  runtimeId,
                  accountId: a.id,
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
            className={cls}
            onClick={() => setRemoval(undefined)}
          >
            Keep account
          </button>
        </div>
      ) : null}
    </>
  );
}
