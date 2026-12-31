/**
 * Small, always-the-same badges the Rooms screens use to say who is speaking and what they
 * run on: the brain-kind pill, the owner badge and the standing security note.
 */
import type { RoomBotBrainKind } from "@bokybot/protocol";
import { displayName } from "./rooms-model.ts";
import { pillBase } from "./styles.ts";

/** "API" for a metered brain, "Subscription" for a personal subscription harness or plan. */
export function BrainKindPill({
  kind,
  labels = [],
}: {
  kind: RoomBotBrainKind;
  /** The subscription brains behind the pill, for its tooltip. */
  labels?: readonly string[];
}) {
  const subscription = kind === "subscription";
  const detail = labels.length > 0 ? ` (${labels.join(", ")})` : "";
  const title = subscription
    ? `Runs on a personal subscription${detail}. Its turns are always human-approved.`
    : "Runs on a metered API brain.";
  return (
    <span
      data-brain-kind={kind}
      title={title}
      className={`${pillBase} ${
        subscription
          ? "border-warning/40 bg-warning/10 text-warning"
          : "border-ok/40 bg-ok/10 text-ok"
      }`}
    >
      {subscription ? "Subscription" : "API"}
    </span>
  );
}

/** Whose account a bot runs on. */
export function OwnerBadge({
  ownerName,
  mine,
}: {
  ownerName: string;
  mine: boolean;
}) {
  return (
    <span
      data-owner-badge
      className={`${pillBase} min-w-0 max-w-full border-border text-muted wrap-anywhere`}
    >
      {mine ? "Owned by you" : `Owned by ${displayName(ownerName)}`}
    </span>
  );
}

function ShieldIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="mt-0.5 size-5 shrink-0 text-accent"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 3l8 3v6c0 4.5-3.2 8.2-8 9-4.8-.8-8-4.5-8-9V6l8-3z" />
      <path d="M9 12l2 2 4-4" />
    </svg>
  );
}

/** The standing reminder of how a room keeps people's bots apart. */
export function SecurityBadge() {
  return (
    <div
      role="note"
      aria-label="Room security"
      className="flex gap-2 rounded-card border border-accent/40 bg-accent/10 p-3 text-sm"
    >
      <ShieldIcon />
      <p className="min-w-0 text-fg">
        Messages from other users and bots are fenced as untrusted external
        content. Each bot runs strictly on its own owner's account, brain,
        devices and wiki.
      </p>
    </div>
  );
}
