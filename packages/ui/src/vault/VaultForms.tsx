/**
 * SV-03: the Secret Vault's add, edit and passkey-import forms. Presentational with local
 * form state, like `SecretCard`: what a person types lives in React state only until it is
 * handed to `vault.add`/`vault.update`, and a successful save clears every secret field
 * before the form closes. Validation and its fixed sentences are in `vault.ts`.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotId,
  type Device,
  ErrorCode,
  type SecretHandle,
  type VaultBots,
  type VaultItem,
  type VaultValues,
  vaultService,
} from "@bokybot/protocol";
import {
  type CSSProperties,
  type FormEvent,
  type ReactElement,
  useId,
  useRef,
  useState,
} from "react";
import {
  bitwardenPasskeys,
  DEFAULT_EXPIRY,
  VAULT_API_KEY_HOSTS_LIMIT_ERROR,
  VAULT_API_KEY_HOSTS_MAX,
  VAULT_CARD_WARNING,
  VAULT_EXPIRY_OPTIONS,
  VAULT_PASSKEY_HELP,
  VAULT_SSH_HELP,
  VAULT_SUDO_HELP,
  type VaultApiKeyDraft,
  type VaultCardDraft,
  type VaultExpiryChoice,
  type VaultFormBase,
  type VaultFormType,
  type VaultLoginDraft,
  type VaultSiteDraft,
  type VaultSshKeyDraft,
  type VaultSudoDraft,
  validateApiKeyHostEntry,
  vaultErrorText,
  vaultPayload,
  vaultSshGeneratePayload,
} from "./vault.ts";
export type VaultFormClient = Pick<HubClient, "vaultAdd" | "vaultUpdate"> &
  Partial<Pick<HubClient, "vaultSshGenerate">>;

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg";
const labelClass = "flex min-w-0 flex-col gap-1 text-sm text-fg";

function Field({ label, children }: { label: string; children: ReactElement }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control (input, textarea or select) is the label's child
    <label className={labelClass}>
      <span className="text-xs text-muted">{label}</span>
      {children}
    </label>
  );
}

/** A secret input: masked until Show, and kept away from passwords managers and fill. */
export function SecretInput({
  label,
  value,
  onChange,
  autoComplete = "off",
  disabled = false,
  id,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  disabled?: boolean;
  id?: string;
}) {
  const [shown, setShown] = useState(false);
  const generated = useId();
  const fieldId = id ?? generated;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-sm text-fg">
      <label htmlFor={fieldId} className="text-xs text-muted">
        {label}
      </label>
      <div className="flex min-w-0 gap-2">
        <input
          id={fieldId}
          type={shown ? "text" : "password"}
          value={value}
          disabled={disabled}
          autoComplete={autoComplete}
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          onChange={(e) => onChange(e.currentTarget.value)}
          className={`${inputClass} flex-1`}
        />
        <button
          type="button"
          disabled={disabled}
          onClick={() => setShown((s) => !s)}
          className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
        >
          {shown ? "Hide" : "Show"}
        </button>
      </div>
    </div>
  );
}

function BotsPicker({
  bots,
  value,
  onChange,
}: {
  bots: readonly Bot[];
  value: VaultBots;
  onChange: (value: VaultBots) => void;
}): ReactElement {
  const chosen: readonly BotId[] = value === "all" ? [] : value;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="text-xs text-muted">Bots</legend>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name="vault-bots"
          checked={value === "all"}
          onChange={() => onChange("all")}
        />
        All bots
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name="vault-bots"
          checked={value !== "all"}
          onChange={() =>
            onChange(chosen.length > 0 ? [...chosen] : bots.map((b) => b.id))
          }
        />
        Chosen bots
      </label>
      {value !== "all" ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 pl-6">
          {bots.length === 0 ? (
            <span className="text-sm text-muted">No bots yet.</span>
          ) : (
            bots.map((bot) => (
              <label key={bot.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={chosen.includes(bot.id)}
                  onChange={(e) => {
                    const next = e.currentTarget.checked
                      ? [...chosen, bot.id]
                      : chosen.filter((id) => id !== bot.id);
                    onChange(next);
                  }}
                />
                {bot.name}
              </label>
            ))
          )}
        </div>
      ) : null}
    </fieldset>
  );
}

function ExpiryPicker({
  value,
  onChange,
}: {
  value: VaultExpiryChoice;
  onChange: (value: VaultExpiryChoice) => void;
}): ReactElement {
  const id = useId();
  return (
    <div className="flex flex-col gap-1 text-sm text-fg">
      <label htmlFor={id} className="text-xs text-muted">
        Expires
      </label>
      <select
        id={id}
        value={value.kind}
        onChange={(e) =>
          onChange({
            ...value,
            kind: e.currentTarget.value as VaultExpiryChoice["kind"],
          })
        }
        className={inputClass}
      >
        {VAULT_EXPIRY_OPTIONS.map((option) => (
          <option key={option.kind} value={option.kind}>
            {option.label}
          </option>
        ))}
      </select>
      {value.kind === "date" ? (
        <input
          type="date"
          aria-label="Expiry date"
          value={value.date}
          onChange={(e) => onChange({ ...value, date: e.currentTarget.value })}
          className={inputClass}
        />
      ) : null}
    </div>
  );
}

