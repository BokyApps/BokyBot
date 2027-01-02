/**
 * U-10's first-run wizard: the decisions behind it, without the screens. Which steps there are,
 * whether the wizard opens at all, which links may be opened, what a refusal says to the person.
 *
 * Kept apart from `OnboardingWizard.tsx` so that each rule is a plain function a test can call
 * with no DOM. The wizard only wires these to buttons and fields.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type Device,
  ErrorCode,
  LIMITS,
  PROVIDER_PRESETS,
  type ProviderPreset,
  type ProviderView,
} from "@bokybot/protocol";

// ── Steps ───────────────────────────────────────────────────────────────────────

/**
 * The setup substages, in order. The admin account is created before the wizard opens (W-01: it
 * is the sign-in that makes the wizard reachable at all), so the indicator shows it as complete.
 */
export const STEPS = [
  { id: "claim", label: "Admin account" },
  { id: "passkey", label: "Passkey" },
  { id: "brain", label: "Add a brain" },
  { id: "bots", label: "Starter bots" },
] as const;

export type Step = (typeof STEPS)[number]["id"];

/** The step after `step`. The last step stays where it is. */
export function nextStep(step: Step): Step {
  const i = STEPS.findIndex((s) => s.id === step);
  const next = STEPS[i + 1];
  return next ? next.id : step;
}

// ── When the wizard opens ───────────────────────────────────────────────────────

export interface FlagStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** W-05: only Hub facts decide whether setup is complete, in prerequisite order. */
export interface SetupFacts {
  passkeys: number;
  passkeySkipped: boolean;
  passkeysAvailable?: boolean | undefined;
  bossHasModel: boolean;
  bossOnRuntime?: boolean;
}

/**
 * OB-89: with no Hub default brain, the brain step is where setup's choice lives, and it is
 * only kept in the page. Setup is done once Boss thinks with something of its own (a model,
 * a named model preset, or a harness brain); until then it starts at the brain step, even after a reload in the
 * starter-bot step, so the bots are never made without a brain picked for them.
 */
export function firstStep(facts: SetupFacts): Step | undefined {
  if (
    facts.passkeys === 0 &&
    !facts.passkeySkipped &&
    facts.passkeysAvailable !== false
  )
    return "passkey";
  // DF-50: a Boss on a runtime brain finished setup with no provider at all.
  if (facts.bossOnRuntime || facts.bossHasModel) return undefined;
  return "brain";
}

/**
 * W-06: how long setup waits for a live connection, and then for its check, before it says it
 * can't reach the Hub. The client's own request timeout is longer, so this is what bounds it.
 */
export const SETUP_WAIT_MS = 12_000;

/**
 * W-06: why the client stopped for good, in words. Fixed text per reason (a client error kind or
 * an `ErrorCode`); one this page does not know is named rather than hidden.
 */
export function stoppedText(reason: string): string {
  switch (reason) {
    case "hub_key_changed":
      return "This isn't the Hub you were using: its key changed, so the app stopped before sending anything.";
    case "hub_key_unavailable":
      return "This browser couldn't check the Hub's key, so the app stopped before sending anything. Allow site data for this page, then retry.";
    case "auth_failed":
      return "The Hub refused this sign-in. Reload the page and sign in again.";
    case String(ErrorCode.UnsupportedVersion):
      return "This page and the Hub are different versions. Reload the page.";
    default:
      return `The app stopped connecting to the Hub (${reason}).`;
  }
}

/** The devices still paired: a revoked one stays in the list, but does not count. */
export function activeDevices(devices: readonly Device[]): Device[] {
  return devices.filter((d) => d.revokedAt === undefined);
}

// ── Links and polling ───────────────────────────────────────────────────────────

/**
 * The address a sign-in page may be opened at: `https:` only. Anything else (plain http, a
 * `javascript:` or `data:` URL, one that doesn't parse) is refused, so the wizard shows the
 * code without a link rather than a link to something it can't vouch for.
 */
