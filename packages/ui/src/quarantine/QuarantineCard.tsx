/**
 * U-34: the held-secret card — a run came across a credential, the Hub held it (H-64), and
 * its owner decides whether to keep it. Shown in chat, and as one row of the Settings list.
 *
 * Presentational with local form state (the name and where a kept value may go), like
 * `SecretCard`; the call and the step-up live in the container (`useQuarantineActions`).
 * What it must hold:
 *
 * - **it is never given the value.** A `SecretQuarantine` carries a kind, the detector's
 *   label, where it was found and when it expires, so there is nothing here to leak
 *   (INV-07). The label, path, URL and tool name are untrusted and render as text;
 * - Keep asks for a name *and* where the value may be sent (a `SecretUse`), because a
 *   detector can't know where a key belongs and H-61 binds every handle to one place. A
 *   hold with no `botId` has no bot to bind it to, so the card offers Discard only (P-09);
 * - the chip (`QuarantineChip`) is what a placeholder in a message becomes: a distinct,
 *   unselectable element a user cannot read as the value.
 */
import type { Device, SecretQuarantine, SecretUse } from "@bokybot/protocol";
import { type ReactElement, useId, useState } from "react";
import { visible } from "../shared/text.ts";
import {
  canKeep,
  EMPTY_USE,
  keepInput,
  quarantineAgeText,
  quarantineDisplayTitle,
  quarantineExpiryText,
  quarantineKindText,
  quarantineOutcome,
  quarantineShownStatus,
  quarantineSourceText,
  type UseDraft,
} from "./quarantine.ts";

export interface QuarantineCardProps {
  quarantine: SecretQuarantine;
  /** The bot whose run found it, by name, when it is known. */
  botName?: string | undefined;
  /** Plain-English title of the chat or background task where it was spotted, when known. */
  contextTitle?: string | undefined;
  /** Whether the source thread is a background task (controls jump button wording). */
  isTaskContext?: boolean | undefined;
  /** Jump directly to the source chat or background task. */
  onOpenSource?: (() => void) | undefined;
  /** The user's devices: names a `file` source, and the choices for a file use. */
  devices?: readonly Device[] | undefined;
  /** The clock the age and expiry are read against. Injected so a test is deterministic. */
  now?: number | undefined;
  /** A Keep or Discard is in flight: every button waits. */
  busy?: boolean;
  /** Why the last action failed, already safe to show. */
  error?: string | undefined;
  /** Keeps it as one of the user's secrets, named `label`, bound to `use`. */
  onKeep?:
    | ((quarantine: SecretQuarantine, label: string, use: SecretUse) => void)
    | undefined;
  /** Saves it directly into the Secret Vault in one tap (auto-detects known services). */
  onSaveToVault?: ((quarantine: SecretQuarantine) => void) | undefined;
  onDiscard?: ((quarantine: SecretQuarantine) => void) | undefined;
  /** Opens with the Keep form shown: the visual proof's static render can't click. */
  initialNaming?: boolean;
}

const USE_CHOICES: readonly { value: UseDraft["kind"]; text: string }[] = [
  { value: "", text: "Choose…" },
  { value: "provider", text: "An AI provider" },
  { value: "http", text: "Requests to one website" },
  { value: "store", text: "A secret store" },
  { value: "file", text: "A file on a device" },
];

const field =
  "mt-1 min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg";
const labelClass = "mt-2 block break-words text-xs text-muted";

