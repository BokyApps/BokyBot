/**
 * "Share brain": who may use one of the caller's own brains, which of its models, and how much
 * each person may spend. Only the brain is shared, never its key.
 *
 * A personal subscription can be shared too, but the Hub refuses until the owner accepts the
 * account-ban risk, so its refusal opens the same loud `TosBanRiskDialog` bot sharing uses.
 */
import type { HubClient } from "@bokybot/client";
import {
  BRAIN_SHARE_LIMITS,
  type BrainRef,
  type BrainShareRecipient,
  type BrainShareView,
  ErrorCode,
  parseTosBanRiskError,
  type TosBanRiskErrorData,
  type TosRiskyBrainEntry,
} from "@bokybot/protocol";
import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { TosBanRiskBanner, TosBanRiskDialog } from "../bots/TosSharingWarning";
import { codeOf, needsReauth } from "../onboarding/onboarding";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { useBackDismiss } from "../shell/nav-layer.ts";
import { formatUsd } from "./SharedBrains.tsx";

const button =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm disabled:opacity-60 sm:min-h-9";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-60 sm:min-h-9";
const field =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60";

/** The recipient select's value for everyone; a user id never looks like it. */
const EVERYONE = "all_members";

export interface ShareableBrain {
  ref: BrainRef;
  label: string;
  /** The models a share can be limited to; null for a brain without a model list. */
  models: readonly string[] | null;
  /** Set when sharing it risks the owner's personal account. */
  risk: TosRiskyBrainEntry | null;
}

export interface BrainShareDraft {
  target: string;
  /** Null: every model the owner has turned on. */
  allowedModels: string[] | null;
  daily: string;
  monthly: string;
}

const EMPTY: BrainShareDraft = {
  target: "",
  allowedModels: null,
  daily: "",
  monthly: "",
};

