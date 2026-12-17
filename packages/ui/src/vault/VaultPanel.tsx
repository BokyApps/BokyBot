/**
 * SV-03: the Secret Vault Settings section (docs/design/secret-vault.md, "The Settings
 * section"). `VaultPanel` is the list, its toolbar, the reveal/edit step-up and the bulk
 * and purge confirmations; `VaultSection` loads the list and the bots and reads the store.
 *
 * What it must hold:
 * - a value is only ever in `vaultReveal`'s result and this component's reveal state, and
 *   is dropped after 30 s (injectable for a test) — never in the store, a cache or a row;
 * - showing and editing need a step-up (`ReauthRequired`): `Reauth` asks, and the same
 *   call is retried once;
 * - deleting, revoking and purging need only the confirmation the design asks for, which
 *   names how many and up to five of them; purging needs the word PURGE typed.
 */
import type { HubClient } from "@bokybot/client";
import {
  useConnection,
  useConnectionState,
  useDevices,
  useVaultItems,
} from "@bokybot/client/react";
import {
  type Bot,
  type BotId,
  type Device,
  ErrorCode,
  type SecretHandle,
  type VaultItem,
  type VaultItemType,
  type VaultTotpCode,
  type VaultValues,
} from "@bokybot/protocol";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { visible } from "../shared/text.ts";
import { useBackDismiss } from "../shell/nav-layer.ts";
import {
  VaultAddForm,
  VaultEditForm,
  VaultPasskeyImport,
} from "./VaultForms.tsx";
import {
  copyWithClear,
  sshInstallCommand,
  totpSecondsLeft,
  VAULT_CARD_WARNING,
  VAULT_EDIT_REAUTH_REASON,
  VAULT_REVEAL_REAUTH_REASON,
  VAULT_TYPE_ICON,
  VAULT_TYPE_TEXT,
  type VaultStatusFilter,
  type VaultTypeFilter,
  vaultBotsText,
  vaultErrorText,
  vaultExpiryText,
  vaultMatchesBot,
  vaultMatchesQuery,
  vaultMatchesStatus,
  vaultSubtitle,
  vaultSudoDevices,
} from "./vault.ts";

/** The calls the panel makes; a test can stub this slice. */
export type VaultPanelClient = Pick<
  HubClient,
  | "vaultAdd"
  | "vaultUpdate"
  | "vaultReveal"
  | "vaultDelete"
  | "vaultRevoke"
  | "vaultPurge"
> &
  Partial<Pick<HubClient, "vaultSshGenerate">>;

/** The section also loads the list and the bots. */
export type VaultClient = VaultPanelClient &
  Pick<HubClient, "vaultList" | "botList">;

const TYPE_CHIPS: readonly { id: VaultTypeFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "api_key", label: "API keys" },
  { id: "login", label: "Logins" },
  { id: "passkey", label: "Passkeys" },
  { id: "card", label: "Cards" },
  { id: "sudo", label: "Sudo" },
  { id: "ssh_key", label: "SSH" },
];

const STATUS_OPTIONS: readonly { id: VaultStatusFilter; label: string }[] = [
  { id: "all", label: "Any status" },
  { id: "active", label: "Active" },
  { id: "revoked", label: "Revoked" },
  { id: "expiring", label: "Expiring soon" },
];

const ADD_TYPES: readonly {
  type: VaultItemType;
  label: string;
}[] = [
  { type: "api_key", label: "API key" },
  { type: "login", label: "Login" },
  { type: "card", label: "Card" },
  { type: "sudo", label: "Sudo password" },
  { type: "ssh_key", label: "SSH credential" },
  { type: "passkey", label: "Passkey" },
];

/** The default reveal window: 30 s, as the design asks. */
export const REVEAL_MS = 30_000;

interface RevealState {
  id: string;
  values: VaultValues;
  totp?: VaultTotpCode;
}

interface EditState {
  item: VaultItem;
  values: VaultValues;
}

interface StepUpState {
  kind: "reveal" | "edit";
  item: VaultItem;
}

type ConfirmKind = "delete" | "revoke" | "restore";

interface ConfirmState {
  kind: ConfirmKind;
  ids: readonly string[];
}

