/**
 * U-33: the secure input card — a bot asks for a key or a password (P-08) and the user
 * types it here, masked, straight into `secret.submit`.
 *
 * Presentational with a little local state (masked or shown, typed or empty),
 * like `ApprovalCard`; the call lives in `ChatTab` (App.tsx). What it must hold:
 *
 * - **the value is never React state.** The input is uncontrolled: what the user types
 *   lives in the input element only, is read once on Submit, and the field is emptied
 *   before the value is handed on. It is never a prop, never in the store (no event
 *   carries it) and never in the conversation. JavaScript can't promise the string is
 *   wiped from memory; it can make sure nothing here keeps a reference to it;
 * - autofill, spellcheck and password managers are off: a key must not be offered from,
 *   or saved to, somewhere else, nor sent to a spellcheck service when shown;
 * - the card leads with where the value goes (the `use` the Hub wrote, P-08), and shows
 *   the model's `label` and `purpose` as untrusted text after it;
 * - **tainted runs** (PLAN §3): the warning sits above the purpose and outweighs it. One
 *   Submit is enough: the warning is the confirmation (Sarel 2026-11-28, no "Submit anyway").
 */
import type {
  SecretRequest,
  VaultRequestForm,
  VaultTypedItemType,
  VaultValues,
} from "@bokybot/protocol";
import {
  ErrorCode,
  MAX_TERMINAL_SECRET_CHARS,
  presetHost,
  SECRET_VALUE_MAX,
  VaultItemFields as VaultItemFieldsSchema,
  VaultValues as VaultValuesSchema,
  vaultService,
} from "@bokybot/protocol";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import { SOURCE_LABEL } from "../chat/ApprovalCard.tsx";
import { visible } from "../shared/text.ts";
import {
  VAULT_CARD_CODE_ERROR,
  VAULT_CARD_EXPIRY_ERROR,
  VAULT_CARD_NUMBER_ERROR,
  VAULT_CARD_WARNING,
  VAULT_KEY_ERROR,
  VAULT_LOGIN_VALUE_ERROR,
  VAULT_NAME_ERROR,
  VAULT_TYPE_TEXT,
} from "./vault.ts";

const BACKEND_LABEL: Record<"bitwarden" | "openbao", string> = {
  bitwarden: "Bitwarden",
  openbao: "OpenBao",
};

/**
 * Where the value will be used, in one sentence. The host and the device are what the
 * Hub binds the handle to (H-62), so they are what the user checks before typing.
 */
export function secretUseText(
  request: SecretRequest,
  deviceName?: string,
): string {
  const use = request.use;
  switch (use.kind) {
    case "provider": {
      // The schema guarantees one of them: a host, or a preset that fixes it.
      const host = use.host ?? (use.preset ? presetHost(use.preset) : null);
      const name = use.name ?? use.preset;
      return `Added as an AI provider${name ? ` (${visible(name)})` : ""}. The key is sent only to ${host ?? "an unknown host"}.`;
    }
    case "http":
      return `Used by the Hub in requests to https://${use.host}. It is sent nowhere else.`;
    case "store":
      return `Saved to ${BACKEND_LABEL[use.backend]} as ${visible(use.name)}.`;
    case "file":
      return `Written to the file ${visible(use.path)} on ${deviceName !== undefined ? visible(deviceName) : `device ${use.deviceId}`}.`;
    case "vault":
      return "Saved in your Secret Vault. Your bots use it without seeing it.";
    case "terminal":
      // OB-92: typed once by the device, then Enter; never kept. Only what holds: the
      // device types it only while sudo itself is waiting for it there.
      return `Typed by ${terminalDevice(use, deviceName)} into sudo in its terminal, then Enter, only if sudo itself is still waiting for its password there. It is not saved, and the bot never sees it.`;
    case "sudo":
      // OB-95: held in Hub memory for this run only; forgotten when the run ends.
      return "BokyBot will type it whenever sudo asks during this run, and forgets it when the run ends.";
  }
}

/** OB-92: the device a terminal use types into, by name when it is known. */
function terminalDevice(
  use: { deviceId: string },
  deviceName: string | undefined,
): string {
  return deviceName !== undefined
    ? visible(deviceName)
    : `device ${use.deviceId}`;
}

