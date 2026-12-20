/**
 * Proactive & Follow-ups section extracted from `BotConfig.tsx` so `BotConfig.tsx` stays concise.
 */
import {
  type BotProactive,
  PROACTIVE_DEFAULT_INTERVAL_MINUTES,
  PROACTIVE_DEFAULT_MAX_PER_DAY,
} from "@bokybot/protocol";
import { localTimezone } from "../shared/timezone.ts";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-base text-fg placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60";

export interface ProactiveDraft {
  mode: BotProactive["mode"];
  interval: number;
  maxPerDay: number;
  quietStart: string;
  quietEnd: string;
  timezone: string;
  guidance: string;
}

export function initialProactiveDraft(
  proactive: BotProactive | undefined,
): ProactiveDraft {
  return {
    mode: proactive?.mode ?? "off",
    interval:
      proactive?.checkInIntervalMinutes ?? PROACTIVE_DEFAULT_INTERVAL_MINUTES,
    maxPerDay: proactive?.maxPerDay ?? PROACTIVE_DEFAULT_MAX_PER_DAY,
    quietStart: proactive?.quietHoursStart ?? "",
    quietEnd: proactive?.quietHoursEnd ?? "",
    timezone: proactive?.timezone ?? localTimezone(),
    guidance: proactive?.guidance ?? "",
  };
}

export function buildProactivePatch(d: ProactiveDraft): BotProactive | null {
  if (d.mode === "off") return null;
  const guidance = d.guidance.trim();
  if (d.mode === "follow_ups") {
    return {
      mode: "follow_ups",
      ...(guidance ? { guidance } : {}),
    };
  }
  const interval = Math.min(
    1440,
    Math.max(30, Math.round(d.interval || PROACTIVE_DEFAULT_INTERVAL_MINUTES)),
  );
  const maxPerDay = Math.min(
    12,
    Math.max(1, Math.round(d.maxPerDay || PROACTIVE_DEFAULT_MAX_PER_DAY)),
  );
  const timezone = d.timezone.trim();
  return {
    mode: "proactive",
    checkInIntervalMinutes: interval,
    maxPerDay,
    ...(d.quietStart && d.quietEnd
      ? { quietHoursStart: d.quietStart, quietHoursEnd: d.quietEnd }
      : {}),
    ...(timezone ? { timezone } : {}),
    ...(guidance ? { guidance } : {}),
  };
}

export function proactiveSummary(d: ProactiveDraft): string {
  if (d.mode === "off") return "Off";
  if (d.mode === "follow_ups") return "Follow-ups when asked";
  const every =
    d.interval % 60 === 0 ? `${d.interval / 60}h` : `${d.interval}m`;
  return `Proactive · every ${every} (max ${d.maxPerDay}/day)`;
}

export interface BotProactiveSectionProps {
  busy: boolean;
  draft: ProactiveDraft;
  error?: string | undefined;
  onChange: (next: ProactiveDraft) => void;
}

export function BotProactiveSection({
  busy,
  draft,
  error,
  onChange,
}: BotProactiveSectionProps) {
  const {
    mode,
    interval,
    maxPerDay,
    quietStart,
    quietEnd,
    timezone,
    guidance,
  } = draft;
  const patch = (partial: Partial<ProactiveDraft>) =>
    onChange({ ...draft, ...partial });

  return (
    <>
      <p className="text-xs text-muted">
        Let this bot schedule follow-ups when asked or proactively check in on
        your main chat.
      </p>
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted">Mode</span>
        <select
          aria-label="Proactive mode"
          className={input}
          value={mode}
          disabled={busy}
          onChange={(e) =>
            patch({ mode: e.currentTarget.value as BotProactive["mode"] })
          }
        >
          <option value="off">Off</option>
          <option value="follow_ups">Follow-ups only</option>
          <option value="proactive">Proactive check-ins</option>
        </select>
      </label>
      {mode === "follow_ups" ? (
        <p className="text-xs text-muted">
          This bot can schedule one-shot reminders and follow-ups when you ask
          in chat, and stays quiet when you do not.
        </p>
      ) : null}
      {mode === "proactive" ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Check-in interval</span>
            <select
              aria-label="Check-in interval"
              className={input}
              value={String(interval)}
              disabled={busy}
              onChange={(e) =>
                patch({ interval: Number(e.currentTarget.value) })
              }
            >
              <option value="30">Every 30 minutes</option>
              <option value="60">Every hour</option>
              <option value="120">Every 2 hours</option>
              <option value="180">Every 3 hours</option>
              <option value="360">Every 6 hours</option>
              <option value="720">Every 12 hours</option>
              <option value="1440">Every 24 hours</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Max per day</span>
            <input
              type="number"
              aria-label="Max per day"
              className={input}
              min={1}
              max={12}
              value={maxPerDay}
              disabled={busy}
              onChange={(e) => {
                const n = Number(e.currentTarget.value);
                if (!Number.isNaN(n)) patch({ maxPerDay: n });
              }}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Quiet hours start</span>
            <input
              type="time"
              aria-label="Quiet hours start"
              className={input}
              value={quietStart}
              disabled={busy}
              onChange={(e) => patch({ quietStart: e.currentTarget.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Quiet hours end</span>
            <input
              type="time"
              aria-label="Quiet hours end"
              className={input}
              value={quietEnd}
              disabled={busy}
              onChange={(e) => patch({ quietEnd: e.currentTarget.value })}
            />
          </label>
          {quietStart || quietEnd ? (
            <div className="sm:col-span-2">
              <button
                type="button"
                className={secondary}
                disabled={busy}
                onClick={() => patch({ quietStart: "", quietEnd: "" })}
              >
                Clear quiet hours
              </button>
            </div>
          ) : null}
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">
            <span className="text-muted">Timezone</span>
            <input
              type="text"
              aria-label="Proactive timezone"
              className={input}
              value={timezone}
              placeholder={localTimezone()}
              disabled={busy}
              onChange={(e) => patch({ timezone: e.currentTarget.value })}
            />
          </label>
        </div>
      ) : null}
      {mode !== "off" ? (
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Guidance (optional)</span>
          <textarea
            aria-label="Proactive guidance"
            className="min-h-20 w-full rounded-card border border-border bg-bg px-3 py-2 text-base text-fg placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            value={guidance}
            maxLength={500}
            placeholder="What should this bot check in on or stay quiet about?"
            disabled={busy}
            onChange={(e) => patch({ guidance: e.currentTarget.value })}
          />
        </label>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </>
  );
}