export function httpsLink(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** The wait between sign-in polls: the Hub's hint, kept between one and thirty seconds. */
export function pollDelay(intervalMs: number): number {
  if (!Number.isFinite(intervalMs)) return 5000;
  return Math.min(Math.max(intervalMs, 1000), 30_000);
}

// ── Adding a provider by key ────────────────────────────────────────────────────

/**
 * The presets the paste-a-key form offers: the ones that take a key, and the local server that
 * takes none. The sign-in presets are not here: their buttons come from the Hub's own list
 * (`provider.subscriptions`), so a sign-in the Hub has turned off is not offered.
 */
export const KEY_PRESETS: readonly ProviderPreset[] = PROVIDER_PRESETS.filter(
  (p) => p.auth !== "subscription",
);

/** The preset the key form starts on. Looked up by id: the catalog is the source of truth. */
function presetNamed(id: string): ProviderPreset {
  const found = PROVIDER_PRESETS.find((p) => p.id === id);
  if (!found) throw new Error(`the provider catalog has no "${id}" preset`);
  return found;
}

export const DEFAULT_KEY_PRESET: ProviderPreset = presetNamed("anthropic");

export interface AddForm {
  name: string;
  baseUrl: string;
  key: string;
  /** The person says the address is on their own network (a local server). */
  onOwnNetwork: boolean;
  /** Vercel AI Gateway Token Pass subscription mode (optional; also auto-detected on test). */
  tokenPass: boolean;
}

/** The form's starting values for a preset. The key always starts empty. */
export function formFor(preset: ProviderPreset): AddForm {
  return {
    name: preset.label,
    baseUrl: preset.baseUrl ?? "",
    key: "",
    onOwnNetwork: false,
    tokenPass: false,
  };
}

/**
 * What is missing from the add form, as words for the person, or undefined when it can be sent.
 * It names the field, never the value typed into it.
 */
export function addProblem(
  preset: ProviderPreset,
  form: AddForm,
): string | undefined {
  if (form.name.trim() === "") return "Give it a name.";
  if (preset.baseUrlEditable && form.baseUrl.trim() === "")
    return "Enter the address the provider gives you.";
  if (preset.auth === "api_key" && form.key.trim() === "")
    return "Paste the API key first.";
  return undefined;
}

/**
 * The parameters for `provider.add`. The key is in here and nowhere else: the caller passes
 * this straight to the client, then clears its own copy. A private or loopback address is only
 * accepted with `allowPrivateHost`, which only the person's own tick sends (H-16); any preset's
 * address may later resolve privately (a proxy or a local mirror), so the tick is offered for
 * every preset, not only the editable ones (BUG-03).
 */
export function addParams(preset: ProviderPreset, form: AddForm) {
  const baseUrl = form.baseUrl.trim();
  return {
    name: form.name.trim(),
    kind: preset.kind ?? "openai-compatible",
    ...(baseUrl ? { baseUrl } : {}),
    // A pasted key often carries a trailing space or newline; no provider's key has one.
    ...(preset.auth === "api_key" ? { apiKey: form.key.trim() } : {}),
    ...(form.onOwnNetwork ? { allowPrivateHost: true } : {}),
    ...(preset.id === "vercel-ai-gateway" && form.tokenPass
      ? { tokenPass: true }
      : {}),
  };
}

/**
 * How a subscription the Hub does not offer reads: the owner's kill switch ("disabled") or
 * no client id of its own ("not_configured"). It is not a button either way, but the owner
 * should see which of the two it is instead of an empty list (H-17).
 */
export function turnedOff(availability: string): string {
  return availability === "disabled" ? "turned off" : "not set up";
}

// ── Failures ────────────────────────────────────────────────────────────────────

/** The RPC error code of a rejected call, if it has one. */
export function codeOf(e: unknown): number | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : undefined;
}

