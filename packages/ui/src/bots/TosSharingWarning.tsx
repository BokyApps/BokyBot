/**
 * Multi-user bot sharing ToS account-ban warning UI:
 * - `TosBanRiskDialog`: big, unmistakable modal requiring explicit acknowledgment
 *   before sharing a bot on a personal subscription harness/OAuth brain, switching
 *   an already-shared bot to one, or adding a risky bot to a multi-user gateway group.
 * - `TosBanRiskBanner`: persistent visible warning callout shown in Sharing settings,
 *   Brain settings, bot cards, and multi-user gateway settings whenever a shared bot
 *   currently runs on a ToS-risky subscription brain.
 * - `useGuardedBrainChange`: shared hook for inline chat brain switchers (header Brain
 *   button, Composer Brain Pill, Command Palette) so every brain switch on a shared bot
 *   pops the same loud confirmation dialog before saving.
 */
import type { HubClient } from "@bokybot/client";
import {
  type Bot,
  type BotBrain,
  type BrainView,
  evaluateBotTosSharingTransition,
  formatMeteredApiAlternatives,
  formatRiskyBrainNames,
  hasVercelTokenPassRisk,
  type ModelPresetView,
  type ProviderView,
  parseTosBanRiskError,
  TOS_BAN_RISK_ERROR_CODE,
  type TosBanRiskErrorData,
  type TosRiskyBrainEntry,
} from "@bokybot/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";

const wraps = "min-w-0 wrap-anywhere";

const SLOT_LABELS: Record<TosRiskyBrainEntry["slot"], string> = {
  primary: "Primary brain",
  backup: "Backup brain",
  preset: "Named model",
};

function pluralPeople(count: number): string {
  return count === 1 ? "1 person" : `${count} people`;
}

function pluralGroups(count: number): string {
  return count === 1 ? "1 multi-user group" : `${count} multi-user groups`;
}

function runtimeAuthModeFromBrains(
  brains: readonly BrainView[] | undefined,
): ((runtimeId: string) => "subscription" | "api-key" | undefined) | undefined {
  if (!brains || brains.length === 0) return undefined;
  return (runtimeId: string) => {
    const match = brains.find(
      (b) => b.ref.kind === "harness" && b.ref.runtimeId === runtimeId,
    );
    return match?.authMode;
  };
}

function WarningTriangleIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className={className ?? "size-5 shrink-0"}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

/**
 * Persistent visible warning callout for shared bots running on a personal
 * subscription harness or OAuth subscription plan.
 */
export function TosBanRiskBanner({
  riskyBrains,
  context,
  sharedUserCount,
  compact = false,
}: {
  riskyBrains: readonly TosRiskyBrainEntry[];
  context: "sharing" | "brain" | "bot_card" | "gateway" | "brain_share";
  sharedUserCount?: number | undefined;
  compact?: boolean | undefined;
}) {
  if (riskyBrains.length === 0) return null;
  const brainNames = formatRiskyBrainNames(riskyBrains);

  if (compact) {
    return (
      <span
        data-testid="tos-ban-risk-badge"
        className="inline-flex max-w-full items-center gap-1.5 rounded-card border border-danger/60 bg-danger/10 px-2.5 py-1 text-xs font-semibold text-fg"
      >
        <WarningTriangleIcon className="size-3.5 shrink-0 text-danger" />
        <span className={wraps}>Account ban risk: shared on {brainNames}</span>
      </span>
    );
  }

  const meteredList = formatMeteredApiAlternatives(riskyBrains);
  const vercelHint = hasVercelTokenPassRisk(riskyBrains)
    ? " — or turn off Token Pass on Vercel AI Gateway for pay-as-you-go —"
    : "";

  const headline =
    context === "gateway"
      ? `Account ban risk: multi-user groups use ${brainNames}`
      : context === "brain"
        ? `Account ban risk: this shared bot runs on ${brainNames}`
        : context === "brain_share"
          ? `Account ban risk: ${brainNames} is a personal subscription`
          : `Account ban risk: sharing this bot uses ${brainNames}`;

  const detail =
    context === "gateway"
      ? `Allowing multi-user gateway groups on a personal subscription can violate provider Terms of Service and get your account permanently banned. Consider switching this bot to a metered API brain (${meteredList})${vercelHint}.`
      : context === "brain_share"
        ? `Letting other people use your personal subscription can violate provider Terms of Service and get your account permanently banned. Share a metered API brain (${meteredList})${vercelHint} to stay safe.`
        : sharedUserCount && sharedUserCount > 0
          ? `This bot is shared with ${pluralPeople(sharedUserCount)} using a personal subscription. Sharing personal subscriptions across multiple users can violate provider Terms of Service and get your account permanently banned. Switch to a metered API brain (${meteredList})${vercelHint} to stay safe.`
          : `Sharing a personal subscription across multiple users can violate provider Terms of Service and get your account permanently banned. Switch to a metered API brain (${meteredList})${vercelHint} to stay safe.`;

  return (
    <div
      role="note"
      data-testid={`tos-ban-risk-banner-${context}`}
      className="flex min-w-0 items-start gap-2.5 rounded-card border border-danger/70 border-s-4 border-s-danger bg-danger/10 p-3 text-start text-sm text-fg"
    >
      <WarningTriangleIcon className="mt-0.5 size-5 shrink-0 text-danger" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className={`font-semibold text-fg ${wraps}`}>{headline}</p>
        <p className={`text-xs leading-relaxed text-muted ${wraps}`}>
          {detail}
        </p>
      </div>
    </div>
  );
}