/**
 * The card's title. OB-92: a terminal card says it is the sudo password on that device, so
 * it can't be mistaken for a key being saved.
 */
export function secretTitleText(
  request: SecretRequest,
  botName?: string,
  deviceName?: string,
): string {
  const who = botName !== undefined ? visible(botName) : "A bot";
  if (request.use.kind === "sudo") {
    return `${who} asks for your sudo password on ${terminalDevice(request.use, deviceName)}.`;
  }
  return request.use.kind === "terminal"
    ? `${who} needs your sudo password on ${terminalDevice(request.use, deviceName)}`
    : `${who} asks for a secret`;
}

/** SV-04: where a card's item may be used, from the form the Hub wrote. */
export function secretItemWhereText(item: VaultRequestForm): string {
  switch (item.type) {
    case "api_key": {
      const known =
        item.service === undefined ? undefined : vaultService(item.service);
      if (known !== undefined && known.id !== "custom") {
        return known.hosts.length > 0
          ? `${known.name}. The key is sent only to ${known.hosts.join(", ")}.`
          : `${known.name}, saved in your Secret Vault. Your bots use it without seeing it.`;
      }
      // SV-11: an unknown key has no sites yet; the first bot use asks for one.
      return "An API key. BokyBot works out the service from the key; the first time a bot uses it on a site, you're asked once and it remembers.";
    }
    case "login": {
      const sites = (item.sites ?? []).map((s) => s.host);
      return sites.length > 0
        ? `A login for ${sites.join(", ")}. Your bots fill it there without seeing the password.`
        : "A login, saved in your Secret Vault.";
    }
    case "card":
      return "A card, saved in your Secret Vault. Your bots use it without seeing the number.";
  }
}

/** SV-04: one line under the title, per type. */
const ITEM_INTRO: Record<VaultTypedItemType, string> = {
  api_key:
    "Paste the key here. It's saved privately and never shows up in chat.",
  login:
    "Enter the login here. It's saved privately and never shows up in chat.",
  card: "Enter the card here. It's saved privately and never shows up in chat.",
};

/** SV-04: an item card's fields, all masked except a name that is not a secret. */
interface ItemField {
  key: string;
  label: string;
  masked: boolean;
  inputMode?: "numeric" | "text";
  /** SV-11: the name the request carries, for the API key's one plain field. */
  defaultValue?: string;
}

/** SV-04: the keep-for picker; "Always" sends no `expiresIn`. */
export const SECRET_EXPIRY_OPTIONS: readonly {
  kind: string;
  label: string;
  seconds?: number;
}[] = [
  { kind: "never", label: "Always" },
  { kind: "10m", label: "10 min", seconds: 10 * 60 },
  { kind: "1h", label: "1 hour", seconds: 60 * 60 },
  { kind: "1d", label: "1 day", seconds: 24 * 60 * 60 },
  { kind: "1w", label: "1 week", seconds: 7 * 24 * 60 * 60 },
];

/** What the card sends: a plain value, or a vault item's values and expiry (SV-04). */
export type SecretAnswer =
  | { secret: string }
  | {
      values: VaultValues;
      /** SV-11: the name typed on an API key card, when it differs from the request's. */
      name?: string;
      expiresIn?: number;
    };

/** The tainted-run warning (PLAN §3): what the bot read before it asked. */
export function secretTaintText(request: SecretRequest): string {
  const named = (request.taintSources ?? []).map((s) => SOURCE_LABEL[s] ?? s);
  const what = named.length > 0 ? named.join(", ") : "untrusted content";
  return `This request came after the bot read ${what}. It may come from that content rather than from you: check where the value goes before you answer.`;
}

/** OB-92: the device lost track of a password it may have typed. Said as it is. */
export const SECRET_TERMINAL_UNKNOWN =
  "The device didn't confirm whether it typed the password, so it may have been typed. Check the terminal before you type it again.";

/** OB-92: a terminal password whose card was answered, while the device types it. */
export const SECRET_TERMINAL_SUBMITTING =
  "Typing the password into sudo on the device…";

