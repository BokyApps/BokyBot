/**
 * U-10/W-02/W-04: the owner's first-run wizard for passkeys, a brain and starter bots.
 * The admin account is made before it opens
 * (`AuthScreen`, W-01), so the indicator shows it complete.
 *
 * It takes the whole page while it is open: there are no tabs to switch to in the middle of
 * setup. The brain step (DF-50) requires a chosen ready brain, or a tested provider and one of
 * its models; OB-89: that choice is the starter bots' own brain, never a Hub default.
 * A skipped passkey leaves password sign-in as it was.
 *
 * What it shows comes from the Hub and is text, never HTML: provider and sign-in names, device
 * names, bot names.
 *
 * Secrets: a pasted key lives in the add-a-key form's state (`onboarding.ts`'s reducer) only
 * until `provider.add` settles, whatever the answer. It is never written to storage, the URL, or
 * a message. Messages come from fixed text.
 *
 * The rules (what opens, what a link may be, what a refusal says, when the key goes) live in
 * `onboarding.ts` and are tested there. The components here wire them to the page.
 */
import type { HubClient } from "@bokybot/client";
import type {
  Bot,
  BotBrain,
  ConversationId,
  Device,
  ModelFilter,
  ModelRef,
  ProviderPreset,
  ProviderView,
} from "@bokybot/protocol";
import {
  ErrorCode,
  enabledModels,
  LIMITS,
  modelEnabled,
} from "@bokybot/protocol";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { BrainCards } from "../brains/BrainCards";
import { apiModelOf } from "../brains/BrainPicker";
import { ModelPicker } from "../brains/ModelPicker";
import { ProviderModels } from "../brains/ProviderModels";
import { useDesktopBridge } from "../desktop/desktop-bridge.ts";
import { Reauth } from "../settings/AccountPanel";
import { type AuthApi, authError } from "../settings/auth-api";
import { BokyLogo } from "../shared/BokyLogo.tsx";
import {
  addParams,
  addProblem,
  codeOf,
  DEFAULT_KEY_PRESET,
  defaultBots,
  firstStep,
  httpsLink,
  initialKeyForm,
  KEY_PRESETS,
  keyFormReducer,
  needsReauth,
  nextStep,
  pollDelay,
  primaryBot,
  refusalText,
  SETUP_WAIT_MS,
  type Step,
  signInOutcome,
  stoppedText,
  testWithRetry,
  turnedOff,
} from "./onboarding";
import { StarterBotsStep } from "./StarterBotsStep";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted disabled:opacity-60";
const primary =
  "min-h-11 w-full rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60 sm:w-auto";
const secondary =
  "min-h-11 w-full rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60 sm:w-auto";

/** What the wizard calls on the Hub, and nothing else. */
export type WizardClient = Pick<
  HubClient,
  | "providerList"
  | "providerAdd"
  | "providerTest"
  | "providerRemove"
  | "providerUpdate"
  | "providerSubscriptions"
  | "providerSignIn"
  | "providerSignInPoll"
  | "botList"
  | "botUpdate"
  | "botStartersCreate"
  // DF-50: the harness cards (`runtime.*` and the sign-in events in the store).
  | "request"
  | "store"
>;

type Subscription = Awaited<
  ReturnType<WizardClient["providerSubscriptions"]>
>["subscriptions"][number];

export interface OnboardingWizardProps {
  client: WizardClient;
  api: AuthApi;
  /** Whether the owner has an authenticator app: the re-confirm prompt asks for its code. */
  totp: boolean;
  /** Setup context retained for the first-run gate. */
  origin: string;
  live?: boolean;
  devices?: readonly Device[];
  /** Where the wizard starts. After a claim it is the passkey. */
  start?: Step;
  /**
   * Providers already on the Hub, before the brain step has asked. A list only an effect can
   * produce can be neither rendered to static HTML nor asserted against, which is why the
   * panels take their own initial state the same way (U-37 proof).
   */
  initialProviders?: readonly ProviderView[];
  /** Called when setup finishes. A conversation id opens that chat. */
  onFinish: (conversationId?: ConversationId, botId?: Bot["id"]) => void;
}

const ONBOARDING_BRAIN_KEY = "boky.onboarding.brain";

function readSavedBrain(): BotBrain | undefined {
  try {
    if (typeof sessionStorage === "undefined") return undefined;
    const raw = sessionStorage.getItem(ONBOARDING_BRAIN_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "kind" in parsed &&
      (parsed.kind === "harness" || parsed.kind === "api")
    ) {
      return parsed as BotBrain;
    }
  } catch {
    // Ignore storage errors or stale payloads.
  }
  return undefined;
}

