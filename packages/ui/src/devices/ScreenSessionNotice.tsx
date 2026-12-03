/**
 * RA-25: the chat's "screen control is on" notice. A person granted a bot 10 minutes on
 * one device and conversation; this says how long is left and offers Stop, which calls
 * `approvals.screenSessionEnd`. Presentational, like the approval card: the container owns
 * the call, and device and bot names are untrusted text and stay text children.
 */
import type { ScreenSessionGrant } from "@bokybot/client";
import type { ReactElement } from "react";
import { visible } from "../shared/text.ts";

/** Minutes left, rounded up so a fresh grant reads "10 min left", never negative. */
export function screenSessionMinutesLeft(
  expiresAt: number,
  now: number,
): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 60_000));
}

/** The key a grant is stored under: device, bot and conversation, in that order. */
export function screenSessionKey(session: {
  deviceId: string;
  botId: string;
  conversationId: string;
}): string {
  return `${session.deviceId}:${session.botId}:${session.conversationId}`;
}

export interface ScreenSessionNoticeProps {
  session: ScreenSessionGrant;
  /** The device the grant names, when the store knows it. */
  deviceName?: string | undefined;
  /** The bot the grant is for, when the store knows it. */
  botName?: string | undefined;
  /** The clock, read at this render so the minutes are current. */
  now: number;
  /** A Stop is in flight: the button waits. */
  busy?: boolean;
  /** Why the last Stop failed, already safe to show. */
  error?: string | undefined;
  onStop?: ((session: ScreenSessionGrant) => void) | undefined;
}

export function ScreenSessionNotice({
  session,
  deviceName,
  botName,
  now,
  busy = false,
  error,
  onStop,
}: ScreenSessionNoticeProps): ReactElement | null {
  const minutes = screenSessionMinutesLeft(session.expiresAt, now);
  // Expired: the Hub's grant is over, even if its `screen_session.changed` never arrived.
  if (minutes === 0) return null;
  const device = deviceName !== undefined ? visible(deviceName) : "this device";
  const bot = botName !== undefined ? visible(botName) : "this bot";
  return (
    <section
      aria-label="Screen control"
      className="min-w-0 rounded-card border border-border bg-surface px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-muted" dir="auto">
          Screen control on {device} for {bot}: {minutes} min left
        </p>
        {onStop ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (!busy) onStop(session);
            }}
            className="min-h-11 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
          >
            Stop
          </button>
        ) : null}
      </div>
      {busy ? (
        <p role="status" className="mt-1 text-xs text-muted">
          Stopping screen control…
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
