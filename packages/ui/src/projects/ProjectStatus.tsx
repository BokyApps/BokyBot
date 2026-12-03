/**
 * U-43: the project's status strip and digest view.
 *
 * The strip says what the project is doing right now: running or idle, a model limited
 * until its reset (H-83's note), the owner's quiet hours (H-84) and the Hub's last
 * downtime (H-85). The digest view is the update and digest history H-82 writes, the
 * watchdog's alerts and heals with their reasons (H-79) and H-90's lessons.
 *
 * Every model-written string is a React text child, never markup (INV-21).
 */
import type {
  Card,
  CardNote,
  Project,
  ProjectUpdateNote,
} from "@bokybot/protocol";
import type { ReactNode } from "react";
import { visible } from "../shared/text.ts";
import {
  activityWord,
  limitNote,
  quietHoursWord,
  UPDATE_KIND_LABEL,
  watchdogNotes,
} from "./projects.ts";

const wraps = "min-w-0 wrap-anywhere";
const box =
  "flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3 text-sm";
const item =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-1 text-sm";

/** The shape `hub.status` answers with (H-85), as the strip reads it. */
export interface HubStatusView {
  startedAt: number;
  lastBeatAt: number;
  intervalMs: number;
  downtime: { from: number; to: number; ms: number } | null;
}

export interface ProjectStatusStripProps {
  project: Project;
  cards: readonly Card[];
  notes: readonly CardNote[];
  hubStatus: HubStatusView | undefined;
  /** Injected in tests, so quiet hours are deterministic. */
  now: number;
}

/** The five status facts, each on its own line so a phone can read it. */
export function ProjectStatusStrip({
  project,
  cards,
  notes,
  hubStatus,
  now,
}: ProjectStatusStripProps) {
  const limited = limitNote(notes);
  return (
    <section aria-label="Project status" className={box}>
      <h3 className="font-medium">Status</h3>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs text-muted sm:grid-cols-2">
        <StatusFact label="Activity">{activityWord(project, cards)}</StatusFact>
        <StatusFact label="Limited until">
          {limited === undefined ? "no model is limited" : limited.text}
        </StatusFact>
        <StatusFact label="Quiet hours">
          {quietHoursWord(project, now)}
        </StatusFact>
        <StatusFact label="Hub">
          {hubStatus === undefined
            ? "not checked"
            : hubStatus.downtime === null
              ? "up, no downtime this boot"
              : `was down from ${time(hubStatus.downtime.from)} to ${time(
                  hubStatus.downtime.to,
                )} (${duration(hubStatus.downtime.ms)})`}
        </StatusFact>
      </dl>
    </section>
  );
}

function StatusFact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt>{label}</dt>
      <dd className={`text-fg ${wraps}`} dir="auto">
        {children}
      </dd>
    </div>
  );
}

export interface ProjectDigestProps {
  /** H-82's notes, newest first. */
  updates: readonly ProjectUpdateNote[];
  /** The project's card notes, for the watchdog's alerts and heals (H-79). */
  notes: readonly CardNote[];
  /** H-90's lessons panel, mounted by the Projects tab. */
  lessons?: ReactNode;
}

/** The update and digest history, the watchdog's alerts and heals, then the lessons. */
export function ProjectDigest({ updates, notes, lessons }: ProjectDigestProps) {
  const alerts = watchdogNotes(notes);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <section aria-label="Updates and digests" className={box}>
        <h3 className="font-medium">Updates and digests</h3>
        {updates.length === 0 ? (
          <p className="text-sm text-muted">No updates yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {updates.map((update) => (
              <li key={`${update.kind}:${update.createdAt}`} className={item}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-medium">
                    {UPDATE_KIND_LABEL[update.kind]}
                  </span>
                  <span className="text-xs text-muted">
                    {time(update.createdAt)}
                  </span>
                </div>
                <p className={wraps} dir="auto">
                  {visible(update.text)}
                </p>
                <p className="text-xs text-muted">
                  {update.counts.complete} complete, {update.waitingOnYou}{" "}
                  waiting on you, {update.limits} limit items,{" "}
                  {update.stuck.length} stuck
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Alerts and heals" className={box}>
        <h3 className="font-medium">Alerts and heals</h3>
        {alerts.length === 0 ? (
          <p className="text-sm text-muted">No alerts or heals yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {alerts.map((alert) => (
              <li key={alert.id} className={item}>
                <p className={`font-medium ${wraps}`} dir="auto">
                  {visible(alert.text)}
                </p>
                <p className={`text-xs text-muted ${wraps}`} dir="auto">
                  {visible(alert.reason)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {lessons}
    </div>
  );
}

/** A fixed local time; a note's timestamp is the Hub's clock, not a promise. */
function time(at: number): string {
  return new Date(at).toLocaleString();
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return `${hours} h`;
}