/**
 * OB-92: a terminal password the Hub or the device refused after the user answered — sudo
 * was no longer the one waiting, or the session was gone — ends the request, and nothing
 * was typed.
 */
export const SECRET_TERMINAL_NOT_TYPED =
  "Nothing was typed: sudo was no longer waiting for its password in that terminal, or the device refused. The bot can ask again.";

/** OB-95: the toast a just-given sudo password shows, then nothing (Sarel 2026-11-27). */
export const SUDO_HELD_TOAST = "Sudo password set for this run";

/** How long the sudo toast stays before it fades and goes. */
export const SUDO_TOAST_MS = 3000;

/**
 * OB-95: a sudo password the Hub took leaves no card in the chat: it toasts once, where it
 * was typed, and is gone. Refused ones ("not_entered") still say so in place.
 */
export function secretLeavesNoCard(request: SecretRequest): boolean {
  return (
    request.use.kind === "sudo" &&
    request.status === "submitted" &&
    request.delivery !== "not_entered"
  );
}

/**
 * OB-95: a sudo card that is no longer waiting (taken, cancelled, expired or not used) is
 * gone once the user has sent a message after it was answered (Sarel 2026-11-28). Pending
 * cards always stay.
 */
export function sudoCardCleared(
  request: SecretRequest,
  lastUserMessageAt: number | undefined,
): boolean {
  return (
    request.use.kind === "sudo" &&
    request.status !== "pending" &&
    lastUserMessageAt !== undefined &&
    lastUserMessageAt > (request.resolvedAt ?? request.createdAt)
  );
}

/** The one-line outcome of a request that is no longer waiting. */
export function secretOutcome(
  status: Exclude<SecretRequest["status"], "pending">,
  use?: SecretRequest["use"],
  delivery?: SecretRequest["delivery"],
): string {
  // OB-92: a terminal password is typed, never stored, and never becomes a handle.
  if (use?.kind === "terminal") {
    if (delivery === "unknown") return SECRET_TERMINAL_UNKNOWN;
    if (delivery === "not_entered") return SECRET_TERMINAL_NOT_TYPED;
    switch (status) {
      case "submitted":
        return "Typed into sudo in the terminal. It was not saved, and the bot never saw it.";
      case "cancelled":
        return "Cancelled. Nothing was typed into the terminal.";
      case "expired":
        return "This request expired. Nothing was typed into the terminal.";
    }
  }
  // OB-95: a run-scoped sudo password is kept in Hub memory until the run ends.
  if (use?.kind === "sudo") {
    if (delivery === "not_entered") {
      return "Not used: the run ended or the device was no longer eligible. Nothing was stored.";
    }
    switch (status) {
      case "submitted":
        return SUDO_HELD_TOAST;
      case "cancelled":
        return "Cancelled. No sudo password was given.";
      case "expired":
        return "This request expired. No sudo password was given.";
    }
  }
  switch (status) {
    case "submitted":
      return "Submitted. The bot gets a handle to it, never the value.";
    case "cancelled":
      return "Cancelled. Nothing was sent.";
    case "expired":
      return "This request expired. Nothing was sent.";
  }
}

/**
 * What to tell the user after a failed submit or cancel. Fixed sentences, as on the
 * approval card: an RPC error's text is never shown (AGENTS.md §4).
 */
export function secretErrorText(error: unknown): string {
  // `?.` so a null/undefined rejection reads as no code; the caller still gets its fixed
  // sentence.
  switch ((error as { code?: unknown } | null | undefined)?.code) {
    case ErrorCode.NotFound:
      return "This request no longer exists.";
    case ErrorCode.Forbidden:
    case ErrorCode.Unauthenticated:
      return "You cannot answer this request.";
    default:
      return "That didn't go through. Type the value again to retry.";
  }
}

/** A submit or cancel the Hub didn't take: the request was already answered or expired. */
export const SECRET_NOT_TAKEN =
  "This request was already answered or has expired. What you just sent was not taken.";

/**
 * What to tell the user after a submit or cancel the Hub answered, or nothing when it went
 * as asked. OB-92: a terminal password says where it really is — being typed, typed or not
 * (the device couldn't say), or refused with nothing typed — never just "not taken".
 */