function writeSavedBrain(brain: BotBrain | undefined) {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (brain)
      sessionStorage.setItem(ONBOARDING_BRAIN_KEY, JSON.stringify(brain));
    else sessionStorage.removeItem(ONBOARDING_BRAIN_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function OnboardingWizard({
  client,
  api,
  totp,
  start = "passkey",
  initialProviders,
  onFinish,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<Step>(start);
  const [brain, setBrain] = useState<BotBrain | undefined>(() =>
    readSavedBrain(),
  );
  const stepContainerRef = useRef<HTMLDivElement>(null);
  const advance = () => setStep(nextStep(step));
  useEffect(() => {
    if (!step) return;
    try {
      window.scrollTo?.({ top: 0, behavior: "instant" as ScrollBehavior });
    } catch {
      window.scrollTo?.(0, 0);
    }
    stepContainerRef.current?.scrollTo?.({ top: 0 });
    const heading = stepContainerRef.current?.querySelector<HTMLElement>("h2");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus?.({ preventScroll: true });
    }
  }, [step]);
  return (
    <WizardPage step={step} contentRef={stepContainerRef}>
      {step === "passkey" ? (
        <PasskeyStep api={api} totp={totp} onNext={advance} />
      ) : null}
      {step === "brain" ? (
        <BrainStep
          client={client}
          api={api}
          totp={totp}
          initialProviders={initialProviders}
          initialBrain={brain}
          onBack={api.passkeysAvailable ? () => setStep("passkey") : undefined}
          onNext={(chosen) => {
            writeSavedBrain(chosen);
            setBrain(chosen);
            advance();
          }}
        />
      ) : null}
      {step === "bots" ? (
        <StarterBotsStep
          client={client}
          api={api}
          totp={totp}
          {...(brain ? { brain } : {})}
          onBack={() => setStep("brain")}
          onNext={(botId) => {
            writeSavedBrain(undefined);
            onFinish(undefined, botId);
          }}
        />
      ) : null}
    </WizardPage>
  );
}

/** The page every step sits on: the heading, where the person is, and the step's own content. */
export function WizardPage({
  step,
  footer = null,
  contentRef,
  children,
}: {
  step: Step;
  footer?: ReactNode;
  contentRef?: React.RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const desktop = useDesktopBridge();
  // W-07: the passkey comes after the admin account is made, so it is named, not counted as
  // step 1 as if the account were still to do.
  return (
    <Frame wide={step === "bots"}>
      {desktop ? (
        <div className="mb-3 flex items-center">
          <button
            type="button"
            className="inline-flex min-h-10 items-center gap-1.5 rounded-card border border-border bg-bg px-3 py-1.5 text-sm font-medium text-fg hover:bg-surface"
            aria-label="Back to Hub selection"
            onClick={() => {
              desktop.trigger("desktop.openHubManager");
            }}
          >
            <svg
              viewBox="0 0 20 20"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="shrink-0 rtl:-scale-x-100"
            >
              <path d="M12.5 4.5 7 10l5.5 5.5" />
            </svg>
            <span>Back to Hubs</span>
          </button>
        </div>
      ) : null}
      <div className="flex items-center gap-2.5">
        <BokyLogo className="size-7" />
        <h1 className="text-xl font-semibold">Set up BokyBot</h1>
      </div>
      <p className="mt-1 text-xs text-muted">
        {step === "brain"
          ? "Step 2 of 3"
          : step === "bots"
            ? "Step 3 of 3"
            : "Passkey"}
      </p>
      <Progress current={step} />
      <div ref={contentRef} className="mt-6">
        {children}
      </div>
      {footer}
    </Frame>
  );
}

/** W-06: schedules `fn` after `ms` and returns its cancel; tests pass a fake clock. */
export type SetTimer = (fn: () => void, ms: number) => () => void;

const realTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/**
 * W-05: check once per page/session; edits inside the wizard must not close it.
 * W-06: never wait forever. A client that stopped says why, and a connection or check that
 * takes longer than `SETUP_WAIT_MS` says it can't reach the Hub, with Retry.
 */
export function FirstRun({
  onNotNeeded,
  stopped,
  onReconnect,
  setTimer = realTimer,
  ...props
}: Omit<OnboardingWizardProps, "start"> & {
  onNotNeeded: () => void;
  /** Why the client stopped for good (`hub_key_unavailable`, `auth_failed`, …), if it did. */
  stopped?: string | undefined;
  /** Retry's way to get the connection going again. */
  onReconnect?: () => void;
  setTimer?: SetTimer;
}) {
  const { client, api, live } = props;
  const desktop = useDesktopBridge();
  const [verdict, setVerdict] = useState<
    "checking" | "open" | "error" | "unreachable"
  >("checking");
  const [start, setStart] = useState<Step>("passkey");

  useEffect(() => {
    if (verdict !== "checking" || stopped) return;
    let alive = true;
    // Restarted when the connection goes live, so the check gets its own bounded time; a
    // setup read that never answers ends here too.
    const cancel = setTimer(() => {
      if (alive) setVerdict("unreachable");
    }, SETUP_WAIT_MS);
    if (!live) {
      return () => {
        alive = false;
        cancel();
      };
    }
    Promise.all([api.passkeySetup(), client.botList()]).then(
      ([passkey, bots]) => {
        if (!alive) return;
        cancel();
        const step = firstStep({
          passkeys: passkey.passkeys,
          passkeySkipped: passkey.skipped,
          passkeysAvailable: api.passkeysAvailable,
          // A named model (a preset) is a brain too: Continue already counts it (OB-89).
          bossHasModel:
            primaryBot(bots)?.model !== undefined ||
            primaryBot(bots)?.modelPresetId !== undefined,
          // DF-57: a migrated Hub's Boss is on a `harness` brain.
          bossOnRuntime:
            primaryBot(bots)?.brain?.kind === "harness" ||
            primaryBot(bots)?.brain?.kind === "runtime",
        });
        if (step) {
          setStart(step);
          setVerdict("open");
        } else onNotNeeded();
      },
      () => {
        if (!alive) return;
        cancel();
        setVerdict("error");
      },
    );
    return () => {
      alive = false;
      cancel();
    };
  }, [live, verdict, stopped, client, api, onNotNeeded, setTimer]);

  if (verdict === "open") return <OnboardingWizard {...props} start={start} />;
  const problem = stopped
    ? stoppedText(stopped)
    : verdict === "unreachable"
      ? "Can't reach the Hub. Check that it is running, then retry."
      : verdict === "error"
        ? "Couldn't check setup on the Hub. Try again."
        : undefined;
  return (
    <Frame>
      {desktop ? (
        <div className="mb-3 flex items-center">
          <button
            type="button"
            className="inline-flex min-h-10 items-center gap-1.5 rounded-card border border-border bg-bg px-3 py-1.5 text-sm font-medium text-fg hover:bg-surface"
            aria-label="Back to Hub selection"
            onClick={() => {
              desktop.trigger("desktop.openHubManager");
            }}
          >
            <svg
              viewBox="0 0 20 20"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="shrink-0 rtl:-scale-x-100"
            >
              <path d="M12.5 4.5 7 10l5.5 5.5" />
            </svg>
            <span>Back to Hubs</span>
          </button>
        </div>
      ) : null}
      {problem ? (
        <>
          <p role="alert" className="text-sm text-danger">
            {problem}
          </p>
          <button
            type="button"
            className={`${primary} mt-4`}
            onClick={() => {
              onReconnect?.();
              setVerdict("checking");
            }}
          >
            Retry
          </button>
        </>
      ) : (
        <p role="status" className="text-sm text-muted">
          {live ? "Checking this Hub…" : "Connecting to the Hub…"}
        </p>
      )}
    </Frame>
  );
}

// ── Layout ──────────────────────────────────────────────────────────────────────

function Frame({
  children,
  wide = false,
}: {
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="flex min-h-full items-start justify-center bg-bg p-4 pt-[max(1rem,env(safe-area-inset-top))] text-fg sm:items-center">
      <div
        className={`w-full ${wide ? "max-w-3xl" : "max-w-lg"} rounded-card border border-border bg-surface p-5`}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * W-02: group the existing substages into three steps, with text and check marks. W-07: on the
 * passkey the admin account is done and no step is current yet.
 */
function Progress({ current }: { current: Step }) {
  const steps = ["Admin account", "Pick your AI", "Finish setup"];
  const at = current === "brain" ? 1 : current === "bots" ? 2 : -1;
  const done = Math.max(at, 1);
  return (
    <ol aria-label="Setup progress" className="mt-3 flex gap-1.5">
      {steps.map((label, i) => (
        <li
          key={label}
          aria-current={i === at ? "step" : undefined}
          className="min-w-0 flex-1"
        >
          <div
            aria-hidden="true"
            className={`h-1.5 rounded-full ${i < done || i === at ? "bg-accent" : "bg-border"}`}
          />
          <span className="mt-1 block text-xs text-muted">
            {i < done ? "✓ " : null}
            {label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function StepNote({ children }: { children: ReactNode }) {
  return <p className="mt-2 text-sm text-muted">{children}</p>;
}

function StepFooter({ children }: { children: ReactNode }) {
  return (
    <div className="sticky bottom-0 z-10 -mx-5 mt-6 flex flex-col gap-2 border-t border-border bg-surface px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:bg-surface/95 md:backdrop-blur sm:flex-row sm:justify-end">
      {children}
    </div>
  );
}

// ── Passkey ─────────────────────────────────────────────────────────────────────

function PasskeyStep({
  api,
  totp,
  onNext,
}: {
  api: AuthApi;
  totp: boolean;
  onNext: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [confirm, setConfirm] = useState(false);

  const add = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await api.addPasskey("");
      if (r.ok) {
        onNext();
        return;
      }
      if (r.code === "reauth_required") setConfirm(true);
      setMessage(authError(r));
    } catch {
      setMessage(
        "Couldn't reach the Hub. Check it is running, then try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const skip = async () => {
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await api.skipPasskey();
      if (r.ok) onNext();
      else setMessage(authError(r));
    } catch {
      setMessage("Couldn't save your choice. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h2 className="text-lg font-semibold">Add a passkey</h2>
      <StepNote>
        A passkey signs you in with this device's screen lock or a security key,
        so there is nothing to type. Your password keeps working either way.
      </StepNote>
      {api.passkeysAvailable ? (
        <button
          type="button"
          className={`${primary} mt-4`}
          disabled={busy}
          onClick={() => void add()}
        >
          Add a passkey
        </button>
      ) : (
        <p className="mt-4 text-sm text-muted">
          This browser can't use passkeys here. They need the Hub's name in the
          address bar (localhost or a domain, over https), not an IP address.
          You can add one later in Settings.
        </p>
      )}
      {message ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {message}
        </p>
      ) : null}
      {confirm ? (
        <div className="mt-4">
          <Reauth
            api={api}
            totp={totp}
            onDone={async (ok) => {
              setConfirm(false);
              if (ok) await add();
            }}
          />
        </div>
      ) : null}
      <StepFooter>
        <button
          type="button"
          className={secondary}
          disabled={busy}
          onClick={() => void skip()}
        >
          Skip for now
        </button>
      </StepFooter>
      <p className="mt-2 text-xs text-muted">
        Skipping leaves password sign-in as it is.
      </p>
    </section>
  );
}

// ── Connect a brain ─────────────────────────────────────────────────────────────

function BrainStep({
  client,
  api,
  totp,
  initialProviders,
  initialBrain,
  onNext,
  onBack,
}: {
  client: WizardClient;
  api: AuthApi;
  totp: boolean;
  initialProviders?: readonly ProviderView[] | undefined;
  initialBrain?: BotBrain | undefined;
  /** OB-89: the brain the starter bots think with: a harness account or an API model. */
  onNext: (brain: BotBrain) => void;
  onBack?: (() => void) | undefined;
}) {
  // OB-89: the brain the owner picked on this page for the starter bots. It lives here
  // only: the Hub has no default to save it as, and checks it again when the bots are made.
  // The choice the owner made last wins, so a harness picked before the API path (or after
  // it) never leaves the starter bots on the other one.
  const [chosen, setChosen] = useState<BotBrain | undefined>(
    initialBrain?.kind === "harness" ? initialBrain : undefined,
  );
  // DF-50: the provider form is the advanced path; a Hub that already has providers opens it.
  const [apiKey, setApiKey] = useState(
    (initialProviders?.length ?? 0) > 0 || initialBrain?.kind === "api",
  );
  const [subs, setSubs] = useState<Subscription[]>();
  const [subsFailed, setSubsFailed] = useState(false);
  const [providers, setProviders] = useState<readonly ProviderView[]>(
    initialProviders ?? [],
  );
  const [adding, setAdding] = useState(true);
  const [model, setModel] = useState<ModelRef | undefined>(
    initialBrain?.kind === "api" &&
      initialBrain.providerId &&
      initialBrain.model
      ? { providerId: initialBrain.providerId, model: initialBrain.model }
      : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [removeId, setRemoveId] = useState<string>();
  const [confirm, setConfirm] = useState<() => Promise<void>>();
  const onAdded = useCallback(
    (provider: ProviderView) => {
      setProviders((prev) => [
        ...prev.filter((p) => p.id !== provider.id),
        provider,
      ]);
      setAdding(false);
      // Automatically test the newly added provider and pre-select its first enabled model
      // so non-technical owners don't have to click "Test it" manually after saving a key.
      void (async () => {
        try {
          const r = await client.providerTest(provider.id);
          if (!r.ok) return;
          const nextModels = r.models ?? [];
          const nextFilter = r.modelFilter ?? provider.modelFilter;
          setProviders((prev) =>
            prev.map((q) =>
              q.id === provider.id
                ? {
                    ...q,
                    models: nextModels,
                    ...(r.modelFilter ? { modelFilter: r.modelFilter } : {}),
                    ...(r.reasoning ? { reasoning: r.reasoning } : {}),
                    ...(r.pricing ? { pricing: r.pricing } : {}),
                  }
                : q,
            ),
          );
          const first = nextModels.find((m) => modelEnabled(m, nextFilter));
          if (first) {
            setModel({ providerId: provider.id, model: first });
            setChosen(undefined);
          }
        } catch {
          // Best-effort: if testing fails or needs reauth, the user can click Test manually.
        }
      })();
    },
    [client],
  );

  // W-02: only an explicit successful test (or a model list already kept by the Hub)
  // makes a provider available as the default. The picker must not test others implicitly.
  const tested = providers.filter((p) => p.enabled && p.models.length > 0);
  const pickerClient = useMemo(
    () => ({
      providerList: async () => ({
        providers: providers.filter((p) => p.enabled && p.models.length > 0),
      }),
      providerTest: (id: ProviderView["id"]) => client.providerTest(id),
    }),
    [client, providers],
  );
  // DF-40: a large catalog starts with nothing enabled (DF-29), so the model must also be
  // one the owner enabled below, or the default would point at a disabled model.
  const ready =
    model !== undefined &&
    tested.some(
      (p) =>
        p.id === model.providerId &&
        p.models.includes(model.model) &&
        modelEnabled(model.model, p.modelFilter),
    );

  const setFilter = async (
    provider: ProviderView,
    modelFilter: ModelFilter,
  ) => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await client.providerUpdate({
        providerId: provider.id,
        modelFilter,
      });
      // DF-40: keep the selection even if it is now disabled; `ready` rejects it, and the
      // picker still shows it, so re-enabling it makes Continue available again.
      setProviders((prev) =>
        prev.map((p) => (p.id === provider.id ? r.provider : p)),
      );
    } catch (e) {
      if (needsReauth(e))
        setConfirm(() => () => setFilter(provider, modelFilter));
      else setError("The enabled models couldn't be saved. Try again.");
    } finally {
      setBusy(false);
    }
  };

  // OB-89: what Continue hands the starter bots: the card picked last, else the API model.
  const picked: BotBrain | undefined =
    chosen ?? (ready && model ? { kind: "api", ...model } : undefined);
  const chosenApi = picked?.kind === "api" ? apiModelOf(picked) : null;

  const cont = async () => {
    if (busy || !picked) return;
    setBusy(true);
    setError(undefined);
    try {
      // A Hub from before W-03 already has the default bots with no brain; give them the
      // picked one so the wizard can finish (the starter step answers Conflict there). Boss
      // is found by id (D-03), so a re-avatared one is included too.
      const r = await client.botList();
      const boss = primaryBot(r);
      const bots = defaultBots(r.bots);
      if (boss && !bots.includes(boss)) bots.push(boss);
      for (const bot of bots.filter(
        (b) =>
          !b.model && !b.modelPresetId && !(b.brain && b.brain.kind !== "api"),
      )) {
        await client.botUpdate({ botId: bot.id, brain: picked });
      }
      onNext(picked);
    } catch (e) {
      if (needsReauth(e)) setConfirm(() => cont);
      else setError("Your bots' brain couldn't be saved. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (provider: ProviderView) => {
    setBusy(true);
    setError(undefined);
    try {
      await client.providerRemove(provider.id);
      setProviders((prev) => prev.filter((p) => p.id !== provider.id));
      if (model?.providerId === provider.id) setModel(undefined);
      setRemoveId(undefined);
    } catch (e) {
      if (needsReauth(e)) setConfirm(() => () => remove(provider));
      else setError("The provider couldn't be removed. Try again.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let alive = true;
    (
      client.providerSubscriptions?.() ?? Promise.resolve({ subscriptions: [] })
    ).then(
      (r) => {
        if (alive) setSubs(r.subscriptions);
      },
      () => {
        if (alive) setSubsFailed(true);
      },
    );
    (client.providerList?.() ?? Promise.resolve({ providers: [] })).then(
      (r) => {
        if (!alive) return;
        setProviders(r.providers);
        setAdding(r.providers.length === 0);
        if (r.providers.length > 0) setApiKey(true);
      },
      () => {
        if (alive)
          setError(
            "The saved providers couldn't be read. Try reloading this page.",
          );
      },
    );
    return () => {
      alive = false;
    };
  }, [client]);

  return (
    <section>
      <h2 className="text-lg font-semibold">
        Which AI do you already pay for?
      </h2>
      <StepNote>
        Sign in with an AI subscription you already have (ChatGPT Plus/Pro,
        Claude Pro/Max, Gemini, or Grok), or use an API key below.
      </StepNote>
      <div className="mt-4">
        <BrainCards
          client={client}
          api={api}
          totp={totp}
          chosen={chosen}
          onChoose={setChosen}
        />
      </div>
      {/* Collapsed by default for non-technical owners; opens automatically when API providers exist. */}
      <section
        aria-labelledby="brain-api-key"
        className="mt-4 min-w-0 rounded-card border border-border bg-surface-2/40 p-3 text-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="brain-api-key" className="font-semibold">
              More options · Use an API key
            </h3>
            <p className="text-xs text-muted">
              None yet, or have a key for OpenAI, Anthropic, DeepSeek,
              OpenRouter, NanoGPT, or another provider
            </p>
          </div>
          <button
            type="button"
            className={secondary}
            aria-expanded={apiKey}
            aria-describedby="brain-api-key"
            onClick={() => setApiKey(!apiKey)}
          >
            {apiKey ? "Hide API key options" : "Add an API key"}
          </button>
        </div>
        {chosenApi ? (
          <p className="mt-2 font-medium text-accent">
            ✓ Selected for your assistant
          </p>
        ) : null}
      </section>
      {apiKey ? (
        <div className="mt-2 border-t border-border pt-4">
          <h3 className="text-base font-semibold">Add a model provider</h3>
          <StepNote>
            Add one or more providers, test their connection, then choose the
            model your bots think with.
          </StepNote>
          {providers.length > 0 ? (
            <ul
              aria-label="Added providers"
              className="mt-5 flex flex-col gap-3"
            >
              {providers.map((p) => (
                <li
                  key={p.id}
                  className="min-w-0 rounded-card border border-border p-3 text-sm"
                >
                  <p className="break-words font-medium">Added: {p.name}</p>
                  <TestProvider
                    client={client}
                    provider={p}
                    onTested={(models, modelFilter, reasoning, pricing) => {
                      setProviders((prev) =>
                        prev.map((q) =>
                          q.id === p.id
                            ? {
                                ...q,
                                models,
                                ...(modelFilter ? { modelFilter } : {}),
                                ...(reasoning ? { reasoning } : {}),
                                ...(pricing ? { pricing } : {}),
                              }
                            : q,
                        ),
                      );
                      if (
                        model?.providerId === p.id &&
                        (!models.includes(model.model) ||
                          !modelEnabled(
                            model.model,
                            modelFilter ?? p.modelFilter,
                          ))
                      )
                        setModel(undefined);
                    }}
                  />
                  {p.mine && p.models.length > 0 ? (
                    <div className="mt-3">
                      <ProviderModels
                        provider={p}
                        busy={busy}
                        inUse={{}}
                        open={
                          enabledModels(p.models, p.modelFilter).length === 0
                        }
                        onFilter={(filter) => void setFilter(p, filter)}
                      />
                    </div>
                  ) : null}
                  {removeId === p.id ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <p>
                        Remove {p.name}? Bots using it will need another
                        provider.
                      </p>
                      <button
                        type="button"
                        className={secondary}
                        disabled={busy}
                        onClick={() => void remove(p)}
                      >
                        Confirm remove
                      </button>
                      <button
                        type="button"
                        className={secondary}
                        disabled={busy}
                        onClick={() => setRemoveId(undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`${secondary} mt-3`}
                      disabled={busy}
                      onClick={() => setRemoveId(p.id)}
                      aria-label={`Remove ${p.name}`}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          {adding ? (
            <div className="mt-4">
              {subsFailed || subs === undefined || subs.length > 0 ? (
                <>
                  <h3 className="mt-5 text-sm font-semibold">Sign in</h3>
                  {subsFailed ? (
                    <p className="mt-2 text-sm text-muted">
                      The sign-in options couldn&apos;t be loaded. You can paste
                      a key below.
                    </p>
                  ) : null}
                  {!subsFailed && subs === undefined ? (
                    <p className="mt-2 text-sm text-muted">
                      Loading sign-in options…
                    </p>
                  ) : null}
                  <ul className="mt-3 flex flex-col gap-3">
                    {subs?.map((s) =>
                      s.availability === "available" ? (
                        <li key={s.subscription}>
                          <SignInOption
                            client={client}
                            api={api}
                            totp={totp}
                            label={s.label}
                            subscription={s.subscription}
                            onAdded={onAdded}
                          />
                        </li>
                      ) : (
                        <li key={s.subscription} className="text-xs text-muted">
                          {s.label} is {turnedOff(s.availability)} on this Hub.
                        </li>
                      ),
                    )}
                  </ul>
                </>
              ) : null}

              <h3 className="mt-6 text-sm font-semibold">Provider details</h3>
              <KeyForm
                client={client}
                api={api}
                totp={totp}
                onAdded={onAdded}
                owner={true}
              />
            </div>
          ) : (
            <button
              type="button"
              className={`${secondary} mt-4`}
              disabled={busy}
              onClick={() => setAdding(true)}
            >
              Add another provider
            </button>
          )}
          {tested.length > 0 ? (
            <div className="mt-6 border-t border-border pt-4">
              <h3 className="mb-3 text-sm font-semibold">Pick a model</h3>
              <ModelPicker
                key={tested.map((p) => p.id).join(",")}
                client={pickerClient}
                initialProviders={tested}
                defaultProviderId={tested[0]?.id}
                value={model}
                disabled={busy}
                onChange={(m) => {
                  setModel(m);
                  // The model picked last is the bots' brain, over a harness picked before.
                  setChosen(undefined);
                }}
              />
              <p className="mt-2 text-xs text-muted">
                Your starter bots think with it. You can change it for each bot.
              </p>
              {ready && model && chosen?.kind === "harness" ? (
                <button
                  type="button"
                  className={`${secondary} mt-2`}
                  disabled={busy}
                  onClick={() => setChosen(undefined)}
                >
                  Use for my bots
                </button>
              ) : null}
            </div>
          ) : (
            <p className="mt-4 text-sm text-muted">
              Test a provider to see its models and choose one for your bots.
            </p>
          )}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {confirm ? (
        <Reauth
          api={api}
          totp={totp}
          onDone={async (ok) => {
            const retry = confirm;
            setConfirm(undefined);
            if (ok) await retry();
          }}
        />
      ) : null}
      <StepFooter>
        {onBack ? (
          <button
            type="button"
            className={secondary}
            disabled={busy}
            onClick={onBack}
          >
            Back
          </button>
        ) : null}
        <button
          type="button"
          className={primary}
          disabled={busy || !picked}
          onClick={() => void cont()}
        >
          {busy ? "Saving…" : "Continue"}
        </button>
      </StepFooter>
    </section>
  );
}

/**
 * U-37: the "Test it" button for the provider the owner just added. `provider.test` is the
 * Hub's own listing call (H-16), so a provider that answers proves the key and the address
 * work; the picker below reuses the same call for its model list. Failures are fixed words:
 * the Hub's message can echo the key, so it is never shown.
 */
export function TestProvider({
  client,
  provider,
  sleep,
  onTested,
}: {
  client: Pick<WizardClient, "providerTest">;
  /** DF-40: with the enable list, reasoning, and pricing the Hub set on this test (DF-29). */
  onTested?: (
    models: string[],
    modelFilter?: ModelFilter,
    reasoning?: ProviderView["reasoning"],
    pricing?: ProviderView["pricing"],
  ) => void;
  provider: ProviderView;
  /** The wait between two tries, for a test that must not sit on the clock. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    tone: "ok" | "error";
    text: string;
  }>();
  const test = async () => {
    onTested?.([]);
    setBusy(true);
    setMessage(undefined);
    try {
      // The model picker below tests the same provider, and the Hub runs one test per user
      // at a time (H-16): a refusal here waits the other test out rather than losing it.
      const r = await testWithRetry(
        () => client.providerTest(provider.id),
        sleep,
      );
      if (r.ok) onTested?.(r.models, r.modelFilter, r.reasoning, r.pricing);
      else onTested?.([]);
      // F1: the status number says which; the Hub's text stays unshown, as above.
      const status = /\bHTTP (\d{3})\b/.exec(r.error?.message ?? "")?.[1];
      // A key that passed can still have its test chat refused (rate limited, no credit).
      const chatStatus = r.chat?.ok
        ? undefined
        : /\bHTTP (\d{3})\b/.exec(r.chat?.error?.message ?? "")?.[1];
      setMessage(
        r.ok
          ? {
              tone: "ok",
              text: `It works: ${r.models.length} model${r.models.length === 1 ? "" : "s"} answered.${chatStatus ? ` A test chat was refused (HTTP ${chatStatus}), so a model may not answer yet.` : ""}`,
            }
          : {
              tone: "error",
              text: `It was refused${status ? ` (HTTP ${status})` : ""}. Check the key and the address, then try again.`,
            },
      );
    } catch (e) {
      onTested?.([]);
      // The Hub runs one provider test per user at a time (H-16): a test that is already
      // running refuses this one, and it says so rather than claiming the Hub is away.
      if (codeOf(e) === ErrorCode.Conflict) {
        setMessage({
          tone: "error",
          text: "A test is already running. Wait a moment, then try again.",
        });
        return;
      }
      setMessage({
        tone: "error",
        text: "The test couldn't reach the Hub. Try again.",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        className={`${secondary} sm:self-start`}
        disabled={busy}
        onClick={() => void test()}
      >
        {busy ? "Testing…" : "Test it"}
      </button>
      {message ? (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`text-sm ${message.tone === "error" ? "text-danger" : "text-ok"}`}
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}

/** The code and the way to the sign-in page, while the Hub waits for the person. */
export function SignInWaiting({
  userCode,
  link,
  onCancel,
}: {
  userCode: string;
  /** Only an https address reaches here as a link: see `httpsLink`. */
  link: string | undefined;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>Open the sign-in page and type this code there:</p>
      <p className="font-mono text-lg font-semibold tracking-widest">
        {userCode}
      </p>
      {link ? (
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent underline underline-offset-2"
        >
          Open the sign-in page
        </a>
      ) : (
        <p className="text-danger">
          The sign-in page's address isn't secure, so there is no link here.
          Cancel, and try again later.
        </p>
      )}
      <p className="text-muted">Waiting for you to approve it…</p>
      <button
        type="button"
        className={`${secondary} self-start`}
        onClick={onCancel}
      >
        Cancel
      </button>
    </div>
  );
}

type SignInStarted = {
  signInId: string;
  userCode: string;
  link: string | undefined;
  delay: number;
};

export function SignInOption({
  client,
  api,
  totp,
  label,
  subscription,
  onAdded,
}: {
  /** Only the two sign-in calls: Settings' providers section (U-32) reuses this too. */
  client: Pick<WizardClient, "providerSignIn" | "providerSignInPoll">;
  api: AuthApi;
  totp: boolean;
  label: string;
  subscription: Subscription["subscription"];
  onAdded: (provider: ProviderView) => void;
}) {
  const [starting, setStarting] = useState(false);
  const [started, setStarted] = useState<SignInStarted>();
  const [message, setMessage] = useState<string>();
  const [confirm, setConfirm] = useState(false);

  const start = async () => {
    setStarting(true);
    setMessage(undefined);
    try {
      const s = await client.providerSignIn({ subscription, name: label });
      setStarted({
        signInId: s.signInId,
        userCode: s.userCode,
        link: httpsLink(s.verificationUri),
        delay: pollDelay(s.intervalMs),
      });
    } catch (e) {
      if (needsReauth(e)) setConfirm(true);
      else setMessage(refusalText(e));
    } finally {
      setStarting(false);
    }
  };

  // Poll until the person approves, refuses, or the code runs out. Stopping the effect (a
  // cancel, or leaving the step) stops the polling.
  useEffect(() => {
    if (!started) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const poll = await client.providerSignInPoll({
          signInId: started.signInId,
        });
        if (!alive) return;
        const next = signInOutcome(poll);
        if (next.kind === "wait") {
          timer = setTimeout(check, started.delay);
          return;
        }
        setStarted(undefined);
        if (next.kind === "added") onAdded(next.provider);
        else setMessage(next.text);
      } catch {
        if (!alive) return;
        setStarted(undefined);
        setMessage("Sign-in couldn't be checked. Start again.");
      }
    };
    timer = setTimeout(check, started.delay);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [started, client, onAdded]);

  return (
    <div className="rounded-card border border-border p-3">
      {started ? (
        <SignInWaiting
          userCode={started.userCode}
          link={started.link}
          onCancel={() => setStarted(undefined)}
        />
      ) : (
        <button
          type="button"
          className={secondary}
          disabled={starting}
          onClick={() => void start()}
        >
          Sign in with {label}
        </button>
      )}
      {/* S-02 guardrail 1: what signing in spends, said where the sign-in starts. */}
      <p className="mt-2 text-xs text-muted">
        This spends your own plan. If you share it with family, their runs spend
        it too.
      </p>
      {message ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {message}
        </p>
      ) : null}
      {confirm ? (
        <div className="mt-3">
          <Reauth
            api={api}
            totp={totp}
            onDone={async (ok) => {
              setConfirm(false);
              if (ok) await start();
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The paste-a-key form. Its state is `keyFormReducer`'s: the key leaves it when `provider.add`
 * settles, and a refusal that needs a fresh sign-in does not keep it for a retry.
 */
export function KeyForm({
  client,
  api,
  totp,
  onAdded,
  owner,
  editing,
}: {
  /** Only `provider.add`: Settings' providers section (U-32) reuses this form too. */
  client: Pick<WizardClient, "providerAdd"> &
    Partial<Pick<HubClient, "providerUpdate">>;
  editing?: ProviderView;
  api: AuthApi;
  totp: boolean;
  onAdded: (provider: ProviderView) => void;
  /**
   * Whether the signed-in user owns the Hub. Only the owner may confirm a private or proxy
   * address (BUG-03), so a member is not offered the tick the Hub would refuse. Required:
   * a caller who forgets it must not silently show the tick to a member.
   */
  owner: boolean;
}) {
  const [state, dispatch] = useReducer(keyFormReducer, undefined, () => {
    const initial = initialKeyForm();
    return editing
      ? {
          ...initial,
          form: {
            ...initial.form,
            name: editing.name,
            baseUrl: editing.baseUrl ?? "",
            key: "",
          },
        }
      : initial;
  });
  const preset: ProviderPreset =
    KEY_PRESETS.find((p) => p.id === state.presetId) ?? DEFAULT_KEY_PRESET;
  const keyLink = preset.keyUrl ? httpsLink(preset.keyUrl) : undefined;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (state.sending) return;
    const problem = editing
      ? !state.form.name.trim()
        ? "Give this provider a name."
        : undefined
      : addProblem(preset, state.form);
    if (problem) {
      dispatch({ type: "problem", text: problem });
      return;
    }
    dispatch({ type: "sending" });
    try {
      if (editing && !client.providerUpdate)
        throw new Error("provider editing unavailable");
      const r =
        editing && client.providerUpdate
          ? await client.providerUpdate({
              providerId: editing.id,
              name: state.form.name,
              ...(state.form.key ? { apiKey: state.form.key } : {}),
            })
          : await client.providerAdd(addParams(preset, state.form));
      onAdded(r.provider);
      dispatch({ type: "added", name: r.provider.name });
    } catch (err) {
      dispatch(
        needsReauth(err)
          ? {
              type: "refused",
              reauth: true,
              text: "Confirm it's you first. Then paste the key again: it isn't kept while you confirm.",
            }
          : { type: "refused", reauth: false, text: refusalText(err) },
      );
    }
  };

  const { form } = state;
  return (
    <>
      <form
        className="mt-3 flex flex-col gap-3"
        autoComplete="off"
        onSubmit={(e) => void submit(e)}
      >
        {!editing ? (
          <label className="flex flex-col gap-1 text-sm">
            Provider
            <select
              className={input}
              value={preset.id}
              disabled={state.sending}
              onChange={(e) =>
                dispatch({ type: "choose", presetId: e.target.value })
              }
            >
              {KEY_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {!editing ? (
          <p className="text-xs text-muted">{preset.description}</p>
        ) : null}
        {!editing && preset.note ? (
          <p className="text-xs text-muted">{preset.note}</p>
        ) : null}
        {!editing && keyLink ? (
          <a
            href={keyLink}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start text-xs text-accent underline underline-offset-2"
          >
            Get a key from {preset.label}
          </a>
        ) : null}
        <label className="flex flex-col gap-1 text-sm">
          Name
          <input
            className={input}
            value={form.name}
            maxLength={LIMITS.name}
            disabled={state.sending}
            autoComplete="off"
            onChange={(e) =>
              dispatch({ type: "edit", patch: { name: e.target.value } })
            }
          />
        </label>
        {!editing && preset.baseUrlEditable ? (
          <label className="flex flex-col gap-1 text-sm">
            Address
            <input
              className={input}
              value={form.baseUrl}
              disabled={state.sending}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) =>
                dispatch({ type: "edit", patch: { baseUrl: e.target.value } })
              }
            />
          </label>
        ) : !editing && preset.baseUrl ? (
          <p className="break-all text-xs text-muted">
            Address: {preset.baseUrl}
          </p>
        ) : null}
        {!editing && preset.id === "vercel-ai-gateway" ? (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={form.tokenPass}
              disabled={state.sending}
              onChange={(e) =>
                dispatch({
                  type: "edit",
                  patch: { tokenPass: e.target.checked },
                })
              }
            />
            <span>
              Use Vercel Token Pass subscription (shows featured Token Pass
              models only; also auto-detected when tested).
            </span>
          </label>
        ) : null}
        {/* Offered for every preset, but only to the owner: any address may resolve onto
            the person's own network behind a proxy or a local mirror (BUG-03), and only the
            owner may confirm a private or proxy address (decisions.md, 2026-10-12). */}
        {owner && !editing ? (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={form.onOwnNetwork}
              disabled={state.sending}
              onChange={(e) =>
                dispatch({
                  type: "edit",
                  patch: { onOwnNetwork: e.target.checked },
                })
              }
            />
            <span>
              This address is on my own network, such as a server at home or in
              the office.
            </span>
          </label>
        ) : null}
        {(editing ? editing.auth === "api_key" : preset.auth === "api_key") ? (
          <label className="flex flex-col gap-1 text-sm">
            {editing ? "Replacement API key (leave blank to keep)" : "API key"}
            {/* `new-password`, not `off`: browsers ignore `off` on a password field and fill
                in the saved Hub password, which would then go to the provider (U-32 review). */}
            <input
              className={input}
              type="password"
              value={form.key}
              disabled={state.sending}
              autoComplete="new-password"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) =>
                dispatch({ type: "edit", patch: { key: e.target.value } })
              }
            />
          </label>
        ) : null}
        {state.message ? (
          <p
            role={state.message.tone === "error" ? "alert" : "status"}
            className={`text-sm ${state.message.tone === "error" ? "text-danger" : "text-ok"}`}
          >
            {state.message.text}
          </p>
        ) : null}
        <button
          type="submit"
          className={`${primary} sm:self-end`}
          disabled={state.sending}
        >
          {editing ? "Save provider" : "Add provider"}
        </button>
      </form>
      {state.confirm ? (
        <div className="mt-3">
          <Reauth
            api={api}
            totp={totp}
            onDone={(ok) => dispatch({ type: "confirmed", ok })}
          />
        </div>
      ) : null}
    </>
  );
}
