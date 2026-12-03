/**
 * RD-05: the chat card that hands a desktop box to its owner — "Boss needs you on the
 * desktop: the site wants a 2FA code · Open desktop".
 *
 * Presentational, like the browser help card: the container (App) owns the cookie mint
 * (`openDesktop`) and the `desktophelp.finish` call, and this card only reports what it
 * was told. The bot's name and the model's reason are untrusted text and stay text
 * children. The box itself opens in its own tab through the same sign-in-backed cookie
 * flow Settings → Devices uses, so nothing here can open anything by itself.
 *
 * The container's "opened" state is local to this card's owner: the Hub only ever sees
 * `waiting` until the person answers, because the tab the card opened is the person's
 * own and the Hub has no way (and no need) to watch it. Closing that tab is as good as
 * pressing Done: the container polls its window handle and answers for the person.
 */
import type { DesktopHelp } from "@bokybot/protocol";
import type { ReactElement } from "react";
import { visible } from "../shared/text.ts";

/** Minutes left in the hand-off, rounded up, never negative. */
export function desktopHelpMinutesLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 60_000));
}

export interface DesktopHelpCardProps {
  help: DesktopHelp;
  /** The bot asking, when the store knows it. */
  botName?: string | undefined;
  /** The clock, read at this render so the minutes are current. */
  now: number;
  /** The container opened the box: the card offers Done instead of Open desktop. */
  opened?: boolean;
  /** An Open desktop or Done is in flight. */
  busy?: boolean;
  /** Why the last open or Done failed, already safe to show. */
  error?: string | undefined;
  onOpen?: ((help: DesktopHelp) => void) | undefined;
  onDone?: ((help: DesktopHelp) => void) | undefined;
}

export function DesktopHelpCard({
  help,
  botName,
  now,
  opened = false,
  busy = false,
  error,
  onOpen,
  onDone,
}: DesktopHelpCardProps): ReactElement | null {
  // A terminal hand-off is its outcome (the bot carries on with a fixed sentence), and
  // the card goes, exactly like the browser help card's.
  if (help.status !== "waiting") return null;
  const minutes = desktopHelpMinutesLeft(help.expiresAt, now);
  // Expired: the Hub's window is over even if its event never arrived.
  if (minutes === 0) return null;
  const bot = botName !== undefined ? visible(botName) : "The bot";
  return (
    <section
      aria-label="Desktop hand-off"
      className="min-w-0 rounded-card border border-accent bg-surface px-3 py-2"
    >
      <p className="text-sm text-fg" dir="auto">
        <strong>{bot}</strong> needs you on the desktop: {visible(help.reason)}
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-muted">
          {opened
            ? "The desktop is open in its own tab. Press Done when you have finished; closing that tab also hands it back."
            : `${minutes} min left · only you can open this desktop`}
        </p>
        {opened
          ? onDone && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (!busy) onDone(help);
                }}
                className="min-h-11 rounded-card border border-accent px-3 text-sm font-medium text-accent disabled:opacity-50"
              >
                Done
              </button>
            )
          : onOpen && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (!busy) onOpen(help);
                }}
                className="min-h-11 rounded-card border border-accent px-3 text-sm font-medium text-accent disabled:opacity-50"
              >
                Open desktop
              </button>
            )}
      </div>
      {busy ? (
        <p role="status" className="mt-1 text-xs text-muted">
          Opening the desktop…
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