export function secretAnswerText(
  request: SecretRequest,
  sent: "submit" | "cancel",
  result: {
    status: SecretRequest["status"];
    delivery?: SecretRequest["delivery"];
  },
): string | undefined {
  if (request.use.kind === "terminal") {
    if (result.delivery === "submitting") return SECRET_TERMINAL_SUBMITTING;
    if (result.delivery === "unknown") return SECRET_TERMINAL_UNKNOWN;
    if (sent === "submit" && result.delivery === "not_entered") {
      return SECRET_TERMINAL_NOT_TYPED;
    }
  }
  if (
    request.use.kind === "sudo" &&
    sent === "submit" &&
    result.delivery === "not_entered"
  ) {
    return "Not used: the run ended or the device was no longer eligible. Nothing was stored.";
  }
  return result.status === (sent === "submit" ? "submitted" : "cancelled")
    ? undefined
    : SECRET_NOT_TAKEN;
}

/** A short notice that fades after `SUDO_TOAST_MS` and then renders nothing. */
function Toast({ text }: { text: string }): ReactElement | null {
  const [phase, setPhase] = useState<"shown" | "fading" | "gone">("shown");
  useEffect(() => {
    const fade = setTimeout(() => setPhase("fading"), SUDO_TOAST_MS - 300);
    const gone = setTimeout(() => setPhase("gone"), SUDO_TOAST_MS);
    return () => {
      clearTimeout(fade);
      clearTimeout(gone);
    };
  }, []);
  if (phase === "gone") return null;
  return (
    <p
      role="status"
      className={`fixed top-4 left-1/2 z-50 -translate-x-1/2 rounded-card border border-border bg-surface px-3 py-2 text-sm text-fg shadow-lg transition-opacity duration-300 ${phase === "fading" ? "opacity-0" : "opacity-100"}`}
    >
      {text}
    </p>
  );
}

export interface SecretCardProps {
  request: SecretRequest;
  /** The bot that asks, by name, when it is known. */
  botName?: string | undefined;
  /** The device a `file` use writes to or a `terminal` use types into, by name, when known. */
  deviceName?: string | undefined;
  /** An answer of this card is in flight: every button waits. */
  busy?: boolean;
  /** Why the last answer of this card failed, already safe to show. */
  error?: string | undefined;
  /**
   * Sends the answer. Called once per Submit, after every field has been emptied: a
   * plain request sends `{ secret }`, one with an `item` sends its values (SV-04).
   */
  onSubmit?:
    | ((request: SecretRequest, answer: SecretAnswer) => void)
    | undefined;
  onCancel?: ((request: SecretRequest) => void) | undefined;
}