/** The Hub's machine-readable reason on a rejected call, if it sent one (`reason` in `data`). */
export function reasonOf(e: unknown): string | undefined {
  const data = (e as { data?: unknown } | null)?.data;
  const reason = (data as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? reason : undefined;
}

/**
 * Whether a refusal means "confirm it's you first" (H-10 step-up). It comes as the RPC code on
 * the client, and as the error string on the HTTP passkey routes.
 */
export function needsReauth(error: unknown): boolean {
  return (
    codeOf(error) === ErrorCode.ReauthRequired ||
    (error as { code?: unknown } | null)?.code === "reauth_required"
  );
}

/**
 * What to say when the Hub refuses a call. Fixed text per code: the Hub's own message can echo
 * the value that was sent (a key, an address), so it is never shown.
 */
export function refusalText(error: unknown): string {
  // Only the owner may use a private or proxy address, and no tick can change that
  // (BUG-03). Saying the owner's line stops a member being sent to the toggle in a loop.
  if (reasonOf(error) === "owner_only") {
    return "Only the Hub's owner can add a provider at that address.";
  }
  // A private-address refusal says what to do rather than the generic line (BUG-03).
  if (reasonOf(error) === "private_host") {
    return "That address is on a private network. If it is your own server, tick 'on my own network' and try again.";
  }
  switch (codeOf(error)) {
    case ErrorCode.InvalidParams:
      return "The Hub didn't accept that. Check the address starts with https://, that the key is complete, and, for a server on your own network, that 'on my own network' is ticked.";
    case ErrorCode.Forbidden:
      return "Only the Hub's owner can do that.";
    case ErrorCode.RateLimited:
      return "Too many tries. Wait a few minutes, then try again.";
    case ErrorCode.Conflict:
      return "There is already one with that name. Pick another.";
    case ErrorCode.Unauthenticated:
      return "You've been signed out. Sign in again.";
    default:
      return "That didn't work. Try again.";
  }
}

// ── Testing a provider ──────────────────────────────────────────────────────────

/** How many times a refused provider test is tried, and the wait between the tries. */
export const TEST_ATTEMPTS = 3;
export const TEST_RETRY_MS = 2000;

/** What `provider.test` answers with. */
type ProviderTestOutcome = Awaited<ReturnType<HubClient["providerTest"]>>;

/** The wait between two tries. */
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Tests a provider, waiting out a refusal. The Hub runs one provider test per user at a
 * time (H-16), so a test made while another one is running comes back as `Conflict`; the
 * test that holds the slot ends by itself, so the same test tried again works. The model
 * picker's own listing test can hold that slot (U-10), so the wizard's "Test it" must not
 * lose that race and leave the owner with an error and no way on.
 */
export async function testWithRetry(
  run: () => Promise<ProviderTestOutcome>,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<ProviderTestOutcome> {
  let refused: unknown;
  for (let attempt = 1; attempt <= TEST_ATTEMPTS; attempt++) {
    try {
      return await run();
    } catch (e) {
      if (codeOf(e) !== ErrorCode.Conflict) throw e;
      refused = e;
      if (attempt < TEST_ATTEMPTS) await sleep(TEST_RETRY_MS);
    }
  }
  throw refused;
}

// ── Landing ─────────────────────────────────────────────────────────────────────

/**
 * W-07: the owner's Boss, as setup sees it: the bot `bot.list` names primary (the starter-bots
 * receipt). Never matched by name or avatar, so renaming or re-avatarring Boss can't reopen
 * setup; no primary means starter bots have not been made.
 */
export function primaryBot(list: {
  bots: readonly Bot[];
  primaryBotId?: Bot["id"] | undefined;
}): Bot | undefined {
  return list.bots.find((b) => b.id === list.primaryBotId);
}

/** The preset avatars the four default bots get (H-21), so setup can recognise them by shape. */
const DEFAULT_BOT_AVATARS: ReadonlySet<string> = new Set([
  "preset:boss",
  "preset:coder",
  "preset:researcher",
  "preset:sysadmin",
]);

/**
 * The owner's default bots (H-20/H-21), picked out by their preset avatars so that choosing a
 * model during setup gives Boss and the others the same one. A bot the owner made later is left
 * alone: setup set it nothing, and it can pick its own model in the bot form.
 */
export function defaultBots(bots: readonly Bot[]): Bot[] {
  return bots.filter((b) => DEFAULT_BOT_AVATARS.has(b.avatar));
}

/** The longest message the wizard sends, as the protocol allows it. */
export const MAX_MESSAGE = LIMITS.messageText;

// ── The add-a-key form ──────────────────────────────────────────────────────────

/**
 * The add-a-key form, as a reducer, so that its one rule can be tested without a DOM: the key
 * is in `form.key` until the `provider.add` call has settled, and not one moment after. Every
 * way the call can end (added, refused, needs a fresh sign-in) goes through `settled`, which
 * clears it. A refusal that needs a fresh sign-in does not keep the key for a retry: the person
 * pastes it again once they have confirmed who they are.
 */
export interface KeyFormState {
  presetId: string;
  form: AddForm;
  sending: boolean;
  message?: { tone: "ok" | "error"; text: string } | undefined;
  /** The Hub wants the person to confirm who they are before it takes a provider change. */
  confirm: boolean;
}

export type KeyFormAction =
  | { type: "choose"; presetId: string }
  | { type: "edit"; patch: Partial<AddForm> }
  | { type: "problem"; text: string }
  | { type: "sending" }
  | { type: "added"; name: string }
  | { type: "refused"; reauth: boolean; text: string }
  | { type: "confirmed"; ok: boolean };

/** The preset with this id, or the default. The form never sits on a preset it can't name. */
function presetById(id: string): ProviderPreset {
  return KEY_PRESETS.find((p) => p.id === id) ?? DEFAULT_KEY_PRESET;
}

export function initialKeyForm(): KeyFormState {
  return {
    presetId: DEFAULT_KEY_PRESET.id,
    form: formFor(DEFAULT_KEY_PRESET),
    sending: false,
    confirm: false,
  };
}

export function keyFormReducer(
  state: KeyFormState,
  action: KeyFormAction,
): KeyFormState {
  switch (action.type) {
    case "choose": {
      const preset = presetById(action.presetId);
      // A new provider starts with an empty key: one provider's key is never sent to another.
      return {
        presetId: preset.id,
        form: formFor(preset),
        sending: false,
        confirm: false,
      };
    }
    case "edit":
      return { ...state, form: { ...state.form, ...action.patch } };
    case "problem":
      return { ...state, message: { tone: "error", text: action.text } };
    case "sending":
      return { ...state, sending: true, message: undefined };
    case "added":
      return {
        ...state,
        sending: false,
        form: { ...state.form, key: "" },
        message: { tone: "ok", text: `${action.name} is added.` },
      };
    case "refused":
      return {
        ...state,
        sending: false,
        form: { ...state.form, key: "" },
        confirm: action.reauth,
        message: { tone: "error", text: action.text },
      };
    case "confirmed":
      return {
        ...state,
        confirm: false,
        message: action.ok
          ? { tone: "ok", text: "Confirmed. Paste the key again to add it." }
          : state.message,
      };
  }
}

// ── Sign-in polling ─────────────────────────────────────────────────────────────

type PollResult = Awaited<ReturnType<HubClient["providerSignInPoll"]>>;

/** What one sign-in poll means for the screen. Failure text is fixed: the Hub's is never shown. */
export type SignInStep =
  | { kind: "wait" }
  | { kind: "added"; provider: ProviderView }
  | { kind: "ended"; text: string };

export function signInOutcome(poll: PollResult): SignInStep {
  switch (poll.status) {
    case "pending":
      return { kind: "wait" };
    case "ok":
      return { kind: "added", provider: poll.provider };
    case "denied":
      return {
        kind: "ended",
        text: "Sign-in was refused on the provider's page.",
      };
    case "expired":
      return { kind: "ended", text: "The code ran out. Start again." };
    case "failed":
      return { kind: "ended", text: "Sign-in failed. Start again." };
  }
}