export interface TosBanRiskDialogProps {
  data: TosBanRiskErrorData;
  busy?: boolean | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * High-visibility, accessible confirmation modal requiring explicit
 * acknowledgment before completing a risky multi-user share or brain switch.
 */
export function TosBanRiskDialog({
  data,
  busy = false,
  onConfirm,
  onCancel,
}: TosBanRiskDialogProps) {
  const headingId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const checkboxRef = useRef<HTMLInputElement>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  const [acknowledged, setAcknowledged] = useState(false);
  const [needsTickError, setNeedsTickError] = useState(false);

  // Move initial focus to the safe Cancel button and restore focus on unmount.
  useEffect(() => {
    const previous =
      typeof document !== "undefined"
        ? (document.activeElement as HTMLElement | null)
        : null;
    cancelRef.current?.focus();
    return () => {
      if (previous && typeof previous.focus === "function") {
        previous.focus();
      }
    };
  }, []);

  // Capture-phase Escape cancels cleanly without closing outer dialogs/overlays.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onCancelRef.current();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const brainNames = formatRiskyBrainNames(data.riskyBrains);
  const botLabel = data.botName ? `"${data.botName}"` : "this bot";

  const leadText =
    data.trigger === "share_brain"
      ? `You are about to share your personal ${brainNames} brain with ${pluralPeople(Math.max(data.sharedUserCount, 1))}.`
      : data.trigger === "change_brain"
        ? `${botLabel} is already shared with ${pluralPeople(Math.max(data.sharedUserCount, 1))}. Switching it to ${brainNames} puts your personal subscription at risk.`
        : data.trigger === "gateway_group"
          ? `${botLabel} uses ${brainNames}. Adding it to ${pluralGroups(Math.max(data.sharedUserCount, 1))} lets multiple people use your personal subscription.`
          : data.trigger === "update_preset"
            ? `Shared named model ${botLabel} points to ${brainNames}, which uses a personal subscription.`
            : `You are about to share ${botLabel} with ${pluralPeople(Math.max(data.sharedUserCount, 1))} while it uses ${brainNames}.`;

  const cancelLabel =
    data.trigger === "change_brain" ? "Keep previous brain" : "Cancel";
  const confirmLabel =
    data.trigger === "change_brain"
      ? "Switch brain anyway (accept ban risk)"
      : data.trigger === "gateway_group"
        ? "Allow group anyway (accept ban risk)"
        : data.trigger === "update_preset"
          ? "Save named model anyway (accept ban risk)"
          : "Share anyway (accept ban risk)";

  const handleConfirm = () => {
    if (busy) return;
    if (!acknowledged) {
      setNeedsTickError(true);
      checkboxRef.current?.focus();
      return;
    }
    setNeedsTickError(false);
    onConfirm();
  };

  return (
    <div
      data-testid="tos-ban-risk-backdrop"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/65 p-3 sm:p-4"
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-describedby={descId}
        tabIndex={-1}
        data-testid="tos-ban-risk-dialog"
        className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-lg flex-col overflow-hidden rounded-card border-2 border-danger bg-bg text-start text-fg shadow-2xl"
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          if (!focusable?.length) {
            event.preventDefault();
            dialogRef.current?.focus();
            return;
          }
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="flex items-start gap-3 border-b border-danger/35 bg-danger/12 px-4 py-4 sm:px-5">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-full border border-danger/40 bg-danger/15 text-danger">
            <WarningTriangleIcon className="size-6" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-xs font-bold uppercase tracking-wider text-danger">
              Terms of Service Warning
            </span>
            <h2
              id={headingId}
              className={`text-lg font-bold leading-snug text-fg sm:text-xl ${wraps}`}
            >
              High Risk of Account Ban
            </h2>
          </div>
        </div>

        <div
          id={descId}
          className="flex min-w-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-4 sm:px-5"
        >
          <p className={`text-sm font-medium leading-relaxed text-fg ${wraps}`}>
            {leadText}
          </p>

          <ul className="flex flex-wrap gap-1.5" aria-label="Affected brains">
            {data.riskyBrains.map((entry) => (
              <li
                key={`${entry.slot}:${entry.brainId}`}
                className="inline-flex max-w-full items-center gap-1.5 rounded-card border border-danger/60 bg-danger/10 px-2.5 py-1 text-xs font-semibold text-fg"
              >
                <WarningTriangleIcon className="size-3.5 shrink-0 text-danger" />
                <span className={wraps}>
                  {entry.label} ({SLOT_LABELS[entry.slot]}
                  {entry.presetName ? `: ${entry.presetName}` : ""})
                </span>
              </li>
            ))}
          </ul>

          <div className="rounded-card border border-danger/50 border-s-4 border-s-danger bg-danger/8 p-3 text-sm leading-relaxed text-fg">
            <p className={wraps}>
              <strong>Permanent ban risk:</strong> Sharing a personal
              subscription account across multiple users likely violates the
              provider&rsquo;s Terms of Service and can get your account{" "}
              <strong>permanently banned or suspended</strong>, losing your
              subscription and saved history.
            </p>
          </div>

          <div className="rounded-card border border-border bg-surface p-3 text-sm leading-relaxed text-fg">
            <p className={wraps}>
              <strong>Safer option:</strong>{" "}
              {data.trigger === "share_brain"
                ? "Share a metered"
                : "Switch this shared bot to a metered"}{" "}
              <strong>API brain</strong> instead — such as{" "}
              {hasVercelTokenPassRisk(data.riskyBrains) ? (
                <>
                  <strong>OpenRouter</strong>, <strong>Anthropic API</strong>,{" "}
                  <strong>OpenAI API</strong>,{" "}
                  <strong>Google Gemini API</strong>, or{" "}
                  <strong>NanoGPT</strong> (or turn off Token Pass on{" "}
                  <strong>Vercel AI Gateway</strong> for pay-as-you-go)
                </>
              ) : (
                <>
                  <strong>Vercel AI Gateway (pay-as-you-go)</strong>,{" "}
                  <strong>OpenRouter</strong>, <strong>Anthropic API</strong>,{" "}
                  <strong>OpenAI API</strong>,{" "}
                  <strong>Google Gemini API</strong>, or{" "}
                  <strong>NanoGPT</strong>
                </>
              )}
              . API brains bill per token and are built for multi-user bots.
            </p>
          </div>

          <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-card border border-border bg-surface-2 p-3 text-sm font-medium text-fg">
            <input
              ref={checkboxRef}
              type="checkbox"
              className="mt-0.5 size-5 shrink-0 accent-[var(--danger)]"
              checked={acknowledged}
              disabled={busy}
              onChange={(e) => {
                setAcknowledged(e.currentTarget.checked);
                if (e.currentTarget.checked) setNeedsTickError(false);
              }}
            />
            <span className={wraps}>
              I understand that sharing a personal subscription risks a
              permanent account ban.
            </span>
          </label>

          {needsTickError ? (
            <p role="alert" className="text-sm font-medium text-danger">
              Tick the box above to confirm you understand the account ban risk.
            </p>
          ) : null}
        </div>

        <div className="sticky bottom-0 flex flex-col-reverse gap-2 border-t border-border bg-bg px-4 py-3 sm:flex-row sm:items-center sm:justify-end sm:px-5">
          <button
            ref={cancelRef}
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-semibold text-accent-fg disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            aria-disabled={!acknowledged}
            onClick={handleConfirm}
            className="min-h-11 rounded-card border-2 border-danger bg-danger/15 px-4 py-2 text-sm font-semibold text-fg hover:bg-danger/25 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-danger"
          >
            {busy ? "Saving…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Sentinel error thrown when a guarded inline brain switch is cancelled by the
 * user inside `TosBanRiskDialog`. Inline switchers catch it cleanly without
 * showing a fake save-failed error.
 */
export class TosBanRiskCancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "TosBanRiskCancelledError";
  }
}

export function isTosBanRiskCancelled(err: unknown): boolean {
  return err instanceof TosBanRiskCancelledError;
}

interface PendingBrainChange {
  botId: Bot["id"];
  brain: BotBrain | null;
  data: TosBanRiskErrorData;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * Wraps inline `botUpdate({ botId, brain })` calls (Chat header Brain button,
 * Composer Brain Pill, Command Palette) with the loud `TosBanRiskDialog`
 * whenever an already-shared bot switches to a ToS-risky brain.
 */
export function useGuardedBrainChange({
  client,
  bots,
  providers,
  brains,
  modelPresets,
  onUpdated,
}: {
  client: Pick<HubClient, "botUpdate">;
  bots: readonly Bot[];
  providers?: readonly ProviderView[] | undefined;
  brains?: readonly BrainView[] | undefined;
  modelPresets?: readonly ModelPresetView[] | undefined;
  onUpdated: (bot: Bot) => void;
}) {
  const [pending, setPending] = useState<PendingBrainChange | null>(null);
  const [busy, setBusy] = useState(false);

  const changeBrain = useCallback(
    async (botId: Bot["id"], brain: BotBrain | null): Promise<void> => {
      const current = bots.find((b) => b.id === botId);
      if (current) {
        const candidateAfter =
          brain === null
            ? {
                ...current,
                brain: undefined,
                model: undefined,
                modelPresetId: undefined,
              }
            : brain.kind === "api"
              ? {
                  ...current,
                  brain: { kind: "api" as const },
                  model:
                    brain.providerId && brain.model
                      ? { providerId: brain.providerId, model: brain.model }
                      : undefined,
                  modelPresetId: undefined,
                }
              : {
                  ...current,
                  brain,
                  model: undefined,
                  modelPresetId: undefined,
                };
        const transition = evaluateBotTosSharingTransition(
          current,
          candidateAfter,
          {
            providers,
            modelPresets,
            runtimeAuthMode: runtimeAuthModeFromBrains(brains),
          },
        );
        if (transition) {
          return new Promise<void>((resolve, reject) => {
            setPending({
              botId,
              brain,
              data: {
                code: TOS_BAN_RISK_ERROR_CODE,
                trigger: transition.trigger,
                botName: current.name,
                sharedUserCount: transition.sharedUserCount,
                riskyBrains: transition.riskyBrains,
              },
              resolve,
              reject,
            });
          });
        }
      }

      try {
        const res = await client.botUpdate({ botId, brain });
        onUpdated(res.bot);
      } catch (err) {
        const tosErr = parseTosBanRiskError(err);
        if (!tosErr) throw err;
        return new Promise<void>((resolve, reject) => {
          setPending({ botId, brain, data: tosErr, resolve, reject });
        });
      }
    },
    [bots, brains, client, modelPresets, onUpdated, providers],
  );

  const confirmPending = useCallback(async () => {
    if (!pending || busy) return;
    const active = pending;
    setBusy(true);
    try {
      const res = await client.botUpdate({
        botId: active.botId,
        brain: active.brain,
        acknowledgeTosBanRisk: true,
      });
      onUpdated(res.bot);
      setPending(null);
      active.resolve();
    } catch (err) {
      setPending(null);
      active.reject(err);
    } finally {
      setBusy(false);
    }
  }, [busy, client, onUpdated, pending]);

  const cancelPending = useCallback(() => {
    if (!pending || busy) return;
    const active = pending;
    setPending(null);
    active.reject(new TosBanRiskCancelledError());
  }, [busy, pending]);

  const dialog = pending ? (
    <TosBanRiskDialog
      data={pending.data}
      busy={busy}
      onConfirm={() => void confirmPending()}
      onCancel={cancelPending}
    />
  ) : null;

  return { changeBrain, dialog };
}

export { runtimeAuthModeFromBrains };