export function SecretCard({
  request,
  botName,
  deviceName,
  busy = false,
  error,
  onSubmit,
  onCancel,
}: SecretCardProps): ReactElement | null {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [shown, setShown] = useState(false);
  const [filled, setFilled] = useState(false);
  // Only a card answered here toasts; one already answered when the chat opened stays quiet.
  const askedHere = useRef(request.status === "pending");

  if (secretLeavesNoCard(request)) {
    return askedHere.current ? <Toast text={SUDO_HELD_TOAST} /> : null;
  }
  if (request.status !== "pending") {
    return (
      <p className="rounded-card border border-border bg-surface px-3 py-2 text-sm text-muted">
        {secretOutcome(request.status, request.use, request.delivery)}
      </p>
    );
  }
  // OB-92: answered, and the device is typing it: no field, no Cancel (it can't be undone).
  if (request.delivery === "submitting") {
    return (
      <p
        role="status"
        className="rounded-card border border-border bg-surface px-3 py-2 text-sm text-muted"
      >
        {SECRET_TERMINAL_SUBMITTING}
      </p>
    );
  }

  // SV-04: a request that names a vault item shows that type's fields instead of the one
  // masked input.
  if (request.item !== undefined) {
    return (
      <ItemCard
        request={request}
        item={request.item}
        busy={busy}
        error={error}
        onSubmit={onSubmit}
        onCancel={onCancel}
      />
    );
  }

  /** Empties the field and forgets that anything was typed. */
  const clear = () => {
    if (field.current) field.current.value = "";
    setFilled(false);
    setShown(false);
  };

  const submit = () => {
    const input = field.current;
    if (busy || !onSubmit || !input || input.value.length === 0) return;
    const value = input.value;
    clear();
    onSubmit(request, { secret: value });
  };

  const cancel = () => {
    if (busy || !onCancel) return;
    clear();
    onCancel(request);
  };

  const where = secretUseText(request, deviceName);

  return (
    <section
      aria-label="Secret requested"
      aria-busy={busy ? true : undefined}
      className="min-w-0 rounded-card border border-accent bg-surface px-3 py-2"
    >
      <h2 className="text-sm font-semibold">
        {secretTitleText(request, botName, deviceName)}
      </h2>
      {/* The destination leads; the model's label is only the field's label, below the
          warning, so a steered run can't put its own headline above them. */}
      <p className="mt-1 break-words text-sm text-fg">{where}</p>
      {request.use.kind === "terminal" && request.use.command !== undefined ? (
        // OB-92: the whole command, never clipped (the Hub refuses a card it can't show
        // whole): it wraps, and a long one scrolls inside the card. Each argument arrives
        // shell-quoted, so where one ends and the next begins is visible.
        <div className="mt-1 text-xs text-muted">
          Command, as the device reports it:
          <pre
            data-testid="secret-terminal-command"
            className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-border bg-bg px-2 py-1 font-mono text-fg"
          >
            {visible(request.use.command)}
          </pre>
        </div>
      ) : null}

      {request.tainted ? (
        <p
          role="note"
          className="mt-2 rounded-card border-2 border-danger px-2 py-1 text-sm font-semibold text-danger"
        >
          {secretTaintText(request)}
        </p>
      ) : null}
      {request.purpose.length > 0 ? (
        // The bot's reason, readable at body size but plain: the taint warning above stays
        // bold and red, so a steered run's reason can't outweigh it.
        <div className="mt-2 rounded-card border border-border bg-bg px-3 py-2">
          <p className="text-xs font-medium text-muted">Why the bot asks</p>
          <p
            data-testid="secret-purpose"
            className="mt-1 whitespace-pre-wrap break-words text-sm text-fg"
            dir="auto"
          >
            {visible(request.purpose)}
          </p>
        </div>
      ) : null}

      <label
        htmlFor={id}
        className="mt-2 block break-words text-xs text-muted"
        dir="auto"
      >
        {visible(request.label)}
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id={id}
          ref={field}
          type={shown ? "text" : "password"}
          name="bokybot-secret"
          // OB-92: a terminal takes one write of the Hub's cap, less the Enter it adds.
          maxLength={
            request.use.kind === "terminal" || request.use.kind === "sudo"
              ? MAX_TERMINAL_SECRET_CHARS
              : SECRET_VALUE_MAX
          }
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          // Password managers ignore autocomplete="off" on a password field; these
          // keep 1Password, LastPass and Bitwarden from offering or saving the value.
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          disabled={busy}
          onInput={(e) => {
            setFilled(e.currentTarget.value.length > 0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
          }}
          // 16px text: iOS zooms the page into any smaller field it focuses.
          className="min-h-11 min-w-0 flex-1 rounded-card border border-border bg-bg px-2 text-base text-fg"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => setShown((s) => !s)}
          className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
        >
          {shown ? "Hide" : "Show"}
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy || !onCancel}
          onClick={cancel}
          className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !onSubmit || !filled}
          onClick={submit}
          className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
        >
          Submit
        </button>
      </div>
      {busy ? (
        <p role="status" className="mt-2 text-xs text-muted">
          Sending…
        </p>
      ) : null}
    </section>
  );
}

/**
 * SV-04: the typed card — a bot asks for a vault item rather than a value bound to one
 * use, and the user types its fields here (GrokBot's card: a key icon, "Secrets", the
 * type's title, masked fields named by env name where there is one, and a shield line).
 *
 * The value rules are U-33's: every field is uncontrolled, read once on Submit, emptied
 * before the answer leaves, and never kept in state. A tainted run warns above the fields.
 */