/** A form's shared save state: what to say while/after it runs, and the fixed failure text. */
function useSubmit(onDone: () => void, requestStepUp?: () => Promise<boolean>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async <T,>(
    clear: () => void,
    call: () => Promise<T>,
    onResult?: (result: T) => void,
  ) => {
    setBusy(true);
    setError(undefined);
    try {
      let result: T;
      try {
        result = await call();
      } catch (e) {
        // The step-up can expire while the person is editing. Park the call, ask for the
        // sign-in and retry it once; the draft stays as it was either way.
        if (
          requestStepUp !== undefined &&
          (e as { code?: unknown }).code === ErrorCode.ReauthRequired &&
          (await requestStepUp())
        ) {
          result = await call();
        } else {
          throw e;
        }
      }
      onResult?.(result);
      clear();
      onDone();
    } catch (e) {
      setError(vaultErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function FormActions({
  busy,
  onCancel,
  label,
}: {
  busy: boolean;
  onCancel: () => void;
  label: string;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="submit"
        disabled={busy}
        className="min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50"
      >
        {busy ? "Saving…" : label}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onCancel}
        className="min-h-11 rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );
}

function ErrorLine({ error }: { error: string | undefined }) {
  return error !== undefined ? (
    <p role="alert" className="text-sm text-danger">
      {error}
    </p>
  ) : null;
}

interface ApiKeyHostsEditorProps {
  hosts: readonly string[];
  mode: "add" | "edit";
  serviceName?: string | undefined;
  defaultHosts?: readonly string[] | undefined;
  pendingSite: string;
  hostError?: string | undefined;
  onPendingSiteChange: (value: string) => void;
  onAddHost: (raw: string) => boolean;
  onRemoveHost: (host: string) => void;
  onRestoreDefaults?: (() => void) | undefined;
  disabled: boolean;
}

function ApiKeyHostsEditor({
  hosts,
  mode,
  serviceName,
  defaultHosts,
  pendingSite,
  hostError,
  onPendingSiteChange,
  onAddHost,
  onRemoveHost,
  onRestoreDefaults,
  disabled,
}: ApiKeyHostsEditorProps) {
  const inputId = useId();
  const helpId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const removeRefs = useRef(new Map<string, HTMLButtonElement>());
  const [announcement, setAnnouncement] = useState("");
  const defaultSet = new Set(defaultHosts ?? []);
  const missingDefaults = (defaultHosts ?? []).filter(
    (host) => !hosts.includes(host),
  );
  const describedBy = hostError !== undefined ? `${helpId} ${errorId}` : helpId;
  const atLimit = hosts.length >= VAULT_API_KEY_HOSTS_MAX;

  const commitInput = () => {
    const ok = onAddHost(pendingSite);
    if (ok) {
      setAnnouncement("Site added.");
    }
  };

  const removeAt = (host: string, index: number) => {
    const nextFocusHost = hosts[index + 1] ?? hosts[index - 1];
    onRemoveHost(host);
    setAnnouncement(`Removed ${host}.`);
    queueMicrotask(() => {
      if (nextFocusHost !== undefined) {
        removeRefs.current.get(nextFocusHost)?.focus();
      } else {
        inputRef.current?.focus();
      }
    });
  };

  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="text-xs font-medium text-muted">Allowed sites</legend>
      <p id={helpId} className="text-xs text-muted">
        {mode === "add"
          ? "Optional. Leave empty to use the detected service's default site, or add sites now."
          : serviceName !== undefined
            ? "Only these sites can receive this key. Remove any site you don't want it sent to, or add a new one."
            : "Only these sites can receive this key. Leave empty to ask before first use."}
      </p>
      {hosts.length > 0 ? (
        <ul aria-label="Allowed sites" className="flex min-w-0 flex-wrap gap-2">
          {hosts.map((host, index) => (
            <li
              key={host}
              className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-border bg-surface ps-3 pe-1 text-sm text-fg"
            >
              <span className="min-w-0 break-all font-mono text-xs leading-5 text-fg sm:text-sm">
                {host}
              </span>
              {defaultSet.has(host) ? (
                <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">
                  Default
                </span>
              ) : null}
              <button
                ref={(el) => {
                  if (el) removeRefs.current.set(host, el);
                  else removeRefs.current.delete(host);
                }}
                type="button"
                disabled={disabled}
                aria-label={`Remove ${host}`}
                onClick={() => removeAt(host, index)}
                className="inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-50"
              >
                <span aria-hidden="true" className="text-base leading-none">
                  ×
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : mode === "edit" ? (
        <p className="rounded-card border border-dashed border-border bg-surface/50 px-3 py-2 text-xs text-muted">
          No sites allowed yet. Bots will ask before sending this key to any
          site.
        </p>
      ) : null}
      {mode === "edit" &&
      missingDefaults.length > 0 &&
      onRestoreDefaults !== undefined ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            onRestoreDefaults();
            setAnnouncement(`Restored ${missingDefaults.join(", ")}.`);
          }}
          className="min-h-10 self-start rounded-card border border-border px-3 text-xs font-medium text-fg hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-50"
        >
          Restore {serviceName ?? "service"} default (
          {missingDefaults.join(", ")})
        </button>
      ) : null}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={inputId} className="text-xs text-muted">
          Add site
        </label>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            inputMode="url"
            value={pendingSite}
            disabled={disabled}
            placeholder="api.example.com"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-describedby={describedBy}
            aria-invalid={hostError !== undefined ? true : undefined}
            onChange={(e) => onPendingSiteChange(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitInput();
              }
            }}
            className={`${inputClass} min-w-[12rem] flex-1`}
          />
          <button
            type="button"
            disabled={disabled || atLimit}
            onClick={commitInput}
            className="min-h-11 shrink-0 rounded-card border border-border px-4 text-sm font-medium text-fg hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:opacity-50"
          >
            Add site
          </button>
        </div>
      </div>
      {atLimit ? (
        <p className="text-xs text-muted">
          Maximum of {VAULT_API_KEY_HOSTS_MAX} allowed sites reached.
        </p>
      ) : null}
      {hostError !== undefined ? (
        <p id={errorId} role="alert" className="text-xs text-danger">
          {hostError}
        </p>
      ) : null}
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </fieldset>
  );
}

interface ApiKeyFieldsProps {
  draft: VaultApiKeyDraft;
  set: (patch: Partial<VaultApiKeyDraft>) => void;
  mode: "add" | "edit";
  hosts: readonly string[];
  serviceName?: string | undefined;
  defaultHosts?: readonly string[] | undefined;
  pendingSite: string;
  hostError?: string | undefined;
  onPendingSiteChange: (value: string) => void;
  onAddHost: (raw: string) => boolean;
  onRemoveHost: (host: string) => void;
  onRestoreDefaults?: (() => void) | undefined;
  disabled: boolean;
}

/**
 * SV-11 + host bindings: an API key asks for a name (above), the key, and optional
 * explicit allowed sites (defaulting to the detected service's host when omitted on add).
 */
function ApiKeyFields({
  draft,
  set,
  mode,
  hosts,
  serviceName,
  defaultHosts,
  pendingSite,
  hostError,
  onPendingSiteChange,
  onAddHost,
  onRemoveHost,
  onRestoreDefaults,
  disabled,
}: ApiKeyFieldsProps) {
  return (
    <>
      <SecretInput
        label="Key"
        value={draft.key}
        disabled={disabled}
        onChange={(key) => set({ key })}
      />
      <ApiKeyHostsEditor
        hosts={hosts}
        mode={mode}
        serviceName={serviceName}
        defaultHosts={defaultHosts}
        pendingSite={pendingSite}
        hostError={hostError}
        onPendingSiteChange={onPendingSiteChange}
        onAddHost={onAddHost}
        onRemoveHost={onRemoveHost}
        onRestoreDefaults={onRestoreDefaults}
        disabled={disabled}
      />
    </>
  );
}

/**
 * SV-03 fix: each site keeps its own match rule. The old single picker applied the first
 * site's rule to every site on save, which could widen an exact-host site to its subdomains.
 */
function SiteListEditor({
  sites,
  onChange,
  disabled,
}: {
  sites: readonly VaultSiteDraft[];
  onChange: (sites: VaultSiteDraft[]) => void;
  disabled: boolean;
}) {
  const change = (index: number, patch: Partial<VaultSiteDraft>): void => {
    onChange(
      sites.map((site, i) => (i === index ? { ...site, ...patch } : site)),
    );
  };
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="text-xs text-muted">Sites</legend>
      {sites.map((site, index) => (
        <div
          // Rows are positional; the host and match inputs are controlled, so a remove
          // shifts the values down with them.
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional and edited in place
          key={index}
          className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end"
        >
          <label className="flex w-full min-w-0 flex-col gap-1 text-sm text-fg sm:w-auto sm:flex-1">
            <span className="text-xs text-muted">Site {index + 1}</span>
            <input
              aria-label={`Site ${index + 1} host`}
              value={site.host}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => change(index, { host: e.currentTarget.value })}
              className={inputClass}
            />
          </label>
          <label className="flex w-full min-w-0 flex-col gap-1 text-sm text-fg sm:w-auto">
            <span className="text-xs text-muted">Match</span>
            <select
              aria-label={`Site ${index + 1} match`}
              value={site.match}
              disabled={disabled}
              onChange={(e) =>
                change(index, {
                  match: e.currentTarget.value as "domain" | "host",
                })
              }
              className={inputClass}
            >
              <option value="domain">The site and its subdomains</option>
              <option value="host">Only that exact host</option>
            </select>
          </label>
          <button
            type="button"
            disabled={disabled || sites.length === 1}
            onClick={() => onChange(sites.filter((_, i) => i !== index))}
            className="min-h-11 self-start rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50 sm:self-auto"
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onChange([...sites, { host: "", match: "domain" }])}
        className="min-h-11 self-start rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
      >
        Add site
      </button>
    </fieldset>
  );
}

function LoginFields({
  draft,
  set,
  disabled,
  siteList,
  onSiteListChange,
}: {
  draft: VaultLoginDraft;
  set: (patch: Partial<VaultLoginDraft>) => void;
  disabled: boolean;
  /** Edit only: one row per site so each match rule survives an unrelated edit. */
  siteList?: readonly VaultSiteDraft[];
  onSiteListChange?: (sites: VaultSiteDraft[]) => void;
}) {
  const matchId = useId();
  return (
    <>
      {siteList !== undefined && onSiteListChange !== undefined ? (
        <SiteListEditor
          sites={siteList}
          onChange={onSiteListChange}
          disabled={disabled}
        />
      ) : (
        <>
          <Field label="Sites">
            <textarea
              value={draft.sites}
              disabled={disabled}
              rows={2}
              placeholder="example.com"
              onChange={(e) => set({ sites: e.currentTarget.value })}
              className={inputClass}
            />
          </Field>
          <div className="flex flex-col gap-1 text-sm text-fg">
            <label htmlFor={matchId} className="text-xs text-muted">
              Match
            </label>
            <select
              id={matchId}
              value={draft.match}
              disabled={disabled}
              onChange={(e) =>
                set({ match: e.currentTarget.value as "domain" | "host" })
              }
              className={inputClass}
            >
              <option value="domain">The site and its subdomains</option>
              <option value="host">Only that exact host</option>
            </select>
          </div>
        </>
      )}
      <Field label="Username">
        <input
          value={draft.username}
          disabled={disabled}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          onChange={(e) => set({ username: e.currentTarget.value })}
          className={inputClass}
        />
      </Field>
      <SecretInput
        label="Password"
        value={draft.password}
        disabled={disabled}
        onChange={(password) => set({ password })}
      />
      <SecretInput
        label="TOTP seed or otpauth URI"
        value={draft.totp}
        disabled={disabled}
        onChange={(totp) => set({ totp })}
      />
      <Field label="Note">
        <textarea
          value={draft.note}
          disabled={disabled}
          rows={2}
          onChange={(e) => set({ note: e.currentTarget.value })}
          className={inputClass}
        />
      </Field>
    </>
  );
}

function CardFields({
  draft,
  set,
  disabled,
}: {
  draft: VaultCardDraft;
  set: (patch: Partial<VaultCardDraft>) => void;
  disabled: boolean;
}) {
  const monthId = useId();
  return (
    <>
      <Field label="Cardholder">
        <input
          value={draft.cardholderName}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          onChange={(e) => set({ cardholderName: e.currentTarget.value })}
          className={inputClass}
        />
      </Field>
      <SecretInput
        label="Card number"
        value={draft.number}
        disabled={disabled}
        onChange={(number) => set({ number })}
      />
      <div className="grid grid-cols-2 gap-3">
        <div className="flex min-w-0 flex-col gap-1 text-sm text-fg">
          <label htmlFor={monthId} className="text-xs text-muted">
            Expiry month
          </label>
          <select
            id={monthId}
            value={draft.expMonth}
            disabled={disabled}
            onChange={(e) => set({ expMonth: e.currentTarget.value })}
            className={inputClass}
          >
            {Array.from({ length: 12 }, (_, i) => {
              const value = String(i + 1).padStart(2, "0");
              return (
                <option key={value} value={value}>
                  {value}
                </option>
              );
            })}
          </select>
        </div>
        <Field label="Expiry year">
          <input
            value={draft.expYear}
            disabled={disabled}
            inputMode="numeric"
            autoComplete="off"
            placeholder="2030"
            onChange={(e) => set({ expYear: e.currentTarget.value })}
            className={inputClass}
          />
        </Field>
      </div>
      <SecretInput
        label="CVC"
        value={draft.code}
        disabled={disabled}
        onChange={(code) => set({ code })}
      />
      <Field label="Note">
        <textarea
          value={draft.note}
          disabled={disabled}
          rows={2}
          onChange={(e) => set({ note: e.currentTarget.value })}
          className={inputClass}
        />
      </Field>
    </>
  );
}

/**
 * SV-12: a sudo password's device and value. Only the user's own devices are offered; an
 * edit whose device is no longer among them keeps it as a choice, so a rename doesn't
 * silently move the password to another device.
 */
function SudoFields({
  target,
  alsoSsh,
  device,
  sshItem,
  hosts,
  sshUsername,
  password,
  devices,
  sshItems,
  onTarget,
  onAlsoSsh,
  onDevice,
  onSshItem,
  onHosts,
  onSshUsername,
  onPassword,
  disabled,
}: {
  target: "device" | "ssh";
  alsoSsh: boolean;
  device: string;
  sshItem: string;
  hosts: string;
  sshUsername: string;
  password: string;
  devices: readonly Device[];
  sshItems: readonly VaultItem[];
  onTarget: (target: "device" | "ssh") => void;
  onAlsoSsh: (value: boolean) => void;
  onDevice: (device: string) => void;
  onSshItem: (sshItem: string) => void;
  onHosts: (hosts: string) => void;
  onSshUsername: (sshUsername: string) => void;
  onPassword: (password: string) => void;
  disabled: boolean;
}): ReactElement {
  const deviceId = useId();
  const sshItemId = useId();
  const alsoSshId = useId();
  const knownDevice = devices.some((d) => d.id === device);
  const knownSsh = sshItems.some((i) => i.id === sshItem);
  const showSsh = target === "ssh" || alsoSsh;
  return (
    <>
      <p className="text-sm text-muted">{VAULT_SUDO_HELP}</p>
      <fieldset
        className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2"
        aria-label="Sudo target"
      >
        <button
          type="button"
          disabled={disabled}
          aria-pressed={target === "device"}
          onClick={() => onTarget("device")}
          className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
            target === "device"
              ? "border-accent bg-accent/10 font-semibold text-fg"
              : "border-border text-muted"
          }`}
        >
          Paired device
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={target === "ssh"}
          onClick={() => onTarget("ssh")}
          className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
            target === "ssh"
              ? "border-accent bg-accent/10 font-semibold text-fg"
              : "border-border text-muted"
          }`}
        >
          SSH host / credential
        </button>
      </fieldset>
      {target === "device" ? (
        <>
          <div className="flex flex-col gap-1 text-sm text-fg">
            <label htmlFor={deviceId} className="text-xs text-muted">
              Device
            </label>
            {devices.length === 0 && device === "" ? (
              <p className="text-sm text-muted">
                You have no devices yet. Add one in Devices first, or switch to
                SSH host / credential above.
              </p>
            ) : (
              <select
                id={deviceId}
                value={device}
                disabled={disabled}
                onChange={(e) => onDevice(e.currentTarget.value)}
                className={inputClass}
              >
                {device === "" ? (
                  <option value="">Choose a device</option>
                ) : null}
                {device !== "" && !knownDevice ? (
                  <option value={device}>
                    A device that is no longer paired
                  </option>
                ) : null}
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <label
            htmlFor={alsoSshId}
            className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-fg"
          >
            <input
              id={alsoSshId}
              type="checkbox"
              checked={alsoSsh}
              disabled={disabled}
              onChange={(e) => onAlsoSsh(e.currentTarget.checked)}
              className="size-4 shrink-0"
            />
            Also use for SSH
          </label>
        </>
      ) : null}
      {showSsh ? (
        <>
          <div className="flex flex-col gap-1 text-sm text-fg">
            <label htmlFor={sshItemId} className="text-xs text-muted">
              SSH credential (optional)
            </label>
            <select
              id={sshItemId}
              value={sshItem}
              disabled={disabled}
              onChange={(e) => onSshItem(e.currentTarget.value)}
              className={inputClass}
            >
              <option value="">None — match by hosts</option>
              {sshItem !== "" && !knownSsh ? (
                <option value={sshItem}>
                  SSH credential that no longer exists
                </option>
              ) : null}
              {sshItems.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>
          <Field label="SSH hosts">
            <input
              value={hosts}
              disabled={disabled}
              autoComplete="off"
              spellCheck={false}
              placeholder="e.g. 203.0.113.10, prod.example.com:2222"
              onChange={(e) => onHosts(e.currentTarget.value)}
              className={inputClass}
            />
          </Field>
          <Field label="SSH username (optional)">
            <input
              value={sshUsername}
              disabled={disabled}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="e.g. ubuntu or root (enables SSH login too)"
              onChange={(e) => onSshUsername(e.currentTarget.value)}
              className={inputClass}
            />
          </Field>
        </>
      ) : null}
      <SecretInput
        label="Sudo password"
        value={password}
        disabled={disabled}
        onChange={onPassword}
      />
    </>
  );
}

function SshKeyFields({
  mode,
  privateKey,
  passphrase,
  password,
  sudoPassword,
  sudoUsesSshPassword,
  sshUsername,
  hosts,
  note,
  onPrivateKey,
  onPassphrase,
  onPassword,
  onSudoPassword,
  onSudoUsesSshPassword,
  onSshUsername,
  onHosts,
  onNote,
  disabled,
}: {
  mode: "import" | "generate" | "password";
  privateKey: string;
  passphrase: string;
  password: string;
  sudoPassword: string;
  sudoUsesSshPassword: boolean;
  sshUsername: string;
  hosts: string;
  note: string;
  onPrivateKey: (value: string) => void;
  onPassphrase: (value: string) => void;
  onPassword: (value: string) => void;
  onSudoPassword: (value: string) => void;
  onSudoUsesSshPassword: (value: boolean) => void;
  onSshUsername: (value: string) => void;
  onHosts: (value: string) => void;
  onNote: (value: string) => void;
  disabled: boolean;
}): ReactElement {
  const keyId = useId();
  const fileId = useId();
  const reuseId = useId();
  const [shown, setShown] = useState(false);
  return (
    <>
      <p className="text-sm text-muted">{VAULT_SSH_HELP}</p>
      {mode === "generate" ? (
        <p className="rounded-card border border-border bg-bg px-3 py-2 text-xs text-muted">
          Generates a fresh Ed25519 keypair on the Hub. You&apos;ll get a
          ready-to-paste install command for your target device right after
          saving.
        </p>
      ) : mode === "password" ? (
        <p className="rounded-card border border-border bg-bg px-3 py-2 text-xs text-muted">
          Authenticates over SSH with username and password directly from the
          Hub. Bots never see the password.
        </p>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-1.5 text-sm text-fg">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <label htmlFor={keyId} className="text-xs text-muted">
                Private key
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor={fileId}
                  className={`inline-flex min-h-10 items-center justify-center rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg ${
                    disabled
                      ? "pointer-events-none opacity-50"
                      : "cursor-pointer"
                  }`}
                >
                  Load from file
                  <input
                    id={fileId}
                    type="file"
                    disabled={disabled}
                    onClick={(e) => {
                      e.currentTarget.value = "";
                    }}
                    onChange={(e) => {
                      const file = e.currentTarget.files?.[0];
                      if (!file) return;
                      void file.text().then((text) => onPrivateKey(text));
                    }}
                    className="sr-only"
                  />
                </label>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => setShown((s) => !s)}
                  className="min-h-10 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50"
                >
                  {shown ? "Hide" : "Show"}
                </button>
              </div>
            </div>
            <textarea
              id={keyId}
              rows={4}
              value={privateKey}
              disabled={disabled}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore=""
              data-lpignore="true"
              data-bwignore=""
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
              style={
                shown
                  ? undefined
                  : ({ WebkitTextSecurity: "disc" } as CSSProperties)
              }
              onChange={(e) => onPrivateKey(e.currentTarget.value)}
              className="w-full min-w-0 rounded-card border border-border bg-bg p-2 font-mono text-base text-fg sm:text-xs"
            />
          </div>
          <SecretInput
            label="Passphrase (optional)"
            value={passphrase}
            disabled={disabled}
            onChange={onPassphrase}
          />
        </>
      )}
      <Field
        label={mode === "password" ? "Username" : "Default username (optional)"}
      >
        <input
          value={sshUsername}
          disabled={disabled}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="e.g. ubuntu or root"
          onChange={(e) => onSshUsername(e.currentTarget.value)}
          className={inputClass}
        />
      </Field>
      {mode === "password" ? (
        <>
          <SecretInput
            label="Password"
            value={password}
            disabled={disabled}
            onChange={onPassword}
          />
          <label
            htmlFor={reuseId}
            className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-fg"
          >
            <input
              id={reuseId}
              type="checkbox"
              checked={sudoUsesSshPassword}
              disabled={disabled}
              onChange={(e) => onSudoUsesSshPassword(e.currentTarget.checked)}
              className="size-4 shrink-0"
            />
            Also use this password for sudo
          </label>
          {!sudoUsesSshPassword ? (
            <SecretInput
              label="Sudo password (optional)"
              value={sudoPassword}
              disabled={disabled}
              onChange={onSudoPassword}
            />
          ) : null}
        </>
      ) : (
        <SecretInput
          label="Sudo password (optional)"
          value={sudoPassword}
          disabled={disabled}
          onChange={onSudoPassword}
        />
      )}
      <Field label="Allowed hosts (optional)">
        <input
          value={hosts}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          placeholder="e.g. 203.0.113.10, prod.example.com:2222 (empty = any)"
          onChange={(e) => onHosts(e.currentTarget.value)}
          className={inputClass}
        />
      </Field>
      <Field label="Note (optional)">
        <textarea
          value={note}
          disabled={disabled}
          rows={2}
          onChange={(e) => onNote(e.currentTarget.value)}
          className={inputClass}
        />
      </Field>
    </>
  );
}

function baseDraft(item: VaultItem | undefined): VaultFormBase {
  return {
    name: item?.name ?? "",
    bots: item?.bots ?? "all",
    expiry:
      item?.expiresAt !== undefined
        ? {
            kind: "date",
            date: new Date(item.expiresAt).toISOString().slice(0, 10),
          }
        : { ...DEFAULT_EXPIRY, date: "" },
  };
}

/** The add form, one shape per type. A passkey is never typed: it is imported. */
export function VaultAddForm({
  type,
  client,
  bots,
  devices = [],
  sshItems = [],
  now,
  onDone,
  onCancel,
  onSshGenerated,
}: {
  type: VaultFormType;
  client: VaultFormClient;
  bots: readonly Bot[];
  /** SV-12: the user's own devices, for a sudo password. */
  devices?: readonly Device[];
  /** Existing SSH credentials selectable from SSH-targeted sudo items. */
  sshItems?: readonly VaultItem[];
  now: () => number;
  onDone: () => void;
  onCancel: () => void;
  onSshGenerated?: (item: VaultItem) => void;
}): ReactElement {
  const base = baseDraft(undefined);
  const [name, setName] = useState("");
  const [botsValue, setBotsValue] = useState<VaultBots>("all");
  const [expiry, setExpiry] = useState<VaultExpiryChoice>(base.expiry);
  const [fieldError, setFieldError] = useState<string>();
  // API key (SV-11 + optional explicit allowed sites)
  const [key, setKey] = useState("");
  const [apiHosts, setApiHosts] = useState<string[]>([]);
  const [pendingApiSite, setPendingApiSite] = useState("");
  const [apiHostError, setApiHostError] = useState<string>();
  const [note, setNote] = useState("");
  // Login
  const [sites, setSites] = useState("");
  const [match, setMatch] = useState<"domain" | "host">("domain");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  // Card
  const [cardholderName, setCardholderName] = useState("");
  const [number, setNumber] = useState("");
  const [expMonth, setExpMonth] = useState("01");
  const [expYear, setExpYear] = useState("2030");
  const [code, setCode] = useState("");
  // Sudo (SV-12 + SSH): device target defaults when user has paired devices; otherwise SSH.
  const [sudoTarget, setSudoTarget] = useState<"device" | "ssh">(
    devices.length > 0 ? "device" : "ssh",
  );
  const [alsoSsh, setAlsoSsh] = useState(false);
  const [device, setDevice] = useState<string>(
    devices.length === 1 ? (devices[0]?.id ?? "") : "",
  );
  const [sudoSshItem, setSudoSshItem] = useState("");
  // SSH credentials
  const [sshMode, setSshMode] = useState<"import" | "generate" | "password">(
    "import",
  );
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [sudoPassword, setSudoPassword] = useState("");
  const [sudoUsesSshPassword, setSudoUsesSshPassword] = useState(true);
  const [sshUsername, setSshUsername] = useState("");
  const [hosts, setHosts] = useState("");
  // A failed add keeps the form open; the secrets stay only as long as the form does.
  const { busy, error, run } = useSubmit(onDone);
  const clearSecrets = () => {
    setKey("");
    setPassword("");
    setTotp("");
    setNumber("");
    setCode("");
    setPrivateKey("");
    setPassphrase("");
    setSudoPassword("");
  };
  const canGenerateSsh = client.vaultSshGenerate !== undefined;
  const effectiveSshMode =
    sshMode === "generate" && !canGenerateSsh ? "import" : sshMode;
  const addApiHost = (raw: string): boolean => {
    const res = validateApiKeyHostEntry(raw, apiHosts);
    if (!res.ok) {
      setApiHostError(res.error);
      return false;
    }
    setApiHosts((prev) => [...prev, res.host]);
    setPendingApiSite("");
    setApiHostError(undefined);
    setFieldError(undefined);
    return true;
  };
  const removeApiHost = (host: string) => {
    setApiHosts((prev) => prev.filter((item) => item !== host));
    setApiHostError(undefined);
    setFieldError(undefined);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (
      type === "ssh_key" &&
      effectiveSshMode === "generate" &&
      client.vaultSshGenerate !== undefined
    ) {
      const generated = vaultSshGeneratePayload(
        {
          name,
          bots: botsValue,
          expiry,
          sudoPassword,
          sshUsername,
          hosts,
          note,
        },
        now(),
      );
      if (!generated.ok) {
        setFieldError(generated.error);
        return;
      }
      setFieldError(undefined);
      void run(
        clearSecrets,
        () =>
          client.vaultSshGenerate?.(generated.params) ??
          Promise.reject(new Error("missing vaultSshGenerate")),
        (res) => onSshGenerated?.(res.item),
      );
      return;
    }
    let finalApiHosts = apiHosts;
    if (type === "api_key" && pendingApiSite.trim() !== "") {
      const res = validateApiKeyHostEntry(pendingApiSite, apiHosts);
      if (!res.ok) {
        setApiHostError(res.error);
        return;
      }
      finalApiHosts = [...apiHosts, res.host];
      setApiHosts(finalApiHosts);
      setPendingApiSite("");
      setApiHostError(undefined);
    }
    const draft:
      | VaultApiKeyDraft
      | VaultLoginDraft
      | VaultCardDraft
      | VaultSudoDraft
      | VaultSshKeyDraft =
      type === "sudo"
        ? {
            name,
            bots: botsValue,
            expiry,
            target: sudoTarget,
            alsoSsh,
            device,
            sshItem: sudoSshItem,
            hosts,
            sshUsername,
            password,
          }
        : type === "ssh_key"
          ? {
              name,
              bots: botsValue,
              expiry,
              auth: effectiveSshMode === "password" ? "password" : "key",
              privateKey,
              passphrase,
              password,
              sudoPassword,
              sudoUsesSshPassword,
              sshUsername,
              hosts,
              note,
            }
          : type === "api_key"
            ? {
                name,
                bots: botsValue,
                expiry,
                key,
                ...(finalApiHosts.length > 0 ? { hosts: finalApiHosts } : {}),
              }
            : type === "login"
              ? {
                  name,
                  bots: botsValue,
                  expiry,
                  sites,
                  match,
                  username,
                  password,
                  totp,
                  note,
                }
              : {
                  name,
                  bots: botsValue,
                  expiry,
                  cardholderName,
                  number,
                  expMonth,
                  expYear,
                  code,
                  note,
                };
    const payload = vaultPayload(type, draft, now());
    if (!payload.ok) {
      setFieldError(payload.error);
      return;
    }
    setFieldError(undefined);
    void run(clearSecrets, () =>
      client.vaultAdd({
        type: payload.type,
        fields: payload.fields,
        values: payload.values,
        ...(payload.expiresIn !== null && payload.expiresIn !== undefined
          ? { expiresIn: payload.expiresIn }
          : {}),
      }),
    );
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3">
      <h3 className="text-sm font-semibold">
        Add{" "}
        {type === "api_key"
          ? "an API key"
          : type === "login"
            ? "a login"
            : type === "sudo"
              ? "a sudo password"
              : type === "ssh_key"
                ? "SSH credentials"
                : "a card"}
      </h3>
      {type === "ssh_key" ? (
        <fieldset
          className={`grid min-w-0 grid-cols-1 gap-2 ${
            canGenerateSsh ? "sm:grid-cols-3" : "sm:grid-cols-2"
          }`}
          aria-label="SSH authentication method"
        >
          <button
            type="button"
            disabled={busy}
            aria-pressed={effectiveSshMode === "import"}
            onClick={() => {
              setSshMode("import");
              setFieldError(undefined);
            }}
            className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
              effectiveSshMode === "import"
                ? "border-accent bg-accent/10 font-semibold text-fg"
                : "border-border text-muted"
            }`}
          >
            Paste / upload key
          </button>
          {canGenerateSsh ? (
            <button
              type="button"
              disabled={busy}
              aria-pressed={effectiveSshMode === "generate"}
              onClick={() => {
                setSshMode("generate");
                setFieldError(undefined);
              }}
              className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
                effectiveSshMode === "generate"
                  ? "border-accent bg-accent/10 font-semibold text-fg"
                  : "border-border text-muted"
              }`}
            >
              Generate Ed25519 key
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            aria-pressed={effectiveSshMode === "password"}
            onClick={() => {
              setSshMode("password");
              setFieldError(undefined);
            }}
            className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
              effectiveSshMode === "password"
                ? "border-accent bg-accent/10 font-semibold text-fg"
                : "border-border text-muted"
            }`}
          >
            Username &amp; password
          </button>
        </fieldset>
      ) : null}
      {type === "card" ? (
        <p
          role="note"
          className="rounded-card border-2 border-danger px-3 py-2 text-sm font-semibold text-danger"
        >
          {VAULT_CARD_WARNING}
        </p>
      ) : null}
      <Field label="Name">
        <input
          value={name}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setName(e.currentTarget.value)}
          className={inputClass}
        />
      </Field>
      {type === "sudo" ? (
        <SudoFields
          target={sudoTarget}
          alsoSsh={alsoSsh}
          device={device}
          sshItem={sudoSshItem}
          hosts={hosts}
          sshUsername={sshUsername}
          password={password}
          devices={devices}
          sshItems={sshItems}
          onTarget={(next) => {
            setSudoTarget(next);
            setFieldError(undefined);
          }}
          onAlsoSsh={(checked) => {
            setAlsoSsh(checked);
            setFieldError(undefined);
          }}
          onDevice={setDevice}
          onSshItem={setSudoSshItem}
          onHosts={setHosts}
          onSshUsername={setSshUsername}
          onPassword={setPassword}
          disabled={busy}
        />
      ) : type === "ssh_key" ? (
        <SshKeyFields
          mode={effectiveSshMode}
          privateKey={privateKey}
          passphrase={passphrase}
          password={password}
          sudoPassword={sudoPassword}
          sudoUsesSshPassword={sudoUsesSshPassword}
          sshUsername={sshUsername}
          hosts={hosts}
          note={note}
          onPrivateKey={setPrivateKey}
          onPassphrase={setPassphrase}
          onPassword={setPassword}
          onSudoPassword={setSudoPassword}
          onSudoUsesSshPassword={setSudoUsesSshPassword}
          onSshUsername={setSshUsername}
          onHosts={setHosts}
          onNote={setNote}
          disabled={busy}
        />
      ) : type === "api_key" ? (
        <ApiKeyFields
          draft={{
            name,
            bots: botsValue,
            expiry,
            key,
            ...(apiHosts.length > 0 ? { hosts: apiHosts } : {}),
          }}
          set={(patch) => {
            if (patch.name !== undefined) setName(patch.name);
            if (patch.key !== undefined) setKey(patch.key);
          }}
          mode="add"
          hosts={apiHosts}
          pendingSite={pendingApiSite}
          hostError={apiHostError}
          onPendingSiteChange={(value) => {
            setPendingApiSite(value);
            if (apiHostError !== undefined) setApiHostError(undefined);
          }}
          onAddHost={addApiHost}
          onRemoveHost={removeApiHost}
          disabled={busy}
        />
      ) : type === "login" ? (
        <LoginFields
          draft={{
            name,
            bots: botsValue,
            expiry,
            sites,
            match,
            username,
            password,
            totp,
            note,
          }}
          set={(patch) => {
            if (patch.sites !== undefined) setSites(patch.sites);
            if (patch.match !== undefined) setMatch(patch.match);
            if (patch.username !== undefined) setUsername(patch.username);
            if (patch.password !== undefined) setPassword(patch.password);
            if (patch.totp !== undefined) setTotp(patch.totp);
            if (patch.note !== undefined) setNote(patch.note);
          }}
          disabled={busy}
        />
      ) : (
        <CardFields
          draft={{
            name,
            bots: botsValue,
            expiry,
            cardholderName,
            number,
            expMonth,
            expYear,
            code,
            note,
          }}
          set={(patch) => {
            if (patch.cardholderName !== undefined)
              setCardholderName(patch.cardholderName);
            if (patch.number !== undefined) setNumber(patch.number);
            if (patch.expMonth !== undefined) setExpMonth(patch.expMonth);
            if (patch.expYear !== undefined) setExpYear(patch.expYear);
            if (patch.code !== undefined) setCode(patch.code);
            if (patch.note !== undefined) setNote(patch.note);
          }}
          disabled={busy}
        />
      )}
      <BotsPicker bots={bots} value={botsValue} onChange={setBotsValue} />
      <ExpiryPicker value={expiry} onChange={setExpiry} />
      <ErrorLine error={fieldError ?? error} />
      <FormActions
        busy={busy}
        onCancel={onCancel}
        label={
          type === "ssh_key" && effectiveSshMode === "generate"
            ? "Generate key"
            : "Add item"
        }
      />
    </form>
  );
}

/** An imported passkey: the only item type with no typed form. */
export function VaultPasskeyImport({
  client,
  onClose,
}: {
  client: VaultFormClient;
  onClose: () => void;
}): ReactElement {
  const id = useId();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const read = async (file: File) => {
    setBusy(true);
    setMessage(undefined);
    try {
      const result = bitwardenPasskeys(await file.text());
      if (!result.ok) {
        setMessage(result.error);
        return;
      }
      let added = 0;
      for (const passkey of result.passkeys) {
        await client.vaultAdd({
          type: "passkey",
          fields: passkey.fields,
          values: passkey.values,
        });
        added++;
      }
      setMessage(
        `Imported ${added} ${added === 1 ? "passkey" : "passkeys"}${
          result.skipped > 0
            ? `; skipped ${result.skipped} that ${
                result.skipped === 1 ? "isn't" : "aren't"
              } ECDSA P-256.`
            : "."
        }`,
      );
    } catch (e) {
      setMessage(vaultErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h3 className="text-sm font-semibold">Import passkeys</h3>
      <p className="text-sm text-muted">{VAULT_PASSKEY_HELP}</p>
      <label htmlFor={id} className="flex min-w-0 flex-col gap-1 text-sm">
        <span className="text-xs text-muted">Bitwarden JSON export</span>
        <input
          id={id}
          type="file"
          accept="application/json,.json"
          disabled={busy}
          onClick={(e) => {
            e.currentTarget.value = "";
          }}
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            if (file) void read(file);
          }}
          className="min-h-11 w-full min-w-0 text-sm text-fg"
        />
      </label>
      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}
      <button
        type="button"
        disabled={busy}
        onClick={onClose}
        className="min-h-11 self-start rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50"
      >
        Close
      </button>
    </section>
  );
}

function localDate(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The edit form, prefilled from a reveal. Saving replaces every value. */
export function VaultEditForm({
  item,
  values,
  client,
  bots,
  devices = [],
  sshItems = [],
  now,
  onDone,
  onCancel,
  requestStepUp,
}: {
  item: VaultItem;
  values: VaultValues;
  client: VaultFormClient;
  bots: readonly Bot[];
  /** SV-12: the user's own devices, for a sudo password. */
  devices?: readonly Device[];
  /** Existing SSH credentials selectable from SSH-targeted sudo items. */
  sshItems?: readonly VaultItem[];
  now: () => number;
  onDone: () => void;
  onCancel: () => void;
  /** Ask for a fresh sign-in, then retry the save once. */
  requestStepUp?: () => Promise<boolean>;
}): ReactElement {
  const expiry: VaultExpiryChoice =
    item.expiresAt !== undefined
      ? { kind: "date", date: localDate(item.expiresAt) }
      : { kind: "never", date: "" };
  const [name, setName] = useState(item.name);
  const [botsValue, setBotsValue] = useState<VaultBots>(item.bots);
  const [expiryValue, setExpiryValue] = useState<VaultExpiryChoice>(expiry);
  // The stored `expiresAt` is precise; only a touched picker may replace it with a TTL.
  const [expiryTouched, setExpiryTouched] = useState(false);
  // API key (SV-11 + editable allowed sites)
  const [key, setKey] = useState(values.type === "api_key" ? values.key : "");
  const [apiHosts, setApiHosts] = useState<string[]>(
    item.type === "api_key" ? [...(item.hosts ?? [])] : [],
  );
  // Only send `fields.hosts` when touched, so a rename or provider key swap keeps SV-11 behavior.
  const [apiHostsTouched, setApiHostsTouched] = useState(false);
  const [pendingApiSite, setPendingApiSite] = useState("");
  const [apiHostError, setApiHostError] = useState<string>();
  const knownApiService =
    item.type === "api_key" &&
    item.service !== undefined &&
    item.service !== "custom"
      ? vaultService(item.service)
      : undefined;
  // Login: one row per site, so an unrelated edit keeps each site's own match rule.
  const [sites, setSites] = useState<VaultSiteDraft[]>(
    item.sites?.map((site) => ({ host: site.host, match: site.match })) ?? [],
  );
  const [username, setUsername] = useState(
    values.type === "login" ? (values.username ?? "") : "",
  );
  const [password, setPassword] = useState(
    values.type === "login"
      ? (values.password ?? "")
      : values.type === "sudo" || values.type === "ssh_key"
        ? (values.password ?? "")
        : "",
  );
  // Sudo (SV-12 + SSH)
  const itemHasSsh =
    item.sshItem !== undefined ||
    (item.hosts !== undefined && item.hosts.length > 0);
  const [sudoTarget, setSudoTarget] = useState<"device" | "ssh">(
    item.device !== undefined ? "device" : itemHasSsh ? "ssh" : "device",
  );
  const [alsoSsh, setAlsoSsh] = useState(
    item.device !== undefined && itemHasSsh,
  );
  const [device, setDevice] = useState<string>(item.device ?? "");
  const [sudoSshItem, setSudoSshItem] = useState<string>(item.sshItem ?? "");
  const [totp, setTotp] = useState(
    values.type === "login" ? (values.totp ?? "") : "",
  );
  // Card
  const [cardholderName, setCardholderName] = useState(
    values.type === "card" ? (values.cardholderName ?? "") : "",
  );
  const [number, setNumber] = useState(
    values.type === "card" ? values.number : "",
  );
  const [expMonth, setExpMonth] = useState(
    values.type === "card" ? values.expMonth.padStart(2, "0") : "01",
  );
  const [expYear, setExpYear] = useState(
    values.type === "card" ? values.expYear : "2030",
  );
  const [code, setCode] = useState(
    values.type === "card" ? (values.code ?? "") : "",
  );
  // SSH credentials
  const [sshEditMode, setSshEditMode] = useState<"import" | "password">(
    values.type === "ssh_key" && values.password !== undefined
      ? "password"
      : "import",
  );
  const [privateKey, setPrivateKey] = useState(
    values.type === "ssh_key" ? (values.privateKey ?? "") : "",
  );
  const [passphrase, setPassphrase] = useState(
    values.type === "ssh_key" ? (values.passphrase ?? "") : "",
  );
  const [sudoPassword, setSudoPassword] = useState(
    values.type === "ssh_key" ? (values.sudoPassword ?? "") : "",
  );
  const [sudoUsesSshPassword, setSudoUsesSshPassword] = useState(
    item.sudoUsesSshPassword === true,
  );
  const [sshUsername, setSshUsername] = useState(item.sshUsername ?? "");
  const [hosts, setHosts] = useState((item.hosts ?? []).join(", "));
  const [note, setNote] = useState(values.note ?? "");
  const [fieldError, setFieldError] = useState<string>();
  const { busy, error, run } = useSubmit(onDone, requestStepUp);
  const clearSecrets = () => {
    setKey("");
    setPassword("");
    setTotp("");
    setNumber("");
    setCode("");
    setPrivateKey("");
    setPassphrase("");
    setSudoPassword("");
  };
  const addApiHost = (raw: string): boolean => {
    const res = validateApiKeyHostEntry(raw, apiHosts);
    if (!res.ok) {
      setApiHostError(res.error);
      return false;
    }
    setApiHosts((prev) => [...prev, res.host]);
    setApiHostsTouched(true);
    setPendingApiSite("");
    setApiHostError(undefined);
    setFieldError(undefined);
    return true;
  };
  const removeApiHost = (host: string) => {
    setApiHosts((prev) => prev.filter((entry) => entry !== host));
    setApiHostsTouched(true);
    setApiHostError(undefined);
    setFieldError(undefined);
  };
  const restoreDefaultApiHosts = () => {
    if (!knownApiService) return;
    const missing = knownApiService.hosts.filter(
      (host) => !apiHosts.includes(host),
    );
    if (missing.length === 0) return;
    if (apiHosts.length + missing.length > VAULT_API_KEY_HOSTS_MAX) {
      setApiHostError(VAULT_API_KEY_HOSTS_LIMIT_ERROR);
      return;
    }
    setApiHosts((prev) => [...missing, ...prev]);
    setApiHostsTouched(true);
    setApiHostError(undefined);
    setFieldError(undefined);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    let finalApiHosts = apiHosts;
    let finalApiHostsTouched = apiHostsTouched;
    if (item.type === "api_key" && pendingApiSite.trim() !== "") {
      const res = validateApiKeyHostEntry(pendingApiSite, apiHosts);
      if (!res.ok) {
        setApiHostError(res.error);
        return;
      }
      finalApiHosts = [...apiHosts, res.host];
      finalApiHostsTouched = true;
      setApiHosts(finalApiHosts);
      setApiHostsTouched(true);
      setPendingApiSite("");
      setApiHostError(undefined);
    }
    const draft:
      | VaultApiKeyDraft
      | VaultLoginDraft
      | VaultCardDraft
      | VaultSudoDraft
      | VaultSshKeyDraft =
      item.type === "sudo"
        ? {
            name,
            bots: botsValue,
            expiry: expiryValue,
            target: sudoTarget,
            alsoSsh,
            device,
            sshItem: sudoSshItem,
            hosts,
            sshUsername,
            password,
          }
        : item.type === "ssh_key"
          ? {
              name,
              bots: botsValue,
              expiry: expiryValue,
              auth: sshEditMode === "password" ? "password" : "key",
              privateKey,
              passphrase,
              password,
              sudoPassword,
              sudoUsesSshPassword,
              sshUsername,
              hosts,
              note,
            }
          : item.type === "api_key"
            ? {
                name,
                bots: botsValue,
                expiry: expiryValue,
                key,
                ...(finalApiHostsTouched && finalApiHosts.length > 0
                  ? { hosts: finalApiHosts }
                  : {}),
              }
            : item.type === "login"
              ? {
                  name,
                  bots: botsValue,
                  expiry: expiryValue,
                  sites: sites.map((site) => site.host).join(", "),
                  match: sites[0]?.match ?? "domain",
                  siteList: sites,
                  username,
                  password,
                  totp,
                  note,
                }
              : {
                  name,
                  bots: botsValue,
                  expiry: expiryValue,
                  cardholderName,
                  number,
                  expMonth,
                  expYear,
                  code,
                  note,
                };
    if (item.type === "passkey")
      return setFieldError(
        "A passkey can't be edited. Import it again instead.",
      );
    const payload = vaultPayload(item.type, draft, now(), {
      keepExpiry: !expiryTouched,
    });
    if (!payload.ok) {
      setFieldError(payload.error);
      return;
    }
    const fields =
      item.type === "sudo"
        ? {
            ...payload.fields,
            device: payload.fields.device ?? null,
            sshItem: payload.fields.sshItem ?? null,
            hosts: payload.fields.hosts ?? null,
            sshUsername: payload.fields.sshUsername ?? null,
          }
        : item.type === "ssh_key"
          ? {
              ...payload.fields,
              sshUsername: payload.fields.sshUsername ?? null,
              hosts: payload.fields.hosts ?? null,
              sudoUsesSshPassword: payload.fields.sudoUsesSshPassword ?? null,
            }
          : item.type === "api_key" && finalApiHostsTouched
            ? {
                ...payload.fields,
                hosts: finalApiHosts.length > 0 ? finalApiHosts : null,
              }
            : payload.fields;
    setFieldError(undefined);
    void run(clearSecrets, () =>
      client.vaultUpdate({
        id: item.id as SecretHandle,
        fields,
        values: payload.values,
        // Absent `expiresIn` keeps the Hub's own `expiresAt`; only a touched picker
        // replaces it (or clears it with `null`).
        ...(payload.expiresIn !== undefined
          ? { expiresIn: payload.expiresIn }
          : {}),
      }),
    );
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-3">
      <h3 className="break-words text-sm font-semibold">Edit {item.name}</h3>
      <Field label="Name">
        <input
          value={name}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setName(e.currentTarget.value)}
          className={inputClass}
        />
      </Field>
      {item.type === "sudo" ? (
        <SudoFields
          target={sudoTarget}
          alsoSsh={alsoSsh}
          device={device}
          sshItem={sudoSshItem}
          hosts={hosts}
          sshUsername={sshUsername}
          password={password}
          devices={devices}
          sshItems={sshItems}
          onTarget={(next) => {
            setSudoTarget(next);
            setFieldError(undefined);
          }}
          onAlsoSsh={(checked) => {
            setAlsoSsh(checked);
            setFieldError(undefined);
          }}
          onDevice={setDevice}
          onSshItem={setSudoSshItem}
          onHosts={setHosts}
          onSshUsername={setSshUsername}
          onPassword={setPassword}
          disabled={busy}
        />
      ) : item.type === "ssh_key" ? (
        <>
          <fieldset
            className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2"
            aria-label="SSH authentication method"
          >
            <button
              type="button"
              disabled={busy}
              aria-pressed={sshEditMode === "import"}
              onClick={() => {
                setSshEditMode("import");
                setFieldError(undefined);
              }}
              className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
                sshEditMode === "import"
                  ? "border-accent bg-accent/10 font-semibold text-fg"
                  : "border-border text-muted"
              }`}
            >
              Private key
            </button>
            <button
              type="button"
              disabled={busy}
              aria-pressed={sshEditMode === "password"}
              onClick={() => {
                setSshEditMode("password");
                setFieldError(undefined);
              }}
              className={`min-h-11 w-full rounded-card border px-3 py-2 text-sm ${
                sshEditMode === "password"
                  ? "border-accent bg-accent/10 font-semibold text-fg"
                  : "border-border text-muted"
              }`}
            >
              Username &amp; password
            </button>
          </fieldset>
          <SshKeyFields
            mode={sshEditMode}
            privateKey={privateKey}
            passphrase={passphrase}
            password={password}
            sudoPassword={sudoPassword}
            sudoUsesSshPassword={sudoUsesSshPassword}
            sshUsername={sshUsername}
            hosts={hosts}
            note={note}
            onPrivateKey={setPrivateKey}
            onPassphrase={setPassphrase}
            onPassword={setPassword}
            onSudoPassword={setSudoPassword}
            onSudoUsesSshPassword={setSudoUsesSshPassword}
            onSshUsername={setSshUsername}
            onHosts={setHosts}
            onNote={setNote}
            disabled={busy}
          />
        </>
      ) : item.type === "api_key" ? (
        <ApiKeyFields
          draft={{
            name,
            bots: botsValue,
            expiry: expiryValue,
            key,
            ...(apiHostsTouched && apiHosts.length > 0
              ? { hosts: apiHosts }
              : {}),
          }}
          set={(patch) => {
            if (patch.key !== undefined) setKey(patch.key);
          }}
          mode="edit"
          hosts={apiHosts}
          serviceName={knownApiService?.name}
          defaultHosts={knownApiService?.hosts}
          pendingSite={pendingApiSite}
          hostError={apiHostError}
          onPendingSiteChange={(value) => {
            setPendingApiSite(value);
            if (apiHostError !== undefined) setApiHostError(undefined);
          }}
          onAddHost={addApiHost}
          onRemoveHost={removeApiHost}
          onRestoreDefaults={
            knownApiService !== undefined ? restoreDefaultApiHosts : undefined
          }
          disabled={busy}
        />
      ) : item.type === "login" ? (
        <LoginFields
          draft={{
            name,
            bots: botsValue,
            expiry: expiryValue,
            sites: sites.map((site) => site.host).join(", "),
            match: sites[0]?.match ?? "domain",
            siteList: sites,
            username,
            password,
            totp,
            note,
          }}
          set={(patch) => {
            if (patch.username !== undefined) setUsername(patch.username);
            if (patch.password !== undefined) setPassword(patch.password);
            if (patch.totp !== undefined) setTotp(patch.totp);
            if (patch.note !== undefined) setNote(patch.note);
          }}
          siteList={sites}
          onSiteListChange={setSites}
          disabled={busy}
        />
      ) : (
        <CardFields
          draft={{
            name,
            bots: botsValue,
            expiry: expiryValue,
            cardholderName,
            number,
            expMonth,
            expYear,
            code,
            note,
          }}
          set={(patch) => {
            if (patch.cardholderName !== undefined)
              setCardholderName(patch.cardholderName);
            if (patch.number !== undefined) setNumber(patch.number);
            if (patch.expMonth !== undefined) setExpMonth(patch.expMonth);
            if (patch.expYear !== undefined) setExpYear(patch.expYear);
            if (patch.code !== undefined) setCode(patch.code);
            if (patch.note !== undefined) setNote(patch.note);
          }}
          disabled={busy}
        />
      )}
      <BotsPicker bots={bots} value={botsValue} onChange={setBotsValue} />
      <ExpiryPicker
        value={expiryValue}
        onChange={(value) => {
          setExpiryValue(value);
          setExpiryTouched(true);
        }}
      />
      <ErrorLine error={fieldError ?? error} />
      <FormActions busy={busy} onCancel={onCancel} label="Save changes" />
    </form>
  );
}