export function QuarantineCard({
  quarantine,
  botName,
  contextTitle,
  isTaskContext = false,
  onOpenSource,
  devices = [],
  now = Date.now(),
  busy = false,
  error,
  onKeep,
  onSaveToVault,
  onDiscard,
  initialNaming = false,
}: QuarantineCardProps): ReactElement {
  const id = useId();
  const [naming, setNaming] = useState(initialNaming);
  const [name, setName] = useState(quarantine.label);
  const [use, setUse] = useState<UseDraft>(EMPTY_USE);
  const [formError, setFormError] = useState<string>();

  // U-34 review #2: a hold past its expiry reads as expired, so no Keep waits on a value
  // the Hub has already deleted.
  const status = quarantineShownStatus(quarantine, now);
  if (status !== "pending") {
    return (
      <p className="rounded-card border border-border bg-surface px-3 py-2 text-sm text-muted">
        {quarantineOutcome(status)}
      </p>
    );
  }

  const source = quarantine.source;
  const deviceName =
    source.kind === "file" || source.kind === "tool"
      ? devices.find((d) => d.id === source.deviceId)?.name
      : undefined;
  const keepable = canKeep(quarantine);
  const title = quarantineDisplayTitle(quarantine);
  const resolvedContext = contextTitle ?? quarantine.contextTitle;
  const spottedBy = botName !== undefined ? visible(botName) : "a bot run";
  const set = (patch: Partial<UseDraft>) => {
    setUse((u) => ({ ...u, ...patch }));
    setFormError(undefined);
  };
  const keep = () => {
    if (busy || !onKeep) return;
    const input = keepInput(quarantine, name, use);
    if (!input.ok) {
      setFormError(input.error);
      return;
    }
    onKeep(quarantine, input.label, input.use);
  };

  return (
    <section
      aria-label="Held secret"
      aria-busy={busy ? true : undefined}
      className="min-w-0 rounded-card border border-border bg-surface px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="rounded-full border border-warning/40 bg-warning/12 px-2 py-0.5 text-[11px] font-medium text-warning">
            {quarantineKindText(quarantine.kind)}
          </span>
          {botName ? (
            <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-fg">
              {visible(botName)}
            </span>
          ) : null}
          {deviceName ? (
            <span className="rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] text-muted">
              on {visible(deviceName)}
            </span>
          ) : null}
        </div>
        <span className="shrink-0 text-[11px] text-muted">
          {quarantineExpiryText(quarantine.expiresAt, now)}
        </span>
      </div>

      <h3 className="mt-2 break-words text-sm font-semibold text-fg" dir="auto">
        {title}
      </h3>

      <dl className="mt-2 flex flex-col gap-1 text-xs">
        <div className="flex flex-wrap gap-x-1.5 gap-y-0.5">
          <dt className="font-medium text-muted">Where:</dt>
          <dd className="min-w-0 break-words text-fg" dir="auto">
            {quarantineSourceText(source, deviceName, quarantine.sourceDetail)}
            {" · "}
            {quarantineAgeText(quarantine.createdAt, now)}
          </dd>
        </div>
        {resolvedContext ? (
          <div className="flex flex-wrap gap-x-1.5 gap-y-0.5">
            <dt className="font-medium text-muted">
              {isTaskContext ? "Task:" : "Chat:"}
            </dt>
            <dd className="min-w-0 break-words text-fg" dir="auto">
              {visible(resolvedContext)}
            </dd>
          </div>
        ) : (
          <div className="flex flex-wrap gap-x-1.5 gap-y-0.5">
            <dt className="font-medium text-muted">Spotted by:</dt>
            <dd className="min-w-0 break-words text-fg">{spottedBy}</dd>
          </div>
        )}
      </dl>

      <p className="mt-2 text-xs text-muted">
        Spotted in output and scrubbed from chat so the bot only saw a
        placeholder, never the value. Save to Vault to reuse safely, or dismiss
        if it&apos;s a test value or already saved.
      </p>
      {keepable || onSaveToVault ? null : (
        <p className="mt-1 text-xs text-muted">
          No bot found this one, so there is nothing to keep it for: it can only
          be dismissed.
        </p>
      )}

      {naming && keepable ? (
        <>
          <label htmlFor={`${id}-name`} className={labelClass}>
            Name it
          </label>
          <input
            id={`${id}-name`}
            value={name}
            maxLength={128}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onInput={(e) => {
              setName(e.currentTarget.value);
              setFormError(undefined);
            }}
            className={field}
          />
          <label htmlFor={`${id}-use`} className={labelClass}>
            Where it may be sent
          </label>
          <select
            id={`${id}-use`}
            value={use.kind}
            disabled={busy}
            onChange={(e) =>
              set({ kind: e.currentTarget.value as UseDraft["kind"] })
            }
            className={field}
          >
            {USE_CHOICES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.text}
              </option>
            ))}
          </select>
          {use.kind === "provider" || use.kind === "http" ? (
            <>
              <label htmlFor={`${id}-host`} className={labelClass}>
                Host (it is sent nowhere else)
              </label>
              <input
                id={`${id}-host`}
                value={use.host}
                placeholder="api.example.com"
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                inputMode="url"
                onInput={(e) => set({ host: e.currentTarget.value })}
                className={field}
              />
            </>
          ) : null}
          {use.kind === "store" ? (
            <>
              <label htmlFor={`${id}-backend`} className={labelClass}>
                Store
              </label>
              <select
                id={`${id}-backend`}
                value={use.backend}
                disabled={busy}
                onChange={(e) =>
                  set({
                    backend: e.currentTarget.value as UseDraft["backend"],
                  })
                }
                className={field}
              >
                <option value="bitwarden">Bitwarden</option>
                <option value="openbao">OpenBao</option>
              </select>
              <label htmlFor={`${id}-store`} className={labelClass}>
                Saved as
              </label>
              <input
                id={`${id}-store`}
                value={use.storeName}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onInput={(e) => set({ storeName: e.currentTarget.value })}
                className={field}
              />
            </>
          ) : null}
          {use.kind === "file" ? (
            <>
              <label htmlFor={`${id}-device`} className={labelClass}>
                Device
              </label>
              <select
                id={`${id}-device`}
                value={use.deviceId}
                disabled={busy}
                onChange={(e) => set({ deviceId: e.currentTarget.value })}
                className={field}
              >
                <option value="">Choose…</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {visible(d.name)}
                  </option>
                ))}
              </select>
              <label htmlFor={`${id}-path`} className={labelClass}>
                File path
              </label>
              <input
                id={`${id}-path`}
                value={use.path}
                placeholder="~/.config/app/key"
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onInput={(e) => set({ path: e.currentTarget.value })}
                className={field}
              />
            </>
          ) : null}
        </>
      ) : null}

      {formError || error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {formError ?? error}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        {onSaveToVault ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onSaveToVault(quarantine);
            }}
            className="min-h-10 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
          >
            Save to Vault
          </button>
        ) : null}
        <button
          type="button"
          disabled={busy || !onDiscard}
          onClick={() => {
            if (!busy && onDiscard) onDiscard(quarantine);
          }}
          className="min-h-10 rounded-card border border-border bg-bg px-3 text-sm text-fg hover:bg-surface-2 disabled:opacity-50"
        >
          Dismiss
        </button>
        {keepable ? (
          <button
            type="button"
            disabled={busy || !onKeep}
            onClick={naming ? keep : () => setNaming(true)}
            className={
              onSaveToVault
                ? "min-h-10 rounded-card border border-border bg-bg px-3 text-sm text-fg hover:bg-surface-2 disabled:opacity-50"
                : "min-h-10 rounded-card bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
            }
          >
            {naming ? "Keep it" : "Keep…"}
          </button>
        ) : null}
        {onOpenSource ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onOpenSource();
            }}
            className="min-h-10 rounded-card border border-border bg-surface-2 px-3 text-sm text-accent hover:bg-bg disabled:opacity-50"
          >
            {isTaskContext ? "Open task →" : "Open chat →"}
          </button>
        ) : null}
      </div>
      {busy ? (
        <p role="status" className="mt-2 text-xs text-muted">
          Working…
        </p>
      ) : null}
    </section>
  );
}

/**
 * A placeholder in a message, as a chip. Deliberately unlike any real value: a bordered,
 * muted pill whose text says it is held, and unselectable, so a copy never carries
 * something a reader could mistake for the secret (U-34).
 */
export function QuarantineChip({
  label,
  id,
}: {
  label: string;
  id: string;
}): ReactElement {
  return (
    <span
      data-quarantine={id}
      title="A secret was held back here. Settings shows what was found."
      className="inline-flex select-none items-center rounded-card border border-border bg-surface-2 px-1.5 py-0.5 align-baseline text-xs text-muted"
    >
      <span aria-hidden="true">🔒&nbsp;</span>Secret held: {visible(label)}
    </span>
  );
}