/** "A, B, C, D, E and 2 more": the confirmation names up to five. */
export function vaultNamesSentence(items: readonly VaultItem[]): string {
  const names = items.slice(0, 5).map((item) => visible(item.name));
  const rest = items.length - names.length;
  if (rest > 0) return `${names.join(", ")} and ${rest} more`;
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function TypeIcon({ type }: { type: VaultItemType }) {
  return (
    <span
      role="img"
      aria-label={VAULT_TYPE_TEXT[type]}
      className="shrink-0 text-lg"
    >
      {VAULT_TYPE_ICON[type]}
    </span>
  );
}

function RevealedField({
  label,
  value,
  onCopy,
  multiline = false,
}: {
  label: string;
  value: string;
  onCopy: (value: string) => void;
  multiline?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <dt className="text-xs font-medium text-muted">{label}</dt>
        <button
          type="button"
          onClick={() => onCopy(value)}
          className="min-h-10 shrink-0 rounded-card border border-border px-3 text-xs font-medium text-fg"
        >
          Copy {label.toLowerCase()}
        </button>
      </div>
      <dd className="w-full min-w-0">
        {multiline ? (
          <pre className="max-h-48 w-full min-w-0 overflow-x-auto overflow-y-auto whitespace-pre-wrap break-all rounded-card border border-border bg-surface p-2 font-mono text-xs text-fg">
            {value}
          </pre>
        ) : (
          <span className="block w-full min-w-0 overflow-x-auto break-all rounded-card border border-border bg-surface px-2.5 py-2 font-mono text-sm text-fg">
            {value}
          </span>
        )}
      </dd>
    </div>
  );
}

/** The revealed values, masked nowhere: the step-up has already happened. */
function RevealedValues({
  values,
  totp,
  now,
  sshUsername,
  sudoUsesSshPassword,
  onCopy,
  onCopyPublic,
  onCopyInstall,
  onRenew,
}: {
  values: VaultValues;
  totp: VaultTotpCode | undefined;
  now: number;
  sshUsername?: string | undefined;
  sudoUsesSshPassword?: boolean | undefined;
  onCopy: (value: string) => void;
  onCopyPublic?: (value: string) => void;
  onCopyInstall?: (value: string) => void;
  onRenew: () => void;
}) {
  return (
    <dl
      aria-label="Revealed values"
      className="mt-2 flex min-w-0 flex-col gap-3 rounded-card border border-border bg-bg p-3"
    >
      {values.type === "api_key" ? (
        <RevealedField label="Key" value={values.key} onCopy={onCopy} />
      ) : null}
      {values.type === "login" ? (
        <>
          {values.username !== undefined ? (
            <RevealedField
              label="Username"
              value={values.username}
              onCopy={onCopy}
            />
          ) : null}
          {values.password !== undefined ? (
            <RevealedField
              label="Password"
              value={values.password}
              onCopy={onCopy}
            />
          ) : null}
          {totp !== undefined ? (
            totp.validUntil <= now ? (
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <dt className="text-xs font-medium text-muted">Code</dt>
                  <button
                    type="button"
                    onClick={onRenew}
                    className="min-h-10 shrink-0 rounded-card border border-border px-3 text-xs font-medium text-fg"
                  >
                    Show again for a new code
                  </button>
                </div>
                <dd className="w-full min-w-0 text-sm text-muted">
                  This code has expired.
                </dd>
              </div>
            ) : (
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <dt className="text-xs font-medium text-muted">Code</dt>
                  <button
                    type="button"
                    onClick={() => onCopy(totp.code)}
                    className="min-h-10 shrink-0 rounded-card border border-border px-3 text-xs font-medium text-fg"
                  >
                    Copy code
                  </button>
                </div>
                <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                  <dd className="font-mono text-base font-semibold tracking-widest text-fg">
                    {totp.code}
                  </dd>
                  <span className="text-xs text-muted">
                    valid for {totpSecondsLeft(totp.validUntil, now)} s
                  </span>
                </div>
              </div>
            )
          ) : null}
        </>
      ) : null}
      {values.type === "sudo" ? (
        <>
          {sshUsername !== undefined ? (
            <RevealedField
              label="SSH username"
              value={sshUsername}
              onCopy={onCopy}
            />
          ) : null}
          <RevealedField
            label="Sudo password"
            value={values.password}
            onCopy={onCopy}
          />
        </>
      ) : null}
      {values.type === "ssh_key" ? (
        values.password !== undefined ? (
          <>
            {sshUsername !== undefined ? (
              <RevealedField
                label="Username"
                value={sshUsername}
                onCopy={onCopy}
              />
            ) : null}
            <RevealedField
              label="Password"
              value={values.password}
              onCopy={onCopy}
            />
            {values.sudoPassword !== undefined ? (
              <RevealedField
                label="Sudo password"
                value={values.sudoPassword}
                onCopy={onCopy}
              />
            ) : sudoUsesSshPassword ? (
              <div className="flex min-w-0 flex-col gap-1">
                <dt className="text-xs font-medium text-muted">Sudo</dt>
                <dd className="text-sm text-fg">Uses SSH password</dd>
              </div>
            ) : null}
          </>
        ) : (
          <>
            {values.publicKey !== undefined ? (
              <>
                <RevealedField
                  label="Public key"
                  value={values.publicKey}
                  onCopy={onCopyPublic ?? onCopy}
                />
                <RevealedField
                  label="Install command"
                  value={sshInstallCommand(values.publicKey)}
                  onCopy={onCopyInstall ?? onCopyPublic ?? onCopy}
                  multiline
                />
              </>
            ) : null}
            {values.privateKey !== undefined ? (
              <RevealedField
                label="Private key"
                value={values.privateKey}
                onCopy={onCopy}
                multiline
              />
            ) : null}
            {values.passphrase !== undefined ? (
              <RevealedField
                label="Passphrase"
                value={values.passphrase}
                onCopy={onCopy}
              />
            ) : null}
            {values.sudoPassword !== undefined ? (
              <RevealedField
                label="Sudo password"
                value={values.sudoPassword}
                onCopy={onCopy}
              />
            ) : null}
          </>
        )
      ) : null}
      {values.type === "card" ? (
        <>
          {values.cardholderName !== undefined ? (
            <RevealedField
              label="Cardholder"
              value={values.cardholderName}
              onCopy={onCopy}
            />
          ) : null}
          <RevealedField label="Number" value={values.number} onCopy={onCopy} />
          <RevealedField
            label="Expiry"
            value={`${values.expMonth}/${values.expYear}`}
            onCopy={onCopy}
          />
          {values.code !== undefined ? (
            <RevealedField label="CVC" value={values.code} onCopy={onCopy} />
          ) : null}
        </>
      ) : null}
      {values.type === "passkey" ? (
        <>
          <RevealedField
            label="Credential"
            value={values.credentialId}
            onCopy={onCopy}
          />
          <RevealedField label="Site" value={values.rpId} onCopy={onCopy} />
          {values.userName !== undefined ? (
            <RevealedField
              label="User"
              value={values.userName}
              onCopy={onCopy}
            />
          ) : null}
        </>
      ) : null}
      {values.note !== undefined ? (
        <RevealedField label="Note" value={values.note} onCopy={onCopy} />
      ) : null}
      <p className="text-xs text-muted">
        These disappear after 30 seconds. Copy what you need now.
      </p>
    </dl>
  );
}

/**
 * OB-77 (Sol's review of #492): a vault confirmation takes focus when it opens, Escape
 * cancels it, and focus goes back to what opened it. Settings' overlay stands aside while
 * it is up, so Escape closes this, not the whole of Settings.
 */
function useConfirmFocus(onCancel: () => void) {
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef(onCancel);
  useEffect(() => {
    cancel.current = onCancel;
  }, [onCancel]);
  useEffect(() => {
    const opener = document.activeElement;
    box.current?.querySelector<HTMLElement>("button, input")?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancel.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return box;
}

function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
  danger = false,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
}) {
  const heading = useId();
  const box = useConfirmFocus(onCancel);
  useBackDismiss(true, onCancel, "vault-confirm");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={heading}
        className="flex w-full max-w-md flex-col gap-3 rounded-card border border-border bg-bg p-4"
      >
        <h2 id={heading} className="text-base font-semibold">
          {title}
        </h2>
        <p className="break-words text-sm text-fg">{body}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-11 rounded-card border border-border px-4 text-sm text-fg"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`min-h-11 rounded-card px-4 text-sm font-semibold text-accent-fg ${danger ? "bg-danger" : "bg-accent"}`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function PurgeDialog({
  onConfirm,
  onCancel,
}: {
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  const heading = useId();
  const input = useId();
  const [word, setWord] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useConfirmFocus(onCancel);
  useBackDismiss(true, onCancel, "vault-purge");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby={heading}
        className="flex w-full max-w-md flex-col gap-3 rounded-card border-2 border-danger bg-bg p-4"
      >
        <h2 id={heading} className="text-base font-semibold text-danger">
          Emergency Purge
        </h2>
        <p className="text-sm text-fg">
          This deletes every vault item, every saved chat secret and every held
          secret. Brains&apos; keys and sign-ins are not touched.
        </p>
        <label htmlFor={input} className="flex flex-col gap-1 text-sm">
          <span className="text-xs text-muted">Type PURGE to confirm</span>
          <input
            id={input}
            value={word}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setWord(e.currentTarget.value)}
            className="min-h-11 w-full rounded-card border border-border bg-bg px-2 text-base text-fg"
          />
        </label>
        <div className="flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="min-h-11 rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || word !== "PURGE"}
            onClick={() => {
              setBusy(true);
              void onConfirm().finally(() => setBusy(false));
            }}
            className="min-h-11 rounded-card bg-danger px-4 text-sm font-semibold text-accent-fg disabled:opacity-50"
          >
            Purge everything
          </button>
        </div>
      </div>
    </div>
  );
}

