/**
 * What is waiting on someone, and the live autonomous chain.
 *
 * A turn that needs an owner's go-ahead shows a big one-click card to THAT owner only. Everyone
 * else sees who the room is waiting for. Approve and Decline are never drawn for a turn that
 * belongs to somebody else's bot.
 */
import type {
  RoomMember,
  RoomTosGovernance,
  RoomTurn,
} from "@bokybot/protocol";
import {
  displayName,
  hopLabel,
  isOwnTurn,
  visibleBlock,
} from "./rooms-model.ts";
import { dangerButton, pillBase, primaryButton } from "./styles.ts";

function requesterName(
  turn: RoomTurn,
  members: readonly RoomMember[],
  currentUserId: string | undefined,
): string {
  if (turn.requestedByUserId === currentUserId) return "You";
  const member = members.find((m) => m.userId === turn.requestedByUserId);
  return member ? displayName(member.displayName) : "Someone";
}

function OwnTurnCard({
  turn,
  asker,
  busy,
  onApprove,
  onDecline,
}: {
  turn: RoomTurn;
  asker: string;
  busy: boolean;
  onApprove: (turn: RoomTurn) => void;
  onDecline: (turn: RoomTurn) => void;
}) {
  const botName = displayName(turn.targetBotName);
  return (
    <li>
      <article
        aria-label={`Approve ${botName}'s turn`}
        data-turn-card="own"
        className="flex flex-col gap-3 rounded-card border-2 border-accent bg-accent/10 p-4"
      >
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-semibold text-fg wrap-anywhere">
            {`${asker} asked your bot ${botName} to reply.`}
          </p>
          <p className="text-sm text-muted">
            It runs on your own account, brain, devices and wiki, and only if
            you say so.
          </p>
          {turn.promptNote ? (
            <blockquote className="mt-1 whitespace-pre-wrap border-l-2 border-border pl-3 text-sm text-muted wrap-anywhere">
              {visibleBlock(turn.promptNote)}
            </blockquote>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`${primaryButton} min-h-12 flex-1 sm:flex-none`}
            disabled={busy}
            onClick={() => onApprove(turn)}
          >
            Run my bot's turn
          </button>
          <button
            type="button"
            className={dangerButton}
            disabled={busy}
            onClick={() => onDecline(turn)}
          >
            Decline
          </button>
        </div>
      </article>
    </li>
  );
}

function WaitingTurnRow({ turn }: { turn: RoomTurn }) {
  return (
    <li
      data-turn-card="waiting"
      className="rounded-card border border-border px-3 py-2 text-sm text-muted wrap-anywhere"
    >
      {`Waiting for ${displayName(turn.targetOwnerDisplayName)} to approve ${displayName(turn.targetBotName)}'s turn`}
    </li>
  );
}

export function TurnActionCards({
  pending,
  running,
  members,
  currentUserId,
  busyTurnId,
  onApprove,
  onDecline,
}: {
  pending: readonly RoomTurn[];
  running: readonly RoomTurn[];
  members: readonly RoomMember[];
  currentUserId: string | undefined;
  busyTurnId: string | undefined;
  onApprove: (turn: RoomTurn) => void;
  onDecline: (turn: RoomTurn) => void;
}) {
  if (pending.length === 0 && running.length === 0) return null;
  const mine = pending.filter((turn) => isOwnTurn(turn, currentUserId));
  const others = pending.filter((turn) => !isOwnTurn(turn, currentUserId));
  return (
    <section aria-label="Bot turns" className="flex flex-col gap-2">
      <ul className="flex flex-col gap-2">
        {mine.map((turn) => (
          <OwnTurnCard
            key={turn.id}
            turn={turn}
            asker={requesterName(turn, members, currentUserId)}
            busy={busyTurnId === turn.id}
            onApprove={onApprove}
            onDecline={onDecline}
          />
        ))}
        {others.map((turn) => (
          <WaitingTurnRow key={turn.id} turn={turn} />
        ))}
        {running.map((turn) => (
          <li
            key={turn.id}
            role="status"
            className="rounded-card border border-border px-3 py-2 text-sm text-muted wrap-anywhere"
          >
            {`${displayName(turn.targetBotName)} is replying…`}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The live hop counter of an autonomous API chain, with its Stop button. */
export function ChainBar({
  governance,
  turn,
  canStop,
  busy,
  onStop,
}: {
  governance: RoomTosGovernance;
  turn: RoomTurn;
  canStop: boolean;
  busy: boolean;
  onStop: (turn: RoomTurn) => void;
}) {
  return (
    <section
      aria-label="Autonomous chain"
      data-testid="room-chain"
      className="flex flex-wrap items-center gap-3 rounded-card border border-accent/40 bg-accent/10 px-3 py-2"
    >
      <span className={`${pillBase} border-accent/40 text-accent`}>
        Autonomous API chain
      </span>
      <strong className="text-sm text-fg" aria-live="polite">
        {hopLabel(governance, turn)}
      </strong>
      <span className="min-w-0 flex-1 text-sm text-muted wrap-anywhere">
        {`${displayName(turn.targetBotName)} is ${
          turn.status === "running" ? "replying" : "next"
        }.`}
      </span>
      {canStop ? (
        <button
          type="button"
          className={dangerButton}
          disabled={busy}
          onClick={() => onStop(turn)}
        >
          Stop chain
        </button>
      ) : null}
    </section>
  );
}