function ItemCard({
  request,
  item,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  request: SecretRequest;
  item: VaultRequestForm;
  busy: boolean;
  error?: string | undefined;
  onSubmit?:
    | ((request: SecretRequest, answer: SecretAnswer) => void)
    | undefined;
  onCancel?: ((request: SecretRequest) => void) | undefined;
}): ReactElement {
  const id = useId();
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const [shown, setShown] = useState(false);
  const [filled, setFilled] = useState(false);
  const [validationError, setValidationError] = useState<string>();
  const [keep, setKeep] = useState("never");

  const value = (key: string) => inputs.current[key]?.value ?? "";

  const fields: readonly ItemField[] =
    item.type === "api_key"
      ? [
          // SV-11: a name and a key, nothing else. The name is not a secret, so it stays
          // plain; the key is masked like every value.
          {
            key: "name",
            label: "Name",
            masked: false,
            defaultValue: item.name ?? "API key",
          },
          { key: "key", label: "Key", masked: true },
        ]
      : item.type === "login"
        ? [
            { key: "username", label: "Username", masked: false },
            { key: "password", label: "Password", masked: true },
            {
              key: "totp",
              label: "MFA secret or otpauth:// link (optional)",
              masked: true,
            },
          ]
        : [
            { key: "cardholderName", label: "Cardholder name", masked: false },
            {
              key: "number",
              label: "Card number",
              masked: true,
              inputMode: "numeric",
            },
            {
              key: "expMonth",
              label: "Expiry month (MM)",
              masked: false,
              inputMode: "numeric",
            },
            {
              key: "expYear",
              label: "Expiry year (YYYY)",
              masked: false,
              inputMode: "numeric",
            },
            { key: "code", label: "CVC", masked: true, inputMode: "numeric" },
          ];

  /** Whether enough is typed for Submit to be worth trying. */
  const refreshFilled = () => {
    setFilled(
      item.type === "api_key"
        ? value("key") !== ""
        : item.type === "login"
          ? value("username") !== "" || value("password") !== ""
          : value("number") !== "" &&
            value("expMonth") !== "" &&
            value("expYear") !== "",
    );
  };

  /** Every field emptied, before the values are handed on. */
  const clearAll = () => {
    for (const key of Object.keys(inputs.current)) {
      const input = inputs.current[key];
      if (input) input.value = "";
    }
    setFilled(false);
    setShown(false);
    setValidationError(undefined);
  };

  /** The values as typed, validated against the protocol; a fixed sentence on failure. */
  const collect = ():
    | { values: VaultValues; name?: string }
    | { error: string } => {
    switch (item.type) {
      case "api_key": {
        const key = value("key");
        if (key === "") return { error: VAULT_KEY_ERROR };
        const name = value("name").trim();
        const fields = VaultItemFieldsSchema.safeParse({ name });
        if (!fields.success) return { error: VAULT_NAME_ERROR };
        const parsed = VaultValuesSchema.safeParse({ type: "api_key", key });
        return parsed.success
          ? { values: parsed.data, name: fields.data.name }
          : { error: VAULT_KEY_ERROR };
      }
      case "login": {
        const username = value("username");
        const password = value("password");
        const totp = value("totp");
        if (username === "" && password === "")
          return { error: VAULT_LOGIN_VALUE_ERROR };
        const parsed = VaultValuesSchema.safeParse({
          type: "login",
          ...(username !== "" ? { username } : {}),
          ...(password !== "" ? { password } : {}),
          ...(totp !== "" ? { totp } : {}),
        });
        return parsed.success
          ? { values: parsed.data }
          : { error: VAULT_LOGIN_VALUE_ERROR };
      }
      case "card": {
        const number = value("number").trim();
        if (number === "") return { error: VAULT_CARD_NUMBER_ERROR };
        const cardholderName = value("cardholderName");
        const expMonth = value("expMonth").trim();
        const expYear = value("expYear").trim();
        const code = value("code").trim();
        const parsed = VaultValuesSchema.safeParse({
          type: "card",
          ...(cardholderName !== "" ? { cardholderName } : {}),
          number,
          expMonth,
          expYear,
          ...(code !== "" ? { code } : {}),
        });
        if (!parsed.success) {
          const field = parsed.error.issues[0]?.path.join(".");
          return {
            error:
              field === "number"
                ? VAULT_CARD_NUMBER_ERROR
                : field === "code"
                  ? VAULT_CARD_CODE_ERROR
                  : VAULT_CARD_EXPIRY_ERROR,
          };
        }
        return { values: parsed.data };
      }
    }
  };

  const submit = () => {
    if (busy || !onSubmit) return;
    const collected = collect();
    if ("error" in collected) {
      setValidationError(collected.error);
      return;
    }
    const seconds = SECRET_EXPIRY_OPTIONS.find(
      (option) => option.kind === keep,
    )?.seconds;
    clearAll();
    onSubmit(request, {
      values: collected.values,
      ...(collected.name !== undefined ? { name: collected.name } : {}),
      ...(seconds !== undefined ? { expiresIn: seconds } : {}),
    });
  };

  const cancel = () => {
    if (busy || !onCancel) return;
    clearAll();
    onCancel(request);
  };

  const where = secretItemWhereText(item);

  return (
    <section
      aria-label="Secret requested"
      aria-busy={busy ? true : undefined}
      className="min-w-0 rounded-card border border-accent bg-surface px-3 py-2"
    >
      <div className="flex items-center gap-2 text-muted">
        <span aria-hidden>🔑</span>
        <h2 className="text-sm font-semibold">Secrets</h2>
      </div>
      <h3 className="mt-1 text-base font-semibold">
        {VAULT_TYPE_TEXT[item.type]}
      </h3>
      <p className="mt-1 text-sm text-fg">{ITEM_INTRO[item.type]}</p>
      <p className="mt-1 break-words text-xs text-muted">{where}</p>

      {request.tainted ? (
        <p
          role="note"
          className="mt-2 rounded-card border-2 border-danger px-2 py-1 text-sm font-semibold text-danger"
        >
          {secretTaintText(request)}
        </p>
      ) : null}

      {item.type === "card" ? (
        <p className="mt-2 rounded-card border border-danger px-2 py-1 text-xs text-danger">
          {VAULT_CARD_WARNING}
        </p>
      ) : null}

      <div className="mt-2 flex flex-col gap-2">
        {fields.map((field) => (
          <div key={field.key}>
            <label
              htmlFor={`${id}-${field.key}`}
              className="block break-words text-xs text-muted"
              dir="auto"
            >
              {field.label}
            </label>
            <input
              id={`${id}-${field.key}`}
              ref={(el) => {
                inputs.current[field.key] = el;
              }}
              type={field.masked && !shown ? "password" : "text"}
              name={`bokybot-secret-${field.key}`}
              defaultValue={field.defaultValue}
              inputMode={field.inputMode ?? "text"}
              maxLength={field.key === "name" ? 128 : SECRET_VALUE_MAX}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore=""
              data-lpignore="true"
              data-bwignore=""
              disabled={busy}
              onInput={() => {
                refreshFilled();
                setValidationError(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) submit();
              }}
              className="mt-1 min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg"
            />
          </div>
        ))}
      </div>

      <div className="mt-2 flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-keep`} className="block text-xs text-muted">
            Keep
          </label>
          <select
            id={`${id}-keep`}
            value={keep}
            disabled={busy}
            onChange={(e) => setKeep(e.currentTarget.value)}
            className="mt-1 min-h-11 w-full rounded-card border border-border bg-bg px-2 text-sm text-fg"
          >
            {SECRET_EXPIRY_OPTIONS.map((option) => (
              <option key={option.kind} value={option.kind}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => setShown((s) => !s)}
          className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
        >
          {shown ? "Hide" : "Show"}
        </button>
      </div>

      {validationError ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {validationError}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1 text-xs text-muted">
          <span aria-hidden>🛡</span> Stored securely, never shown to your Bot
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy || !onCancel}
            onClick={cancel}
            className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !onSubmit || !filled}
            onClick={submit}
            className="min-h-11 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
          >
            Submit
          </button>
        </div>
      </div>
      {busy ? (
        <p role="status" className="mt-2 text-xs text-muted">
          Sending…
        </p>
      ) : null}
    </section>
  );
}