export interface VaultPanelProps {
  items: readonly VaultItem[];
  bots?: readonly Bot[];
  /** SV-12: the user's own devices, for a sudo password's picker and its row. */
  devices?: readonly Device[];
  client: VaultPanelClient;
  api?: AuthApi | undefined;
  totp?: boolean;
  /** The clock the rows read; a fixed one keeps a test and the proof stable. */
  now?: number | (() => number);
  /** How long revealed values stay: 30 s, injectable for a test. */
  revealMs?: number;
  initialSearch?: string;
  initialType?: VaultTypeFilter;
  initialStatus?: VaultStatusFilter;
  initialBot?: BotId | "all";
  /** The proof renders these states directly; a click sets the same state. */
  initialAdd?: VaultItemType | null;
  initialReveal?: RevealState;
  initialPurgeOpen?: boolean;
}

export function VaultPanel({
  items,
  bots = [],
  devices = [],
  client,
  api,
  totp,
  now,
  revealMs = REVEAL_MS,
  initialSearch = "",
  initialType = "all",
  initialStatus = "all",
  initialBot = "all",
  initialAdd = null,
  initialReveal,
  initialPurgeOpen = false,
}: VaultPanelProps): ReactElement {
  const [search, setSearch] = useState(initialSearch);
  const [type, setType] = useState<VaultTypeFilter>(initialType);
  const [status, setStatus] = useState<VaultStatusFilter>(initialStatus);
  const [botFilter, setBotFilter] = useState<BotId | "all">(initialBot);
  const [addType, setAddType] = useState<VaultItemType | null>(initialAdd);
  const [addMenu, setAddMenu] = useState(false);
  const [revealed, setRevealed] = useState<RevealState | undefined>(
    initialReveal,
  );
  const [edit, setEdit] = useState<EditState>();
  const [generatedSsh, setGeneratedSsh] = useState<VaultItem>();
  const [stepUp, setStepUp] = useState<StepUpState>();
  // A save-triggered step-up: the edit form parks its call here and retries it once.
  const [formReauth, setFormReauth] = useState<{
    reason: string;
    resolve: (ok: boolean) => void;
  }>();
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    new Set<string>(),
  );
  const [selectMode, setSelectMode] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState>();
  const [purgeOpen, setPurgeOpen] = useState(initialPurgeOpen);
  const [, setTick] = useState(0);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const clock = () => (typeof now === "function" ? now() : (now ?? Date.now()));

  useEffect(
    () => () => {
      if (hideTimer.current !== undefined) clearTimeout(hideTimer.current);
    },
    [],
  );

  // The TOTP countdown: one tick a second while a code is on screen.
  useEffect(() => {
    if (revealed?.totp === undefined) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [revealed]);

  const scheduleHide = () => {
    if (hideTimer.current !== undefined) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setRevealed(undefined), revealMs);
  };

  const shown = items.filter(
    (item) =>
      vaultMatchesQuery(item, search) &&
      (type === "all" || item.type === type) &&
      vaultMatchesStatus(item, status, clock()) &&
      vaultMatchesBot(item, botFilter),
  );

  const revealFor = async (
    item: VaultItem,
    kind: "reveal" | "edit",
    retried = false,
  ) => {
    setBusyId(item.id);
    setError(undefined);
    setMessage(undefined);
    try {
      const result = await client.vaultReveal(item.id as SecretHandle);
      if (kind === "reveal") {
        setRevealed({
          id: item.id,
          values: result.values,
          ...(result.totp !== undefined ? { totp: result.totp } : {}),
        });
        scheduleHide();
      } else {
        setEdit({ item, values: result.values });
      }
    } catch (e) {
      if (
        (e as { code?: unknown }).code === ErrorCode.ReauthRequired &&
        api !== undefined &&
        !retried
      ) {
        setStepUp({ kind, item });
      } else {
        setError(vaultErrorText(e));
      }
    } finally {
      setBusyId(undefined);
    }
  };

  const confirmedStepUp = async (ok: boolean) => {
    const parked = stepUp;
    setStepUp(undefined);
    if (ok && parked) await revealFor(parked.item, parked.kind, true);
  };

  /** Opens the same step-up for a save and resolves once it is confirmed or cancelled. */
  const requestStepUp = (reason: string) =>
    new Promise<boolean>((resolve) => setFormReauth({ reason, resolve }));

  const finishFormStepUp = (ok: boolean) => {
    const parked = formReauth;
    setFormReauth(undefined);
    parked?.resolve(ok);
  };

  const copy = async (value: string) => {
    const clipboard =
      typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    const copied = await copyWithClear(clipboard, value, revealMs);
    setMessage(
      copied
        ? "Copied. The clipboard is cleared when the value hides."
        : "Couldn't copy: this browser didn't allow it.",
    );
  };

  const copyPublicText = async (value: string, successMessage: string) => {
    const clipboard =
      typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard) {
      setMessage("Couldn't copy: this browser didn't allow it.");
      return;
    }
    try {
      await clipboard.writeText(value);
      setMessage(successMessage);
    } catch {
      setMessage("Couldn't copy: this browser didn't allow it.");
    }
  };

  const selectedItems = items.filter((item) => selected.has(item.id));

  const toggleSelected = (id: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const runConfirm = async () => {
    const action = confirm;
    if (!action) return;
    setConfirm(undefined);
    setError(undefined);
    setMessage(undefined);
    try {
      if (action.kind === "delete") {
        const { deleted } = await client.vaultDelete(
          action.ids as SecretHandle[],
        );
        setMessage(`${deleted} deleted.`);
      } else {
        const { changed } = await client.vaultRevoke(
          action.ids as SecretHandle[],
          action.kind === "revoke",
        );
        setMessage(
          `${changed} ${action.kind === "revoke" ? "revoked" : "restored"}.`,
        );
      }
      setSelected(new Set<string>());
      setSelectMode(false);
      if (revealed && action.ids.includes(revealed.id)) setRevealed(undefined);
      if (edit && action.ids.includes(edit.item.id)) setEdit(undefined);
      if (generatedSsh && action.ids.includes(generatedSsh.id))
        setGeneratedSsh(undefined);
    } catch (e) {
      setError(vaultErrorText(e));
    }
  };

  const purge = async () => {
    try {
      const { deleted } = await client.vaultPurge("PURGE");
      setPurgeOpen(false);
      setRevealed(undefined);
      setEdit(undefined);
      setGeneratedSsh(undefined);
      setSelected(new Set<string>());
      setMessage(`${deleted} deleted.`);
    } catch (e) {
      setPurgeOpen(false);
      setError(vaultErrorText(e));
    }
  };

  const confirmBody = (action: ConfirmState) => {
    const chosen = items.filter((item) => action.ids.includes(item.id));
    const who = vaultNamesSentence(chosen);
    switch (action.kind) {
      case "delete":
        return `Delete ${chosen.length === 1 ? "this item" : `${chosen.length} items`} and their values? This can't be undone. ${who}`;
      case "revoke":
        return `Revoke ${chosen.length === 1 ? "this item" : `${chosen.length} items`}? No bot can use them until you restore them. ${who}`;
      case "restore":
        return `Restore ${chosen.length === 1 ? "this item" : `${chosen.length} items`}? The bots you chose can use them again. ${who}`;
    }
  };

  return (
    <section aria-label="Secret Vault" className="flex min-w-0 flex-col gap-4">
      {stepUp && api ? (
        <Reauth
          api={api}
          totp={totp ?? false}
          reason={
            stepUp.kind === "reveal"
              ? VAULT_REVEAL_REAUTH_REASON
              : VAULT_EDIT_REAUTH_REASON
          }
          onDone={confirmedStepUp}
        />
      ) : null}

      {formReauth && api ? (
        <Reauth
          api={api}
          totp={totp ?? false}
          reason={formReauth.reason}
          onDone={finishFormStepUp}
        />
      ) : null}

      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <input
            type="search"
            aria-label="Search vault"
            placeholder="Search name, service or site"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            className="min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 text-base text-fg sm:flex-1"
          />
          <div className="flex shrink-0 items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setSelectMode((on) => !on)}
              aria-pressed={selectMode}
              className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg"
            >
              Select
            </button>
            <div className="relative shrink-0">
              <button
                type="button"
                aria-label="Add"
                aria-expanded={addMenu}
                onClick={() => setAddMenu((open) => !open)}
                className="min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg"
              >
                Add
              </button>
              {addMenu ? (
                <div className="absolute right-0 z-20 mt-1 flex w-44 max-w-[calc(100vw-3rem)] flex-col rounded-card border border-border bg-surface p-1 shadow-lg">
                  {ADD_TYPES.map((entry) => (
                    <button
                      key={entry.type}
                      type="button"
                      onClick={() => {
                        setAddType(entry.type);
                        setAddMenu(false);
                        setEdit(undefined);
                      }}
                      className="min-h-11 rounded-card px-3 text-left text-sm text-fg hover:bg-surface-2"
                    >
                      {entry.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {TYPE_CHIPS.map((chip) => (
            <button
              key={chip.id}
              type="button"
              aria-pressed={type === chip.id}
              onClick={() => setType(chip.id)}
              className={`min-h-10 rounded-card border px-3 text-sm ${type === chip.id ? "border-accent bg-accent text-accent-fg" : "border-border text-fg"}`}
            >
              {chip.label}
            </button>
          ))}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select
            aria-label="Status"
            value={status}
            onChange={(e) =>
              setStatus(e.currentTarget.value as VaultStatusFilter)
            }
            className="min-h-11 min-w-0 max-w-full flex-1 rounded-card border border-border bg-bg px-2 text-sm text-fg sm:flex-none"
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <select
            aria-label="Bot"
            value={botFilter}
            onChange={(e) =>
              setBotFilter(e.currentTarget.value as BotId | "all")
            }
            className="min-h-11 min-w-0 max-w-full flex-1 rounded-card border border-border bg-bg px-2 text-sm text-fg sm:flex-none"
          >
            <option value="all">All bots</option>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
          {selectMode ? (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={
                  shown.length > 0 &&
                  shown.every((item) => selected.has(item.id))
                }
                onChange={(e) => {
                  setSelected(
                    e.currentTarget.checked
                      ? new Set(shown.map((item) => item.id))
                      : new Set<string>(),
                  );
                }}
              />
              Select all shown
            </label>
          ) : null}
        </div>

        {selectMode ? (
          <div className="flex min-w-0 flex-wrap gap-2">
            <button
              type="button"
              aria-label="Delete selected"
              disabled={selectedItems.length === 0}
              onClick={() =>
                setConfirm({
                  kind: "delete",
                  ids: selectedItems.map((item) => item.id),
                })
              }
              className="min-h-11 rounded-card border border-danger px-3 text-sm text-danger disabled:opacity-50"
            >
              Delete
            </button>
            <button
              type="button"
              disabled={
                selectedItems.length === 0 ||
                selectedItems.every((item) => item.status === "revoked")
              }
              onClick={() =>
                setConfirm({
                  kind: "revoke",
                  ids: selectedItems
                    .filter((item) => item.status === "active")
                    .map((item) => item.id),
                })
              }
              className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
            >
              Revoke
            </button>
            {selectedItems.some((item) => item.status === "revoked") ? (
              <button
                type="button"
                onClick={() =>
                  setConfirm({
                    kind: "restore",
                    ids: selectedItems
                      .filter((item) => item.status === "revoked")
                      .map((item) => item.id),
                  })
                }
                className="min-h-11 rounded-card border border-border px-3 text-sm text-fg"
              >
                Restore
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {addType !== null ? (
        <div className="min-w-0 rounded-card border border-border bg-surface p-3">
          {addType === "passkey" ? (
            <VaultPasskeyImport
              client={client}
              onClose={() => setAddType(null)}
            />
          ) : (
            <VaultAddForm
              key={addType}
              type={addType}
              client={client}
              bots={bots}
              devices={devices}
              sshItems={items.filter((i) => i.type === "ssh_key")}
              now={clock}
              onDone={() => setAddType(null)}
              onCancel={() => setAddType(null)}
              onSshGenerated={(item) => setGeneratedSsh(item)}
            />
          )}
        </div>
      ) : null}

      {edit ? (
        <div className="min-w-0 rounded-card border border-border bg-surface p-3">
          <VaultEditForm
            key={edit.item.id}
            item={edit.item}
            values={edit.values}
            devices={devices}
            sshItems={items.filter((i) => i.type === "ssh_key")}
            client={client}
            bots={bots}
            now={clock}
            onDone={() => setEdit(undefined)}
            onCancel={() => setEdit(undefined)}
            {...(api !== undefined
              ? { requestStepUp: () => requestStepUp(VAULT_EDIT_REAUTH_REASON) }
              : {})}
          />
        </div>
      ) : null}

      {generatedSsh?.publicKey ? (
        <section
          aria-label="Install SSH public key"
          className="flex min-w-0 flex-col gap-2.5 rounded-card border border-accent bg-surface p-3"
        >
          <h3 className="break-words text-sm font-semibold text-fg">
            Install public key for {visible(generatedSsh.name)}
          </h3>
          <p className="text-xs text-muted">
            Copy and paste this one-liner on your target device (for example in
            JuiceSSH or any terminal) to authorize this key:
          </p>
          <pre className="w-full min-w-0 overflow-x-auto whitespace-pre-wrap break-all select-all rounded-card border border-border bg-bg p-2.5 font-mono text-xs text-fg">
            {sshInstallCommand(generatedSsh.publicKey)}
          </pre>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                if (generatedSsh.publicKey) {
                  void copyPublicText(
                    sshInstallCommand(generatedSsh.publicKey),
                    "Copied install command.",
                  );
                }
              }}
              className="min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg"
            >
              Copy install command
            </button>
            <button
              type="button"
              onClick={() => {
                if (generatedSsh.publicKey) {
                  void copyPublicText(
                    generatedSsh.publicKey,
                    "Copied public key.",
                  );
                }
              }}
              className="min-h-11 rounded-card border border-border px-3 text-sm text-fg"
            >
              Copy public key
            </button>
            <button
              type="button"
              onClick={() => setGeneratedSsh(undefined)}
              className="min-h-11 rounded-card border border-border px-3 text-sm text-fg"
            >
              Done
            </button>
          </div>
        </section>
      ) : null}

      <div>
        <h2 className="text-base font-semibold">Your items</h2>
        <p className="mt-1 text-xs text-muted">
          Values stay in the Hub: a bot gets a handle, and you see a value only
          after a fresh sign-in. Searching never looks inside one.
        </p>
      </div>

      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {shown.length === 0 ? (
        <p className="text-sm text-muted">
          {items.length === 0
            ? "Your vault is empty. Add a key, a login, a passkey, a card or a sudo password."
            : "Nothing matches that search or filter."}
        </p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2">
          {shown.map((item) => {
            const expiry = vaultExpiryText(item.expiresAt, clock());
            const isRevealed = revealed?.id === item.id;
            const busy = busyId === item.id;
            return (
              <li
                key={item.id}
                className="min-w-0 rounded-card border border-border bg-surface p-3"
              >
                <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    {selectMode ? (
                      <input
                        type="checkbox"
                        aria-label={`Select ${item.name}`}
                        checked={selected.has(item.id)}
                        onChange={(e) =>
                          toggleSelected(item.id, e.currentTarget.checked)
                        }
                        className="mt-1 size-5 shrink-0"
                      />
                    ) : null}
                    <TypeIcon type={item.type} />
                    <div className="min-w-0 flex-1">
                      <p className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="break-words [overflow-wrap:anywhere] font-medium text-fg">
                          {visible(item.name)}
                        </span>
                        {item.type === "ssh_key" && item.hasSudoPassword ? (
                          <span className="rounded-card border border-border px-2 py-0.5 text-xs text-muted">
                            Sudo
                          </span>
                        ) : null}
                        {item.status === "revoked" ? (
                          <span className="rounded-card border border-border px-2 py-0.5 text-xs text-muted">
                            Revoked
                          </span>
                        ) : null}
                      </p>
                      <p className="break-words [overflow-wrap:anywhere] text-sm text-muted">
                        {visible(vaultSubtitle(item, devices, items))}
                      </p>
                      <p className="break-words [overflow-wrap:anywhere] text-xs text-muted">
                        {vaultBotsText(item, bots)}
                        {expiry !== undefined ? ` · ${expiry}` : ""}
                      </p>
                      <p className="font-mono text-sm text-muted">••••••••</p>
                    </div>
                  </div>
                  <div className="flex w-full min-w-0 flex-wrap gap-2 sm:w-auto sm:justify-end">
                    {item.type === "ssh_key" && item.publicKey ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (item.publicKey) {
                              void copyPublicText(
                                sshInstallCommand(item.publicKey),
                                "Copied install command.",
                              );
                            }
                          }}
                          className="min-h-10 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50"
                        >
                          Copy install command
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (item.publicKey) {
                              void copyPublicText(
                                item.publicKey,
                                "Copied public key.",
                              );
                            }
                          }}
                          className="min-h-10 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50"
                        >
                          Copy public key
                        </button>
                      </>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        isRevealed
                          ? setRevealed(undefined)
                          : void revealFor(item, "reveal")
                      }
                      className="min-h-10 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50"
                    >
                      {isRevealed ? "Hide" : "Show"}
                    </button>
                    {item.source !== "legacy" && item.type !== "passkey" ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void revealFor(item, "edit")}
                        className="min-h-10 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50"
                      >
                        Edit
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        setConfirm({ kind: "delete", ids: [item.id] })
                      }
                      className="min-h-10 rounded-card border border-danger px-3 py-1.5 text-xs font-medium text-danger disabled:opacity-50"
                    >
                      Delete
                    </button>
                  </div>
                </div>
                {isRevealed && revealed ? (
                  <RevealedValues
                    values={revealed.values}
                    totp={revealed.totp}
                    now={clock()}
                    sshUsername={item.sshUsername}
                    sudoUsesSshPassword={item.sudoUsesSshPassword}
                    onCopy={(value) => void copy(value)}
                    onCopyPublic={(value) =>
                      void copyPublicText(value, "Copied public key.")
                    }
                    onCopyInstall={(value) =>
                      void copyPublicText(value, "Copied install command.")
                    }
                    onRenew={() => void revealFor(item, "reveal")}
                  />
                ) : null}
                {item.type === "card" && isRevealed ? (
                  <p role="note" className="mt-2 text-xs text-danger">
                    {VAULT_CARD_WARNING}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <section
        aria-label="Danger zone"
        className="flex min-w-0 flex-col gap-2 rounded-card border border-danger p-3"
      >
        <h2 className="text-base font-semibold text-danger">Danger zone</h2>
        <p className="text-sm text-muted">
          Emergency Purge deletes every vault item, every saved chat secret and
          every held secret. Brains&apos; keys and sign-ins are not touched.
        </p>
        <button
          type="button"
          onClick={() => setPurgeOpen(true)}
          className="min-h-11 self-start rounded-card border-2 border-danger px-4 text-sm font-semibold text-danger"
        >
          Emergency Purge…
        </button>
      </section>

      {confirm ? (
        <ConfirmDialog
          title={
            confirm.kind === "delete"
              ? "Delete items"
              : confirm.kind === "revoke"
                ? "Revoke items"
                : "Restore items"
          }
          body={confirmBody(confirm)}
          confirmLabel={
            confirm.kind === "delete"
              ? "Delete"
              : confirm.kind === "revoke"
                ? "Revoke"
                : "Restore"
          }
          danger={confirm.kind === "delete"}
          onConfirm={() => void runConfirm()}
          onCancel={() => setConfirm(undefined)}
        />
      ) : null}

      {purgeOpen ? (
        <PurgeDialog onConfirm={purge} onCancel={() => setPurgeOpen(false)} />
      ) : null}
    </section>
  );
}

const LOAD_FAILED = "Couldn't load your vault. Try again later.";

/**
 * The Settings section: the vault items from the store (loaded with `vault.list`), the
 * bots the picker offers, and the panel. Needs a `HubProvider` above it.
 */
export function VaultSection({
  client,
  api,
  totp,
  initialItems,
  initialBots,
  initialDevices,
  now,
  revealMs,
}: {
  client: VaultClient;
  api?: AuthApi | undefined;
  totp?: boolean;
  /** Skips the first load: the visual proof's static render has no effects. */
  initialItems?: readonly VaultItem[];
  initialBots?: readonly Bot[];
  initialDevices?: readonly Device[];
  now?: number | (() => number);
  revealMs?: number;
}): ReactElement {
  const stored = useVaultItems();
  const connection = useConnectionState();
  const userId = useConnection().user?.id;
  // SV-12: the devices come from the store the Hub keeps live; only the user's own count.
  const storedDevices = useDevices();
  const devices = initialDevices ?? vaultSudoDevices(storedDevices, userId);
  const [bots, setBots] = useState<readonly Bot[]>(initialBots ?? []);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (initialItems !== undefined) return;
    // A child's effect runs before `HubProvider`'s connect, so the first call would be
    // refused ("call connect()"); read the list once the socket is live, and again after
    // a reconnect (which may have missed events).
    if (connection !== "live" && connection !== "syncing") return;
    let live = true;
    client
      .vaultList()
      .then(() => {
        if (live) setError(undefined);
      })
      .catch(() => {
        if (live) setError(LOAD_FAILED);
      });
    return () => {
      live = false;
    };
  }, [client, initialItems, connection]);

  useEffect(() => {
    if (initialBots !== undefined) return;
    if (connection !== "live" && connection !== "syncing") return;
    let live = true;
    void client
      .botList()
      .then((result) => {
        if (live) setBots(result.bots);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [client, initialBots, connection]);

  const items = initialItems ?? stored;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <VaultPanel
        items={items}
        bots={bots}
        devices={devices}
        client={client}
        {...(api !== undefined ? { api } : {})}
        {...(totp !== undefined ? { totp } : {})}
        {...(now !== undefined ? { now } : {})}
        {...(revealMs !== undefined ? { revealMs } : {})}
      />
    </div>
  );
}
