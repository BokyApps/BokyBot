/**
 * RD-01: the chat card that asks the bot's owner to step in — "Boss needs your help on
 * example.com — a CAPTCHA · Take over".
 *
 * Presentational, like the approval card: the container owns the `takeover.start` call.
 * The bot's name and the model's reason are untrusted text and stay text children, and the
 * host is shown as plain text, never a link (a look-alike URL must not become clickable).
 */
import type { BrowserHelp } from "@bokybot/protocol";
import type { ReactElement } from "react";
import { visible } from "../shared/text.ts";

/** Minutes left in the handover, rounded up, never negative. */
export function browserHelpMinutesLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 60_000));
}

export interface BrowserHelpCardProps {
  help: BrowserHelp;
  /** The bot asking, when the store knows it. */
  botName?: string | undefined;
  /** The clock, read at this render so the minutes are current. */
  now: number;
  /** A Take over is in flight. */
  busy?: boolean;
  /** Why the last Take over failed, already safe to show. */
  error?: string | undefined;
  onTakeOver?: ((help: BrowserHelp) => void) | undefined;
}

export function BrowserHelpCard({
  help,
  botName,
  now,
  busy = false,
  error,
  onTakeOver,
}: BrowserHelpCardProps): ReactElement | null {
  if (help.status !== "waiting" && help.status !== "watching") return null;
  const minutes = browserHelpMinutesLeft(help.expiresAt, now);
  // Expired: the Hub's window is over even if its event never arrived.
  if (minutes === 0) return null;
  const bot = botName !== undefined ? visible(botName) : "The bot";
  return (
    <section
      aria-label="Browser help"
      className="min-w-0 rounded-card border border-accent bg-surface px-3 py-2"
    >
      <p className="text-sm text-fg" dir="auto">
        <strong>{bot}</strong> needs your help on {visible(help.host)} —{" "}
        {visible(help.reason)}
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-muted">
          {minutes} min left · only you can see this page
        </p>
        {onTakeOver ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onTakeOver(help);
            }}
            className="min-h-11 rounded-card border border-accent px-3 text-sm font-medium text-accent disabled:opacity-50"
          >
            {help.status === "watching" ? "Open the live view" : "Take over"}
          </button>
        ) : null}
      </div>
      {busy ? (
        <p role="status" className="mt-1 text-xs text-muted">
          Opening the page…
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-1 text-xs text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}
