/**
 * Who is in the room and which bots are attached. Anyone can bring one of THEIR OWN bots and
 * take it out again; only the room owner invites people or removes other people's bots; a
 * member can leave.
 */
import type {
  Bot,
  BotId,
  ProviderView,
  RoomDetail,
  UserId,
} from "@bokybot/protocol";
import { useId, useState } from "react";
import { BrainKindPill, OwnerBadge } from "./badges.tsx";
import { MemberPicker } from "./MemberPicker.tsx";
import {
  botRiskInput,
  type DirectoryEntry,
  displayName,
} from "./rooms-model.ts";
import {
  card,
  dangerButton,
  pillBase,
  secondaryButton,
  textField,
} from "./styles.ts";

export interface RoomPeopleActions {
  addBot: (botId: BotId) => void;
  removeBot: (botId: BotId) => void;
  addMember: (userId: UserId) => void;
  removeMember: (userId: UserId) => void;
}

export function RoomPeoplePanel({
  detail,
  currentUserId,
  attachableBots,
  providers,
  directory,
  busy,
  actions,
}: {
  detail: RoomDetail;
  currentUserId: string | undefined;
  /** The caller's OWN bots that are not in the room yet; never anyone else's. */
  attachableBots: readonly Bot[];
  providers: readonly ProviderView[];
  directory: readonly DirectoryEntry[] | undefined;
  busy: boolean;
  actions: RoomPeopleActions;
}) {
  const botPickerId = useId();
  const [botChoice, setBotChoice] = useState("");
  const isRoomOwner = detail.room.createdByUserId === currentUserId;
  const members = detail.members.filter((m) => m.status !== "left");
  const taken = new Set<string>(members.map((m) => m.userId));

  return (
    <section aria-label="People and bots" className="flex flex-col gap-3">
      <div className={`${card} flex flex-col gap-2`}>
        <h3 className="text-sm font-semibold text-fg">
          {`People (${members.length})`}
        </h3>
        <ul className="flex flex-col gap-1">
          {members.map((member) => {
            const self = member.userId === currentUserId;
            const name = displayName(member.displayName);
            return (
              <li
                key={member.userId}
                className="flex min-h-11 flex-wrap items-center gap-2"
              >
                <span className="min-w-0 text-sm text-fg wrap-anywhere">
                  {self ? `${name} (you)` : name}
                </span>
                {member.role === "owner" ? (
                  <span
                    className={`${pillBase} border-accent/40 bg-accent/10 text-accent`}
                  >
                    Room owner
                  </span>
                ) : null}
                {member.status === "invited" ? (
                  <span className={`${pillBase} border-border text-muted`}>
                    Invited
                  </span>
                ) : null}
                {self && member.role !== "owner" ? (
                  <button
                    type="button"
                    className={`${dangerButton} ml-auto`}
                    disabled={busy}
                    onClick={() => actions.removeMember(member.userId)}
                  >
                    Leave room
                  </button>
                ) : null}
                {!self && isRoomOwner ? (
                  <button
                    type="button"
                    className={`${secondaryButton} ml-auto`}
                    disabled={busy}
                    aria-label={`Remove ${name} from the room`}
                    onClick={() => actions.removeMember(member.userId)}
                  >
                    Remove
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
        {isRoomOwner ? (
          <MemberPicker
            directory={directory}
            exclude={taken}
            disabled={busy}
            onPick={(userId) => actions.addMember(userId)}
          />
        ) : null}
      </div>

      <div className={`${card} flex flex-col gap-2`}>
        <h3 className="text-sm font-semibold text-fg">
          {`Bots (${detail.bots.length})`}
        </h3>
        {detail.bots.length === 0 ? (
          <p className="text-sm text-muted">No bots are attached yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {detail.bots.map((bot) => {
              const mine = bot.ownerUserId === currentUserId;
              const name = displayName(bot.name);
              return (
                <li
                  key={bot.botId}
                  className="flex min-h-11 flex-wrap items-center gap-2"
                >
                  <span className="min-w-0 text-sm font-medium text-fg wrap-anywhere">
                    {name}
                  </span>
                  <OwnerBadge ownerName={bot.ownerDisplayName} mine={mine} />
                  <BrainKindPill
                    kind={bot.brainKind}
                    labels={bot.riskyBrains.map((r) => r.label)}
                  />
                  {mine || isRoomOwner ? (
                    <button
                      type="button"
                      className={`${secondaryButton} ml-auto`}
                      disabled={busy}
                      aria-label={`Remove ${name} from the room`}
                      onClick={() => actions.removeBot(bot.botId)}
                    >
                      Remove
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {attachableBots.length > 0 ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <label htmlFor={botPickerId} className="text-sm text-fg">
                Add one of my bots
              </label>
              <select
                id={botPickerId}
                className={textField}
                value={botChoice}
                disabled={busy}
                onChange={(e) => setBotChoice(e.currentTarget.value)}
              >
                <option value="">Choose a bot…</option>
                {attachableBots.map((bot) => {
                  const subscription =
                    botRiskInput(bot, providers).riskyBrains.length > 0;
                  return (
                    <option key={bot.id} value={bot.id}>
                      {subscription
                        ? `${displayName(bot.name)} (Subscription)`
                        : displayName(bot.name)}
                    </option>
                  );
                })}
              </select>
            </div>
            <button
              type="button"
              className={secondaryButton}
              disabled={busy || botChoice === ""}
              onClick={() => {
                const bot = attachableBots.find((b) => b.id === botChoice);
                if (!bot) return;
                actions.addBot(bot.id);
                setBotChoice("");
              }}
            >
              Add my bot
            </button>
          </div>
        ) : (
          <p className="text-xs text-muted">
            Only your own bots can be added. Everyone else brings theirs
            themselves.
          </p>
        )}
      </div>
    </section>
  );
}