/** A typed cap: null for none, undefined when it isn't an amount the Hub takes. */
export function parseLimit(text: string): number | null | undefined {
  const trimmed = text.trim().replace(/^\$/, "");
  if (trimmed === "") return null;
  if (!/^\d+(\.\d{1,4})?$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value <= BRAIN_SHARE_LIMITS.maxUsd ? value : undefined;
}

const targetOf = (share: BrainShareView): string =>
  share.targetUserId ?? EVERYONE;

const nameOf = (share: BrainShareView): string =>
  share.targetKind === "all_members"
    ? "All Hub members"
    : (share.targetName ?? "Removed member");

function draftOf(
  share: BrainShareView,
  models: readonly string[],
): BrainShareDraft {
  return {
    target: targetOf(share),
    // A model turned off since can't be shared again; the Hub would refuse the save.
    allowedModels:
      share.allowedModels?.filter((m) => models.includes(m)) ?? null,
    daily: share.dailyLimitUsd?.toString() ?? "",
    monthly: share.monthlyLimitUsd?.toString() ?? "",
  };
}

function summaryOf(share: BrainShareView): string {
  const caps = [
    share.dailyLimitUsd === null
      ? undefined
      : `${formatUsd(share.dailyLimitUsd)} a day`,
    share.monthlyLimitUsd === null
      ? undefined
      : `${formatUsd(share.monthlyLimitUsd)} a month`,
  ].filter((cap) => cap !== undefined);
  const count = share.allowedModels?.length;
  return [
    count === undefined
      ? "All models"
      : `${count} model${count === 1 ? "" : "s"}`,
    caps.length > 0 ? caps.join(", ") : "no spending limit",
  ].join(" · ");
}

function errorMessageOf(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

function why(e: unknown): string {
  switch (codeOf(e)) {
    case ErrorCode.Forbidden:
      return errorMessageOf(e).toLowerCase().includes("turned off")
        ? "Sharing is turned off right now. Turn on Bot sharing in Settings → Advanced → Features."
        : "You don't have permission to share this brain.";
    case ErrorCode.InvalidParams:
      return "The Hub refused that. Check the person, the models and the limits.";
    case ErrorCode.NotFound:
      return "That brain is gone. Close this and refresh.";
    case ErrorCode.Conflict:
      return "This brain has too many shares already. Remove one first.";
    default:
      return needsReauth(e)
        ? "The Hub still needs you to confirm it's you. Try again."
        : "That didn't work. Try again.";
  }
}

/** Which of the brain's models the recipient may use. */
function ModelLimit({
  models,
  allowed,
  disabled,
  onChange,
}: {
  models: readonly string[];
  allowed: string[] | null;
  disabled: boolean;
  onChange: (allowed: string[] | null) => void;
}) {
  const [query, setQuery] = useState("");
  const name = useId();
  const wanted = query.trim().toLowerCase();
  const shown = models.filter((m) => m.toLowerCase().includes(wanted));
  return (
    <fieldset className="flex min-w-0 flex-col gap-1 text-sm">
      <legend className="text-muted">Models</legend>
      <label className="flex min-h-11 items-center gap-2 sm:min-h-9">
        <input
          type="radio"
          name={name}
          checked={allowed === null}
          disabled={disabled}
          onChange={() => onChange(null)}
        />
        Every model you have turned on
      </label>
      <label className="flex min-h-11 items-center gap-2 sm:min-h-9">
        <input
          type="radio"
          name={name}
          checked={allowed !== null}
          disabled={disabled || models.length === 0}
          onChange={() => onChange([])}
        />
        Only the models you pick
      </label>
      {allowed === null ? null : (
        <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border p-2">
          {models.length > 8 ? (
            <input
              type="search"
              className={field}
              aria-label="Search models"
              placeholder="Search models"
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />
          ) : null}
          {shown.length === 0 ? (
            <p className="py-2 text-xs text-muted">
              No models match that search.
            </p>
          ) : (
            <ul
              aria-label="Allowed models"
              className="flex max-h-52 min-w-0 flex-col overflow-y-auto"
            >
              {shown.map((m) => (
                <li key={m}>
                  <label className="flex min-h-11 min-w-0 items-center gap-2 sm:min-h-8">
                    <input
                      type="checkbox"
                      checked={allowed.includes(m)}
                      disabled={disabled}
                      onChange={(e) =>
                        onChange(
                          e.currentTarget.checked
                            ? [...allowed, m]
                            : allowed.filter((other) => other !== m),
                        )
                      }
                    />
                    <span className="min-w-0 break-all">{m}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted">
            {allowed.length} of {models.length} picked
          </p>
        </div>
      )}
    </fieldset>
  );
}

function LimitField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex min-w-0 flex-1 basis-36 flex-col gap-1 text-sm">
      <span className="text-muted">{label}</span>
      <input
        className={field}
        inputMode="decimal"
        autoComplete="off"
        placeholder="No limit"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
    </label>
  );
}

export function BrainShareModal({
  client,
  api,
  totp,
  brain,
  onClose,
  onChanged,
}: {
  client: Pick<HubClient, "request">;
  api: AuthApi;
  totp: boolean;
  brain: ShareableBrain;
  onClose: () => void;
  onChanged: () => void;
}) {
  const headingId = useId();
  const formId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [shares, setShares] = useState<readonly BrainShareView[]>();
  const [people, setPeople] = useState<readonly BrainShareRecipient[]>([]);
  const [draft, setDraft] = useState<BrainShareDraft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [message, setMessage] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [tos, setTos] = useState<TosBanRiskErrorData>();
  const [reauth, setReauth] = useState<() => Promise<void>>();
  useBackDismiss(true, onClose, "brain-share");

  const { ref: brainRef } = brain;
  const brainKey = JSON.stringify(brainRef);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `brainKey` stands for the ref, which callers rebuild on every render
  const load = useCallback(async () => {
    setLoadFailed(false);
    const r = await client.request("brain.share.list", { brain: brainRef });
    setShares(r.shares);
    setPeople(r.recipients);
  }, [client, brainKey]);

  const reload = useCallback(() => {
    setProblem(undefined);
    load().catch((e) => {
      setLoadFailed(true);
      setProblem(
        codeOf(e) === ErrorCode.Forbidden
          ? why(e)
          : "Couldn't read who it's shared with.",
      );
    });
  }, [load]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus();
      }
    };
  }, []);

  const models = brain.models ?? [];
  const metered = brain.risk === null;
  const editing = shares?.find((s) => targetOf(s) === draft.target);

  const guarded = async (run: () => Promise<void>, retried = false) => {
    setBusy(true);
    setMessage(undefined);
    setProblem(undefined);
    try {
      await run();
    } catch (e) {
      const risk = parseTosBanRiskError(e);
      if (risk) setTos(risk);
      else if (needsReauth(e) && !retried) {
        setReauth(() => () => guarded(run, true));
      } else setProblem(why(e));
    } finally {
      setBusy(false);
    }
  };

  const changed = async (said: string) => {
    setDraft(EMPTY);
    setMessage(said);
    onChanged();
    await load();
  };

  const save = (confirmTosRisk = false) => {
    const { target, allowedModels } = draft;
    const daily = parseLimit(draft.daily);
    const monthly = parseLimit(draft.monthly);
    if (target === "") {
      setProblem("Pick who to share it with.");
      return;
    }
    if (allowedModels?.length === 0) {
      setProblem("Pick at least one model, or share every model.");
      return;
    }
    if ((allowedModels?.length ?? 0) > BRAIN_SHARE_LIMITS.allowedModels) {
      setProblem(
        `Pick at most ${BRAIN_SHARE_LIMITS.allowedModels} models, or share every model.`,
      );
      return;
    }
    if (daily === undefined || monthly === undefined) {
      setProblem("Write each limit as dollars, like 5 or 2.50.");
      return;
    }
    const everyone = target === EVERYONE;
    void guarded(async () => {
      const { share } = await client.request("brain.share.upsert", {
        brain: brainRef,
        targetKind: everyone ? "all_members" : "user",
        ...(everyone ? {} : { targetUserId: target }),
        allowedModels,
        dailyLimitUsd: daily,
        monthlyLimitUsd: monthly,
        ...(confirmTosRisk ? { confirmTosRisk: true } : {}),
      });
      await changed(
        everyone
          ? "Shared with all Hub members."
          : `Shared with ${nameOf(share)}.`,
      );
    });
  };

  const remove = (share: BrainShareView) =>
    void guarded(async () => {
      await client.request("brain.share.remove", { shareId: share.id });
      await changed(
        share.targetKind === "all_members"
          ? "No longer shared with all Hub members."
          : `No longer shared with ${nameOf(share)}.`,
      );
    });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = dialog.current?.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), select:not([disabled])",
    );
    const first = focusable?.[0];
    const last = focusable?.[focusable.length - 1];
    const { activeElement } = document;
    if (
      event.shiftKey &&
      (activeElement === first || activeElement === dialog.current)
    ) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  if (reauth) {
    return (
      <Reauth
        api={api}
        totp={totp}
        reason="Sharing a brain lets other people spend on it, so the Hub asks again."
        onDone={async (ok) => {
          const again = reauth;
          setReauth(undefined);
          if (ok) await again();
        }}
      />
    );
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4">
        <div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby={headingId}
          tabIndex={-1}
          className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-lg flex-col overflow-hidden rounded-card border border-border bg-bg text-start text-fg shadow-xl outline-none"
          onKeyDown={onKeyDown}
        >
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3 sm:px-5 sm:py-4">
            <div className="min-w-0">
              <h2 id={headingId} className="break-words text-lg font-semibold">
                Share {brain.label}
              </h2>
              <p className="text-sm text-muted">
                {metered
                  ? "You pay for what they use. They never see your key."
                  : "They never see your sign-in or key."}
              </p>
            </div>
            <button type="button" className={button} onClick={onClose}>
              Close
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 sm:px-5">
            {brain.risk ? (
              <TosBanRiskBanner
                riskyBrains={[brain.risk]}
                context="brain_share"
              />
            ) : null}
            {brainRef.kind === "harness" ? (
              <p className="text-sm text-muted">
                Members will see this brain, but can't run their own bots on it
                yet. An API brain works for them right away.
              </p>
            ) : null}

            {shares && shares.length > 0 ? (
              <ul
                aria-label="Shared with"
                className="flex min-w-0 flex-col gap-2"
              >
                {shares.map((share) => (
                  <li
                    key={share.id}
                    className="flex min-w-0 flex-wrap items-center gap-2 rounded-card border border-border bg-surface p-2.5 text-sm"
                  >
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="break-words font-medium">{nameOf(share)}</p>
                      <p className="text-xs text-muted">{summaryOf(share)}</p>
                    </div>
                    <button
                      type="button"
                      className={button}
                      aria-label={`Change ${nameOf(share)}`}
                      disabled={busy}
                      onClick={() => {
                        setMessage(undefined);
                        setProblem(undefined);
                        setDraft(draftOf(share, models));
                      }}
                    >
                      Change
                    </button>
                    <button
                      type="button"
                      className={`${button} text-danger`}
                      aria-label={`Stop sharing with ${nameOf(share)}`}
                      disabled={busy}
                      onClick={() => remove(share)}
                    >
                      Stop
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}

            <form
              id={formId}
              className="flex min-w-0 flex-col gap-3"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                save();
              }}
            >
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted">Share with</span>
                <select
                  className={field}
                  value={draft.target}
                  disabled={busy || shares === undefined}
                  onChange={(e) => {
                    const target = e.currentTarget.value;
                    const existing = shares?.find(
                      (s) => targetOf(s) === target,
                    );
                    setDraft(
                      existing
                        ? draftOf(existing, models)
                        : { ...draft, target },
                    );
                  }}
                >
                  <option value="">Pick someone</option>
                  <option value={EVERYONE}>All Hub members</option>
                  {people.map((p) => (
                    <option key={p.userId} value={p.userId}>
                      {p.displayName}
                    </option>
                  ))}
                </select>
                {shares !== undefined && people.length === 0 ? (
                  <span className="text-xs text-muted">
                    Add people in Settings → Users to share with a specific
                    person.
                  </span>
                ) : null}
              </label>
              {brain.models ? (
                <ModelLimit
                  models={models}
                  allowed={draft.allowedModels}
                  disabled={busy || shares === undefined}
                  onChange={(allowedModels) =>
                    setDraft({ ...draft, allowedModels })
                  }
                />
              ) : null}
              {metered ? (
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap gap-3">
                    <LimitField
                      label="Daily limit (USD)"
                      value={draft.daily}
                      disabled={busy || shares === undefined}
                      onChange={(daily) => setDraft({ ...draft, daily })}
                    />
                    <LimitField
                      label="Monthly limit (USD)"
                      value={draft.monthly}
                      disabled={busy || shares === undefined}
                      onChange={(monthly) => setDraft({ ...draft, monthly })}
                    />
                  </div>
                  <p className="text-xs text-muted">
                    Each person gets the full limit. Their bots stop when it's
                    used up. Days and months start at midnight UTC.
                  </p>
                </div>
              ) : null}
            </form>
          </div>

          <div className="flex shrink-0 flex-col gap-2 border-t border-border bg-bg px-4 py-3 sm:px-5">
            {problem ? (
              <p role="alert" className="text-sm text-danger">
                {problem}
              </p>
            ) : null}
            {message ? (
              <p role="status" className="text-sm text-muted">
                {message}
              </p>
            ) : (
              <p role="status" className="sr-only">
                {message}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                form={formId}
                className={primary}
                disabled={busy || shares === undefined}
              >
                {busy ? "Saving…" : editing ? "Save changes" : "Share brain"}
              </button>
              {loadFailed ? (
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={reload}
                >
                  Try again
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
      {tos ? (
        <TosBanRiskDialog
          data={tos}
          busy={busy}
          onCancel={() => setTos(undefined)}
          onConfirm={() => {
            setTos(undefined);
            save(true);
          }}
        />
      ) : null}
    </>
  );
}
